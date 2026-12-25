// Внешний вид доски: набор фигур и цвета клеток. Выбор хранится в браузере
// игрока и на соперника не влияет.

import { DEFAULT_PIECE_SET, pieceImageUrl, type PieceSetInfo } from '../../shared/pieces';

const PIECES_KEY = 'webchess.pieces';
const VERSION_KEY = 'webchess.piecesVersion';
const BOARD_KEY = 'webchess.board';

/** Готовые расцветки доски. Сами цвета заданы в style.css. */
export const BOARD_THEMES = [
  { id: 'brown', name: 'Коричневая' },
  { id: 'green', name: 'Зелёная' },
  { id: 'blue', name: 'Голубая' },
  { id: 'grey', name: 'Серая' },
  { id: 'purple', name: 'Сиреневая' },
] as const;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // хранилище недоступно: работаем с видом по умолчанию
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // выбор просто не сохранится
  }
}

export function pieceSet(): string {
  const stored = read(PIECES_KEY);
  return stored && /^[0-9a-f]{32}$/.test(stored) ? stored : DEFAULT_PIECE_SET;
}

/** Версия выбранного набора: меняется, когда администратор правит набор. */
function pieceVersion(): number {
  return Number(read(VERSION_KEY)) || 0;
}

export function setPieceSet(id: string, version = 0): void {
  write(PIECES_KEY, id);
  write(VERSION_KEY, String(version));
}

/** Запомнить свежую версию набора. Возвращает `true`, если она изменилась. */
export function syncPieceVersion(version: number): boolean {
  if (version === pieceVersion()) return false;
  write(VERSION_KEY, String(version));
  return true;
}

export function pieceUrl(piece: string): string {
  return pieceImageUrl(pieceSet(), piece, pieceVersion());
}

export function boardTheme(): string {
  const stored = read(BOARD_KEY);
  return BOARD_THEMES.some((t) => t.id === stored) ? (stored as string) : 'brown';
}

export function setBoardTheme(id: string): void {
  write(BOARD_KEY, id);
  applyBoardTheme();
}

export function applyBoardTheme(): void {
  document.documentElement.dataset.board = boardTheme();
}

/** Загруженные администратором наборы. `null`, если список получить не удалось. */
export async function loadPieceSets(): Promise<PieceSetInfo[] | null> {
  try {
    const response = await fetch('/api/piece-sets');
    if (!response.ok) return null;
    return ((await response.json()) as { sets: PieceSetInfo[] }).sets;
  } catch {
    return null;
  }
}
