import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { TimeControl } from '../src/shared/protocol';
import { Client, createGame, gameStub, login, play, postJson, startGame } from './helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;
const TEN_FIVE: TimeControl = { type: 'game', minutes: 10, increment: 5 };

/** «Перемотать время вперёд»: сдвинуть начало текущего хода в прошлое. */
async function advance(id: string, ms: number): Promise<void> {
  await runInDurableObject(gameStub(id), (_instance, state) => {
    state.storage.sql.exec('UPDATE clock SET turn_started_at = turn_started_at - ?', ms);
  });
}

function getAlarm(id: string): Promise<number | null> {
  return runInDurableObject(gameStub(id), (_instance, state) => state.storage.getAlarm());
}

/** Значение близко к ожидаемому: тест сам занимает несколько миллисекунд. */
function near(actual: number | undefined, expected: number, tolerance = 2000): void {
  expect(actual).toBeGreaterThan(expected - tolerance);
  expect(actual).toBeLessThanOrEqual(expected);
}

describe('создание партии с контролем времени', () => {
  it('без часов в состоянии нет часов и будильник не заводится', async () => {
    const { game, white, black } = await startGame();
    const last = await play(white, black, ['e2e4', 'e7e5']);
    expect(last?.clock).toBeNull();
    expect(await getAlarm(game.id)).toBeNull();
  });

  it('неверный контроль времени отклоняется', async () => {
    const cookie = { Cookie: await login() };
    const bad = [
      { type: 'game', minutes: 0, increment: 0 },
      { type: 'game', minutes: 601, increment: 0 },
      { type: 'game', minutes: 10, increment: -1 },
      { type: 'game', minutes: 10, increment: 301 },
      { type: 'game', minutes: 1.5, increment: 0 },
      { type: 'game', minutes: '10', increment: 0 },
      { type: 'game' },
      { type: 'weird' },
      'fast',
    ];
    for (const timeControl of bad) {
      expect((await postJson('/api/admin/games', { timeControl }, cookie)).status).toBe(400);
    }
  });
});

describe('минуты на партию с добавкой', () => {
  it('до первого хода белых часы стоят, после него идут у чёрных', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    const again = await Client.open(game.id, game.keys.spectator);
    expect((await again.nextOf('state')).clock).toEqual({
      mode: 'game',
      white: 10 * MIN,
      black: 10 * MIN,
      running: null,
    });
    expect(await getAlarm(game.id)).toBeNull();

    white.move(1, 'e2', 'e4');
    const move = await black.nextOf('move');
    // Первый ход не засчитывается и добавку не даёт.
    expect(move.clock).toEqual({ mode: 'game', white: 10 * MIN, black: 10 * MIN, running: 'black' });
    // Будильник стоит на момент падения флажка чёрных.
    near(await getAlarm(game.id) ?? 0, Date.now() + 10 * MIN);
  });

  it('потраченное время вычитается, добавка прибавляется', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4']);
    await advance(game.id, 30_000);
    black.move(2, 'e7', 'e5');
    const afterBlack = await white.nextOf('move');
    await black.nextOf('move'); // свой же ход, разосланный всем
    near(afterBlack.clock?.black, 10 * MIN - 30_000 + 5000);
    expect(afterBlack.clock?.white).toBe(10 * MIN);
    expect(afterBlack.clock?.running).toBe('white');

    await advance(game.id, 2 * MIN);
    white.move(3, 'g1', 'f3');
    const afterWhite = await black.nextOf('move');
    near(afterWhite.clock?.white, 10 * MIN - 2 * MIN + 5000);
    near(afterWhite.clock?.black, 10 * MIN - 30_000 + 5000);
    expect(afterWhite.clock?.running).toBe('black');
    // Будильник переставлен на флажок чёрных.
    near(await getAlarm(game.id) ?? 0, Date.now() + 10 * MIN - 30_000 + 5000);
  });

  it('при переподключении приходит текущий остаток, а не сохранённый', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4']);
    await advance(game.id, 4 * MIN);
    await evictDurableObject(gameStub(game.id));
    const again = await Client.open(game.id, game.keys.black);
    const state = await again.nextOf('state');
    near(state.clock?.black, 6 * MIN);
    expect(state.clock?.white).toBe(10 * MIN);
    expect(state.clock?.running).toBe('black');
  });

  it('ход после падения флажка не принимается, даже если будильник ещё не сработал', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4']);
    await advance(game.id, 10 * MIN + 1000);

    black.move(2, 'e7', 'e5');
    expect((await black.nextOf('update'))).toMatchObject({
      status: 'finished',
      result: '1-0',
      reason: 'time',
      ply: 1,
    });
    expect(await black.nextOf('finished')).toMatchObject({ result: '1-0', reason: 'time' });
    expect((await black.nextOf('rejected')).reason).toBe('game-over');
    const state = await black.nextOf('state');
    expect(state.ply).toBe(1);
    expect(state.clock).toMatchObject({ black: 0, white: 10 * MIN, running: null });

    expect(await white.nextOf('update')).toMatchObject({ status: 'finished', result: '1-0', reason: 'time' });
    expect(await getAlarm(game.id)).toBeNull();
  });

  it('сдаться после падения своего флажка нельзя: засчитывается время', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4', 'e7e5']);
    await advance(game.id, 11 * MIN);
    // Флажок упал у белых; чёрные пытаются сдаться и всё равно выигрывают по времени.
    black.send({ type: 'resign' });
    expect(await white.nextOf('update')).toMatchObject({ result: '0-1', reason: 'time' });
  });

  it('флажок падает по будильнику, даже если объект выгружен и страницы закрыты', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4', 'e7e5']);
    white.close();
    black.close();
    await white.closed();
    await black.closed();
    await advance(game.id, 10 * MIN + 1);
    await evictDurableObject(gameStub(game.id));

    expect(await runDurableObjectAlarm(gameStub(game.id))).toBe(true);

    const later = await Client.open(game.id, game.keys.white);
    expect(await later.nextOf('state')).toMatchObject({
      status: 'finished',
      result: '0-1',
      reason: 'time',
    });
    expect(await getAlarm(game.id)).toBeNull();
  });

  it('будильник, сработавший раньше срока, партию не заканчивает и заводится снова', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4']);
    await advance(game.id, 3 * MIN);
    expect(await runDurableObjectAlarm(gameStub(game.id))).toBe(true);
    near(await getAlarm(game.id) ?? 0, Date.now() + 7 * MIN);

    black.move(2, 'e7', 'e5');
    expect((await white.nextOf('move')).status).toBe('active');
  });

  it('подключённые игроки узнают о падении флажка без своих действий', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4']);
    await advance(game.id, 10 * MIN + 1);
    await runDurableObjectAlarm(gameStub(game.id));
    for (const client of [white, black]) {
      expect(await client.nextOf('update')).toMatchObject({ status: 'finished', result: '1-0', reason: 'time' });
      expect(await client.nextOf('finished')).toMatchObject({ reason: 'time' });
    }
  });

  it('время вышло, но сопернику нечем поставить мат — ничья', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4', 'e7e5']);
    // У белых ферзь и ход, у чёрных одинокий король.
    await runInDurableObject(gameStub(game.id), (_instance, state) => {
      state.storage.sql.exec("UPDATE game SET fen = 'k7/8/8/8/8/8/8/KQ6 w - - 0 30'");
    });
    await advance(game.id, 11 * MIN);
    await runDurableObjectAlarm(gameStub(game.id));
    expect(await black.nextOf('update')).toMatchObject({
      status: 'finished',
      result: '1/2-1/2',
      reason: 'time',
    });
  });

  it('с одной лёгкой фигурой у соперника тоже ничья, с ладьёй — поражение', async () => {
    for (const [fen, result] of [
      ['kn6/8/8/8/8/8/8/KQ6 w - - 0 30', '1/2-1/2'],
      ['kb6/8/8/8/8/8/8/KQ6 w - - 0 30', '1/2-1/2'],
      ['kr6/8/8/8/8/8/8/K7 w - - 0 30', '0-1'],
      ['kp6/8/8/8/8/8/8/KQ6 w - - 0 30', '0-1'],
    ] as const) {
      const { game, white, black } = await startGame(TEN_FIVE);
      await play(white, black, ['e2e4', 'e7e5']);
      await runInDurableObject(gameStub(game.id), (_instance, state) => {
        state.storage.sql.exec('UPDATE game SET fen = ?', fen);
      });
      await advance(game.id, 11 * MIN);
      await runDurableObjectAlarm(gameStub(game.id));
      expect((await black.nextOf('update')).result).toBe(result);
    }
  });

  it('мат и сдача останавливают часы и снимают будильник', async () => {
    const mate = await startGame(TEN_FIVE);
    const last = await play(mate.white, mate.black, ['f2f3', 'e7e5', 'g2g4', 'd8h4']);
    expect(last?.clock?.running).toBeNull();
    expect(await getAlarm(mate.game.id)).toBeNull();

    const resign = await startGame(TEN_FIVE);
    await play(resign.white, resign.black, ['e2e4']);
    expect(await getAlarm(resign.game.id)).not.toBeNull();
    await advance(resign.game.id, MIN);
    resign.white.send({ type: 'resign' });
    const update = await resign.black.nextOf('update');
    expect(update.clock?.running).toBeNull();
    // Остаток зафиксирован на момент конца партии.
    near(update.clock?.black, 9 * MIN);
    expect(await getAlarm(resign.game.id)).toBeNull();
  });

  it('удаление партии снимает будильник', async () => {
    const { game, white, black } = await startGame(TEN_FIVE);
    await play(white, black, ['e2e4']);
    expect(await getAlarm(game.id)).not.toBeNull();
    await postJson('/api/admin/games/delete', { ids: [game.id] }, { Cookie: await login() });
    expect(await getAlarm(game.id)).toBeNull();
  });
});

describe('24 часа на ход', () => {
  it('на каждый ход ровно сутки, время не копится', async () => {
    const { game, white, black } = await startGame({ type: 'move' });
    await play(white, black, ['e2e4']);
    near(await getAlarm(game.id) ?? 0, Date.now() + 24 * HOUR);

    // Чёрные думали 23 часа: ход принят.
    await advance(game.id, 23 * HOUR);
    black.move(2, 'e7', 'e5');
    const move = await white.nextOf('move');
    await black.nextOf('move'); // свой же ход, разосланный всем
    expect(move.status).toBe('active');
    // У белых снова полные сутки, у чёрных остаток не «накопился».
    expect(move.clock).toMatchObject({ mode: 'move', white: 24 * HOUR, black: 24 * HOUR, running: 'white' });

    // Белые ответили за минуту: у чёрных опять ровно сутки, не больше.
    await advance(game.id, MIN);
    white.move(3, 'g1', 'f3');
    const next = await black.nextOf('move');
    expect(next.clock).toMatchObject({ white: 24 * HOUR, black: 24 * HOUR, running: 'black' });
  });

  it('не сходил за сутки — поражение', async () => {
    const { game, white, black } = await startGame({ type: 'move' });
    await play(white, black, ['e2e4']);
    await advance(game.id, 24 * HOUR + 1);
    await runDurableObjectAlarm(gameStub(game.id));
    expect(await white.nextOf('update')).toMatchObject({ status: 'finished', result: '1-0', reason: 'time' });
    void black;
  });
});

describe('партии, созданные до появления часов', () => {
  it('продолжают работать без часов', async () => {
    const game = await createGame();
    await runInDurableObject(gameStub(game.id), (_instance, state) => {
      state.storage.sql.exec('DROP TABLE clock');
    });
    await evictDurableObject(gameStub(game.id));
    const white = await Client.open(game.id, game.keys.white);
    expect((await white.nextOf('state')).clock).toBeNull();
    white.move(1, 'e2', 'e4');
    expect((await white.nextOf('move')).clock).toBeNull();
  });
});
