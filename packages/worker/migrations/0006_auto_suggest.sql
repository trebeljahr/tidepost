-- Automatic suggestions from a paired helper (opt-in: settings key `auto_suggest`).
-- When a draft gets photos, the Worker queues a caption and an alt-text request for the helper,
-- a few seconds later so a batch of uploads becomes one request. Results stay suggestions.

-- A queued request is not handed out before this time (unix seconds). 0 = at once.
ALTER TABLE suggest_requests ADD COLUMN not_before INTEGER NOT NULL DEFAULT 0;
-- 1 when the Worker queued it on its own, 0 for a Suggest tap.
ALTER TABLE suggest_requests ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;

-- The latest alt-text suggestion for a photo, shown next to its input until used or dismissed.
ALTER TABLE items ADD COLUMN alt_suggestion TEXT;
