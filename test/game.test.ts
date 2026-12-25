import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { CLOSE_NOT_FOUND, START_FEN } from '../src/shared/protocol';
import { Client, createGame, gameStub, play, request, startGame } from './helpers';

describe('подключение', () => {
  it('несуществующая партия: 404 и ничего не записано', async () => {
    const id = 'a'.repeat(32);
    expect((await request(`/g/${id}`)).status).toBe(404);
    expect((await request(`/g/not-an-id`)).status).toBe(404);
    expect((await request(`/api/games/${id}/ws?key=x`)).status).toBe(404);

    const client = await Client.open(id, 'b'.repeat(32));
    expect(await client.closed()).toBe(CLOSE_NOT_FOUND);

    const tables = await runInDurableObject(gameStub(id), (_instance, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray(),
    );
    expect(tables).toEqual([]);
  });

  it('неверный ключ не пускает в существующую партию', async () => {
    const game = await createGame();
    const client = await Client.open(game.id, 'c'.repeat(32));
    expect(await client.closed()).toBe(CLOSE_NOT_FOUND);
    expect((await request(`/api/games/${game.id}/ws?key=${'c'.repeat(32)}`)).status).toBe(404);
  });

  it('страница существующей партии открывается', async () => {
    const game = await createGame();
    const response = await request(`/g/${game.id}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/html');
  });

  it('каждый получает свою роль, ключи в состояние не попадают', async () => {
    const game = await createGame();
    for (const role of ['white', 'black', 'spectator'] as const) {
      const client = await Client.open(game.id, game.keys[role]);
      const state = await client.nextOf('state');
      expect(state.role).toBe(role);
      expect(state.fen).toBe(START_FEN);
      expect(state.ply).toBe(0);
      const text = JSON.stringify(state);
      for (const key of Object.values(game.keys)) expect(text).not.toContain(key);
    }
  });
});

describe('ходы', () => {
  it('ход рассылается сопернику и зрителю', async () => {
    const { game, white, black } = await startGame();
    const spectator = await Client.open(game.id, game.keys.spectator);
    await spectator.nextOf('state');

    white.move(1, 'e2', 'e4');
    for (const client of [white, black, spectator]) {
      const move = await client.nextOf('move');
      expect(move.san).toBe('e4');
      expect(move.ply).toBe(1);
      expect(move.lastMove).toEqual({ from: 'e2', to: 'e4' });
      expect(move.fen.split(' ')[1]).toBe('b');
    }
  });

  it('невозможный ход отклоняется, позиция не меняется', async () => {
    const { white } = await startGame();
    white.move(1, 'e2', 'e5');
    expect((await white.nextOf('rejected')).reason).toBe('illegal-move');
    const state = await white.nextOf('state');
    expect(state.fen).toBe(START_FEN);
    expect(state.ply).toBe(0);
  });

  it('ход не в свою очередь отклоняется', async () => {
    const { white, black } = await startGame();
    black.move(1, 'e7', 'e5');
    expect((await black.nextOf('rejected')).reason).toBe('not-your-turn');
    await black.nextOf('state');
    // Белые не могут ходить чёрными фигурами.
    white.move(1, 'e7', 'e5');
    expect((await white.nextOf('rejected')).reason).toBe('illegal-move');
  });

  it('ход от зрителя отклоняется', async () => {
    const game = await createGame();
    const spectator = await Client.open(game.id, game.keys.spectator);
    await spectator.nextOf('state');
    spectator.move(1, 'e2', 'e4');
    expect((await spectator.nextOf('rejected')).reason).toBe('spectator');
    expect((await spectator.nextOf('state')).ply).toBe(0);
  });

  it('мусор вместо сообщения отклоняется', async () => {
    const { white } = await startGame();
    for (const bad of ['not json', '{"type":"move"}', '{"type":"move","ply":1,"from":"z9","to":"e4"}', 'x'.repeat(5000)]) {
      white.send(bad);
      expect((await white.nextOf('rejected')).reason).toBe('bad-message');
      expect((await white.nextOf('state')).ply).toBe(0);
    }
  });

  it('повторно отправленный ход не применяется дважды', async () => {
    const { white, black } = await startGame();
    white.move(1, 'g1', 'f3');
    await white.nextOf('move');
    await black.nextOf('move');
    // Та же отправка ещё раз, как после обрыва связи.
    white.move(1, 'g1', 'f3');
    expect((await white.nextOf('rejected')).reason).toBe('wrong-ply');
    expect((await white.nextOf('state')).ply).toBe(1);
    // Ход из «будущего» тоже не проходит.
    black.move(3, 'e7', 'e5');
    expect((await black.nextOf('rejected')).reason).toBe('wrong-ply');
  });

  it('рокировка', async () => {
    const { white, black } = await startGame();
    const last = await play(white, black, ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'f8c5', 'e1g1']);
    expect(last?.san).toBe('O-O');
    expect(last?.fen.startsWith('r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQ1RK1 b kq')).toBe(true);
  });

  it('взятие на проходе', async () => {
    const { white, black } = await startGame();
    const last = await play(white, black, ['e2e4', 'a7a6', 'e4e5', 'd7d5', 'e5d6']);
    expect(last?.san).toBe('exd6');
    // Пешка d5 снята с доски.
    expect(last?.fen.split(' ')[0]).toBe('rnbqkbnr/1pp1pppp/p2P4/8/8/8/PPPP1PPP/RNBQKBNR');
  });

  it('превращение пешки, без указания фигуры ход не принимается', async () => {
    const { white, black } = await startGame();
    await play(white, black, ['a2a4', 'b7b5', 'a4b5', 'a7a6', 'b5a6', 'c8b7', 'a6b7', 'b8c6']);
    white.move(9, 'b7', 'a8');
    expect((await white.nextOf('rejected')).reason).toBe('illegal-move');
    await white.nextOf('state');
    white.move(9, 'b7', 'a8', 'n');
    const move = await white.nextOf('move');
    expect(move.san).toBe('bxa8=N');
    expect(move.fen.startsWith('N2qkbnr/')).toBe(true);
  });
});

describe('конец партии', () => {
  it('мат заканчивает партию, дальше ходить нельзя', async () => {
    const { white, black } = await startGame();
    const last = await play(white, black, ['f2f3', 'e7e5', 'g2g4', 'd8h4']);
    expect(last?.san).toBe('Qh4#');
    expect(last?.status).toBe('finished');
    expect(last?.result).toBe('0-1');
    expect(last?.reason).toBe('checkmate');
    expect(await white.nextOf('finished')).toMatchObject({ result: '0-1', reason: 'checkmate' });

    white.move(5, 'a2', 'a3');
    expect((await white.nextOf('rejected')).reason).toBe('game-over');
  });

  it('троекратное повторение позиции — ничья', async () => {
    const { white, black } = await startGame();
    const shuffle = ['g1f3', 'g8f6', 'f3g1', 'f6g8'];
    // Начальная позиция встречается в третий раз после двух кругов.
    const last = await play(white, black, [...shuffle, ...shuffle]);
    expect(last?.status).toBe('finished');
    expect(last?.result).toBe('1/2-1/2');
    expect(last?.reason).toBe('repetition');
  });
});

describe('обрывы и выгрузка объекта', () => {
  it('после переподключения доска совпадает с сервером', async () => {
    const { game, white, black } = await startGame();
    const last = await play(white, black, ['d2d4', 'd7d5', 'c2c4']);
    white.close();

    const again = await Client.open(game.id, game.keys.white);
    const state = await again.nextOf('state');
    expect(state.role).toBe('white');
    expect(state.fen).toBe(last?.fen);
    expect(state.ply).toBe(3);
    expect(state.lastMove).toEqual({ from: 'c2', to: 'c4' });
  });

  it('после выгрузки объекта партия продолжается с того же места', async () => {
    const { game, white, black } = await startGame();
    await play(white, black, ['e2e4', 'e7e5']);

    await evictDurableObject(gameStub(game.id));

    // Соединения пережили выгрузку: ход проходит и доходит до соперника.
    white.move(3, 'g1', 'f3');
    const move = await black.nextOf('move');
    expect(move.san).toBe('Nf3');
    expect(move.ply).toBe(3);
    await white.nextOf('move');

    await evictDurableObject(gameStub(game.id));
    const fresh = await Client.open(game.id, game.keys.black);
    const state = await fresh.nextOf('state');
    expect(state.ply).toBe(3);
    expect(state.fen).toBe(move.fen);
  });
});

describe('проверка связи и потерянные подтверждения', () => {
  it('на «ping» сервер отвечает «pong», в том числе после выгрузки объекта', async () => {
    const game = await createGame();
    const response = await request(`/api/games/${game.id}/ws?key=${game.keys.white}`, {
      headers: { Upgrade: 'websocket' },
    });
    const ws = response.webSocket!;
    const received: string[] = [];
    let wake: (() => void) | null = null;
    ws.addEventListener('message', (e) => {
      received.push(e.data as string);
      wake?.();
    });
    ws.accept();
    const waitFor = async (count: number) => {
      while (received.length < count) await new Promise<void>((resolve) => (wake = resolve));
    };

    await waitFor(2); // приветственное состояние и сведения о том, кто в сети
    ws.send('ping');
    await waitFor(3);
    expect(received[2]).toBe('pong');

    await evictDurableObject(gameStub(game.id));
    ws.send('ping');
    await waitFor(4);
    expect(received[3]).toBe('pong');
  });

  it('ход принят, но подтверждение потеряно: после переподключения он на месте и не дублируется', async () => {
    const { game, white, black } = await startGame();
    white.move(1, 'e2', 'e4');
    white.close(); // связь оборвалась сразу после отправки
    expect((await black.nextOf('move')).san).toBe('e4');

    const again = await Client.open(game.id, game.keys.white);
    expect((await again.nextOf('state')).ply).toBe(1);
    // Страница, не дождавшись подтверждения, шлёт тот же ход ещё раз.
    again.move(1, 'e2', 'e4');
    expect((await again.nextOf('rejected')).reason).toBe('wrong-ply');
    const state = await again.nextOf('state');
    expect(state.ply).toBe(1);
    expect(state.fen.split(' ')[1]).toBe('b');
  });

  it('ход не дошёл до сервера: после переподключения его можно отправить заново', async () => {
    const { game, white, black } = await startGame();
    white.close(); // ход так и не был отправлен
    const again = await Client.open(game.id, game.keys.white);
    expect((await again.nextOf('state')).ply).toBe(0);
    again.move(1, 'd2', 'd4');
    expect((await again.nextOf('move')).san).toBe('d4');
    expect((await black.nextOf('move')).san).toBe('d4');
  });

  it('закрытые соединения не копятся в объекте', async () => {
    const { game, white, black } = await startGame();
    for (let i = 0; i < 5; i++) {
      const extra = await Client.open(game.id, game.keys.spectator);
      await extra.nextOf('state');
      extra.close();
      await extra.closed();
    }
    white.move(1, 'e2', 'e4');
    await black.nextOf('move');
    const open = await runInDurableObject(gameStub(game.id), (_instance, state) =>
      state.getWebSockets().length,
    );
    expect(open).toBe(2);
  });
});
