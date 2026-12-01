-- Whole PC launcher: apps the agent found in the PC's Start Menu and on its desktops (never
-- hardcoded, never a path typed in a browser), and which of them the owner shows in the launcher.
CREATE TABLE host_apps (
  host_id   uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  app_key   text NOT NULL CHECK (app_key ~ '^[0-9a-f]{16}$'),
  name      text NOT NULL,
  folder    text,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (host_id, app_key)
);

ALTER TABLE hosts ADD COLUMN launcher_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE hosts ADD COLUMN launcher_theme text NOT NULL DEFAULT 'nexus' CHECK (launcher_theme IN ('nexus','geforce','steam'));
ALTER TABLE hosts ADD COLUMN launcher_apps text[] NOT NULL DEFAULT '{}';
ALTER TABLE hosts ADD COLUMN apps_synced_at timestamptz;
