import {
  MAX_PIECE_SETS,
  MAX_SET_NAME,
  MAX_SVG_BYTES,
  PIECE_CODES,
  checkSvg,
  type PieceCode,
  type PieceSetInfo,
} from '../shared/pieces';
import { ID_PATTERN, json, randomKey } from './util';

/** Запрос на загрузку: 12 файлов по 100 КБ плюс запас на оформление JSON. */
const MAX_UPLOAD_BYTES = PIECE_CODES.length * MAX_SVG_BYTES * 1.2;

/**
 * Заголовки для картинки фигуры. Если открыть её адрес напрямую, а не через <img>,
 * браузер покажет рисунок, но ничего в нём не выполнит и ничего не загрузит.
 */
const SVG_HEADERS = {
  'Content-Type': 'image/svg+xml; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // Набор не меняется после загрузки, только удаляется целиком.
  'Cache-Control': 'public, max-age=86400',
};

async function listSets(env: Env): Promise<PieceSetInfo[]> {
  const rows = await env.DB.prepare(
    'SELECT id, name, created_at, updated_at FROM piece_sets ORDER BY created_at DESC',
  ).all<{ id: string; name: string; created_at: number; updated_at: number }>();
  return rows.results.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    version: r.updated_at || r.created_at,
  }));
}

/** Открытые запросы: список наборов и сами картинки. Нужны игрокам и зрителям. */
export async function handlePublicPieces(
  request: Request,
  env: Env,
  path: string,
): Promise<Response | null> {
  if (request.method !== 'GET') return null;
  if (path === '/api/piece-sets') return json({ sets: await listSets(env) });

  const image = /^\/pieces\/custom\/([^/]+)\/([^/]+)\.svg$/.exec(path);
  if (!image) return null;
  const [, id = '', piece = ''] = image;
  if (!ID_PATTERN.test(id) || !PIECE_CODES.includes(piece as PieceCode)) {
    return new Response('Not found', { status: 404 });
  }
  const row = await env.DB.prepare('SELECT svg FROM piece_images WHERE set_id = ? AND piece = ?')
    .bind(id, piece)
    .first<{ svg: string }>();
  if (!row) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return new Response(row.svg, { headers: SVG_HEADERS });
}

type Upload = { id?: unknown; name?: unknown; pieces?: unknown };

/** Тело запроса на загрузку или правку набора либо готовый ответ с ошибкой. */
async function readUpload(request: Request): Promise<Upload | Response> {
  if (Number(request.headers.get('Content-Length') ?? 0) > MAX_UPLOAD_BYTES) {
    return json({ error: 'too-big' }, 413);
  }
  try {
    const text = await request.text();
    if (text.length > MAX_UPLOAD_BYTES) return json({ error: 'too-big' }, 413);
    const body = JSON.parse(text) as unknown;
    if (typeof body !== 'object' || body === null) return json({ error: 'bad-request' }, 400);
    return body as Upload;
  } catch {
    return json({ error: 'bad-request' }, 400);
  }
}

function cleanName(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return name.length === 0 || name.length > MAX_SET_NAME ? null : name;
}

/** Проверенные картинки из запроса либо ответ с ошибкой. Набор может быть неполным. */
function readPieces(value: unknown): Partial<Record<PieceCode, string>> | Response {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return json({ error: 'bad-request' }, 400);
  }
  const files = value as Record<string, unknown>;
  const result: Partial<Record<PieceCode, string>> = {};
  for (const [key, svg] of Object.entries(files)) {
    if (!PIECE_CODES.includes(key as PieceCode)) return json({ error: 'bad-request' }, 400);
    if (typeof svg !== 'string' || svg === '') continue;
    const problem = checkSvg(svg);
    if (problem) return json({ error: 'bad-svg', piece: key, problem }, 400);
    result[key as PieceCode] = svg;
  }
  return result;
}

async function publishSet(request: Request, env: Env): Promise<Response> {
  const body = await readUpload(request);
  if (body instanceof Response) return body;
  const name = cleanName(body.name);
  if (!name) return json({ error: 'bad-name' }, 400);
  const files = readPieces(body.pieces);
  if (files instanceof Response) return files;
  // Неполный набор не публикуется.
  const missing = PIECE_CODES.filter((code) => !files[code]);
  if (missing.length > 0) return json({ error: 'incomplete', missing }, 400);

  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM piece_sets').first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_PIECE_SETS) return json({ error: 'too-many' }, 409);

  const id = randomKey();
  const createdAt = Date.now();
  // Одной пачкой: набор появляется целиком или не появляется вовсе.
  await env.DB.batch([
    env.DB.prepare('INSERT INTO piece_sets (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').bind(
      id,
      name,
      createdAt,
      createdAt,
    ),
    ...PIECE_CODES.map((code) =>
      env.DB.prepare('INSERT INTO piece_images (set_id, piece, svg) VALUES (?, ?, ?)').bind(
        id,
        code,
        files[code] ?? '',
      ),
    ),
  ]);
  return json({ id, name, createdAt, version: createdAt } satisfies PieceSetInfo, 201);
}

/** Правка набора: новое название и (или) замена отдельных фигур. Остальные не трогаются. */
async function updateSet(request: Request, env: Env): Promise<Response> {
  const body = await readUpload(request);
  if (body instanceof Response) return body;
  const id = body.id;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return json({ error: 'bad-request' }, 400);
  const name = body.name === undefined ? undefined : cleanName(body.name);
  if (name === null) return json({ error: 'bad-name' }, 400);
  const files = body.pieces === undefined ? {} : readPieces(body.pieces);
  if (files instanceof Response) return files;
  const changed = Object.entries(files) as Array<[PieceCode, string]>;
  if (name === undefined && changed.length === 0) return json({ error: 'bad-request' }, 400);

  const set = await env.DB.prepare('SELECT name, created_at, updated_at FROM piece_sets WHERE id = ?')
    .bind(id)
    .first<{ name: string; created_at: number; updated_at: number }>();
  if (!set) return json({ error: 'not-found' }, 404);

  // Версия всегда растёт, даже если две правки пришли в одну миллисекунду.
  const version = Math.max(Date.now(), (set.updated_at || set.created_at) + 1);
  await env.DB.batch([
    env.DB.prepare('UPDATE piece_sets SET name = ?, updated_at = ? WHERE id = ?').bind(
      name ?? set.name,
      version,
      id,
    ),
    ...changed.map(([code, svg]) =>
      env.DB.prepare('UPDATE piece_images SET svg = ? WHERE set_id = ? AND piece = ?').bind(svg, id, code),
    ),
  ]);
  return json({ id, name: name ?? set.name, createdAt: set.created_at, version } satisfies PieceSetInfo);
}

async function deleteSet(request: Request, env: Env): Promise<Response> {
  let id: unknown;
  try {
    id = ((await request.json()) as { id?: unknown }).id;
  } catch {
    return json({ error: 'bad-request' }, 400);
  }
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return json({ error: 'bad-request' }, 400);
  const [sets] = await env.DB.batch([
    env.DB.prepare('DELETE FROM piece_sets WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM piece_images WHERE set_id = ?').bind(id),
  ]);
  if (!sets?.meta.changes) return json({ error: 'not-found' }, 404);
  return json({ ok: true });
}

/** Запросы администратора. Права уже проверены. */
export async function handleAdminPieces(
  request: Request,
  env: Env,
  path: string,
): Promise<Response | null> {
  if (request.method !== 'POST') return null;
  if (path === '/api/admin/piece-sets') return publishSet(request, env);
  if (path === '/api/admin/piece-sets/update') return updateSet(request, env);
  if (path === '/api/admin/piece-sets/delete') return deleteSet(request, env);
  return null;
}
