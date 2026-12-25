import { handleAdminPieces } from './pieces';
import {
  MAX_INCREMENT,
  MAX_MINUTES,
  type CreatedGame,
  type GameListItem,
  type TimeControl,
} from '../shared/protocol';
import { hmacHex, ID_PATTERN, json, randomKey, safeEqual } from './util';

const COOKIE = 'admin_session';
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const MAX_FAILS = 5;
const WINDOW_MS = 15 * 60 * 1000;

function isDev(env: Env): boolean {
  return env.ENVIRONMENT === 'development';
}

function sessionCookie(env: Env, value: string, maxAge: number): string {
  // В локальной сети соединение без HTTPS, поэтому Secure снимается только в режиме разработки.
  const secure = isDev(env) ? '' : ' Secure;';
  return `${COOKIE}=${value}; HttpOnly;${secure} SameSite=Strict; Path=/api/admin; Max-Age=${maxAge}`;
}

async function makeToken(env: Env, expires: number): Promise<string> {
  // Подпись зависит от пароля: смена пароля завершает все сеансы.
  return `${expires}.${await hmacHex(env.ADMIN_PASSWORD, `webchess-admin:${expires}`)}`;
}

export async function isAdmin(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_PASSWORD) return false;
  const cookies = request.headers.get('Cookie') ?? '';
  const match = cookies.split(';').find((c) => c.trim().startsWith(`${COOKIE}=`));
  if (!match) return false;
  const token = match.trim().slice(COOKIE.length + 1);
  const expires = Number(token.split('.')[0]);
  if (!Number.isInteger(expires) || expires < Date.now()) return false;
  return safeEqual(token, await makeToken(env, expires));
}

/** Изменяющие запросы принимаются только как JSON со своей же страницы. */
function sameOriginJson(request: Request): boolean {
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) return false;
  return (request.headers.get('Content-Type') ?? '').startsWith('application/json');
}

async function login(request: Request, env: Env): Promise<Response> {
  if (!env.ADMIN_PASSWORD) return json({ error: 'not-configured' }, 503);

  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  const now = Date.now();
  const row = await env.DB.prepare('SELECT fails, window_start FROM login_attempts WHERE ip = ?')
    .bind(ip)
    .first<{ fails: number; window_start: number }>();
  const inWindow = row !== null && now - row.window_start < WINDOW_MS;
  if (inWindow && row.fails >= MAX_FAILS) {
    const retryAfter = Math.ceil((row.window_start + WINDOW_MS - now) / 1000);
    return json({ error: 'too-many-attempts', retryAfter }, 429, {
      'Retry-After': String(retryAfter),
    });
  }

  let password = '';
  try {
    const body = (await request.json()) as { password?: unknown };
    if (typeof body.password === 'string') password = body.password;
  } catch {
    return json({ error: 'bad-request' }, 400);
  }

  if (!safeEqual(password, env.ADMIN_PASSWORD)) {
    await env.DB.prepare(
      `INSERT INTO login_attempts (ip, fails, window_start) VALUES (?1, 1, ?2)
       ON CONFLICT (ip) DO UPDATE SET
         fails = CASE WHEN ?2 - window_start < ?3 THEN fails + 1 ELSE 1 END,
         window_start = CASE WHEN ?2 - window_start < ?3 THEN window_start ELSE ?2 END`,
    )
      .bind(ip, now, WINDOW_MS)
      .run();
    return json({ error: 'wrong-password' }, 401);
  }

  if (row) await env.DB.prepare('DELETE FROM login_attempts WHERE ip = ?').bind(ip).run();
  const token = await makeToken(env, now + SESSION_SECONDS * 1000);
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(env, token, SESSION_SECONDS) });
}

/** Контроль времени из запроса. Клиенту не доверяем: значения проверяются здесь. */
function parseTimeControl(value: unknown): TimeControl | null {
  if (value === undefined || value === null) return { type: 'none' };
  if (typeof value !== 'object') return null;
  const tc = value as Record<string, unknown>;
  if (tc.type === 'none') return { type: 'none' };
  if (tc.type === 'move') return { type: 'move' };
  if (tc.type !== 'game') return null;
  const { minutes, increment } = tc;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes)) return null;
  if (typeof increment !== 'number' || !Number.isInteger(increment)) return null;
  if (minutes < 1 || minutes > MAX_MINUTES || increment < 0 || increment > MAX_INCREMENT) {
    return null;
  }
  return { type: 'game', minutes, increment };
}

async function createGame(request: Request, env: Env): Promise<Response> {
  let timeControl: TimeControl | null;
  try {
    timeControl = parseTimeControl(((await request.json()) as { timeControl?: unknown }).timeControl);
  } catch {
    return json({ error: 'bad-request' }, 400);
  }
  if (!timeControl) return json({ error: 'bad-time-control' }, 400);

  const id = randomKey();
  const keys = await env.GAME.get(env.GAME.idFromName(id)).create(id, timeControl);
  if (!keys) return json({ error: 'conflict' }, 409);
  await env.DB.prepare('INSERT INTO games (id, created_at) VALUES (?, ?)').bind(id, Date.now()).run();
  const created: CreatedGame = { id, keys };
  return json(created, 201);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const LIST_LIMIT = 500;
const DELETE_LIMIT = 100;

/** Список партий. Ключей в нём нет: они хранятся только в самих партиях. */
async function listGames(request: Request, env: Env): Promise<Response> {
  const idleDays = Number(new URL(request.url).searchParams.get('idleDays') ?? '0');
  const days = Number.isFinite(idleDays) && idleDays > 0 ? idleDays : 0;
  // Последняя активность — последний ход, а если ходов не было, то создание.
  const before = days > 0 ? Date.now() - days * DAY_MS : Number.MAX_SAFE_INTEGER;
  const { results } = await env.DB.prepare(
    `SELECT id, created_at AS createdAt, first_move_at AS firstMoveAt, last_move_at AS lastMoveAt,
            status, ply, result
     FROM games WHERE COALESCE(last_move_at, created_at) < ?
     ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(before, LIST_LIMIT)
    .all<GameListItem>();
  return json({ games: results });
}

async function gameLinks(env: Env, id: string): Promise<Response> {
  if (!ID_PATTERN.test(id)) return json({ error: 'not-found' }, 404);
  const keys = await env.GAME.get(env.GAME.idFromName(id)).keys();
  if (!keys) return json({ error: 'not-found' }, 404);
  const found: CreatedGame = { id, keys };
  return json(found);
}

async function deleteGames(request: Request, env: Env): Promise<Response> {
  let ids: unknown;
  try {
    ids = ((await request.json()) as { ids?: unknown }).ids;
  } catch {
    return json({ error: 'bad-request' }, 400);
  }
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > DELETE_LIMIT ||
    !ids.every((id): id is string => typeof id === 'string' && ID_PATTERN.test(id))
  ) {
    return json({ error: 'bad-request' }, 400);
  }

  const deleted: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      // Порядок важен: сначала сама партия, потом строка в списке. Если первый
      // шаг не удался, партия останется в списке и удаление можно повторить.
      await env.GAME.get(env.GAME.idFromName(id)).destroy();
      await env.DB.prepare('DELETE FROM games WHERE id = ?').bind(id).run();
      deleted.push(id);
    } catch (error) {
      console.error('Не удалось удалить партию', id, error);
      failed.push(id);
    }
  }
  return json({ deleted, failed });
}

/** Все запросы `/api/admin/*`. Права проверяются в каждом запросе, кроме самого входа. */
export async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method;
  if (method !== 'GET' && !sameOriginJson(request)) return json({ error: 'forbidden' }, 403);

  if (path === '/api/admin/login' && method === 'POST') return login(request, env);

  if (!(await isAdmin(request, env))) return json({ error: 'unauthorized' }, 401);

  if (path === '/api/admin/me' && method === 'GET') return json({ ok: true });
  if (path === '/api/admin/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(env, '', 0) });
  }
  if (path === '/api/admin/games' && method === 'POST') return createGame(request, env);
  if (path === '/api/admin/games' && method === 'GET') return listGames(request, env);
  if (path === '/api/admin/games/delete' && method === 'POST') return deleteGames(request, env);
  const pieces = await handleAdminPieces(request, env, path);
  if (pieces) return pieces;
  const links = /^\/api\/admin\/games\/([^/]+)\/links$/.exec(path);
  if (links && method === 'GET') return gameLinks(env, links[1] ?? '');

  return json({ error: 'not-found' }, 404);
}
