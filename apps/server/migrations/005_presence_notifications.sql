-- Phase 6: presence and notifications.
CREATE TABLE user_presence (
  user_id       uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  manual_status text NOT NULL DEFAULT 'online' CHECK (manual_status IN ('online','away','dnd','invisible')),
  idle          boolean NOT NULL DEFAULT false,
  game          text CHECK (game IS NULL OR char_length(game) <= 120),
  last_seen_at  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind         text NOT NULL,
  title        text NOT NULL CHECK (char_length(title) <= 200),
  body         text CHECK (body IS NULL OR char_length(body) <= 500),
  actor_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  ref          jsonb NOT NULL DEFAULT '{}'::jsonb,
  collapse_key text,
  count        int NOT NULL DEFAULT 1,
  read_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications(user_id, created_at DESC);
CREATE INDEX notifications_unread_idx ON notifications(user_id) WHERE read_at IS NULL;
CREATE UNIQUE INDEX notifications_collapse ON notifications(user_id, collapse_key) WHERE read_at IS NULL AND collapse_key IS NOT NULL;
