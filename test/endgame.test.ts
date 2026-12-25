import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { GameListItem } from '../src/shared/protocol';
import { Client, createGame, gameStub, login, play, request, startGame } from './helpers';

describe('сдача', () => {
  it('сдаться можно в чужую очередь хода; побеждает соперник', async () => {
    const { game, white, black } = await startGame();
    await play(white, black, ['e2e4']);
    // Сейчас ход чёрных, сдаются белые.
    white.send({ type: 'resign' });
    for (const client of [white, black]) {
      const update = await client.nextOf('update');
      expect(update).toMatchObject({ status: 'finished', result: '0-1', reason: 'resign', ply: 1 });
      expect(await client.nextOf('finished')).toMatchObject({ result: '0-1', reason: 'resign' });
    }
    // Дальше ни ходить, ни сдаваться нельзя.
    black.move(2, 'e7', 'e5');
    expect((await black.nextOf('rejected')).reason).toBe('game-over');
    await black.nextOf('state');
    black.send({ type: 'resign' });
    expect((await black.nextOf('rejected')).reason).toBe('game-over');

    // Результат виден после переподключения и в списке администратора.
    const again = await Client.open(game.id, game.keys.spectator);
    expect(await again.nextOf('state')).toMatchObject({ status: 'finished', result: '0-1', reason: 'resign' });
    const response = await request('/api/admin/games', { headers: { Cookie: await login() } });
    const row = ((await response.json()) as { games: GameListItem[] }).games.find((g) => g.id === game.id);
    expect(row).toMatchObject({ status: 'finished', result: '0-1', ply: 1 });
  });

  it('сдача чёрных — победа белых, даже до первого хода', async () => {
    const { white, black } = await startGame();
    black.send({ type: 'resign' });
    expect(await white.nextOf('update')).toMatchObject({ status: 'finished', result: '1-0', reason: 'resign' });
  });

  it('зритель не может сдаться или предложить ничью', async () => {
    const { game, white } = await startGame();
    const spectator = await Client.open(game.id, game.keys.spectator);
    await spectator.nextOf('state');
    for (const type of ['resign', 'draw-offer', 'draw-accept', 'draw-decline']) {
      spectator.send({ type });
      expect((await spectator.nextOf('rejected')).reason).toBe('spectator');
      expect((await spectator.nextOf('state')).status).toBe('active');
    }
    // Партия продолжается.
    white.move(1, 'e2', 'e4');
    expect((await white.nextOf('move')).ply).toBe(1);
  });
});

describe('предложение ничьей', () => {
  it('предложение видят все, согласие заканчивает партию вничью', async () => {
    const { game, white, black } = await startGame();
    const spectator = await Client.open(game.id, game.keys.spectator);
    await spectator.nextOf('state');
    await play(white, black, ['e2e4', 'e7e5']);
    await spectator.nextOf('move');
    await spectator.nextOf('move');

    white.send({ type: 'draw-offer' });
    for (const client of [white, black, spectator]) {
      expect(await client.nextOf('update')).toMatchObject({ drawOffer: 'white', status: 'active' });
    }
    // Предложение переживает переподключение и выгрузку объекта.
    await evictDurableObject(gameStub(game.id));
    const again = await Client.open(game.id, game.keys.black);
    expect((await again.nextOf('state')).drawOffer).toBe('white');

    black.send({ type: 'draw-accept' });
    for (const client of [white, black, spectator]) {
      expect(await client.nextOf('update')).toMatchObject({
        status: 'finished',
        result: '1/2-1/2',
        reason: 'agreement',
        drawOffer: null,
      });
      expect(await client.nextOf('finished')).toMatchObject({ result: '1/2-1/2', reason: 'agreement' });
    }
  });

  it('своё предложение нельзя принять, а без предложения отвечать не на что', async () => {
    const { white, black } = await startGame();
    black.send({ type: 'draw-accept' });
    expect((await black.nextOf('rejected')).reason).toBe('no-offer');
    await black.nextOf('state');
    black.send({ type: 'draw-decline' });
    expect((await black.nextOf('rejected')).reason).toBe('no-offer');
    await black.nextOf('state');

    white.send({ type: 'draw-offer' });
    await white.nextOf('update');
    await black.nextOf('update');
    white.send({ type: 'draw-accept' });
    expect((await white.nextOf('rejected')).reason).toBe('no-offer');
    expect(await white.nextOf('state')).toMatchObject({ status: 'active', drawOffer: 'white' });
    white.send({ type: 'draw-offer' });
    expect((await white.nextOf('rejected')).reason).toBe('offer-pending');
  });

  it('после отказа предложить снова можно, только когда оба сделают по ходу', async () => {
    const { white, black } = await startGame();
    white.send({ type: 'draw-offer' });
    await white.nextOf('update');
    await black.nextOf('update');

    black.send({ type: 'draw-decline' });
    for (const client of [white, black]) {
      expect(await client.nextOf('update')).toMatchObject({ drawOffer: null, status: 'active' });
    }

    white.send({ type: 'draw-offer' });
    expect((await white.nextOf('rejected')).reason).toBe('offer-too-soon');
    await white.nextOf('state');
    await play(white, black, ['e2e4']);
    white.send({ type: 'draw-offer' });
    expect((await white.nextOf('rejected')).reason).toBe('offer-too-soon');
    await white.nextOf('state');

    await play(white, black, ['e7e5'], 1);
    white.send({ type: 'draw-offer' });
    expect((await white.nextOf('update')).drawOffer).toBe('white');
    // Соперника запрет не касался.
    await black.nextOf('update');
  });

  it('ход соперника в ответ на предложение — отказ, свой ход предложение не снимает', async () => {
    const { white, black } = await startGame();
    // Белые предлагают в свою очередь и затем ходят: предложение остаётся.
    white.send({ type: 'draw-offer' });
    await white.nextOf('update');
    await black.nextOf('update');
    white.move(1, 'e2', 'e4');
    expect((await white.nextOf('move')).drawOffer).toBe('white');
    expect((await black.nextOf('move')).drawOffer).toBe('white');

    // Чёрные отвечают ходом: это отказ.
    black.move(2, 'e7', 'e5');
    expect((await black.nextOf('move')).drawOffer).toBeNull();
    expect((await white.nextOf('move')).drawOffer).toBeNull();
    black.send({ type: 'draw-accept' });
    expect((await black.nextOf('rejected')).reason).toBe('no-offer');
    await black.nextOf('state');

    // Повторить можно после своего следующего хода.
    white.send({ type: 'draw-offer' });
    expect((await white.nextOf('rejected')).reason).toBe('offer-too-soon');
    await white.nextOf('state');
    white.move(3, 'g1', 'f3');
    await white.nextOf('move');
    await black.nextOf('move');
    white.send({ type: 'draw-offer' });
    expect((await white.nextOf('update')).drawOffer).toBe('white');
  });

  it('встречное предложение считается согласием', async () => {
    const { white, black } = await startGame();
    black.send({ type: 'draw-offer' });
    expect((await white.nextOf('update')).drawOffer).toBe('black');
    await black.nextOf('update');
    white.send({ type: 'draw-offer' });
    expect(await white.nextOf('update')).toMatchObject({ status: 'finished', result: '1/2-1/2', reason: 'agreement' });
  });

  it('мат снимает висящее предложение', async () => {
    const { white, black } = await startGame();
    await play(white, black, ['f2f3', 'e7e5', 'g2g4']);
    black.send({ type: 'draw-offer' });
    await white.nextOf('update');
    await black.nextOf('update');
    black.move(4, 'd8', 'h4');
    expect(await white.nextOf('move')).toMatchObject({ status: 'finished', reason: 'checkmate', drawOffer: null });
  });

  it('партия, созданная до появления ничьих, получает нужную таблицу сама', async () => {
    const game = await createGame();
    const stub = gameStub(game.id);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DROP TABLE draw');
    });
    await evictDurableObject(stub);

    const white = await Client.open(game.id, game.keys.white);
    expect((await white.nextOf('state')).drawOffer).toBeNull();
    white.send({ type: 'draw-offer' });
    expect((await white.nextOf('update')).drawOffer).toBe('white');
  });
});
