// Доска: клетки и фигуры. О правилах шахмат ничего не знает —
// что можно брать и куда ставить, спрашивает у владельца через callbacks.

export type PieceCode = string; // 'wK', 'bP' и т.д.
export type Position = Map<string, PieceCode>;

const FILES = 'abcdefgh';
const DRAG_THRESHOLD = 5;

export function parseFen(fen: string): Position {
  const position: Position = new Map();
  const rows = (fen.split(' ')[0] ?? '').split('/');
  rows.forEach((row, r) => {
    let file = 0;
    for (const ch of row) {
      if (ch >= '1' && ch <= '8') {
        file += Number(ch);
        continue;
      }
      const color = ch === ch.toUpperCase() ? 'w' : 'b';
      position.set(`${FILES[file]}${8 - r}`, `${color}${ch.toUpperCase()}`);
      file++;
    }
  });
  return position;
}

export interface BoardView {
  position: Position;
  orientation: 'white' | 'black';
  lastMove: { from: string; to: string } | null;
  /** Клетка короля под шахом. */
  check: string | null;
}

export interface BoardHandlers {
  /** Можно ли сейчас взять фигуру с этой клетки. */
  canPick(square: string): boolean;
  /** Куда может пойти фигура с этой клетки. */
  targets(square: string): string[];
  /** Игрок выбрал ход. */
  onMove(from: string, to: string): void;
}

export class Board {
  private readonly squares = new Map<string, HTMLElement>();
  private readonly pieces = new Map<string, HTMLImageElement>();
  private readonly piecesLayer: HTMLElement;
  private view: BoardView = { position: new Map(), orientation: 'white', lastMove: null, check: null };
  private selected: string | null = null;
  private targetList: string[] = [];
  private drag: {
    from: string;
    img: HTMLImageElement;
    startX: number;
    startY: number;
    moved: boolean;
    wasSelected: boolean;
    pointerId: number;
  } | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly handlers: BoardHandlers,
    private pieceUrl: (piece: PieceCode) => string,
  ) {
    root.classList.add('board');
    const grid = document.createElement('div');
    grid.className = 'board-squares';
    for (let i = 0; i < 64; i++) {
      const cell = document.createElement('div');
      cell.className = 'sq';
      grid.append(cell);
    }
    this.piecesLayer = document.createElement('div');
    this.piecesLayer.className = 'board-pieces';
    root.append(grid, this.piecesLayer);
    this.layoutSquares();

    root.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    root.addEventListener('pointermove', (e) => this.onPointerMove(e));
    root.addEventListener('pointerup', (e) => this.onPointerUp(e));
    root.addEventListener('pointercancel', () => this.cancelDrag());
    root.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  /** Клетка → столбец и строка на экране с учётом стороны, с которой смотрит игрок. */
  private coords(square: string): { col: number; row: number } {
    const file = FILES.indexOf(square[0] ?? 'a');
    const rank = Number(square[1]) - 1;
    return this.view.orientation === 'white'
      ? { col: file, row: 7 - rank }
      : { col: 7 - file, row: rank };
  }

  private squareAt(clientX: number, clientY: number): string | null {
    const rect = this.root.getBoundingClientRect();
    const col = Math.floor(((clientX - rect.left) / rect.width) * 8);
    const row = Math.floor(((clientY - rect.top) / rect.height) * 8);
    if (col < 0 || col > 7 || row < 0 || row > 7) return null;
    return this.view.orientation === 'white'
      ? `${FILES[col]}${8 - row}`
      : `${FILES[7 - col]}${row + 1}`;
  }

  private layoutSquares(): void {
    this.squares.clear();
    const cells = this.root.querySelectorAll<HTMLElement>('.sq');
    for (let file = 0; file < 8; file++) {
      for (let rank = 0; rank < 8; rank++) {
        const square = `${FILES[file]}${rank + 1}`;
        const { col, row } = this.coords(square);
        const cell = cells[row * 8 + col];
        if (!cell) continue;
        cell.dataset.square = square;
        cell.classList.toggle('dark', (file + rank) % 2 === 0);
        cell.dataset.file = row === 7 ? (FILES[file] ?? '') : '';
        cell.dataset.rank = col === 0 ? String(rank + 1) : '';
        this.squares.set(square, cell);
      }
    }
  }

  private place(img: HTMLImageElement, square: string): void {
    const { col, row } = this.coords(square);
    img.style.transform = `translate(${col * 100}%, ${row * 100}%)`;
  }

  private createPiece(piece: PieceCode, square: string): HTMLImageElement {
    const img = document.createElement('img');
    img.className = 'piece';
    img.src = this.pieceUrl(piece);
    img.alt = piece;
    img.draggable = false;
    img.dataset.piece = piece;
    this.place(img, square);
    this.piecesLayer.append(img);
    return img;
  }

  /** Показать позицию. Фигура последнего хода переезжает плавно, остальное заменяется. */
  render(view: BoardView): void {
    const flipped = view.orientation !== this.view.orientation;
    this.view = view;
    if (flipped) this.layoutSquares();
    this.cancelDrag();
    this.selected = null;
    this.targetList = [];

    const old = this.pieces;
    const next = new Map<string, HTMLImageElement>();
    const last = view.lastMove;

    // Фигура, сделавшая последний ход, сохраняет свой элемент — так работает анимация.
    if (last && !flipped) {
      const mover = old.get(last.from);
      const piece = view.position.get(last.to);
      if (mover && piece && !view.position.has(last.from) && mover.dataset.piece?.[0] === piece[0]) {
        old.delete(last.from);
        old.get(last.to)?.remove();
        old.delete(last.to);
        if (mover.dataset.piece !== piece) {
          mover.src = this.pieceUrl(piece);
          mover.dataset.piece = piece;
        }
        this.place(mover, last.to);
        next.set(last.to, mover);
      }
    }

    for (const [square, piece] of view.position) {
      if (next.has(square)) continue;
      const existing = old.get(square);
      if (existing && existing.dataset.piece === piece && !flipped) {
        old.delete(square);
        this.place(existing, square);
        next.set(square, existing);
      } else {
        next.set(square, this.createPiece(piece, square));
      }
    }
    for (const img of old.values()) img.remove();
    this.pieces.clear();
    for (const [square, img] of next) this.pieces.set(square, img);

    this.paintHighlights();
  }

  setPieceUrl(pieceUrl: (piece: PieceCode) => string): void {
    this.pieceUrl = pieceUrl;
    for (const img of this.pieces.values()) img.src = pieceUrl(img.dataset.piece ?? '');
  }

  private paintHighlights(): void {
    const { lastMove, check, position } = this.view;
    for (const [square, cell] of this.squares) {
      cell.classList.toggle('last', square === lastMove?.from || square === lastMove?.to);
      cell.classList.toggle('check', square === check);
      cell.classList.toggle('selected', square === this.selected);
      const isTarget = this.targetList.includes(square);
      cell.classList.toggle('target', isTarget && !position.has(square));
      cell.classList.toggle('target-capture', isTarget && position.has(square));
    }
  }

  private select(square: string | null): void {
    this.selected = square;
    this.targetList = square ? this.handlers.targets(square) : [];
    this.paintHighlights();
  }

  private onPointerDown(e: PointerEvent): void {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const square = this.squareAt(e.clientX, e.clientY);
    if (!square) return;
    e.preventDefault();

    // Второе нажатие: клетка назначения для уже выбранной фигуры.
    if (this.selected && this.targetList.includes(square)) {
      const from = this.selected;
      this.select(null);
      this.handlers.onMove(from, square);
      return;
    }

    const img = this.pieces.get(square);
    if (!img || !this.handlers.canPick(square)) {
      this.select(null);
      return;
    }

    const wasSelected = this.selected === square;
    this.select(square);
    this.drag = {
      from: square,
      img,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      wasSelected,
      pointerId: e.pointerId,
    };
    this.root.setPointerCapture(e.pointerId);
  }

  private onPointerMove(e: PointerEvent): void {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < DRAG_THRESHOLD) return;
      drag.moved = true;
      drag.img.classList.add('dragging');
    }
    const rect = this.root.getBoundingClientRect();
    const size = rect.width / 8;
    const x = ((e.clientX - rect.left - size / 2) / size) * 100;
    const y = ((e.clientY - rect.top - size / 2) / size) * 100;
    drag.img.style.transform = `translate(${x}%, ${y}%)`;
  }

  private onPointerUp(e: PointerEvent): void {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    this.drag = null;
    drag.img.classList.remove('dragging');

    if (!drag.moved) {
      // Простое нажатие: первое выбирает фигуру, повторное снимает выбор.
      if (drag.wasSelected) this.select(null);
      return;
    }

    const square = this.squareAt(e.clientX, e.clientY);
    if (square && this.targetList.includes(square)) {
      this.select(null);
      this.handlers.onMove(drag.from, square);
      return;
    }
    // Бросили мимо: фигура возвращается, выбор остаётся.
    this.place(drag.img, drag.from);
  }

  private cancelDrag(): void {
    if (!this.drag) return;
    this.drag.img.classList.remove('dragging');
    this.place(this.drag.img, this.drag.from);
    this.drag = null;
  }
}
