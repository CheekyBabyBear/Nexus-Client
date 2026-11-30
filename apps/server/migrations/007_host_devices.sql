-- Phase 8: pairing a Windows PC (host agent) to a NEXUS host record.
CREATE TABLE host_pairing_codes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_id    uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  code_hash  bytea NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  attempts   int NOT NULL DEFAULT 0
);

-- The agent proves its identity with an Ed25519 key that never leaves the PC; we store only the public key.
CREATE TABLE host_devices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_id       uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  public_key    text NOT NULL,            -- base64 raw 32-byte Ed25519 public key
  machine_name  text,
  agent_version text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz,
  last_ip       inet,
  revoked_at    timestamptz
);
CREATE UNIQUE INDEX host_one_active_device ON host_devices(host_id) WHERE revoked_at IS NULL;
