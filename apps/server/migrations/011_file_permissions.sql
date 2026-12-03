-- Per-player file permission. false = the player can open and run files but not create, edit or
-- delete them in the PC's personal folders; the host agent locks those folders for their turn.
ALTER TABLE host_access_grants ADD COLUMN can_change_files boolean NOT NULL DEFAULT true;
