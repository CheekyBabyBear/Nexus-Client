-- Phase 2: accounts, sessions, email tokens, profiles, settings, audit log.
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email             citext NOT NULL UNIQUE,
  username          citext NOT NULL UNIQUE CHECK (username ~ '^[A-Za-z0-9_]{3,20}$'),
  display_name      text   NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 40),
  password_hash     text   NOT NULL,
  email_verified_at timestamptz,
  avatar_key        text,
  bio               text   CHECK (bio IS NULL OR char_length(bio) <= 300),
  is_admin          boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_settings (
  user_id              uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  -- who can see the full profile (bio, groups, friends list)
  profile_visibility   text NOT NULL DEFAULT 'friends' CHECK (profile_visibility IN ('everyone','friends','nobody')),
  -- who can see online status
  presence_visibility  text NOT NULL DEFAULT 'friends' CHECK (presence_visibility IN ('everyone','friends','nobody')),
  -- whether "In game: X" / queue / streaming activity is shared with those who can see presence
  share_activity       boolean NOT NULL DEFAULT false,
  read_receipts        boolean NOT NULL DEFAULT true,
  allow_friend_requests boolean NOT NULL DEFAULT true,
  theme                text NOT NULL DEFAULT 'nexus' CHECK (theme IN ('nexus','geforce','steam')),
  performance_mode     text NOT NULL DEFAULT 'eco' CHECK (performance_mode IN ('eco','balanced','quality')),
  stream_resolution    text NOT NULL DEFAULT '720p' CHECK (stream_resolution IN ('480p','720p','1080p','1440p','4k')),
  stream_fps           int  NOT NULL DEFAULT 30 CHECK (stream_fps IN (30,60,120)),
  push_to_talk         boolean NOT NULL DEFAULT false,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- One row per signed-in device. The refresh token itself is never stored, only its SHA-256.
CREATE TABLE sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash       bytea NOT NULL UNIQUE,
  prev_refresh_hash  bytea,
  rotated_at         timestamptz,
  user_agent         text,
  ip                 inet,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_used_at       timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz,
  revoke_reason      text
);
CREATE INDEX sessions_user_idx ON sessions(user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_prev_hash_idx ON sessions(prev_refresh_hash);

CREATE TABLE email_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('verify','reset')),
  token_hash  bytea NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_tokens_user_idx ON email_tokens(user_id, kind);

-- Short-lived, single-use tickets used to authenticate WebSocket upgrades.
CREATE TABLE ws_tickets (
  ticket_hash bytea PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id  uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL
);

CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  event      text NOT NULL,
  ip         inet,
  meta       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_user_idx ON audit_log(user_id, created_at DESC);
