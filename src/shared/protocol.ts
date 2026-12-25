// Общие типы для страницы и сервера.

export type Role = 'white' | 'black' | 'spectator';
export type PlayerRole = 'white' | 'black';
export type GameStatus = 'active' | 'finished';
export type GameResult = '1-0' | '0-1' | '1/2-1/2';
export type FinishReason =
  | 'checkmate'
  | 'stalemate'
  | 'repetition'
  | 'fifty-move'
  | 'insufficient'
  | 'resign'
  | 'agreement'
  | 'time';
export type Promotion = 'q' | 'r' | 'b' | 'n';

/** Состояние партии, которое видит любой подключённый. Ключей здесь нет. */
export interface Snapshot {
  fen: string;
  /** Сколько полуходов уже сделано. */
  ply: number;
  status: GameStatus;
  result: GameResult | null;
  reason: FinishReason | null;
  lastMove: { from: string; to: string } | null;
  /** Кто предложил ничью и ждёт ответа соперника. */
  drawOffer: PlayerRole | null;
  /** Часы. `null`, если партия без контроля времени. */
  clock: ClockState | null;
}

/**
 * Контроль времени, который выбирает администратор при создании партии:
 * без часов, минуты на партию с добавкой в секундах за ход,
 * либо ровно 24 часа на каждый ход.
 */
export type TimeControl =
  | { type: 'none' }
  | { type: 'game'; minutes: number; increment: number }
  | { type: 'move' };

export const MOVE_MODE_HOURS = 24;
export const MAX_MINUTES = 600;
export const MAX_INCREMENT = 300;

/**
 * Остаток времени на момент отправки сообщения. Между сообщениями страница
 * сама отсчитывает время у того, чьи часы идут; сервер каждую секунду ничего не шлёт.
 */
export interface ClockState {
  mode: 'game' | 'move';
  /** Остаток в миллисекундах. В режиме «на ход» — остаток на текущий ход. */
  white: number;
  black: number;
  /** Чьи часы идут. `null` до первого хода белых и после конца партии. */
  running: PlayerRole | null;
}

export type ServerMessage =
  | ({ type: 'state'; role: Role } & Snapshot)
  | ({ type: 'move'; san: string } & Snapshot)
  /** Изменение без хода: предложение ничьей, ответ на него, сдача. */
  | ({ type: 'update' } & Snapshot)
  | { type: 'rejected'; reason: RejectReason }
  /** Кто сейчас подключён. Приходит после `state` и при каждом подключении или отключении. */
  | ({ type: 'presence' } & Presence)
  | { type: 'finished'; result: GameResult; reason: FinishReason };

/** У игрока может быть открыто несколько вкладок: он «в сети», пока открыта хотя бы одна. */
export interface Presence {
  white: boolean;
  black: boolean;
  spectators: number;
}

export type RejectReason =
  | 'bad-message'
  | 'spectator'
  | 'game-over'
  | 'not-your-turn'
  | 'wrong-ply'
  | 'illegal-move'
  /** Отвечать не на что: соперник ничью не предлагал. */
  | 'no-offer'
  /** Своё предложение уже ждёт ответа. */
  | 'offer-pending'
  /** После отказа предложить ничью снова можно только после своего следующего хода. */
  | 'offer-too-soon';

export interface MoveMessage {
  type: 'move';
  /** Номер полухода, который клиент собирается сделать (сделано + 1). */
  ply: number;
  from: string;
  to: string;
  promotion?: Promotion;
}

export type ClientMessage =
  | MoveMessage
  | { type: 'resign' }
  | { type: 'draw-offer' }
  | { type: 'draw-accept' }
  | { type: 'draw-decline' };

/** Коды закрытия WebSocket, по которым страница понимает, что переподключаться бессмысленно. */
export const CLOSE_NOT_FOUND = 4404;
export const CLOSE_DELETED = 4410;

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export interface CreatedGame {
  id: string;
  keys: Record<Role, string>;
}

/** Строка списка партий в админке. Ключей в ней нет. */
export interface GameListItem {
  id: string;
  createdAt: number;
  /** Время первого хода: от него считается продолжительность партии. */
  firstMoveAt: number | null;
  lastMoveAt: number | null;
  status: GameStatus;
  ply: number;
  result: GameResult | null;
}
