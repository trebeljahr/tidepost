// Guardrails for the photo store (Workers KV): a total size limit, a limit on unpublished
// posts, a meter for Settings and API clients, and a daily sweep of photos no post points to.
// One deploy serves one person, but a leaked API token or a bug should not fill the account.
import type { Env } from "./env";
import { getSetting, setSetting } from "./settings";
import { HttpError, rowsOf } from "./util";

const MB = 1024 * 1024;
export const DEFAULT_LIMIT_MB = 500;
export const DEFAULT_MAX_OPEN_POSTS = 200;
/** Share of the limit at which Settings and `/api/due` start warning. */
export const WARN_AT = 0.8;
const SWEEP_EVERY_S = 86400;
/** A photo is written to KV a moment before its row; never sweep anything that young. */
const SWEEP_MIN_AGE_S = 86400;
/** KV deletes per sweep: stays inside the invocation's subrequest budget and the free plan's write limit. */
const SWEEP_MAX_DELETES = 40;

function positive(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const limitBytes = (env: Env): number => Math.round(positive(env.STORAGE_LIMIT_MB, DEFAULT_LIMIT_MB) * MB);
export const maxOpenPosts = (env: Env): number => Math.floor(positive(env.MAX_OPEN_POSTS, DEFAULT_MAX_OPEN_POSTS));

export interface StorageUse {
  usedBytes: number;
  limitBytes: number;
  openPosts: number;
  maxOpenPosts: number;
  /** True from WARN_AT of either limit. */
  nearlyFull: boolean;
}

/** The two counts behind `StorageUse`, as statements for a `DB.batch`. Read with `storageFrom`. */
export function storageQueries(env: Env): [D1PreparedStatement, D1PreparedStatement] {
  return [
    env.DB.prepare(
      "SELECT COALESCE(SUM(CASE WHEN kv_key IS NOT NULL THEN bytes ELSE 0 END), 0) + COALESCE(SUM(CASE WHEN original_key IS NOT NULL THEN original_bytes ELSE 0 END), 0) AS n FROM items",
    ),
    env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE status IN ('draft', 'approved', 'failed', 'needs_approval', 'publishing')"),
  ];
}

export function storageFrom(env: Env, bytes: D1Result | undefined, posts: D1Result | undefined): StorageUse {
  const usedBytes = rowsOf<{ n: number | null }>(bytes)[0]?.n ?? 0;
  const openPosts = rowsOf<{ n: number | null }>(posts)[0]?.n ?? 0;
  const limit = limitBytes(env);
  const maxPosts = maxOpenPosts(env);
  return { usedBytes, limitBytes: limit, openPosts, maxOpenPosts: maxPosts, nearlyFull: usedBytes >= limit * WARN_AT || openPosts >= maxPosts * WARN_AT };
}

export async function storageUse(env: Env): Promise<StorageUse> {
  const [bytes, posts] = await env.DB.batch(storageQueries(env));
  return storageFrom(env, bytes, posts);
}

const mb = (n: number): string => `${n < 10 * MB ? (n / MB).toFixed(1) : Math.round(n / MB)} MB`;

/** Throws 507 when `adding` more bytes would pass the limit. */
export async function assertRoom(env: Env, adding: number): Promise<void> {
  if (adding <= 0) return;
  const use = await storageUse(env);
  if (use.usedBytes + adding > use.limitBytes) {
    throw new HttpError(
      507,
      `Photo storage is full: ${mb(use.usedBytes)} of ${mb(use.limitBytes)} used. Publish or delete drafts first, or raise STORAGE_LIMIT_MB.`,
    );
  }
}

/** Throws 429 when there are already as many unpublished posts as allowed. */
export async function assertPostRoom(env: Env): Promise<void> {
  const use = await storageUse(env);
  if (use.openPosts >= use.maxOpenPosts) {
    throw new HttpError(429, `There are already ${use.openPosts} unpublished posts, the most allowed. Publish or delete some first, or raise MAX_OPEN_POSTS.`);
  }
}

/** Metadata stored with every photo; `at` lets the sweep leave young photos alone. */
export const photoMeta = (postId: string, now: number, extra: Record<string, string> = {}): Record<string, string | number> => ({ postId, at: now, ...extra });

/** Once a day: delete photos in KV that no item points to and that are older than a day. */
export async function sweepOrphans(env: Env, now: number): Promise<number> {
  const last = Number((await getSetting(env, "orphans_swept_at")) ?? 0);
  if (now - last < SWEEP_EVERY_S) return 0;
  await setSetting(env, "orphans_swept_at", String(now));
  const { results } = await env.DB.prepare("SELECT kv_key, original_key FROM items WHERE kv_key IS NOT NULL OR original_key IS NOT NULL").all<{
    kv_key: string | null;
    original_key: string | null;
  }>();
  const used = new Set<string>();
  for (const r of results) {
    if (r.kv_key) used.add(r.kv_key);
    if (r.original_key) used.add(r.original_key);
  }
  let deleted = 0;
  for (const prefix of ["photo/", "original/"]) {
    let cursor: string | undefined;
    do {
      const page: KVNamespaceListResult<{ at?: number }> = await env.PHOTOS.list<{ at?: number }>({ prefix, cursor });
      for (const key of page.keys) {
        if (deleted >= SWEEP_MAX_DELETES) return deleted;
        const at = key.metadata?.at;
        // Photos stored before this sweep existed carry no date: leave them, they are counted in Settings anyway.
        if (used.has(key.name) || typeof at !== "number" || now - at < SWEEP_MIN_AGE_S) continue;
        await env.PHOTOS.delete(key.name);
        deleted++;
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  if (deleted) console.log("orphan sweep", deleted);
  return deleted;
}
