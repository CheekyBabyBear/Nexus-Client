-- Phase 4: groups, gaming parties, conversations (DM / group / party), messages, invitations.
CREATE TABLE groups (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 50),
  description        text CHECK (description IS NULL OR char_length(description) <= 300),
  avatar_key         text,
  owner_id           uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  members_can_invite boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE group_members (
  group_id  uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role      text NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX group_members_user_idx ON group_members(user_id);
CREATE UNIQUE INDEX group_one_owner ON group_members(group_id) WHERE role = 'owner';

-- A party is a short-lived gaming get-together: its own chat and voice room, optionally
-- spun up from a group and optionally attached to a host queue. Distinct from groups.
CREATE TABLE parties (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 50),
  owner_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  group_id   uuid REFERENCES groups(id) ON DELETE SET NULL,
  host_id    uuid,
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at  timestamptz
);

CREATE TABLE party_members (
  party_id  uuid NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role      text NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (party_id, user_id)
);
CREATE INDEX party_members_user_idx ON party_members(user_id);

CREATE TABLE conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL CHECK (kind IN ('dm','group','party')),
  dm_key          text UNIQUE,
  group_id        uuid UNIQUE REFERENCES groups(id) ON DELETE CASCADE,
  party_id        uuid UNIQUE REFERENCES parties(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz,
  CHECK ((kind='dm' AND dm_key IS NOT NULL) OR (kind='group' AND group_id IS NOT NULL) OR (kind='party' AND party_id IS NOT NULL))
);

CREATE TABLE conversation_members (
  conversation_id      uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_message_id bigint NOT NULL DEFAULT 0,
  joined_at            timestamptz NOT NULL DEFAULT now(),
  muted                boolean NOT NULL DEFAULT false,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX conversation_members_user_idx ON conversation_members(user_id);

CREATE TABLE messages (
  id              bigserial PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  kind            text NOT NULL DEFAULT 'text' CHECK (kind IN ('text','image','system')),
  body            text CHECK (body IS NULL OR char_length(body) <= 4000),
  attachment_key  text,
  attachment_w    int,
  attachment_h    int,
  client_id       text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz
);
CREATE INDEX messages_conv_idx ON messages(conversation_id, id DESC);
CREATE UNIQUE INDEX messages_client_id ON messages(conversation_id, sender_id, client_id) WHERE client_id IS NOT NULL;

CREATE TABLE invitations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('group','party','voice','queue','session')),
  from_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id    uuid REFERENCES groups(id) ON DELETE CASCADE,
  party_id    uuid REFERENCES parties(id) ON DELETE CASCADE,
  host_id     uuid,
  voice_room  text,
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','expired','revoked')),
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz
);
CREATE INDEX invitations_to_idx ON invitations(to_id) WHERE status = 'pending';
CREATE UNIQUE INDEX invitations_pending_unique ON invitations(kind, to_id, coalesce(group_id, party_id, host_id), coalesce(voice_room, ''))
  WHERE status = 'pending';
