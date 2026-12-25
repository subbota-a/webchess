import {
  CLOSE_DELETED,
  CLOSE_NOT_FOUND,
  type ClientMessage,
  type ServerMessage,
} from '../../shared/protocol';

export type ConnectionStatus = 'connecting' | 'online' | 'offline' | 'gone';

/** Как часто проверять, что соединение живо. */
const PING_INTERVAL = 15_000;
/** Сколько ждать ответа на проверку. */
const PONG_TIMEOUT = 5_000;
const MAX_BACKOFF = 15_000;

/**
 * WebSocket с автоматическим переподключением.
 *
 * Соединение может умереть молча: телефон сменил сеть, ноутбук проснулся,
 * роутер забыл о соединении. Браузер при этом ничего не сообщает, поэтому
 * страница сама регулярно шлёт «ping» и переподключается, если ответа нет.
 * Сервер отвечает на «ping» автоматически, не пробуждая объект партии.
 */
export class Connection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private retryTimer: number | undefined;
  private pingTimer: number | undefined;
  private pongTimer: number | undefined;
  private stopped = false;

  constructor(
    private readonly url: string,
    private readonly onMessage: (message: ServerMessage) => void,
    private readonly onStatus: (status: ConnectionStatus) => void,
  ) {
    // Вернулись на вкладку или появилась сеть — не ждём таймера.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.wake();
    });
    window.addEventListener('online', () => this.wake());
    window.addEventListener('offline', () => this.check());
    this.connect();
  }

  get online(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  send(message: ClientMessage): boolean {
    if (!this.online) return false;
    this.ws?.send(JSON.stringify(message));
    return true;
  }

  /** Проверить соединение прямо сейчас: если ответа не будет, переподключиться. */
  check(): void {
    const ws = this.ws;
    if (this.stopped || !ws) return;
    if (ws.readyState !== WebSocket.OPEN) return; // ещё подключается
    if (this.pongTimer !== undefined) return; // проверка уже идёт
    try {
      ws.send('ping');
    } catch {
      this.drop(ws);
      return;
    }
    this.pongTimer = window.setTimeout(() => this.drop(ws), PONG_TIMEOUT);
  }

  private wake(): void {
    if (this.stopped) return;
    if (this.ws) {
      this.check();
      return;
    }
    window.clearTimeout(this.retryTimer);
    this.connect();
  }

  private clearTimers(): void {
    window.clearInterval(this.pingTimer);
    window.clearTimeout(this.pongTimer);
    this.pingTimer = undefined;
    this.pongTimer = undefined;
  }

  /** Считать соединение потерянным, не дожидаясь, пока это заметит браузер. */
  private drop(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.clearTimers();
    try {
      ws.close();
    } catch {
      // уже закрыто
    }
    this.onStatus('offline');
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    const delay = Math.min(MAX_BACKOFF, 500 * 2 ** this.attempt++);
    window.clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => this.connect(), delay);
  }

  private connect(): void {
    if (this.stopped || this.ws) return;
    this.onStatus('connecting');
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.onStatus('online');
      this.pingTimer = window.setInterval(() => this.check(), PING_INTERVAL);
    });

    ws.addEventListener('message', (e) => {
      if (this.ws !== ws) return;
      // Любое сообщение доказывает, что соединение живо.
      window.clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
      this.attempt = 0;
      if (e.data === 'pong' || typeof e.data !== 'string') return;
      try {
        this.onMessage(JSON.parse(e.data) as ServerMessage);
      } catch {
        // Непонятное сообщение пропускаем.
      }
    });

    ws.addEventListener('close', (e) => {
      if (this.ws !== ws) return; // уже отброшено через drop()
      this.ws = null;
      this.clearTimers();
      if (e.code === CLOSE_NOT_FOUND || e.code === CLOSE_DELETED) {
        this.stopped = true;
        this.onStatus('gone');
        return;
      }
      this.onStatus('offline');
      this.scheduleRetry();
    });
  }
}
