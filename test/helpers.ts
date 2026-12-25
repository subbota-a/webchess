import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import type { ClientMessage, CreatedGame, Presence, Role, ServerMessage, TimeControl } from '../src/shared/protocol';

const ORIGIN = 'http://chess.test';

export function request(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, init));
}

export function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** Вход администратора. Возвращает cookie для следующих запросов. */
export async function login(): Promise<string> {
  const response = await postJson('/api/admin/login', { password: env.ADMIN_PASSWORD });
  if (response.status !== 200) throw new Error(`login failed: ${response.status}`);
  return (response.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '';
}

export async function createGame(timeControl?: TimeControl): Promise<CreatedGame> {
  const response = await postJson('/api/admin/games', { timeControl }, { Cookie: await login() });
  if (response.status !== 201) throw new Error(`create failed: ${response.status}`);
  return response.json();
}

export function gameStub(id: string) {
  return env.GAME.get(env.GAME.idFromName(id));
}

/** Подключение к партии, как это делает страница. */
export class Client {
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: Array<(m: ServerMessage) => void> = [];
  closeCode: number | null = null;
  private closeWaiters: Array<(code: number) => void> = [];
  /**
   * Сообщения о присутствии приходят при каждом подключении и отключении.
   * Чтобы не мешать остальным проверкам, они складываются отдельно.
   */
  readonly presences: Presence[] = [];
  private presenceWaiters: Array<{ match: (p: Presence) => boolean; done: (p: Presence) => void }> = [];

  private constructor(readonly ws: WebSocket) {
    ws.addEventListener('message', (e) => {
      const message = JSON.parse(e.data as string) as ServerMessage;
      if (message.type === 'presence') {
        const { type: _type, ...presence } = message;
        this.presences.push(presence);
        this.presenceWaiters = this.presenceWaiters.filter((w) => {
          if (!w.match(presence)) return true;
          w.done(presence);
          return false;
        });
        return;
      }
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
    ws.addEventListener('close', (e) => {
      this.closeCode = e.code;
      for (const w of this.closeWaiters) w(e.code);
    });
    ws.accept();
  }

  static async open(id: string, key: string): Promise<Client> {
    const response = await request(`/api/games/${id}/ws?key=${key}`, {
      headers: { Upgrade: 'websocket' },
    });
    if (response.status !== 101 || !response.webSocket) {
      throw new Error(`upgrade failed: ${response.status}`);
    }
    return new Client(response.webSocket);
  }

  /** Дождаться присутствия, совпадающего с ожидаемым (последнее полученное тоже считается). */
  presence(expected: Presence): Promise<Presence> {
    const match = (p: Presence): boolean =>
      p.white === expected.white && p.black === expected.black && p.spectators === expected.spectators;
    const last = this.presences.at(-1);
    if (last && match(last)) return Promise.resolve(last);
    return new Promise((done) => this.presenceWaiters.push({ match, done }));
  }

  next(): Promise<ServerMessage> {
    const ready = this.queue.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  async nextOf<T extends ServerMessage['type']>(type: T) {
    const message = await this.next();
    if (message.type !== type) {
      throw new Error(`expected ${type}, got ${JSON.stringify(message)}`);
    }
    return message as Extract<ServerMessage, { type: T }>;
  }

  send(message: ClientMessage | Record<string, unknown> | string): void {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  move(ply: number, from: string, to: string, promotion?: 'q' | 'r' | 'b' | 'n'): void {
    this.send({ type: 'move', ply, from, to, promotion });
  }

  closed(): Promise<number> {
    if (this.closeCode !== null) return Promise.resolve(this.closeCode);
    return new Promise((resolve) => this.closeWaiters.push(resolve));
  }

  close(): void {
    this.ws.close(1000, 'bye');
  }
}

/** Партия с двумя подключёнными игроками; приветственные `state` уже прочитаны. */
export async function startGame(timeControl?: TimeControl) {
  const game = await createGame(timeControl);
  const white = await Client.open(game.id, game.keys.white);
  const black = await Client.open(game.id, game.keys.black);
  await white.nextOf('state');
  await black.nextOf('state');
  return { game, white, black };
}

/** Сыграть последовательность ходов «e2e4», «e7e8q» по очереди; оба читают каждый ход. */
export async function play(white: Client, black: Client, moves: string[], startPly = 0) {
  let last;
  for (const [i, text] of moves.entries()) {
    const ply = startPly + i + 1;
    const mover = ply % 2 === 1 ? white : black;
    mover.move(ply, text.slice(0, 2), text.slice(2, 4), text[4] as 'q' | undefined);
    last = await white.nextOf('move');
    await black.nextOf('move');
  }
  return last;
}

export type { Role };
