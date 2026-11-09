-- AI suggestions (v1.1): paired helpers and the suggestion request queue.

-- Device-code pairing. The helper keeps device_code (only its hash is stored); the person types
-- user_code into Settings → AI and allows it with their passkey session. The token is minted when
-- the helper next polls, so no usable token is ever stored here.
CREATE TABLE pairings (
  id TEXT PRIMARY KEY,
  device_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL UNIQUE,  -- e.g. KQ7M-3XFD
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | allowed | claimed | denied
  token_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- One request per "Suggest" tap that goes to a paired helper. Browser-side providers never touch it.
-- status: queued | working | done | failed | canceled
CREATE TABLE suggest_requests (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL,             -- review | alt | draft
  note TEXT NOT NULL DEFAULT '',
  caption TEXT,                   -- the editor text when Suggest was tapped (may be unsaved)
  status TEXT NOT NULL DEFAULT 'queued',
  helper_id TEXT,                 -- api_tokens.id of the helper that took it
  result TEXT,                    -- JSON SuggestResult
  error TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX suggest_requests_status ON suggest_requests(status, created_at);

-- The latest caption suggestion, kept after it is taken or dismissed, so the approve step can say
-- when the caption is still the suggested text, unchanged.
ALTER TABLE posts ADD COLUMN last_suggestion TEXT;
