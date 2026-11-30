-- Issued stream tickets (audit + per-lease issuance limits). The ticket itself is never stored.
CREATE TABLE stream_tickets (
  jti        uuid PRIMARY KEY,
  host_id    uuid NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  lease_id   uuid NOT NULL REFERENCES host_leases(id) ON DELETE CASCADE,
  user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  preset     text NOT NULL,
  ip         inet,
  issued_at  timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX stream_tickets_lease_idx ON stream_tickets(lease_id, issued_at DESC);
