-- Games discovered on each host by its agent (never hardcoded). app_id is text: shortcut ids are 64-bit.
CREATE TABLE steam_games (
  host_id      uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  app_id       text NOT NULL CHECK (app_id ~ '^[0-9]{1,20}$'),
  kind         text NOT NULL CHECK (kind IN ('steam','shortcut')),
  name         text NOT NULL,
  size_bytes   bigint,
  last_updated timestamptz,
  synced_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (host_id, app_id)
);
CREATE INDEX steam_games_name_idx ON steam_games(host_id, lower(name));

ALTER TABLE hosts ADD COLUMN current_game jsonb;
ALTER TABLE hosts ADD COLUMN library_synced_at timestamptz;
