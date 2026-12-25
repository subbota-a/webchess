import { handleAdmin } from './admin';
import { handlePublicPieces } from './pieces';
import { ID_PATTERN, json } from './util';

export { Game } from './game';

const NOT_FOUND_PAGE = `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Партия не найдена</title>
<body style="font-family: system-ui, sans-serif; text-align: center; padding: 3rem 1rem">
<h1>Партия не найдена</h1><p>Ссылка неверна, или партия была удалена.</p></body></html>`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith('/api/admin/')) return handleAdmin(request, env, path);

    const pieces = await handlePublicPieces(request, env, path);
    if (pieces) return pieces;

    // Установка WebSocket: Worker только находит нужную партию и передаёт ей запрос.
    const ws = /^\/api\/games\/([^/]+)\/ws$/.exec(path);
    if (ws && request.method === 'GET') {
      const id = ws[1] ?? '';
      if (!ID_PATTERN.test(id)) return new Response('Not found', { status: 404 });
      return env.GAME.get(env.GAME.idFromName(id)).fetch(request);
    }

    // Страница партии. Ключ роли лежит после «#» и на сервер здесь не приходит.
    const page = /^\/g\/([^/]+)\/?$/.exec(path);
    if (page && request.method === 'GET') {
      const id = page[1] ?? '';
      const exists = ID_PATTERN.test(id) && (await env.GAME.get(env.GAME.idFromName(id)).exists());
      if (!exists) {
        return new Response(NOT_FOUND_PAGE, {
          status: 404,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      return env.ASSETS.fetch(new Request(new URL('/game', url), { headers: request.headers }));
    }

    if (path.startsWith('/api/')) return json({ error: 'not-found' }, 404);
    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
