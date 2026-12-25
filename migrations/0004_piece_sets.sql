-- Наборы фигур, загруженные администратором. Набор по умолчанию лежит в статике.
CREATE TABLE piece_sets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 12 картинок набора: wK, wQ, wR, wB, wN, wP и те же для чёрных.
CREATE TABLE piece_images (
  set_id TEXT NOT NULL,
  piece TEXT NOT NULL,
  svg TEXT NOT NULL,
  PRIMARY KEY (set_id, piece)
);
