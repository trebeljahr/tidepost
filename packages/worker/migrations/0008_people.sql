-- People tagged on photos (Instagram `user_tags`): JSON [{"username","x","y"}], x and y 0..1 from
-- the photo's top left. NULL when nobody is tagged.
ALTER TABLE items ADD COLUMN user_tags TEXT;
-- People a paired helper or app suggests for this post: JSON [{"username","itemId"?,"x"?,"y"?,"reason"?}].
-- Shown in the editor as tags to place; never applied by itself.
ALTER TABLE posts ADD COLUMN people_suggestion TEXT;
-- Usernames @mentioned in the captions of the account's own posts, for the people list. Rows
-- survive grid re-syncs like grid_hashes, so posts loaded by scrolling further back still count.
CREATE TABLE IF NOT EXISTS grid_mentions (
  media_id TEXT NOT NULL,
  username TEXT NOT NULL,
  at INTEGER NOT NULL,           -- the post's time, unix seconds
  PRIMARY KEY (media_id, username)
);
