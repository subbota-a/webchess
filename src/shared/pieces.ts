/** Двенадцать фигур набора: цвет (w, b) и фигура (K, Q, R, B, N, P). */
export const PIECE_CODES = [
  'wK', 'wQ', 'wR', 'wB', 'wN', 'wP',
  'bK', 'bQ', 'bR', 'bB', 'bN', 'bP',
] as const;

export type PieceCode = (typeof PIECE_CODES)[number];

export const MAX_SVG_BYTES = 100 * 1024;
export const MAX_SET_NAME = 40;
export const MAX_PIECE_SETS = 30;

/** Набор по умолчанию: лежит в статике и не удаляется. */
export const DEFAULT_PIECE_SET = 'cburnett';

export interface PieceSetInfo {
  id: string;
  name: string;
  createdAt: number;
  /** Меняется при каждой правке набора. Подставляется в адрес картинок. */
  version: number;
}

/** Адрес картинки фигуры. У основного набора версии нет: он лежит в файлах приложения. */
export function pieceImageUrl(set: string, piece: string, version = 0): string {
  return set === DEFAULT_PIECE_SET
    ? `/pieces/${DEFAULT_PIECE_SET}/${piece}.svg`
    : `/pieces/custom/${set}/${piece}.svg?v=${version}`;
}

export type SvgProblem = 'too-big' | 'not-svg' | 'script' | 'handler' | 'link' | 'entity';

export const SVG_PROBLEM_TEXT: Record<SvgProblem, string> = {
  'too-big': 'файл больше 100 КБ',
  'not-svg': 'это не файл SVG',
  script: 'в файле есть скрипт или встроенное содержимое',
  handler: 'в файле есть обработчики событий',
  link: 'в файле есть ссылка на внешний адрес',
  entity: 'в файле есть объявления ENTITY',
};

/**
 * Проверка загружаемой картинки. Это проверка текста, а не полный разбор SVG:
 * она отсекает очевидно опасные файлы. Основная защита в другом — фигуры
 * показываются только через <img> и отдаются со строгой Content-Security-Policy,
 * поэтому скрипт из картинки не выполнится, даже если проверка что-то пропустит.
 */
export function checkSvg(svg: string): SvgProblem | null {
  if (new TextEncoder().encode(svg).length > MAX_SVG_BYTES) return 'too-big';
  if (!/<svg[\s>]/i.test(svg) || !/<\/svg\s*>\s*$/i.test(svg)) return 'not-svg';
  // Объявления сущностей позволяют спрятать любой текст от проверок ниже.
  if (/<!\s*ENTITY/i.test(svg) || /<!\s*DOCTYPE[^>]*\[/i.test(svg)) return 'entity';
  if (/<\s*(script|foreignObject|iframe|embed|object|audio|video|handler|listener|set|animate\w*)\b/i.test(svg)) {
    return 'script';
  }
  if (/[\s"'/]on[a-z]+\s*=/i.test(svg)) return 'handler';
  if (/javascript\s*:/i.test(svg.replace(/&#x?[0-9a-f]+;?|\s/gi, ''))) return 'link';
  // Ссылки допустимы только внутрь самого файла: href="#id".
  for (const match of svg.matchAll(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!value.startsWith('#')) return 'link';
  }
  // url(...) в стилях и атрибутах — тоже только внутренние.
  for (const match of svg.matchAll(/url\s*\(\s*["']?([^"')]*)/gi)) {
    if (!(match[1] ?? '').trim().startsWith('#')) return 'link';
  }
  if (/@import/i.test(svg)) return 'link';
  return null;
}
