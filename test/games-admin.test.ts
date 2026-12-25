import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { CLOSE_DELETED, CLOSE_NOT_FOUND, type CreatedGame, type GameListItem } from '../src/shared/protocol';
import { Client, createGame, login, play, postJson, request, startGame } from './helpers';

async function list(cookie: string, query = ''): Promise<GameListItem[]> {
  const response = await request(`/api/admin/games${query}`, { headers: { Cookie: cookie } });
  expect(response.status).toBe(200);
  return ((await response.json()) as { games: GameListItem[] }).games;
}

describe('список партий', () => {
  it('без входа список, ссылки и удаление недоступны', async () => {
    const game = await createGame();
    expect((await request('/api/admin/games')).status).toBe(401);
    expect((await request(`/api/admin/games/${game.id}/links`)).status).toBe(401);
    expect((await postJson('/api/admin/games/delete', { ids: [game.id] })).status).toBe(401);
    // Партия на месте.
    expect((await request(`/g/${game.id}`)).status).toBe(200);
  });

  it('партия появляется в списке и обновляется после ходов', async () => {
    const cookie = await login();
    const { game, white, black } = await startGame();

    let row = (await list(cookie)).find((g) => g.id === game.id);
    expect(row).toMatchObject({ status: 'active', ply: 0, firstMoveAt: null, lastMoveAt: null, result: null });
    expect(row?.createdAt).toBeGreaterThan(0);

    await play(white, black, ['e2e4', 'e7e5', 'g1f3']);
    row = (await list(cookie)).find((g) => g.id === game.id);
    expect(row).toMatchObject({ status: 'active', ply: 3 });
    // Продолжительность считается от первого хода до последнего.
    expect(row?.firstMoveAt).toBeGreaterThanOrEqual(row?.createdAt ?? Infinity);
    expect(row?.lastMoveAt).toBeGreaterThanOrEqual(row?.firstMoveAt ?? Infinity);
    const firstMoveAt = row?.firstMoveAt;
    await play(white, black, ['b8c6'], 3);
    row = (await list(cookie)).find((g) => g.id === game.id);
    expect(row?.ply).toBe(4);
    expect(row?.firstMoveAt).toBe(firstMoveAt);
  });

  it('оконченная партия отмечена в списке с результатом', async () => {
    const cookie = await login();
    const { game, white, black } = await startGame();
    await play(white, black, ['f2f3', 'e7e5', 'g2g4', 'd8h4']);
    const row = (await list(cookie)).find((g) => g.id === game.id);
    expect(row).toMatchObject({ status: 'finished', ply: 4, result: '0-1' });
  });

  it('секретных ключей в списке нет', async () => {
    const cookie = await login();
    const game = await createGame();
    const response = await request('/api/admin/games', { headers: { Cookie: cookie } });
    const text = await response.text();
    expect(text).toContain(game.id);
    for (const key of Object.values(game.keys)) expect(text).not.toContain(key);
  });

  it('фильтр «без ходов дольше N дней»', async () => {
    const cookie = await login();
    const fresh = await createGame();
    const stale = await createGame();
    const moved = await createGame();
    const day = 24 * 60 * 60 * 1000;
    // Одна партия создана 10 дней назад и без ходов, в другой последний ход был 10 дней назад.
    await env.DB.prepare('UPDATE games SET created_at = ? WHERE id = ?').bind(Date.now() - 10 * day, stale.id).run();
    await env.DB.prepare('UPDATE games SET created_at = ?, last_move_at = ?, ply = 2 WHERE id = ?')
      .bind(Date.now() - 30 * day, Date.now() - 10 * day, moved.id)
      .run();

    const week = (await list(cookie, '?idleDays=7')).map((g) => g.id);
    expect(week).toContain(stale.id);
    expect(week).toContain(moved.id);
    expect(week).not.toContain(fresh.id);

    const twoWeeks = (await list(cookie, '?idleDays=14')).map((g) => g.id);
    expect(twoWeeks).not.toContain(stale.id);
    expect(twoWeeks).not.toContain(moved.id);
  });
});

describe('ссылки партии', () => {
  it('администратор может получить ссылки повторно', async () => {
    const cookie = await login();
    const game = await createGame();
    const response = await request(`/api/admin/games/${game.id}/links`, { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await response.json()) as CreatedGame).toEqual(game);
  });

  it('для несуществующей партии — 404', async () => {
    const cookie = await login();
    const headers = { Cookie: cookie };
    expect((await request(`/api/admin/games/${'d'.repeat(32)}/links`, { headers })).status).toBe(404);
    expect((await request('/api/admin/games/nope/links', { headers })).status).toBe(404);
  });
});

describe('удаление партий', () => {
  it('после удаления ссылки возвращают 404, а в списке партии нет', async () => {
    const cookie = await login();
    const { game, white, black } = await startGame();
    await play(white, black, ['e2e4', 'e7e5']);

    const response = await postJson('/api/admin/games/delete', { ids: [game.id] }, { Cookie: cookie });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: [game.id], failed: [] });

    // Открытые страницы игроков отключены с понятным кодом.
    expect(await white.closed()).toBe(CLOSE_DELETED);
    expect(await black.closed()).toBe(CLOSE_DELETED);

    expect((await request(`/g/${game.id}`)).status).toBe(404);
    expect((await request(`/api/games/${game.id}/ws?key=${game.keys.white}`)).status).toBe(404);
    const again = await Client.open(game.id, game.keys.white);
    expect(await again.closed()).toBe(CLOSE_NOT_FOUND);
    expect((await request(`/api/admin/games/${game.id}/links`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await list(cookie)).map((g) => g.id)).not.toContain(game.id);
  });

  it('удаление нескольких выбранных не задевает остальные', async () => {
    const cookie = await login();
    const a = await createGame();
    const b = await createGame();
    const keep = await createGame();

    const response = await postJson('/api/admin/games/delete', { ids: [a.id, b.id] }, { Cookie: cookie });
    expect(((await response.json()) as { deleted: string[] }).deleted.sort()).toEqual([a.id, b.id].sort());

    const ids = (await list(cookie)).map((g) => g.id);
    expect(ids).not.toContain(a.id);
    expect(ids).not.toContain(b.id);
    expect(ids).toContain(keep.id);
    expect((await request(`/g/${keep.id}`)).status).toBe(200);
  });

  it('повторное удаление и строка без самой партии не вызывают ошибку', async () => {
    const cookie = await login();
    const game = await createGame();
    const body = { ids: [game.id] };
    expect((await postJson('/api/admin/games/delete', body, { Cookie: cookie })).status).toBe(200);
    const second = await postJson('/api/admin/games/delete', body, { Cookie: cookie });
    expect(await second.json()).toEqual({ deleted: [game.id], failed: [] });
  });

  it('неверный запрос на удаление отклоняется', async () => {
    const cookie = await login();
    for (const body of [{}, { ids: [] }, { ids: ['nope'] }, { ids: 'x' }, { ids: Array(101).fill('a'.repeat(32)) }]) {
      expect((await postJson('/api/admin/games/delete', body, { Cookie: cookie })).status).toBe(400);
    }
  });
});
