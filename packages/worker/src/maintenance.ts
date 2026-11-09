// Daily token refresh and the profile-grid mirror. Both run from the same cron as the publisher.
import { mentionsIn } from "@starter/shared/people";
import type { Env } from "./env";
import { Graph, GraphError, type FetchLike, type MediaItem } from "./graph";
import { deleteSetting, getAccount, getSetting, setSetting } from "./settings";

const DAY = 86400;
/** Refresh once a day after the token is a day old (Meta: refreshable after 24 h, lives 60 days). */
export const REFRESH_EVERY_S = DAY;
const GRID_EVERY_S = 6 * 3600;
const GRID_SIZE = 30;

export async function refreshTokenIfDue(env: Env, now: number, fetcher?: FetchLike): Promise<"refreshed" | "skipped" | "failed"> {
  const account = await getAccount(env);
  if (!account) return "skipped";
  if (now - account.refreshedAt < REFRESH_EVERY_S) return "skipped";
  const lastTry = Number((await getSetting(env, "ig_refresh_tried_at")) ?? 0);
  if (now - lastTry < 3600) return "skipped"; // at most one attempt per hour after a failure
  await setSetting(env, "ig_refresh_tried_at", String(now));
  try {
    const { accessToken, expiresIn } = await new Graph(account.token, env.GRAPH_BASE, fetcher).refresh();
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ig_token', ?)").bind(accessToken),
      env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ig_refreshed_at', ?)").bind(String(now)),
      env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ig_expires_at', ?)").bind(String(now + expiresIn)),
    ]);
    await deleteSetting(env, "ig_refresh_error");
    return "refreshed";
  } catch (e) {
    await setSetting(env, "ig_refresh_error", e instanceof GraphError ? e.message : String(e));
    return "failed";
  }
}

/** Mirror avatar and the latest posts (images, carousel photos, captions; no counts) for the grid and the post viewer. */
export async function syncGrid(env: Env, now: number, fetcher?: FetchLike, force = false): Promise<boolean> {
  const account = await getAccount(env);
  if (!account) return false;
  const last = Number((await getSetting(env, "grid_synced_at")) ?? 0);
  const dirty = (await getSetting(env, "grid_dirty")) === "1";
  if (!force && !dirty && now - last < GRID_EVERY_S) return false;
  const graph = new Graph(account.token, env.GRAPH_BASE, fetcher);
  const [profile, page] = await Promise.all([graph.profile(), graph.mediaPage(account.userId, GRID_SIZE)]);
  // Re-syncing resets the grid to the newest page; older pages load again as the person scrolls.
  const stmts = [env.DB.prepare("DELETE FROM grid"), ...gridInserts(env, page.items, 0)];
  stmts.push(
    page.after
      ? env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('grid_after', ?)").bind(page.after)
      : env.DB.prepare("DELETE FROM settings WHERE key = 'grid_after'"),
  );
  stmts.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('grid_synced_at', ?)").bind(String(now)));
  stmts.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('grid_dirty', '0')"));
  stmts.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ig_avatar', ?)").bind(profile.profile_picture_url ?? ""));
  if (profile.username) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ig_username', ?)").bind(profile.username));
  await env.DB.batch(stmts);
  return true;
}

/** A photo's address: a video's still for videos, the image itself otherwise. */
const imageOf = (m: { media_type: string; media_url?: string; thumbnail_url?: string }): string | null =>
  m.media_type === "VIDEO" ? (m.thumbnail_url ?? null) : (m.media_url ?? null);

/** Carousel photos as stored in grid.children; null for single posts. */
export function childrenJson(m: MediaItem): string | null {
  const list = m.children?.data;
  if (!list?.length) return null;
  return JSON.stringify(list.map((c) => ({ id: c.id, mediaType: c.media_type, url: imageOf(c) })));
}

/**
 * Insert grid rows from `start`; photo hashes come from grid_hashes, which survives re-syncs.
 * The usernames each caption @mentions also go to grid_mentions, which survives re-syncs, for the people list.
 */
function gridInserts(env: Env, items: MediaItem[], start: number): D1PreparedStatement[] {
  return items.flatMap((m, i) => {
    const at = m.timestamp ? Math.floor(Date.parse(m.timestamp) / 1000) || 0 : 0;
    return [
      env.DB.prepare(
        "INSERT OR IGNORE INTO grid (id, position, media_type, image_url, permalink, timestamp, caption, children, dhash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT dhash FROM grid_hashes WHERE id = ?))",
      ).bind(m.id, start + i, m.media_type, imageOf(m), m.permalink ?? null, m.timestamp ?? null, m.caption ?? null, childrenJson(m), m.id),
      ...mentionsIn(m.caption ?? "").map((u) => env.DB.prepare("INSERT OR IGNORE INTO grid_mentions (media_id, username, at) VALUES (?, ?, ?)").bind(m.id, u, at)),
    ];
  });
}

/** Load the next page of older posts into the grid mirror. Returns the new rows; done when there are no more. */
export async function loadMoreGrid(env: Env, fetcher?: FetchLike): Promise<{ added: number; done: boolean }> {
  const account = await getAccount(env);
  const after = await getSetting(env, "grid_after");
  if (!account || !after) return { added: 0, done: true };
  const page = await new Graph(account.token, env.GRAPH_BASE, fetcher).mediaPage(account.userId, GRID_SIZE, after);
  const start = ((await env.DB.prepare("SELECT MAX(position) AS p FROM grid").first<{ p: number | null }>())?.p ?? -1) + 1;
  const stmts = gridInserts(env, page.items, start);
  // Only move the cursor if no other request moved it meanwhile.
  stmts.push(
    page.after
      ? env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'grid_after' AND value = ?").bind(page.after, after)
      : env.DB.prepare("DELETE FROM settings WHERE key = 'grid_after' AND value = ?").bind(after),
  );
  await env.DB.batch(stmts);
  return { added: page.items.length, done: !page.after };
}

/** Drop sign-in challenges nobody finished. */
export async function cleanup(env: Env, now: number): Promise<void> {
  await env.DB.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now).run();
}
