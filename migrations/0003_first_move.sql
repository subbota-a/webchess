-- Время первого хода: от него считается продолжительность партии.
ALTER TABLE games ADD COLUMN first_move_at INTEGER;
