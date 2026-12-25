import { Chess, type Square } from 'chess.js';
import type {
  FinishReason,
  MoveMessage,
  Presence,
  Promotion,
  Role,
  ServerMessage,
  Snapshot,
} from '../../shared/protocol';
import { DEFAULT_PIECE_SET, type PieceSetInfo } from '../../shared/pieces';
import {
  BOARD_THEMES,
  applyBoardTheme,
  boardTheme,
  loadPieceSets,
  pieceSet,
  pieceUrl,
  setBoardTheme,
  setPieceSet,
  syncPieceVersion,
} from './appearance';
import { Board, parseFen } from './board';
import { Connection, type ConnectionStatus } from './connection';
import { playMoveSound, setSoundEnabled, soundEnabled, unlockSound } from './sound';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Нет элемента #${id}`);
  return node as T;
}

const statusEl = el('status');
const roleEl = el('role');
const connEl = el('conn');
const noticeEl = el('notice');
const wrapEl = el('board-wrap');
const promotionEl = el('promotion');
const modePlayBtn = el<HTMLButtonElement>('mode-play');
const modeAnalysisBtn = el<HTMLButtonElement>('mode-analysis');
const modeEl = el('mode');
const analysisTools = el('analysis-tools');
const undoBtn = el<HTMLButtonElement>('undo');
const resetBtn = el<HTMLButtonElement>('reset');
const soundBtn = el<HTMLButtonElement>('sound');
const clocksEl = el('clocks');
const clockEls = {
  white: { box: el('clock-white'), time: el('clock-white-time'), presence: el('presence-white') },
  black: { box: el('clock-black'), time: el('clock-black-time'), presence: el('presence-black') },
};
const actionsEl = el('actions');
const drawBtn = el<HTMLButtonElement>('draw');
const resignBtn = el<HTMLButtonElement>('resign');
const offerEl = el('offer');
const offerText = el('offer-text');
const offerAcceptBtn = el<HTMLButtonElement>('offer-accept');
const offerDeclineBtn = el<HTMLButtonElement>('offer-decline');
const resignConfirm = el('resign-confirm');
const resignYesBtn = el<HTMLButtonElement>('resign-yes');
const resignNoBtn = el<HTMLButtonElement>('resign-no');


const gameId = /^\/g\/([0-9a-f]{32})\/?$/.exec(location.pathname)?.[1];

// ---- Состояние страницы ----

let role: Role | null = null;
/** Последнее состояние, присланное сервером. Источник истины. */
let server: Snapshot | null = null;
/** Ход отправлен, ответа ещё нет. */
let pending: { message: MoveMessage; fen: string } | null = null;
let mode: 'play' | 'analysis' = 'play';
/** Позиция для обдумывания. Живёт только в этой вкладке. */
let analysis: Chess | null = null;
/** Соперник сходил, пока игрок обдумывал. */
let movedWhileAnalysing = false;
let connection: Connection | null = null;
let connStatus: ConnectionStatus = 'connecting';
/** Короткое пояснение к отказу сервера, например «ничью пока предложить нельзя». */
let flash = '';
let flashTimer: number | undefined;
/** Игрок нажал «Сдаться» и ещё не подтвердил. */
let confirmingResign = false;
/** Кто подключён к партии. `null`, пока неизвестно или нет связи. */
let presence: Presence | null = null;

/**
 * Момент по часам страницы, когда пришло последнее состояние с сервера.
 * От него страница сама отсчитывает время между сообщениями.
 */
let clockSyncedAt = 0;

function setServer(next: Snapshot): void {
  server = next;
  clockSyncedAt = performance.now();
}

function formatClock(ms: number, mode: 'game' | 'move'): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  // В режиме «сутки на ход» секунды важны только в последний час.
  if (mode === 'move' && hours > 0) return `${hours} ч ${pad(minutes)} мин`;
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${minutes}:${pad(seconds)}`;
}

/**
 * Плашки игроков: кто в сети и, если партия с часами, остаток времени.
 * Часы только показывают время: считает и решает сервер.
 */
function paintClocks(): void {
  clocksEl.hidden = !server;
  if (!server) return;
  const clock = server.clock;
  const elapsed = performance.now() - clockSyncedAt;
  for (const side of ['white', 'black'] as const) {
    const { box, time, presence: presenceEl } = clockEls[side];
    box.classList.toggle('mine', role === side);
    // Про себя игрок и так знает; при обрыве связи сведения о других устарели.
    const known = presence !== null && role !== side;
    presenceEl.hidden = !known;
    if (presence && known) {
      presenceEl.textContent = presence[side] ? 'в сети' : 'не в сети';
      presenceEl.classList.toggle('online', presence[side]);
    }
    const running = clock?.running === side;
    const left = clock ? clock[side] - (running ? elapsed : 0) : 0;
    time.textContent = clock ? formatClock(left, clock.mode) : '';
    box.classList.toggle('running', running);
    box.classList.toggle(
      'low',
      running && left < (clock?.mode === 'game' ? 30_000 : 3_600_000),
    );
  }
  // Свои часы справа, как под рукой у игрока; зритель видит белых слева.
  clocksEl.classList.toggle('black-first', role === 'white');
}

window.setInterval(() => {
  if (server?.clock?.running) paintClocks();
}, 250);

function showFlash(text: string): void {
  flash = text;
  window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    flash = '';
    render();
  }, 5000);
}

const myColor = (): 'w' | 'b' | null => (role === 'white' ? 'w' : role === 'black' ? 'b' : null);

/** Позиция, которая сейчас на доске. */
function shown(): Chess | null {
  if (mode === 'analysis' && analysis) return analysis;
  if (pending) return new Chess(pending.fen);
  return server ? new Chess(server.fen) : null;
}

function kingInCheck(chess: Chess): string | null {
  if (!chess.inCheck()) return null;
  for (const row of chess.board()) {
    for (const cell of row) {
      if (cell && cell.type === 'k' && cell.color === chess.turn()) return cell.square;
    }
  }
  return null;
}

// ---- Доска ----

const board = new Board(
  el('board'),
  {
    canPick(square) {
      const chess = shown();
      const piece = chess?.get(square as Square);
      if (!chess || !piece || piece.color !== chess.turn()) return false;
      if (mode === 'analysis') return true;
      return (
        server?.status === 'active' &&
        !pending &&
        connStatus === 'online' &&
        piece.color === myColor()
      );
    },
    targets(square) {
      const chess = shown();
      if (!chess) return [];
      return [...new Set(chess.moves({ square: square as Square, verbose: true }).map((m) => m.to))];
    },
    onMove(from, to) {
      void tryMove(from, to);
    },
  },
  pieceUrl,
);

function render(): void {
  // После конца партии обдумывать нечего: показываем итоговую позицию.
  if (server && server.status !== 'active' && mode === 'analysis') {
    mode = 'play';
    analysis = null;
    movedWhileAnalysing = false;
  }
  const chess = shown();
  if (!chess || !server) return;

  let lastMove = server.lastMove;
  if (mode === 'analysis' && analysis) {
    const last = analysis.history({ verbose: true }).at(-1);
    lastMove = last ? { from: last.from, to: last.to } : server.lastMove;
  } else if (pending) {
    lastMove = { from: pending.message.from, to: pending.message.to };
  }

  board.render({
    position: parseFen(chess.fen()),
    orientation: role === 'black' ? 'black' : 'white',
    lastMove,
    check: kingInCheck(chess),
  });

  wrapEl.classList.toggle('analysis', mode === 'analysis');
  modePlayBtn.classList.toggle('active', mode === 'play');
  modeAnalysisBtn.classList.toggle('active', mode === 'analysis');
  modeEl.hidden = role === 'spectator' || role === null || server.status !== 'active';
  analysisTools.hidden = mode !== 'analysis';
  undoBtn.disabled = !analysis || analysis.history().length === 0;
  resetBtn.disabled = !analysis || (analysis.history().length === 0 && !movedWhileAnalysing);

  statusEl.textContent = statusText(chess);
  const roleText =
    role === 'white'
      ? 'Вы играете белыми'
      : role === 'black'
        ? 'Вы играете чёрными'
        : role === 'spectator'
          ? 'Вы зритель'
          : '';
  const watching = presence?.spectators ?? 0;
  // Зритель не считает сам себя.
  const others = role === 'spectator' ? watching - 1 : watching;
  roleEl.textContent = others > 0 ? `${roleText} · зрителей${role === 'spectator' ? ' ещё' : ''}: ${others}` : roleText;
  noticeEl.textContent =
    mode === 'analysis'
      ? movedWhileAnalysing
        ? 'Обдумывание. Соперник сходил — нажмите «Вернуть к игре», чтобы увидеть ход.'
        : 'Обдумывание: ходы не отправляются сопернику.'
      : flash;
  noticeEl.classList.toggle('alert', mode === 'analysis' && movedWhileAnalysing);
  paintClocks();
  renderActions();
}

/** Сдача и ничья: кнопки игрока и сообщение о предложении. */
function renderActions(): void {
  if (!server) return;
  const me = role === 'white' || role === 'black' ? role : null;
  const active = server.status === 'active';
  const online = connStatus === 'online';
  const offer = active ? server.drawOffer : null;

  if (!active) confirmingResign = false;
  actionsEl.hidden = !me || !active || mode !== 'play';
  resignConfirm.hidden = actionsEl.hidden || !confirmingResign;
  resignBtn.disabled = !online || confirmingResign;
  resignYesBtn.disabled = !online;

  // Если ничью предложил соперник, отвечают кнопками в сообщении, а не этой.
  drawBtn.hidden = me !== null && offer !== null && offer !== me;
  drawBtn.disabled = !online || offer === me;
  drawBtn.textContent = offer === me ? 'Ничья предложена' : 'Предложить ничью';

  if (!offer) {
    offerEl.hidden = true;
    return;
  }
  offerEl.hidden = false;
  const mine = offer === me;
  const answerable = me !== null && !mine;
  offerText.textContent = mine
    ? 'Вы предложили ничью. Ждём ответа соперника.'
    : answerable
      ? 'Соперник предлагает ничью.'
      : offer === 'white'
        ? 'Белые предлагают ничью.'
        : 'Чёрные предлагают ничью.';
  offerAcceptBtn.hidden = !answerable;
  offerDeclineBtn.hidden = !answerable;
  offerAcceptBtn.disabled = !online;
  offerDeclineBtn.disabled = !online;
}

const REASONS: Record<FinishReason, string> = {
  checkmate: 'Мат',
  stalemate: 'Пат',
  repetition: 'Троекратное повторение позиции',
  'fifty-move': 'Правило 50 ходов',
  insufficient: 'Недостаточно фигур для мата',
  resign: 'Сдача',
  agreement: 'Ничья по соглашению',
  time: 'Время вышло',
};

function statusText(chess: Chess): string {
  if (!server) return '';
  if (server.status === 'finished') {
    const reason = server.reason ? REASONS[server.reason] : 'Партия окончена';
    const result =
      server.result === '1-0'
        ? 'Победили белые'
        : server.result === '0-1'
          ? 'Победили чёрные'
          : 'Ничья';
    return `${reason}. ${result}.`;
  }
  // В статусе всегда настоящая партия, даже во время обдумывания.
  const real = pending ? new Chess(pending.fen) : new Chess(server.fen);
  const turn = real.turn();
  const check = real.inCheck() ? ' Шах.' : '';
  if (role === 'spectator' || role === null) {
    return `${turn === 'w' ? 'Ход белых.' : 'Ход чёрных.'}${check}`;
  }
  void chess;
  return `${turn === myColor() ? 'Ваш ход.' : 'Ход соперника.'}${check}`;
}

// ---- Ходы ----

function askPromotion(color: 'w' | 'b'): Promise<Promotion | null> {
  return new Promise((resolve) => {
    promotionEl.replaceChildren();
    const finish = (value: Promotion | null): void => {
      promotionEl.hidden = true;
      promotionEl.replaceChildren();
      resolve(value);
    };
    for (const type of ['q', 'r', 'b', 'n'] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'promotion-choice';
      const img = document.createElement('img');
      img.src = pieceUrl(`${color}${type.toUpperCase()}`);
      img.alt = { q: 'Ферзь', r: 'Ладья', b: 'Слон', n: 'Конь' }[type];
      button.append(img);
      button.addEventListener('click', (e) => {
        e.stopPropagation();
        finish(type);
      });
      promotionEl.append(button);
    }
    promotionEl.onclick = () => finish(null);
    promotionEl.hidden = false;
  });
}

async function tryMove(from: string, to: string): Promise<void> {
  const chess = shown();
  if (!chess) return;
  const options = chess
    .moves({ square: from as Square, verbose: true })
    .filter((m) => m.to === to);
  if (options.length === 0) return render();

  let promotion: Promotion | undefined;
  if (options.some((m) => m.promotion)) {
    const choice = await askPromotion(chess.turn());
    if (!choice) return render();
    promotion = choice;
  }

  if (mode === 'analysis') {
    if (!analysis) return;
    analysis.move({ from, to, promotion });
    playMoveSound();
    return render();
  }

  // Пока выбирали фигуру для превращения, партия могла измениться.
  if (!server || pending || server.status !== 'active') return render();
  const local = new Chess(server.fen);
  try {
    local.move({ from, to, promotion });
  } catch {
    return render();
  }
  const message: MoveMessage = { type: 'move', ply: server.ply + 1, from, to, promotion };
  // Фигура встаёт на место сразу, не дожидаясь ответа сервера.
  pending = { message, fen: local.fen() };
  connection?.send(message);
  watchPending(message);
  playMoveSound();
  render();
}

/** Сколько ждать подтверждения хода, прежде чем проверить соединение. */
const CONFIRM_TIMEOUT = 4_000;

/**
 * Ход ушёл, а подтверждения нет: скорее всего, соединение умерло молча.
 * Проверяем его; после переподключения сервер пришлёт состояние, и ход
 * либо окажется уже учтённым, либо будет отправлен ещё раз.
 */
function watchPending(message: MoveMessage): void {
  window.setTimeout(() => {
    if (pending?.message !== message) return;
    connection?.check();
    paintConnection();
  }, CONFIRM_TIMEOUT);
}

function onServerMessage(message: ServerMessage): void {
  switch (message.type) {
    case 'state': {
      role = message.role;
      setServer(message);
      if (pending) {
        if (message.ply >= pending.message.ply || message.status !== 'active') {
          pending = null; // ход уже учтён или партия закончилась
        } else {
          // После обрыва отправляем ещё раз. Дважды ход не применится:
          // сервер сверяет номер полухода.
          connection?.send(pending.message);
          watchPending(pending.message);
        }
      }
      break;
    }
    case 'move': {
      const mine = pending !== null && message.ply === pending.message.ply;
      if (!server || message.ply > server.ply) setServer(message);
      if (pending && message.ply >= pending.message.ply) pending = null;
      if (!mine) {
        playMoveSound();
        if (mode === 'analysis') movedWhileAnalysing = true;
      }
      break;
    }
    case 'update':
      // Предложение ничьей, ответ на него или сдача: позиция та же.
      if (!server || message.ply >= server.ply) setServer(message);
      if (message.status !== 'active') pending = null;
      break;
    case 'rejected':
      // Фигура вернётся на место: следом сервер присылает полное состояние.
      pending = null;
      if (message.reason === 'offer-too-soon') {
        showFlash('Ничью можно предложить снова после вашего следующего хода.');
      }
      break;
    case 'presence':
      presence = { white: message.white, black: message.black, spectators: message.spectators };
      break;
    case 'finished':
      break;
  }
  paintConnection();
  render();
}

function paintConnection(): void {
  const status = connStatus;
  let text = '';
  if (status === 'gone') {
    text = 'Партия не найдена: ссылка неверна или партия удалена.';
  } else if (status !== 'online') {
    text = pending
      ? 'Нет связи. Ваш ход будет отправлен, когда связь восстановится.'
      : 'Нет связи, переподключение…';
  }
  connEl.textContent = text;
  connEl.hidden = text === '';
  if (status === 'gone') statusEl.textContent = '';
}

function onConnectionStatus(status: ConnectionStatus): void {
  const wasOnline = connStatus === 'online';
  connStatus = status;
  // Без связи неизвестно, кто в сети: сервер пришлёт это заново после подключения.
  if (status !== 'online') presence = null;
  // Короткое «подключение» при обычной загрузке страницы не показываем как обрыв.
  if (status === 'connecting' && !wasOnline && !server) {
    connEl.hidden = true;
    return;
  }
  paintConnection();
  if (server) render();
}

// ---- Кнопки ----

function setMode(next: 'play' | 'analysis'): void {
  if (role === 'spectator' || !server) return;
  if (next === 'analysis' && server.status !== 'active') return;
  mode = next;
  // Проба не сохраняется: при каждом входе в обдумывание начинаем с настоящей позиции.
  analysis = next === 'analysis' ? new Chess(pending?.fen ?? server.fen) : null;
  movedWhileAnalysing = false;
  render();
}

modePlayBtn.addEventListener('click', () => setMode('play'));
modeAnalysisBtn.addEventListener('click', () => setMode('analysis'));
undoBtn.addEventListener('click', () => {
  analysis?.undo();
  render();
});
resetBtn.addEventListener('click', () => setMode('analysis'));

drawBtn.addEventListener('click', () => connection?.send({ type: 'draw-offer' }));
offerAcceptBtn.addEventListener('click', () => connection?.send({ type: 'draw-accept' }));
offerDeclineBtn.addEventListener('click', () => connection?.send({ type: 'draw-decline' }));
resignBtn.addEventListener('click', () => {
  confirmingResign = true;
  render();
});
resignNoBtn.addEventListener('click', () => {
  confirmingResign = false;
  render();
});
resignYesBtn.addEventListener('click', () => {
  confirmingResign = false;
  connection?.send({ type: 'resign' });
  render();
});

function paintSoundButton(): void {
  const on = soundEnabled();
  // Значок: динамик, когда звук включён, и перечёркнутый динамик, когда выключен.
  soundBtn.classList.toggle('off', !on);
  soundBtn.setAttribute('aria-pressed', String(on));
  const label = on ? 'Звук включён. Нажмите, чтобы выключить' : 'Звук выключен. Нажмите, чтобы включить';
  soundBtn.setAttribute('aria-label', label);
  soundBtn.title = label;
}
soundBtn.addEventListener('click', () => {
  setSoundEnabled(!soundEnabled());
  paintSoundButton();
  playMoveSound();
});
paintSoundButton();
document.addEventListener('pointerdown', unlockSound, { capture: true });
document.addEventListener('keydown', unlockSound, { capture: true });

// ---- Вид доски и фигур ----

const appearanceBtn = el<HTMLButtonElement>('appearance-btn');
const appearanceEl = el('appearance');
const pieceSetSelect = el<HTMLSelectElement>('piece-set');
const boardThemesEl = el('board-themes');

function paintPieceSets(sets: PieceSetInfo[]): void {
  const option = (value: string, text: string): HTMLOptionElement => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = text;
    return o;
  };
  pieceSetSelect.replaceChildren(
    option(DEFAULT_PIECE_SET, 'Обычные'),
    ...sets.map((set) => option(set.id, set.name)),
  );
  pieceSetSelect.value = pieceSet();
}

function paintBoardThemes(): void {
  const current = boardTheme();
  boardThemesEl.replaceChildren(
    ...BOARD_THEMES.map((theme) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'swatch';
      button.dataset.theme = theme.id;
      button.title = theme.name;
      button.setAttribute('aria-label', theme.name);
      button.setAttribute('aria-pressed', String(theme.id === current));
      button.addEventListener('click', () => {
        setBoardTheme(theme.id);
        paintBoardThemes();
      });
      return button;
    }),
  );
}

appearanceBtn.addEventListener('click', () => {
  appearanceEl.hidden = !appearanceEl.hidden;
  appearanceBtn.setAttribute('aria-expanded', String(!appearanceEl.hidden));
});
let pieceSets: PieceSetInfo[] = [];
pieceSetSelect.addEventListener('change', () => {
  const chosen = pieceSets.find((set) => set.id === pieceSetSelect.value);
  setPieceSet(pieceSetSelect.value, chosen?.version);
  board.setPieceUrl(pieceUrl);
});

applyBoardTheme();
paintBoardThemes();
paintPieceSets([]);
void loadPieceSets().then((sets) => {
  if (!sets) return; // список недоступен: оставляем выбранное как есть
  // Выбранный набор удалён администратором: берём набор по умолчанию.
  pieceSets = sets;
  if (pieceSet() !== DEFAULT_PIECE_SET) {
    const chosen = sets.find((set) => set.id === pieceSet());
    if (!chosen) {
      setPieceSet(DEFAULT_PIECE_SET);
      board.setPieceUrl(pieceUrl);
    } else if (syncPieceVersion(chosen.version)) {
      // Набор правили с прошлого раза: показываем новые фигуры.
      board.setPieceUrl(pieceUrl);
    }
  }
  paintPieceSets(sets);
});

// ---- Запуск ----

// Смена ключа после «#» в той же вкладке не перезагружает страницу сама,
// а роль определяется ключом, поэтому перезагружаем явно.
window.addEventListener('hashchange', () => location.reload());

const id = gameId;
const key = location.hash.slice(1);
if (!id || !key) {
  onConnectionStatus('gone');
} else {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${scheme}//${location.host}/api/games/${id}/ws?key=${encodeURIComponent(key)}`;
  connection = new Connection(url, onServerMessage, onConnectionStatus);
}
