import { evictDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { Client, createGame, gameStub, startGame } from './helpers';

describe('кто в сети', () => {
  it('подключившийся узнаёт, кто уже здесь, остальные узнают о нём', async () => {
    const game = await createGame();
    const white = await Client.open(game.id, game.keys.white);
    await white.presence({ white: true, black: false, spectators: 0 });

    const black = await Client.open(game.id, game.keys.black);
    await black.presence({ white: true, black: true, spectators: 0 });
    await white.presence({ white: true, black: true, spectators: 0 });

    const viewer = await Client.open(game.id, game.keys.spectator);
    for (const client of [white, black, viewer]) {
      await client.presence({ white: true, black: true, spectators: 1 });
    }
    // Состояние партии приходит раньше присутствия и им не заменяется.
    expect((await viewer.nextOf('state')).role).toBe('spectator');
  });

  it('уход игрока и зрителя видят оставшиеся', async () => {
    const { game, white, black } = await startGame();
    const viewer = await Client.open(game.id, game.keys.spectator);
    await white.presence({ white: true, black: true, spectators: 1 });

    black.close();
    await white.presence({ white: true, black: false, spectators: 1 });
    await viewer.presence({ white: true, black: false, spectators: 1 });

    viewer.close();
    await white.presence({ white: true, black: false, spectators: 0 });
  });

  it('игрок с двумя вкладками остаётся в сети, пока открыта хотя бы одна', async () => {
    const { game, white, black } = await startGame();
    const second = await Client.open(game.id, game.keys.black);
    await second.presence({ white: true, black: true, spectators: 0 });

    black.close();
    await black.closed();
    const viewer = await Client.open(game.id, game.keys.spectator);
    await white.presence({ white: true, black: true, spectators: 1 });

    second.close();
    await white.presence({ white: true, black: false, spectators: 1 });
    void viewer;
  });

  it('зрители считаются по соединениям', async () => {
    const { game, white } = await startGame();
    await Client.open(game.id, game.keys.spectator);
    await Client.open(game.id, game.keys.spectator);
    const third = await Client.open(game.id, game.keys.spectator);
    await white.presence({ white: true, black: true, spectators: 3 });
    await third.presence({ white: true, black: true, spectators: 3 });
  });

  it('присутствие не хранится: после выгрузки объекта считается заново', async () => {
    const { game, white } = await startGame();
    await evictDurableObject(gameStub(game.id));
    const viewer = await Client.open(game.id, game.keys.spectator);
    await viewer.presence({ white: true, black: true, spectators: 1 });
    await white.presence({ white: true, black: true, spectators: 1 });
  });

  it('в сообщении о присутствии нет ничего, кроме трёх полей', async () => {
    const { white } = await startGame();
    await white.presence({ white: true, black: true, spectators: 0 });
    expect(Object.keys(white.presences.at(-1) ?? {}).sort()).toEqual(['black', 'spectators', 'white']);
  });

  it('несуществующая партия и неверный ключ присутствия не меняют', async () => {
    const { game, white } = await startGame();
    const stranger = await Client.open(game.id, 'f'.repeat(32));
    await stranger.closed();
    const viewer = await Client.open(game.id, game.keys.spectator);
    await white.presence({ white: true, black: true, spectators: 1 });
    expect(white.presences.every((p) => p.spectators <= 1)).toBe(true);
    void viewer;
  });
});
