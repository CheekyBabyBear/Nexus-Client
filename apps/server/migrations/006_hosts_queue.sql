-- Phase 7: Windows hosts, explicit access grants, the FIFO player queue and the single-player host lease.
CREATE TABLE hosts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name               text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 50),
  -- ONE ACTIVE PLAYER PER HOST. The CHECK makes this a database-level guarantee; raising it
  -- requires a deliberate future migration (and agent support for parallel sessions).
  capacity           int  NOT NULL DEFAULT 1 CHECK (capacity = 1),
  queue_paused       boolean NOT NULL DEFAULT false,
  maintenance        boolean NOT NULL DEFAULT false,
  allow_spectators   boolean NOT NULL DEFAULT false CHECK (allow_spectators = false), -- not supported yet: no spectators
  steam_enabled      boolean NOT NULL DEFAULT true,
  desktop_enabled    boolean NOT NULL DEFAULT true,
  offer_timeout_sec  int CHECK (offer_timeout_sec IS NULL OR offer_timeout_sec BETWEEN 15 AND 600),
  grace_sec          int CHECK (grace_sec IS NULL OR grace_sec BETWEEN 10 AND 900),
  agent_connected    boolean NOT NULL DEFAULT false,
  agent_last_seen_at timestamptz,
  agent_info         jsonb NOT NULL DEFAULT '{}'::jsonb,
  needs_attention    text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hosts_owner_idx ON hosts(owner_id);

-- Friendship never implies access. Only the host owner creates grants.
CREATE TABLE host_access_grants (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_id        uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  can_view       boolean NOT NULL DEFAULT true,
  can_input      boolean NOT NULL DEFAULT true,
  can_controller boolean NOT NULL DEFAULT true,
  granted_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at     timestamptz,
  revoked_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX host_access_live ON host_access_grants(host_id, user_id) WHERE revoked_at IS NULL;

CREATE TABLE queue_entries (
  id               bigserial PRIMARY KEY,          -- monotonic: FIFO order
  host_id          uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode             text NOT NULL CHECK (mode IN ('steam','desktop')),
  status           text NOT NULL DEFAULT 'waiting'
                   CHECK (status IN ('waiting','offered','playing','left','removed','declined','expired','served')),
  joined_at        timestamptz NOT NULL DEFAULT now(),
  ended_at         timestamptz,
  end_reason       text
);
-- No duplicate entries: one live entry per user per host.
CREATE UNIQUE INDEX queue_one_live_entry ON queue_entries(host_id, user_id) WHERE status IN ('waiting','offered','playing');
CREATE INDEX queue_waiting_idx ON queue_entries(host_id, id) WHERE status = 'waiting';

CREATE TABLE host_leases (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_id           uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  user_id           uuid REFERENCES users(id) ON DELETE SET NULL,
  queue_entry_id    bigint REFERENCES queue_entries(id) ON DELETE SET NULL,
  slot              int  NOT NULL DEFAULT 0 CHECK (slot = 0),
  mode              text NOT NULL CHECK (mode IN ('steam','desktop')),
  state             text NOT NULL CHECK (state IN ('offered','starting','active','grace','ending','ended')),
  permissions       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  offer_expires_at  timestamptz,
  accepted_at       timestamptz,
  started_at        timestamptz,
  last_heartbeat_at timestamptz,
  expires_at        timestamptz,     -- heartbeat deadline while active
  grace_until       timestamptz,
  ending_since      timestamptz,
  ended_at          timestamptz,
  end_reason        text,
  cleanup           jsonb
);
-- THE host lock: at most one live lease per host slot. Two concurrent offers/accepts cannot both commit.
CREATE UNIQUE INDEX host_one_live_lease ON host_leases(host_id, slot) WHERE state IN ('offered','starting','active','grace','ending');
CREATE INDEX host_leases_user_idx ON host_leases(user_id) WHERE state <> 'ended';
CREATE INDEX host_leases_history_idx ON host_leases(host_id, ended_at DESC) WHERE state = 'ended';

-- Anti-churn: after leaving/declining/missing an offer, a user waits before re-joining (and re-joins at the back).
CREATE TABLE queue_cooldowns (
  host_id uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  until   timestamptz NOT NULL,
  reason  text NOT NULL,
  PRIMARY KEY (host_id, user_id)
);

ALTER TABLE parties ADD CONSTRAINT parties_host_fk FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE SET NULL;
ALTER TABLE invitations ADD CONSTRAINT invitations_host_fk FOREIGN KEY (host_id) REFERENCES hosts(id) ON DELETE CASCADE;
