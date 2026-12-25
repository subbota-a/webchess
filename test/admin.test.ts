import { describe, expect, it } from 'vitest';
import { createGame, login, postJson, request } from './helpers';

describe('вход администратора', () => {
  it('без входа запросы /api/admin/* отклоняются', async () => {
    expect((await request('/api/admin/me')).status).toBe(401);
    expect((await postJson('/api/admin/games', {})).status).toBe(401);
    expect((await postJson('/api/admin/logout', {})).status).toBe(401);
  });

  it('подделанная или просроченная cookie не принимается', async () => {
    const forged = `admin_session=${Date.now() + 60_000}.${'0'.repeat(64)}`;
    expect((await request('/api/admin/me', { headers: { Cookie: forged } })).status).toBe(401);
    const expired = 'admin_session=1.abc';
    expect((await request('/api/admin/me', { headers: { Cookie: expired } })).status).toBe(401);
  });

  it('неверный пароль не пускает, верный выдаёт защищённую cookie', async () => {
    const bad = await postJson('/api/admin/login', { password: 'nope' }, { 'CF-Connecting-IP': '10.0.0.1' });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('Set-Cookie')).toBeNull();

    const good = await postJson('/api/admin/login', { password: 'test-password' });
    expect(good.status).toBe(200);
    const cookie = good.headers.get('Set-Cookie') ?? '';
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect((await request('/api/admin/me', { headers: { Cookie: cookie.split(';')[0]! } })).status).toBe(200);
  });

  it('число попыток входа ограничено', async () => {
    const ip = { 'CF-Connecting-IP': '10.0.0.2' };
    for (let i = 0; i < 5; i++) {
      expect((await postJson('/api/admin/login', { password: 'x' }, ip)).status).toBe(401);
    }
    // Дальше не пускает даже с верным паролем, пока не пройдёт время.
    const locked = await postJson('/api/admin/login', { password: 'test-password' }, ip);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('Retry-After'))).toBeGreaterThan(0);
    // Другого адреса блокировка не касается.
    expect((await postJson('/api/admin/login', { password: 'test-password' })).status).toBe(200);
  });

  it('запрос с чужого сайта или не в JSON отклоняется', async () => {
    const cookie = await login();
    const foreign = await postJson('/api/admin/games', {}, { Cookie: cookie, Origin: 'http://evil.test' });
    expect(foreign.status).toBe(403);
    const form = await request('/api/admin/games', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'text/plain' },
      body: '{}',
    });
    expect(form.status).toBe(403);
  });

  it('создание партии возвращает id и три разных ключа', async () => {
    const game = await createGame();
    expect(game.id).toMatch(/^[0-9a-f]{32}$/);
    const keys = Object.values(game.keys);
    expect(keys).toHaveLength(3);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set([...keys, game.id]).size).toBe(4);
  });
});
