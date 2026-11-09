-- "Connect an app": the pairing flow serves any app, not only AI helpers. The app asks for
-- scopes when it starts; the person sees them on the Allow page.
ALTER TABLE pairings ADD COLUMN scopes TEXT NOT NULL DEFAULT 'suggest';
