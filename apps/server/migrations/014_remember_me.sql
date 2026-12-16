-- "Remember me" on sign-in. A remembered session keeps its cookie for REFRESH_TOKEN_TTL_DAYS so the site
-- signs back in by itself; an unremembered one gets a browser-session cookie that is gone when the browser closes.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS remember boolean NOT NULL DEFAULT true;
