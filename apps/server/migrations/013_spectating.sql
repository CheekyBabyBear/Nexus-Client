-- Spectating: other players with access to a PC can watch the current player's stream, view only.
-- The owner turns it on per PC (hosts.allow_spectators); the player can turn it off for their turn.
ALTER TABLE hosts DROP CONSTRAINT IF EXISTS hosts_allow_spectators_check;
ALTER TABLE host_leases ADD COLUMN allow_watchers boolean NOT NULL DEFAULT true;
ALTER TABLE stream_tickets ADD COLUMN kind text NOT NULL DEFAULT 'play' CHECK (kind IN ('play', 'watch'));
