import { DurableObject } from 'cloudflare:workers';
import { Chess } from 'chess.js';
import {
  CLOSE_DELETED,
  CLOSE_NOT_FOUND,
  MOVE_MODE_HOURS,
  START_FEN,
  type ClientMessage,
  type ClockState,
  type FinishReason,
  type GameResult,
  type GameStatus,
  type MoveMessage,
  type PlayerRole,
  type Presence,
  type RejectReason,
  type Role,
  type ServerMessage,
  type Snapshot,
  type TimeControl,
} from '../shared/protocol';
import { randomKey, safeEqual } from './util';

const ROLES: readonly Role[] = ['white', 'black', 'spectator'];
const SQUARE = /^[a-h][1-8]$/;
const MAX_MESSAGE_LENGTH = 256;

type GameRow = {
  fen: string;
  ply: number;
  status: GameStatus;
  result: GameResult | null;
  reason: FinishReason | null;
  last_from: string | null;
  last_to: string | null;
  key_white: string;
  key_black: string;
  key_spectator: string;
  /** Id партии в ссылках и в общем списке. У партий, созданных до появления списка, его нет. */
  public_id?: string | null;
};

/** Предложение ничьей. */
type DrawRow = {
  offered_by: PlayerRole | null;
  /** С какого полухода белые (чёрные) снова могут предлагать ничью. */
  blocked_white: number;
  blocked_black: number;
};

/**
 * Часы. Хранится не тикающий счётчик, а остаток и момент начала текущего хода:
 * так время переживает выгрузку объекта.
 */
type ClockRow = {
  mode: 'game' | 'move';
  /** Время на партию либо, в режиме «на ход», на каждый ход. */
  initial_ms: number;
  increment_ms: number;
  white_ms: number;
  black_ms: number;
  /** Когда начался текущий ход. `null`, пока часы стоят. */
  turn_started_at: number | null;
};

type Ending = { result: GameResult; reason: FinishReason };

/** Всё, что нужно знать о партии, чтобы обработать событие. */
type Loaded = { row: GameRow; draw: DrawRow; clock: ClockRow | null };

const other = (role: PlayerRole): PlayerRole => (role === 'white' ? 'black' : 'white');

/** Чья очередь хода в позиции. */
const turnOf = (fen: string): PlayerRole => (fen.split(' ')[1] === 'b' ? 'black' : 'white');

/** Позиция без счётчиков ходов: по ней считаются повторения. */
function positionKey(fen: string): string {
  return fen.split(' ').slice(0, 4).join(' ');
}

/** Остаток времени стороны. У того, чьи часы идут, вычитается время текущего хода. */
function remaining(clock: ClockRow, side: PlayerRole, turn: PlayerRole, now: number): number {
  const stored = side === 'white' ? clock.white_ms : clock.black_ms;
  if (clock.turn_started_at === null || side !== turn) return stored;
  return stored - (now - clock.turn_started_at);
}

/**
 * Может ли сторона в принципе поставить мат. Если нет, то при падении флажка
 * соперника партия заканчивается вничью, а не победой.
 * Упрощение: одинокий король и король с одной лёгкой фигурой мат поставить не могут.
 */
function canMate(fen: string, side: PlayerRole): boolean {
  const board = fen.split(' ')[0] ?? '';
  const mine = [...board].filter((ch) =>
    side === 'white' ? /[QRBNP]/.test(ch) : /[qrbnp]/.test(ch),
  );
  if (mine.length === 0) return false;
  if (mine.length === 1 && /[bn]/i.test(mine[0] ?? '')) return false;
  return true;
}

/**
 * Одна партия. Всё состояние лежит в SQLite объекта: между событиями объект
 * может быть выгружен, поэтому в полях класса ничего важного не хранится.
 */
export class Game extends DurableObject<Env> {
  /** Только ускорение: после выгрузки объекта проверка просто повторится. */
  private schemaChecked = false;

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  // ---- Чтение и запись состояния ----

  /** Проверка без записи: у несуществующей партии таблиц нет. */
  private readGame(): GameRow | null {
    const hasTable = this.sql
      .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'game'")
      .toArray().length;
    if (!hasTable) return null;
    const row = this.sql.exec<GameRow>('SELECT * FROM game WHERE id = 1').toArray()[0] ?? null;
    if (row && !this.schemaChecked) {
      // Таблицы, появившиеся позже самой партии, создаются при первом обращении к ней.
      this.createExtraTables();
      this.schemaChecked = true;
    }
    return row;
  }

  private load(): Loaded | null {
    const row = this.readGame();
    if (!row) return null;
    const draw = this.sql.exec<DrawRow>('SELECT * FROM draw WHERE id = 1').toArray()[0];
    const clock = this.sql.exec<ClockRow>('SELECT * FROM clock WHERE id = 1').toArray()[0];
    return {
      row,
      draw: draw ?? { offered_by: null, blocked_white: 0, blocked_black: 0 },
      // Строки нет у партий без контроля времени.
      clock: clock ?? null,
    };
  }

  private createExtraTables(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS draw (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      offered_by TEXT,
      blocked_white INTEGER NOT NULL DEFAULT 0,
      blocked_black INTEGER NOT NULL DEFAULT 0
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS clock (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mode TEXT NOT NULL,
      initial_ms INTEGER NOT NULL,
      increment_ms INTEGER NOT NULL,
      white_ms INTEGER NOT NULL,
      black_ms INTEGER NOT NULL,
      turn_started_at INTEGER
    )`);
  }

  private writeDraw(draw: DrawRow): void {
    this.sql.exec(
      `INSERT INTO draw (id, offered_by, blocked_white, blocked_black) VALUES (1, ?1, ?2, ?3)
       ON CONFLICT (id) DO UPDATE SET offered_by = ?1, blocked_white = ?2, blocked_black = ?3`,
      draw.offered_by,
      draw.blocked_white,
      draw.blocked_black,
    );
  }

  private writeClock(clock: ClockRow): void {
    this.sql.exec(
      `INSERT INTO clock (id, mode, initial_ms, increment_ms, white_ms, black_ms, turn_started_at)
       VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (id) DO UPDATE SET white_ms = ?4, black_ms = ?5, turn_started_at = ?6`,
      clock.mode,
      clock.initial_ms,
      clock.increment_ms,
      clock.white_ms,
      clock.black_ms,
      clock.turn_started_at,
    );
  }

  private snapshot({ row, draw, clock }: Loaded, now: number): Snapshot {
    const active = row.status === 'active';
    const turn = turnOf(row.fen);
    let clockState: ClockState | null = null;
    if (clock) {
      clockState = {
        mode: clock.mode,
        white: Math.max(0, remaining(clock, 'white', turn, now)),
        black: Math.max(0, remaining(clock, 'black', turn, now)),
        running: active && clock.turn_started_at !== null ? turn : null,
      };
    }
    return {
      fen: row.fen,
      ply: row.ply,
      status: row.status,
      result: row.result,
      reason: row.reason,
      lastMove: row.last_from && row.last_to ? { from: row.last_from, to: row.last_to } : null,
      drawOffer: active ? draw.offered_by : null,
      clock: clockState,
    };
  }

  // ---- Вызовы из Worker ----

  /** Создание партии. Повторный вызов ничего не меняет. */
  async create(id: string, timeControl: TimeControl): Promise<Record<Role, string> | null> {
    if (this.readGame()) return null;
    const keys = { white: randomKey(), black: randomKey(), spectator: randomKey() };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`CREATE TABLE game (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        fen TEXT NOT NULL,
        ply INTEGER NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        reason TEXT,
        last_from TEXT,
        last_to TEXT,
        key_white TEXT NOT NULL,
        key_black TEXT NOT NULL,
        key_spectator TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        public_id TEXT
      )`);
      this.sql.exec(`CREATE TABLE moves (
        ply INTEGER PRIMARY KEY,
        san TEXT NOT NULL,
        from_sq TEXT NOT NULL,
        to_sq TEXT NOT NULL,
        promotion TEXT,
        pos_key TEXT NOT NULL,
        at INTEGER NOT NULL
      )`);
      this.sql.exec('CREATE INDEX moves_pos_key ON moves (pos_key)');
      this.createExtraTables();
      this.sql.exec(
        `INSERT INTO game (id, fen, ply, status, key_white, key_black, key_spectator, created_at, public_id)
         VALUES (1, ?, 0, 'active', ?, ?, ?, ?, ?)`,
        START_FEN,
        keys.white,
        keys.black,
        keys.spectator,
        Date.now(),
        id,
      );
      if (timeControl.type !== 'none') {
        const initial =
          timeControl.type === 'game'
            ? timeControl.minutes * 60_000
            : MOVE_MODE_HOURS * 60 * 60_000;
        this.writeClock({
          mode: timeControl.type,
          initial_ms: initial,
          increment_ms: timeControl.type === 'game' ? timeControl.increment * 1000 : 0,
          white_ms: initial,
          black_ms: initial,
          // Отсчёт начнётся после первого хода белых.
          turn_started_at: null,
        });
      }
    });
    this.schemaChecked = true;
    return keys;
  }

  async exists(): Promise<boolean> {
    return this.readGame() !== null;
  }

  /** Ключи ролей для администратора. Права проверяет Worker до вызова. */
  async keys(): Promise<Record<Role, string> | null> {
    const row = this.readGame();
    if (!row) return null;
    return { white: row.key_white, black: row.key_black, spectator: row.key_spectator };
  }

  /** Удаление партии: закрыть соединения, снять будильник, стереть хранилище. */
  async destroy(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(CLOSE_DELETED, 'deleted');
      } catch {
        // уже закрыто
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schemaChecked = false;
  }

  /** Обновить строку партии в общем списке (D1). Сбой списка не должен ломать партию. */
  private async syncList(row: GameRow): Promise<void> {
    if (!row.public_id) return;
    try {
      const times = this.sql
        .exec<{ first: number | null; last: number | null }>(
          'SELECT MIN(at) AS first, MAX(at) AS last FROM moves',
        )
        .one();
      await this.env.DB.prepare(
        `UPDATE games SET first_move_at = ?, last_move_at = ?, status = ?, ply = ?, result = ?
         WHERE id = ?`,
      )
        .bind(times.first, times.last, row.status, row.ply, row.result, row.public_id)
        .run();
    } catch (error) {
      console.error('Не удалось обновить список партий', error);
    }
  }

  // ---- Часы ----

  /** Упал ли флажок у того, чья сейчас очередь. */
  private flagFallen({ row, clock }: Loaded, now: number): boolean {
    if (row.status !== 'active' || !clock || clock.turn_started_at === null) return false;
    const turn = turnOf(row.fen);
    return remaining(clock, turn, turn, now) <= 0;
  }

  /** Время вышло: поражение, а если сопернику нечем поставить мат — ничья. */
  private async finishOnTime(game: Loaded, now: number): Promise<Loaded> {
    const loser = turnOf(game.row.fen);
    const winner = other(loser);
    const result: GameResult = !canMate(game.row.fen, winner)
      ? '1/2-1/2'
      : winner === 'white'
        ? '1-0'
        : '0-1';
    return this.finish(game, { result, reason: 'time' }, now);
  }

  /**
   * Будильник у объекта один. Сейчас срок тоже один — падение флажка; когда
   * появятся другие (уведомления), здесь выбирается ближайший из них.
   */
  private async scheduleAlarm({ row, clock }: Loaded): Promise<void> {
    if (row.status !== 'active' || !clock || clock.turn_started_at === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const turn = turnOf(row.fen);
    const left = turn === 'white' ? clock.white_ms : clock.black_ms;
    await this.ctx.storage.setAlarm(clock.turn_started_at + left);
  }

  /** Вызывает Cloudflare в назначенное время, даже если объект выгружен и страницы закрыты. */
  override async alarm(): Promise<void> {
    const game = this.load();
    if (!game || game.row.status !== 'active') return;
    const now = Date.now();
    if (this.flagFallen(game, now)) {
      await this.finishOnTime(game, now);
      return;
    }
    // Будильник сработал раньше срока или повторно: заводим заново.
    await this.scheduleAlarm(game);
  }

  // ---- Соединения ----

  private roleForKey(row: GameRow, key: string): Role | null {
    // Сравниваем со всеми тремя ключами, чтобы время ответа не зависело от роли.
    let found: Role | null = null;
    if (safeEqual(key, row.key_white)) found = 'white';
    if (safeEqual(key, row.key_black)) found = 'black';
    if (safeEqual(key, row.key_spectator)) found = 'spectator';
    return found;
  }

  /** Сюда приходит установка WebSocket. */
  override async fetch(request: Request): Promise<Response> {
    let game = this.load();
    const key = new URL(request.url).searchParams.get('key') ?? '';
    const role = game ? this.roleForKey(game.row, key) : null;

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response(game && role ? 'Expected WebSocket' : 'Not found', {
        status: game && role ? 426 : 404,
      });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (!game || !role) {
      // Браузер не показывает странице HTTP-код неудачного WebSocket, поэтому
      // соединение принимается и сразу закрывается с понятным кодом.
      // В хранилище при этом ничего не пишется.
      server.accept();
      server.close(CLOSE_NOT_FOUND, 'not found');
      return new Response(null, { status: 101, webSocket: client });
    }

    const now = Date.now();
    // Флажок мог упасть, а будильник ещё не сработать.
    if (this.flagFallen(game, now)) game = await this.finishOnTime(game, now);

    this.ctx.acceptWebSocket(server, [role]);
    // Ответ на «ping» без пробуждения объекта.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.send(server, { type: 'state', role, ...this.snapshot(game, now) });
    this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Соединение уже закрыто: получатель увидит состояние при переподключении.
    }
  }

  private broadcast(message: ServerMessage): void {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // см. send()
      }
    }
  }

  /**
   * Кто подключён. Считается по живым соединениям, нигде не хранится.
   * `leaving` — соединение, которое закрывается прямо сейчас.
   */
  private broadcastPresence(leaving?: WebSocket): void {
    const presence: Presence = { white: false, black: false, spectators: 0 };
    const open = this.ctx
      .getWebSockets()
      .filter((ws) => ws !== leaving && ws.readyState === WebSocket.READY_STATE_OPEN);
    for (const ws of open) {
      const role = this.roleOf(ws);
      if (role === 'spectator') presence.spectators += 1;
      else presence[role] = true;
    }
    const text = JSON.stringify({ type: 'presence', ...presence } satisfies ServerMessage);
    for (const ws of open) {
      try {
        ws.send(text);
      } catch {
        // см. send()
      }
    }
  }

  private roleOf(ws: WebSocket): Role {
    const tag = this.ctx.getTags(ws)[0];
    return ROLES.includes(tag as Role) ? (tag as Role) : 'spectator';
  }

  private parseMessage(raw: string | ArrayBuffer): ClientMessage | null {
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE_LENGTH) return null;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
    if (typeof data !== 'object' || data === null) return null;
    const m = data as Record<string, unknown>;
    switch (m.type) {
      case 'resign':
      case 'draw-offer':
      case 'draw-accept':
      case 'draw-decline':
        return { type: m.type };
      case 'move':
        break;
      default:
        return null;
    }
    if (typeof m.ply !== 'number' || !Number.isInteger(m.ply)) return null;
    if (typeof m.from !== 'string' || !SQUARE.test(m.from)) return null;
    if (typeof m.to !== 'string' || !SQUARE.test(m.to)) return null;
    if (m.promotion !== undefined && !['q', 'r', 'b', 'n'].includes(m.promotion as string)) {
      return null;
    }
    return m as unknown as MoveMessage;
  }

  // ---- Сообщения игроков ----

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let game = this.load();
    if (!game) {
      ws.close(CLOSE_NOT_FOUND, 'not found');
      return;
    }
    const now = Date.now();
    // Действие, пришедшее после падения флажка, не принимается, даже если
    // будильник ещё не сработал: сначала партия заканчивается по времени.
    if (this.flagFallen(game, now)) game = await this.finishOnTime(game, now);

    const { row, draw } = game;
    const current = game;
    const role = this.roleOf(ws);
    const reject = (reason: RejectReason): void => {
      this.send(ws, { type: 'rejected', reason });
      // Вслед за отказом — актуальное состояние, чтобы страница точно совпала с сервером.
      this.send(ws, { type: 'state', role, ...this.snapshot(current, now) });
    };

    const message = this.parseMessage(raw);
    if (!message) return reject('bad-message');
    if (role === 'spectator') return reject('spectator');
    if (row.status !== 'active') return reject('game-over');

    switch (message.type) {
      case 'move':
        return this.onMove(game, role, message, now, reject);
      case 'resign':
        // Сдаться можно в любой момент, в том числе в чужую очередь хода.
        await this.finish(game, { result: role === 'white' ? '0-1' : '1-0', reason: 'resign' }, now);
        return;
      case 'draw-offer':
        // Встречное предложение — это согласие.
        if (draw.offered_by === other(role)) {
          await this.finish(game, { result: '1/2-1/2', reason: 'agreement' }, now);
          return;
        }
        if (draw.offered_by === role) return reject('offer-pending');
        if (row.ply < (role === 'white' ? draw.blocked_white : draw.blocked_black)) {
          return reject('offer-too-soon');
        }
        return this.updateDraw(game, { ...draw, offered_by: role }, now);
      case 'draw-accept':
        if (draw.offered_by !== other(role)) return reject('no-offer');
        await this.finish(game, { result: '1/2-1/2', reason: 'agreement' }, now);
        return;
      case 'draw-decline':
        if (draw.offered_by !== other(role)) return reject('no-offer');
        // После отказа предложить снова можно, когда оба сделают по ходу.
        return this.updateDraw(game, this.declined(draw, row.ply + 2), now);
    }
  }

  /** Предложение отклонено; предложивший сможет повторить его с полухода `from`. */
  private declined(draw: DrawRow, from: number): DrawRow {
    if (!draw.offered_by) return draw;
    return {
      offered_by: null,
      blocked_white: draw.offered_by === 'white' ? from : draw.blocked_white,
      blocked_black: draw.offered_by === 'black' ? from : draw.blocked_black,
    };
  }

  private updateDraw(game: Loaded, draw: DrawRow, now: number): void {
    this.writeDraw(draw);
    this.broadcast({ type: 'update', ...this.snapshot({ ...game, draw }, now) });
  }

  /** Остановить часы, зафиксировав остатки на момент `now`. */
  private frozen(clock: ClockRow | null, fen: string, now: number): ClockRow | null {
    if (!clock) return null;
    const turn = turnOf(fen);
    return {
      ...clock,
      white_ms: Math.max(0, remaining(clock, 'white', turn, now)),
      black_ms: Math.max(0, remaining(clock, 'black', turn, now)),
      turn_started_at: null,
    };
  }

  /** Конец партии без хода: сдача, ничья по соглашению, время. */
  private async finish(game: Loaded, end: Ending, now: number): Promise<Loaded> {
    const next: Loaded = {
      row: { ...game.row, status: 'finished', result: end.result, reason: end.reason },
      draw: { ...game.draw, offered_by: null },
      clock: this.frozen(game.clock, game.row.fen, now),
    };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE game SET status = 'finished', result = ?, reason = ? WHERE id = 1",
        end.result,
        end.reason,
      );
      this.writeDraw(next.draw);
      if (next.clock) this.writeClock(next.clock);
    });
    await this.scheduleAlarm(next); // снимает будильник
    this.broadcast({ type: 'update', ...this.snapshot(next, now) });
    this.broadcast({ type: 'finished', result: end.result, reason: end.reason });
    await this.syncList(next.row);
    return next;
  }

  private async onMove(
    game: Loaded,
    role: PlayerRole,
    move: MoveMessage,
    now: number,
    reject: (reason: RejectReason) => void,
  ): Promise<void> {
    const { row, draw, clock } = game;
    const chess = new Chess(row.fen);
    const turn: PlayerRole = chess.turn() === 'w' ? 'white' : 'black';
    // Номер полухода проверяется раньше очереди: повторно отправленный ход
    // получает один и тот же ответ, кто бы сейчас ни ходил.
    if (move.ply !== row.ply + 1) return reject('wrong-ply');
    if (turn !== role) return reject('not-your-turn');

    let san: string;
    try {
      san = chess.move({ from: move.from, to: move.to, promotion: move.promotion }).san;
    } catch {
      return reject('illegal-move');
    }

    const fen = chess.fen();
    const ply = row.ply + 1;
    const posKey = positionKey(fen);

    // Ход в ответ на предложение ничьей означает отказ. Свой ход предложение не снимает.
    let nextDraw = draw;
    if (draw.offered_by === other(role)) nextDraw = this.declined(draw, ply + 1);

    // Часы: вычесть время, потраченное на ход, и запустить отсчёт соперника.
    let nextClock = clock;
    if (clock) {
      if (clock.turn_started_at === null) {
        // Первый ход белых не засчитывается: отсчёт начинается после него.
        nextClock = { ...clock, turn_started_at: now };
      } else {
        // Флажок проверен раньше, поэтому остаток здесь положительный.
        const left = remaining(clock, role, role, now);
        const mine = clock.mode === 'game' ? left + clock.increment_ms : clock.initial_ms;
        nextClock = {
          ...clock,
          white_ms: role === 'white' ? mine : clock.white_ms,
          black_ms: role === 'black' ? mine : clock.black_ms,
          turn_started_at: now,
        };
      }
    }

    // Сначала запись, потом рассылка.
    const nextRow = this.ctx.storage.transactionSync((): GameRow => {
      this.sql.exec(
        'INSERT INTO moves (ply, san, from_sq, to_sq, promotion, pos_key, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ply,
        san,
        move.from,
        move.to,
        move.promotion ?? null,
        posKey,
        now,
      );
      const end = this.detectEnd(chess, posKey);
      if (end) {
        nextDraw = { ...nextDraw, offered_by: null };
        if (nextClock) nextClock = { ...nextClock, turn_started_at: null };
      }
      this.sql.exec(
        `UPDATE game SET fen = ?, ply = ?, last_from = ?, last_to = ?, status = ?, result = ?, reason = ?
         WHERE id = 1`,
        fen,
        ply,
        move.from,
        move.to,
        end ? 'finished' : 'active',
        end?.result ?? null,
        end?.reason ?? null,
      );
      if (nextDraw !== draw) this.writeDraw(nextDraw);
      if (nextClock) this.writeClock(nextClock);
      return {
        ...row,
        fen,
        ply,
        last_from: move.from,
        last_to: move.to,
        status: end ? 'finished' : 'active',
        result: end?.result ?? null,
        reason: end?.reason ?? null,
      };
    });

    const next: Loaded = { row: nextRow, draw: nextDraw, clock: nextClock };
    await this.scheduleAlarm(next);
    this.broadcast({ type: 'move', san, ...this.snapshot(next, now) });
    if (nextRow.status === 'finished' && nextRow.result && nextRow.reason) {
      this.broadcast({ type: 'finished', result: nextRow.result, reason: nextRow.reason });
    }
    await this.syncList(nextRow);
  }

  /** Конец партии по правилам. Вызывается после записи хода в `moves`. */
  private detectEnd(chess: Chess, posKey: string): Ending | null {
    if (chess.isCheckmate()) {
      // Мат получил тот, чья сейчас очередь.
      return { result: chess.turn() === 'w' ? '0-1' : '1-0', reason: 'checkmate' };
    }
    if (chess.isStalemate()) return { result: '1/2-1/2', reason: 'stalemate' };
    if (chess.isInsufficientMaterial()) return { result: '1/2-1/2', reason: 'insufficient' };

    // Одной FEN для повторений мало, поэтому считаем по истории ходов.
    const seen = this.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM moves WHERE pos_key = ?', posKey)
      .one().n;
    const startCounts = positionKey(START_FEN) === posKey ? 1 : 0;
    if (seen + startCounts >= 3) return { result: '1/2-1/2', reason: 'repetition' };

    if (chess.isDrawByFiftyMoves()) return { result: '1/2-1/2', reason: 'fifty-move' };
    return null;
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // При обрыве связи часы продолжают идти: здесь с ними ничего не происходит.
    this.broadcastPresence(ws);
    try {
      // Коды 1005 и 1006 служебные, отправлять их самому нельзя.
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closed');
    } catch {
      // уже закрыто
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    // Страница переподключится и получит состояние заново.
    this.broadcastPresence(ws);
  }
}
