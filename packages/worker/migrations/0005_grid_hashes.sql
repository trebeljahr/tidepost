-- Photo hashes of the account's own posts, kept across grid re-syncs so the duplicate check
-- also covers older posts that were loaded by scrolling the grid.
CREATE TABLE IF NOT EXISTS grid_hashes (
  id TEXT PRIMARY KEY,
  dhash TEXT NOT NULL
);
INSERT OR IGNORE INTO grid_hashes (id, dhash) SELECT id, dhash FROM grid WHERE dhash IS NOT NULL;
