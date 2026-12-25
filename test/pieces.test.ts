import { describe, expect, it } from 'vitest';
import { PIECE_CODES, checkSvg } from '../src/shared/pieces';
import { login, postJson, request } from './helpers';

const svg = (extra = ''): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 45 45"><circle cx="22" cy="22" r="18"/>${extra}</svg>`;

const fullSet = (): Record<string, string> =>
  Object.fromEntries(PIECE_CODES.map((code) => [code, svg(`<title>${code}</title>`)]));

async function publish(body: unknown, cookie?: string) {
  return postJson('/api/admin/piece-sets', body, { Cookie: cookie ?? (await login()) });
}

async function listSets() {
  const response = await request('/api/piece-sets');
  return ((await response.json()) as { sets: Array<{ id: string; name: string }> }).sets;
}

describe('проверка SVG', () => {
  it('обычный рисунок принимается', () => {
    expect(checkSvg(svg())).toBeNull();
    expect(checkSvg(`<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n${svg()}`)).toBeNull();
    expect(checkSvg(svg('<defs><linearGradient id="g"/></defs><use xlink:href="#g"/><path fill="url(#g)" d="M0 0"/>'))).toBeNull();
  });

  it('скрипты, обработчики и внешние ссылки не принимаются', () => {
    const bad: Array<[string, string]> = [
      [svg('<script>alert(1)</script>'), 'script'],
      [svg('<SCRIPT href="x.js"/>'), 'script'],
      [svg('<foreignObject><body/></foreignObject>'), 'script'],
      [svg('<animate attributeName="href" to="javascript:alert(1)"/>'), 'script'],
      [svg('<circle onclick="alert(1)"/>'), 'handler'],
      [svg('<circle r="1"onload="alert(1)"/>'), 'handler'],
      [svg('<circle ONLOAD = "x"/>'), 'handler'],
      [svg('<a href="javascript:alert(1)">x</a>'), 'link'],
      [svg('<a href="java&#x73;cript:alert(1)">x</a>'), 'link'],
      [svg('<image href="https://example.com/a.png"/>'), 'link'],
      [svg('<use xlink:href="other.svg#a"/>'), 'link'],
      [svg('<image href="data:image/svg+xml,x"/>'), 'link'],
      [svg('<path style="fill:url(https://example.com/x)"/>'), 'link'],
      [svg('<style>@import "x.css";</style>'), 'link'],
      [`<!DOCTYPE svg [<!ENTITY x "y">]>${svg()}`, 'entity'],
      ['<html><body>hi</body></html>', 'not-svg'],
      ['', 'not-svg'],
      [svg(`<!--${'x'.repeat(100 * 1024)}-->`), 'too-big'],
    ];
    for (const [text, problem] of bad) expect(checkSvg(text), text.slice(0, 120)).toBe(problem);
  });
});

describe('наборы фигур', () => {
  it('без входа загрузить и удалить нельзя', async () => {
    expect((await postJson('/api/admin/piece-sets', { name: 'x', pieces: fullSet() })).status).toBe(401);
    expect((await postJson('/api/admin/piece-sets/delete', { id: 'a'.repeat(32) })).status).toBe(401);
  });

  it('полный набор публикуется, виден в списке и отдаётся с защитными заголовками', async () => {
    const response = await publish({ name: '  Мой   набор ', pieces: fullSet() });
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await listSets()).toContainEqual(expect.objectContaining({ id, name: 'Мой набор' }));

    const image = await request(`/pieces/custom/${id}/bN.svg`);
    expect(image.status).toBe(200);
    expect(image.headers.get('Content-Type')).toContain('image/svg+xml');
    expect(image.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const csp = image.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('sandbox');
    expect(csp).not.toContain('script-src');
    expect(await image.text()).toContain('<title>bN</title>');
  });

  it('неполный набор не публикуется', async () => {
    const before = (await listSets()).length;
    const pieces = fullSet();
    delete pieces.bP;
    const response = await publish({ name: 'Неполный', pieces });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'incomplete', missing: ['bP'] });

    const empty = await publish({ name: 'Пустой файл', pieces: { ...fullSet(), wQ: '' } });
    expect(await empty.json()).toEqual({ error: 'incomplete', missing: ['wQ'] });
    expect((await listSets()).length).toBe(before);
  });

  it('набор с опасным файлом не публикуется целиком', async () => {
    const before = (await listSets()).length;
    const response = await publish({
      name: 'Со скриптом',
      pieces: { ...fullSet(), wR: svg('<script>alert(1)</script>') },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'bad-svg', piece: 'wR', problem: 'script' });
    expect((await listSets()).length).toBe(before);
  });

  it('слишком большой файл, лишние имена и плохое название отклоняются', async () => {
    const big = svg(`<!--${'x'.repeat(100 * 1024)}-->`);
    expect(await (await publish({ name: 'Большой', pieces: { ...fullSet(), wK: big } })).json()).toMatchObject({
      error: 'bad-svg',
      piece: 'wK',
      problem: 'too-big',
    });
    expect((await publish({ name: 'Лишний', pieces: { ...fullSet(), xX: svg() } })).status).toBe(400);
    expect((await publish({ name: '   ', pieces: fullSet() })).status).toBe(400);
    expect((await publish({ name: 'я'.repeat(41), pieces: fullSet() })).status).toBe(400);
    expect((await publish({ name: 'Без файлов' })).status).toBe(400);
    expect((await publish({ name: 'Массив', pieces: [] })).status).toBe(400);
    expect((await publish('строка')).status).toBe(400);
  });

  it('удалённый набор пропадает из списка, картинки перестают отдаваться', async () => {
    const cookie = await login();
    const { id } = (await (await publish({ name: 'На удаление', pieces: fullSet() }, cookie)).json()) as { id: string };
    expect((await postJson('/api/admin/piece-sets/delete', { id }, { Cookie: cookie })).status).toBe(200);
    expect((await listSets()).some((set) => set.id === id)).toBe(false);
    expect((await request(`/pieces/custom/${id}/wK.svg`)).status).toBe(404);
    // Повторное удаление и удаление несуществующего.
    expect((await postJson('/api/admin/piece-sets/delete', { id }, { Cookie: cookie })).status).toBe(404);
    expect((await postJson('/api/admin/piece-sets/delete', { id: '../x' }, { Cookie: cookie })).status).toBe(400);
  });

  it('по неверным адресам картинок ничего не отдаётся', async () => {
    const { id } = (await (await publish({ name: 'Адреса', pieces: fullSet() })).json()) as { id: string };
    for (const path of [
      `/pieces/custom/${id}/wX.svg`,
      `/pieces/custom/${id}/wk.svg`,
      `/pieces/custom/${'0'.repeat(32)}/wK.svg`,
      `/pieces/custom/nope/wK.svg`,
      `/pieces/custom/${id}/wK.svg/extra`,
    ]) {
      expect((await request(path)).status, path).toBe(404);
    }
  });

  it('в наборе можно заменить одну фигуру и название; остальные не меняются, версия растёт', async () => {
    const cookie = await login();
    const created = (await (await publish({ name: 'До правки', pieces: fullSet() }, cookie)).json()) as {
      id: string;
      version: number;
    };
    const update = (body: unknown) => postJson('/api/admin/piece-sets/update', body, { Cookie: cookie });

    const response = await update({ id: created.id, pieces: { wN: svg('<title>новый конь</title>') } });
    expect(response.status).toBe(200);
    const afterPiece = (await response.json()) as { name: string; version: number };
    expect(afterPiece.name).toBe('До правки');
    expect(afterPiece.version).toBeGreaterThan(created.version);
    expect(await (await request(`/pieces/custom/${created.id}/wN.svg?v=${afterPiece.version}`)).text()).toContain('новый конь');
    expect(await (await request(`/pieces/custom/${created.id}/bN.svg`)).text()).toContain('<title>bN</title>');

    const renamed = (await (await update({ id: created.id, name: ' После правки ' })).json()) as { version: number };
    expect(renamed.version).toBeGreaterThan(afterPiece.version);
    const listed = (await listSets()).find((set) => set.id === created.id);
    expect(listed).toMatchObject({ name: 'После правки', version: renamed.version });
  });

  it('правка с плохим файлом, без изменений, без входа или несуществующего набора отклоняется', async () => {
    const cookie = await login();
    const { id } = (await (await publish({ name: 'Для отказов', pieces: fullSet() }, cookie)).json()) as { id: string };
    const update = (body: unknown, headers: Record<string, string> = { Cookie: cookie }) =>
      postJson('/api/admin/piece-sets/update', body, headers);

    expect((await update({ id, pieces: { wK: svg() } }, {})).status).toBe(401);
    const bad = await update({ id, name: 'Не должно сохраниться', pieces: { wK: svg('<script/>') } });
    expect(await bad.json()).toEqual({ error: 'bad-svg', piece: 'wK', problem: 'script' });
    expect((await update({ id })).status).toBe(400);
    expect((await update({ id, pieces: {} })).status).toBe(400);
    expect((await update({ id, name: '  ' })).status).toBe(400);
    expect((await update({ id, pieces: { xX: svg() } })).status).toBe(400);
    expect((await update({ id: '0'.repeat(32), name: 'Нет такого' })).status).toBe(404);
    expect((await update({ id: 'cburnett', name: 'Основной' })).status).toBe(400);

    expect((await listSets()).find((set) => set.id === id)?.name).toBe('Для отказов');
    expect(await (await request(`/pieces/custom/${id}/wK.svg`)).text()).toContain('<title>wK</title>');
  });

  it('наборов не больше тридцати', async () => {
    const cookie = await login();
    let last = 201;
    for (let i = 0; i < 31 && last === 201; i++) {
      last = (await publish({ name: `Набор ${i}`, pieces: fullSet() }, cookie)).status;
    }
    expect(last).toBe(409);
    expect((await listSets()).length).toBe(30);
  });
});
