-- The in-app viewer for published posts: the caption and every carousel photo, not only the first.
-- children is JSON: [{ "id": "...", "mediaType": "IMAGE" | "VIDEO", "url": "..." }].
ALTER TABLE grid ADD COLUMN caption TEXT;
ALTER TABLE grid ADD COLUMN children TEXT;
-- Fill the new columns on the next cron run instead of waiting up to six hours.
INSERT OR REPLACE INTO settings (key, value) VALUES ('grid_dirty', '1');
