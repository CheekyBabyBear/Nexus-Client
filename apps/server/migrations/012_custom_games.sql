-- Games the PC's owner lists by ID in the host agent ("nexus-host-agent games add"). Only the ID's
-- numeric form reaches the server; the program's path stays on the PC.
ALTER TABLE steam_games DROP CONSTRAINT IF EXISTS steam_games_kind_check;
ALTER TABLE steam_games ADD CONSTRAINT steam_games_kind_check CHECK (kind IN ('steam','shortcut','custom'));
