import {
  MAX_INCREMENT,
  MAX_MINUTES,
  type CreatedGame,
  type GameListItem,
  type Role,
  type TimeControl,
  START_FEN,
} from '../../shared/protocol';
import {
  DEFAULT_PIECE_SET,
  MAX_SVG_BYTES,
  PIECE_CODES,
  SVG_PROBLEM_TEXT,
  checkSvg,
  pieceImageUrl,
  type PieceCode,
  type PieceSetInfo,
  type SvgProblem,
} from '../../shared/pieces';
import { Board, parseFen } from '../game/board';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Нет элемента #${id}`);
  return node as T;
}

const loginForm = el<HTMLFormElement>('login');
const passwordInput = el<HTMLInputElement>('password');
const loginError = el('login-error');
const panel = el('panel');
const createBtn = el<HTMLButtonElement>('create');
const createError = el('create-error');
const logoutBtn = el<HTMLButtonElement>('logout');
const timeControlSelect = el<HTMLSelectElement>('time-control');
const customTime = el('custom-time');
const customMinutes = el<HTMLInputElement>('custom-minutes');
const customIncrement = el<HTMLInputElement>('custom-increment');
const created = el('created');
const linksTitle = el('links-title');
const links = el('links');
const idleDaysInput = el<HTMLInputElement>('idle-days');
const refreshBtn = el<HTMLButtonElement>('refresh');
const deleteSelectedBtn = el<HTMLButtonElement>('delete-selected');
const selectAll = el<HTMLInputElement>('select-all');
const gamesBody = el('games-body');
const listError = el('list-error');
const listEmpty = el('list-empty');
const gamesTable = el('games');

const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
const formatDate = (ms: number | null): string => (ms ? dateFormat.format(ms) : '—');

/** Как партия называется в сообщениях: по дате создания, она же первая колонка списка. */
const gameName = (game: { createdAt: number }): string => `от ${formatDate(game.createdAt)}`;

/**
 * Продолжительность партии: от первого хода до последнего, если партия окончена,
 * и до текущего момента, если она ещё идёт.
 */
function formatDuration(game: GameListItem): string {
  if (!game.firstMoveAt) return '—';
  const end = game.status === 'finished' ? (game.lastMoveAt ?? game.firstMoveAt) : Date.now();
  const minutes = Math.floor(Math.max(0, end - game.firstMoveAt) / 60_000);
  if (minutes < 1) return 'меньше минуты';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} дн ${hours} ч` : `${days} дн`;
  if (hours > 0) return mins > 0 ? `${hours} ч ${mins} мин` : `${hours} ч`;
  return `${mins} мин`;
}

async function api(path: string, method: 'GET' | 'POST', body?: unknown): Promise<Response> {
  return fetch(`/api/admin/${path}`, {
    method,
    credentials: 'same-origin',
    headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
  });
}

function show(loggedIn: boolean): void {
  loginForm.hidden = loggedIn;
  panel.hidden = !loggedIn;
  if (!loggedIn) {
    created.hidden = true;
    links.replaceChildren();
    gamesBody.replaceChildren();
  }
}

/** Сеанс истёк или завершён в другой вкладке. */
function loggedOut(response: Response): boolean {
  if (response.status !== 401) return false;
  show(false);
  return true;
}

// ---- Вход и выход ----

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.textContent = '';
  const response = await api('login', 'POST', { password: passwordInput.value });
  passwordInput.value = '';
  if (response.ok) {
    show(true);
    void loadGames();
    void loadSets();
    return;
  }
  if (response.status === 429) {
    const { retryAfter } = (await response.json()) as { retryAfter?: number };
    const minutes = Math.max(1, Math.ceil((retryAfter ?? 60) / 60));
    loginError.textContent = `Слишком много попыток. Повторите через ${minutes} мин.`;
  } else if (response.status === 503) {
    loginError.textContent = 'Пароль администратора не задан на сервере.';
  } else {
    loginError.textContent = 'Неверный пароль.';
  }
});

logoutBtn.addEventListener('click', async () => {
  await api('logout', 'POST');
  show(false);
});

// ---- Ссылки ----

const ROLE_NAMES: Record<Role, string> = {
  white: 'Белые',
  black: 'Чёрные',
  spectator: 'Зрители',
};

function linkRow(label: string, url: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'link-row';
  const name = document.createElement('span');
  name.className = 'link-label';
  name.textContent = label;
  const input = document.createElement('input');
  input.readOnly = true;
  input.value = url;
  input.setAttribute('aria-label', `Ссылка: ${label}`);
  input.addEventListener('focus', () => input.select());
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Копировать';
  copy.addEventListener('click', async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
    } catch {
      // Без HTTPS (например, по адресу в локальной сети) новый способ недоступен,
      // поэтому копируем старым: выделяем текст и даём команду браузеру.
      input.focus();
      input.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      // Ссылка осталась выделенной: её можно скопировать через Ctrl+C.
      copy.textContent = 'Нажмите Ctrl+C';
      return;
    }
    copy.textContent = 'Скопировано';
    window.setTimeout(() => (copy.textContent = 'Копировать'), 1500);
  });
  const open = document.createElement('a');
  open.href = url;
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.textContent = 'Открыть';
  row.append(name, input, copy, open);
  return row;
}

function showLinks(game: CreatedGame, title: string): void {
  linksTitle.textContent = title;
  links.replaceChildren(
    ...(['white', 'black', 'spectator'] as const).map((role) =>
      linkRow(ROLE_NAMES[role], `${location.origin}/g/${game.id}#${game.keys[role]}`),
    ),
  );
  created.hidden = false;
  created.scrollIntoView({ block: 'nearest' });
}

timeControlSelect.addEventListener('change', () => {
  customTime.hidden = timeControlSelect.value !== 'custom';
});

/** Выбранный контроль времени или текст ошибки. Сервер проверяет значения ещё раз. */
function chosenTimeControl(): TimeControl | string {
  const value = timeControlSelect.value;
  if (value === 'none') return { type: 'none' };
  if (value === 'move') return { type: 'move' };
  let minutes: number;
  let increment: number;
  if (value === 'custom') {
    minutes = Number(customMinutes.value);
    increment = Number(customIncrement.value);
  } else {
    [minutes = NaN, increment = NaN] = value.split('+').map(Number);
  }
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) {
    return `Минут на партию: целое число от 1 до ${MAX_MINUTES}.`;
  }
  if (!Number.isInteger(increment) || increment < 0 || increment > MAX_INCREMENT) {
    return `Секунд за ход: целое число от 0 до ${MAX_INCREMENT}.`;
  }
  return { type: 'game', minutes, increment };
}

createBtn.addEventListener('click', async () => {
  createError.textContent = '';
  const timeControl = chosenTimeControl();
  if (typeof timeControl === 'string') {
    createError.textContent = timeControl;
    return;
  }
  createBtn.disabled = true;
  try {
    const response = await api('games', 'POST', { timeControl });
    if (loggedOut(response)) return;
    if (!response.ok) {
      createError.textContent = 'Не удалось создать партию.';
      return;
    }
    const game = (await response.json()) as CreatedGame;
    showLinks(game, 'Партия создана');
    void loadGames();
  } finally {
    createBtn.disabled = false;
  }
});

// ---- Список партий ----

let games: GameListItem[] = [];
const selected = new Set<string>();

function statusText(game: GameListItem): string {
  if (game.status === 'finished') {
    const result = game.result === '1/2-1/2' ? 'ничья' : (game.result ?? '');
    return result ? `Окончена, ${result}` : 'Окончена';
  }
  return game.ply === 0 ? 'Не начата' : 'Идёт';
}

function cell(text: string, label: string): HTMLTableCellElement {
  const td = document.createElement('td');
  td.textContent = text;
  td.dataset.label = label;
  return td;
}

function paintSelection(): void {
  deleteSelectedBtn.disabled = selected.size === 0;
  deleteSelectedBtn.textContent =
    selected.size > 0 ? `Удалить выбранные (${selected.size})` : 'Удалить выбранные';
  selectAll.checked = games.length > 0 && selected.size === games.length;
  selectAll.indeterminate = selected.size > 0 && selected.size < games.length;
}

function renderGames(): void {
  gamesBody.replaceChildren(
    ...games.map((game) => {
      const tr = document.createElement('tr');

      const pick = document.createElement('td');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = selected.has(game.id);
      box.setAttribute('aria-label', `Выбрать партию ${gameName(game)}`);
      box.addEventListener('change', () => {
        if (box.checked) selected.add(game.id);
        else selected.delete(game.id);
        paintSelection();
      });
      pick.append(box);

      const actions = document.createElement('td');
      actions.className = 'row-actions';
      const linksBtn = document.createElement('button');
      linksBtn.type = 'button';
      linksBtn.textContent = 'Ссылки';
      linksBtn.addEventListener('click', () => void loadLinks(game));
      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'danger';
      deleteBtn.textContent = 'Удалить';
      deleteBtn.addEventListener('click', () => void deleteGames([game.id]));
      actions.append(linksBtn, deleteBtn);

      tr.append(
        pick,
        cell(formatDate(game.createdAt), 'Создана'),
        cell(formatDate(game.lastMoveAt), 'Последний ход'),
        cell(statusText(game), 'Статус'),
        cell(formatDuration(game), 'Продолжительность'),
        cell(String(game.ply), 'Ходов'),
        actions,
      );
      return tr;
    }),
  );
  gamesTable.hidden = games.length === 0;
  listEmpty.hidden = games.length > 0;
  listEmpty.textContent = idleDaysInput.value ? 'Таких партий нет.' : 'Партий нет.';
  paintSelection();
}

async function loadGames(): Promise<void> {
  listError.textContent = '';
  const days = Math.max(0, Math.floor(Number(idleDaysInput.value) || 0));
  const response = await api(days > 0 ? `games?idleDays=${days}` : 'games', 'GET');
  if (loggedOut(response)) return;
  if (!response.ok) {
    listError.textContent = 'Не удалось загрузить список партий.';
    return;
  }
  games = ((await response.json()) as { games: GameListItem[] }).games;
  // Выбор сохраняется только для партий, которые остались в списке.
  const present = new Set(games.map((g) => g.id));
  for (const id of [...selected]) if (!present.has(id)) selected.delete(id);
  renderGames();
}

async function loadLinks(game: GameListItem): Promise<void> {
  listError.textContent = '';
  const response = await api(`games/${game.id}/links`, 'GET');
  if (loggedOut(response)) return;
  if (!response.ok) {
    listError.textContent = `Не удалось получить ссылки партии ${gameName(game)}.`;
    return;
  }
  showLinks((await response.json()) as CreatedGame, `Ссылки партии ${gameName(game)}`);
}

async function deleteGames(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const chosen = games.filter((g) => ids.includes(g.id));
  const unfinished = chosen.filter((g) => g.status !== 'finished' && g.ply > 0).length;
  const only = chosen[0];
  const what =
    ids.length === 1 && only ? `партию ${gameName(only)}` : `выбранные партии (${ids.length})`;
  let question = `Удалить ${what}? Ссылки перестанут работать, восстановить партию будет нельзя.`;
  if (unfinished > 0) {
    question +=
      ids.length === 1
        ? '\n\nВНИМАНИЕ: эта партия ещё не закончена.'
        : `\n\nВНИМАНИЕ: незаконченных партий среди них: ${unfinished}.`;
  }
  if (!window.confirm(question)) return;

  listError.textContent = '';
  const response = await api('games/delete', 'POST', { ids });
  if (loggedOut(response)) return;
  if (!response.ok) {
    listError.textContent = 'Не удалось удалить.';
    return;
  }
  const { failed } = (await response.json()) as { deleted: string[]; failed: string[] };
  if (failed.length > 0) {
    listError.textContent = `Не удалось удалить партий: ${failed.length}. Попробуйте ещё раз.`;
  }
  created.hidden = true;
  links.replaceChildren();
  await loadGames();
}

selectAll.addEventListener('change', () => {
  selected.clear();
  if (selectAll.checked) for (const game of games) selected.add(game.id);
  renderGames();
});
deleteSelectedBtn.addEventListener('click', () => void deleteGames([...selected]));
refreshBtn.addEventListener('click', () => void loadGames());
idleDaysInput.addEventListener('change', () => void loadGames());

// ---- Наборы фигур ----

const setsEl = el('sets');
const setsError = el('sets-error');
const setNewBtn = el<HTMLButtonElement>('set-new');
const editorEl = el('set-editor');
const editorTitle = el('editor-title');
const setName = el<HTMLInputElement>('set-name');
const pickFolderBtn = el<HTMLButtonElement>('pick-folder');
const pickFilesBtn = el<HTMLButtonElement>('pick-files');
const folderInput = el<HTMLInputElement>('folder-input');
const filesInput = el<HTMLInputElement>('files-input');
const slotInput = el<HTMLInputElement>('slot-input');
const slotsEl = el('slots');
const setStatus = el('set-status');
const setPreview = el('set-preview');
const setPublish = el<HTMLButtonElement>('set-publish');
const setCancel = el<HTMLButtonElement>('set-cancel');

const PIECE_NAMES: Record<PieceCode, string> = {
  wK: 'Белый король', wQ: 'Белый ферзь', wR: 'Белая ладья',
  wB: 'Белый слон', wN: 'Белый конь', wP: 'Белая пешка',
  bK: 'Чёрный король', bQ: 'Чёрный ферзь', bR: 'Чёрная ладья',
  bB: 'Чёрный слон', bN: 'Чёрный конь', bP: 'Чёрная пешка',
};

/** Фигура в редакторе: новый файл (текст SVG) или картинка, уже лежащая на сервере. */
type Slot = { svg: string } | { url: string };

interface Editor {
  /** Id набора, который правится. `null` — создаётся новый. */
  id: string | null;
  title: string;
  originalName: string;
  slots: Map<PieceCode, Slot>;
  /** Какие фигуры заменены с момента открытия редактора. */
  changed: Set<PieceCode>;
}

let editor: Editor | null = null;
let previewBoard: Board | null = null;
/** Для какой ячейки сейчас выбирается файл. */
let slotTarget: PieceCode | null = null;

const slotUrl = (slot: Slot | undefined): string =>
  !slot ? '' : 'url' in slot ? slot.url : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(slot.svg)}`;

function setRow(id: string, name: string, version: number, note: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'set-row';
  const pictures = document.createElement('span');
  pictures.className = 'set-pictures';
  for (const code of ['wK', 'wN', 'bQ', 'bP'] as const) {
    // Только <img>: в разметку страницы SVG не вставляется.
    const img = document.createElement('img');
    img.src = pieceImageUrl(id, code, version);
    img.alt = '';
    pictures.append(img);
  }
  const title = document.createElement('span');
  title.className = 'set-name';
  title.textContent = name;
  const info = document.createElement('span');
  info.className = 'muted';
  info.textContent = note;
  row.append(pictures, title, info);
  return row;
}

function rowButton(text: string, onClick: () => void, className = ''): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = text;
  button.addEventListener('click', onClick);
  return button;
}

async function loadSets(): Promise<void> {
  setsError.textContent = '';
  const response = await fetch('/api/piece-sets');
  if (!response.ok) {
    setsError.textContent = 'Не удалось загрузить список наборов.';
    return;
  }
  const { sets } = (await response.json()) as { sets: PieceSetInfo[] };
  const main = setRow(DEFAULT_PIECE_SET, 'Обычные', 0, 'основной набор');
  main.append(rowButton('Создать копию', () => void openCopy(DEFAULT_PIECE_SET, 'Обычные', 0)));
  setsEl.replaceChildren(
    main,
    ...sets.map((set) => {
      const row = setRow(set.id, set.name, set.version, dateFormat.format(set.createdAt));
      row.append(
        rowButton('Изменить', () => openEdit(set)),
        rowButton('Создать копию', () => void openCopy(set.id, set.name, set.version)),
        rowButton('Удалить', () => void deleteSet(set), 'danger'),
      );
      return row;
    }),
  );
}

async function deleteSet(set: PieceSetInfo): Promise<void> {
  const question = `Удалить набор «${set.name}»? У игроков, которые его выбрали, появятся обычные фигуры.`;
  if (!window.confirm(question)) return;
  setsError.textContent = '';
  const response = await api('piece-sets/delete', 'POST', { id: set.id });
  if (loggedOut(response)) return;
  if (!response.ok && response.status !== 404) setsError.textContent = 'Не удалось удалить набор.';
  if (editor?.id === set.id) closeEditor();
  await loadSets();
}

function openEditor(next: Editor, name: string): void {
  editor = next;
  setName.value = name;
  paintEditor();
  editorEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function closeEditor(): void {
  editor = null;
  paintEditor();
}

function openEdit(set: PieceSetInfo): void {
  const slots = new Map<PieceCode, Slot>(
    PIECE_CODES.map((code) => [code, { url: pieceImageUrl(set.id, code, set.version) }]),
  );
  openEditor(
    { id: set.id, title: `Изменение набора «${set.name}»`, originalName: set.name, slots, changed: new Set() },
    set.name,
  );
}

/** Копия: фигуры исходного набора становятся файлами нового, дальше их можно заменять. */
async function openCopy(id: string, name: string, version: number): Promise<void> {
  setsError.textContent = '';
  try {
    const texts = await Promise.all(
      PIECE_CODES.map(async (code) => {
        const response = await fetch(pieceImageUrl(id, code, version));
        if (!response.ok) throw new Error(code);
        return [code, { svg: await response.text() }] as [PieceCode, Slot];
      }),
    );
    openEditor(
      { id: null, title: `Копия набора «${name}»`, originalName: '', slots: new Map(texts), changed: new Set() },
      `${name} (копия)`.slice(0, 40),
    );
  } catch {
    setsError.textContent = `Не удалось прочитать набор «${name}».`;
  }
}

function paintEditor(problem = ''): void {
  editorEl.hidden = !editor;
  setNewBtn.hidden = editor !== null;
  if (!editor) return;
  const current = editor;
  editorTitle.textContent = current.title;
  setPublish.textContent = current.id ? 'Сохранить изменения' : 'Опубликовать набор';

  slotsEl.replaceChildren(
    ...PIECE_CODES.map((code) => {
      const slot = current.slots.get(code);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'slot';
      button.classList.toggle('missing', !slot);
      button.classList.toggle('changed', current.changed.has(code));
      button.title = `${PIECE_NAMES[code]}: нажмите, чтобы ${slot ? 'заменить' : 'выбрать файл'}`;
      if (slot) {
        const img = document.createElement('img');
        img.src = slotUrl(slot);
        img.alt = '';
        button.append(img);
      } else {
        const empty = document.createElement('span');
        empty.className = 'slot-empty';
        empty.textContent = 'нет';
        button.append(empty);
      }
      const caption = document.createElement('span');
      caption.className = 'slot-caption';
      caption.textContent = `${code} · ${PIECE_NAMES[code]}`;
      button.append(caption);
      button.addEventListener('click', () => {
        slotTarget = code;
        slotInput.click();
      });
      return button;
    }),
  );

  previewBoard ??= new Board(
    setPreview,
    { canPick: () => false, targets: () => [], onMove: () => undefined },
    () => '',
  );
  previewBoard.setPieceUrl((piece) => slotUrl(current.slots.get(piece as PieceCode)));
  const position = parseFen(START_FEN);
  for (const [square, piece] of position) {
    if (!current.slots.has(piece as PieceCode)) position.delete(square);
  }
  // Пустая позиция между перерисовками: иначе доска не заметит, что картинка в ячейке другая.
  previewBoard.render({ position: new Map(), orientation: 'white', lastMove: null, check: null });
  previewBoard.render({ position, orientation: 'white', lastMove: null, check: null });

  const missing = PIECE_CODES.filter((code) => !current.slots.has(code));
  const name = setName.value.trim();
  const dirty = current.id === null || current.changed.size > 0 || name !== current.originalName;
  setStatus.classList.toggle('error', problem !== '');
  if (problem) setStatus.textContent = problem;
  else if (missing.length === 12) setStatus.textContent = 'Выберите папку с фигурами или отдельные файлы.';
  else if (missing.length > 0) setStatus.textContent = `Не хватает фигур: ${missing.join(', ')}.`;
  else if (name === '') setStatus.textContent = 'Все 12 фигур на месте. Осталось дать набору название.';
  else if (!dirty) setStatus.textContent = 'Изменений пока нет.';
  else setStatus.textContent = 'Все 12 фигур на месте. Посмотрите на доску и сохраните набор.';
  setPublish.disabled = missing.length > 0 || name === '' || !dirty;
}

/**
 * Принять файлы. Без `target` фигура определяется по имени файла (так разбирается
 * папка), с `target` файл с любым именем идёт в указанную ячейку.
 */
async function addFiles(files: File[], target?: PieceCode): Promise<void> {
  if (!editor) return;
  const problems: string[] = [];
  let accepted = 0;
  for (const file of files) {
    const isSvg = /\.svg$/i.test(file.name);
    const base = file.name.replace(/\.svg$/i, '');
    const code = target ?? PIECE_CODES.find((c) => c.toLowerCase() === base.toLowerCase());
    if (!code) {
      // Посторонние файлы в папке (описание, лицензия) молча пропускаются.
      if (isSvg) problems.push(`${file.name}: имя не подходит`);
      continue;
    }
    if (!isSvg && !target) continue;
    if (file.size > MAX_SVG_BYTES) {
      problems.push(`${file.name}: ${SVG_PROBLEM_TEXT['too-big']}`);
      continue;
    }
    const text = await file.text();
    const problem = checkSvg(text);
    if (problem) {
      problems.push(`${file.name}: ${SVG_PROBLEM_TEXT[problem]}`);
      continue;
    }
    editor.slots.set(code, { svg: text });
    editor.changed.add(code);
    accepted += 1;
  }
  if (problems.length > 0) paintEditor(`Не приняты: ${problems.join('; ')}.`);
  else if (accepted === 0 && files.length > 0) paintEditor('Подходящих файлов не нашлось: нужны wK.svg, wQ.svg и так далее.');
  else paintEditor();
}

for (const input of [folderInput, filesInput, slotInput]) {
  input.addEventListener('change', () => {
    const files = [...(input.files ?? [])];
    const target = input === slotInput ? (slotTarget ?? undefined) : undefined;
    input.value = ''; // чтобы те же файлы можно было выбрать ещё раз
    void addFiles(files, target);
  });
}
pickFolderBtn.addEventListener('click', () => folderInput.click());
pickFilesBtn.addEventListener('click', () => filesInput.click());

editorEl.addEventListener('dragover', (e) => {
  e.preventDefault();
  editorEl.classList.add('dropping');
});
editorEl.addEventListener('dragleave', () => editorEl.classList.remove('dropping'));
editorEl.addEventListener('drop', (e) => {
  e.preventDefault();
  editorEl.classList.remove('dropping');
  void addFiles([...(e.dataTransfer?.files ?? [])]);
});

setName.addEventListener('input', () => {
  if (!editor) return;
  // Перерисовывать ячейки при каждой букве незачем: меняется только кнопка.
  const missing = PIECE_CODES.some((code) => !editor?.slots.has(code));
  const name = setName.value.trim();
  const dirty = editor.id === null || editor.changed.size > 0 || name !== editor.originalName;
  setPublish.disabled = missing || name === '' || !dirty;
});
setName.addEventListener('change', () => paintEditor());
setNewBtn.addEventListener('click', () =>
  openEditor({ id: null, title: 'Новый набор', originalName: '', slots: new Map(), changed: new Set() }, ''),
);
setCancel.addEventListener('click', closeEditor);

setPublish.addEventListener('click', async () => {
  if (!editor) return;
  const current = editor;
  setPublish.disabled = true;
  const svgOf = (code: PieceCode): string | undefined => {
    const slot = current.slots.get(code);
    return slot && 'svg' in slot ? slot.svg : undefined;
  };
  const response = current.id
    ? await api('piece-sets/update', 'POST', {
        id: current.id,
        name: setName.value,
        // Отправляются только заменённые фигуры.
        pieces: Object.fromEntries([...current.changed].map((code) => [code, svgOf(code)])),
      })
    : await api('piece-sets', 'POST', {
        name: setName.value,
        pieces: Object.fromEntries(PIECE_CODES.map((code) => [code, svgOf(code)])),
      });
  if (loggedOut(response)) return;
  if (response.ok) {
    closeEditor();
    await loadSets();
    return;
  }
  const error = (await response.json().catch(() => ({}))) as {
    error?: string;
    piece?: string;
    problem?: SvgProblem;
    missing?: string[];
  };
  const text =
    error.error === 'bad-svg' && error.piece && error.problem
      ? `Файл ${error.piece} не принят: ${SVG_PROBLEM_TEXT[error.problem]}.`
      : error.error === 'incomplete'
        ? `Не хватает фигур: ${(error.missing ?? []).join(', ')}.`
        : error.error === 'bad-name'
          ? 'Название: от 1 до 40 знаков.'
          : error.error === 'too-many'
            ? 'Наборов уже слишком много. Удалите ненужный.'
            : error.error === 'too-big'
              ? 'Набор слишком большой.'
              : error.error === 'not-found'
                ? 'Этот набор уже удалён.'
                : 'Не удалось сохранить набор.';
  paintEditor(text);
});

// ---- Запуск ----

const loggedIn = (await api('me', 'GET')).ok;
show(loggedIn);
if (loggedIn) {
  void loadGames();
  void loadSets();
}
