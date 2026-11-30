-- Phase 5: voice room membership as reported by the LiveKit SFU (webhooks), used for UI and presence.
CREATE TABLE voice_participants (
  room       text NOT NULL,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room, user_id)
);
CREATE INDEX voice_participants_user_idx ON voice_participants(user_id);
