-- Список партий. Ходы и ключи здесь не хранятся.
CREATE TABLE games (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_move_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  ply INTEGER NOT NULL DEFAULT 0
);

-- Счётчик неудачных попыток входа администратора.
CREATE TABLE login_attempts (
  ip TEXT PRIMARY KEY,
  fails INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
