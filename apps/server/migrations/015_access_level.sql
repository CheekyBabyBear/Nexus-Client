-- Who can use a PC: 'private' = only people given access (default), 'friends' = every friend of the owner,
-- 'public' = any signed-in user. Explicit grants still apply on top and take precedence (e.g. to give
-- one friend file access, or to restrict one friend to view-only).
ALTER TABLE hosts ADD COLUMN access_level text NOT NULL DEFAULT 'private' CHECK (access_level IN ('private', 'friends', 'public'));
CREATE INDEX hosts_public_idx ON hosts (created_at) WHERE access_level = 'public';
