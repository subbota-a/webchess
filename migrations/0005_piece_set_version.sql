-- Когда набор меняли в последний раз. Попадает в адрес картинок, чтобы
-- браузеры игроков не показывали старые фигуры из своего запаса.
ALTER TABLE piece_sets ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
