import { MAX_ALT, MAX_BYTES, MAX_ITEMS, MAX_ORIGINAL_BYTES, isAspect, postProblems } from "@starter/shared/limits";
import { type PersonSeen, cleanPeopleSuggestion, mentionsIn, parseTags, rankPeople, readTags } from "@starter/shared/people";
import { type Principal, authenticate, hasScope, requireScope, requireSession } from "./auth";
import type { Env } from "./env";
import { Graph, GraphError } from "./graph";
import { loadMoreGrid, syncGrid } from "./maintenance";
import { authorizeUrl, loginConfigured, storeAccount } from "./instagram-login";
import { photoResponse } from "./media";
import { deletePhotos, resetForRetry } from "./publisher";
import { accountFrom, accountQuery, getAccount, getSetting, setSetting, settingsFrom, settingsQuery } from "./settings";
import { assertPostRoom, assertRoom, photoMeta, storageFrom, storageQueries } from "./storage";
import { openFrom, openSuggestionsQuery, scheduleAutoSuggest } from "./suggest";
import { HttpError, json, newId, nowSec, readJson, rowsOf } from "./util";

interface PostDb {
  id: string;
  status: string;
  caption: string;
  suggestion: string | null;
  last_suggestion: string | null;
  people_suggestion: string | null;
  aspect: string;
  scheduled_at: number | null;
  version: number;
  approved_version: number | null;
  permalink: string | null;
  error: string | null;
  source: string;
  created_at: number;
  updated_at: number;
  published_at: number | null;
}

interface ItemDb {
  id: string;
  post_id: string;
  position: number;
  kv_key: string | null;
  width: number;
  height: number;
  bytes: number;
  alt_text: string;
  dhash: string | null;
  original_key: string | null;
  original_type: string | null;
  original_bytes: number | null;
  crop_offset: number | null;
  alt_suggestion: string | null;
  user_tags: string | null;
  crop_zoom: number | null;
  crop_cross: number | null;
}

type Open = { mode: string; status: "queued" | "working" }[];

const EDITABLE = new Set(["draft", "approved", "failed", "needs_approval"]);

async function loadPost(env: Env, id: string): Promise<PostDb> {
  const post = await env.DB.prepare("SELECT * FROM posts WHERE id = ?").bind(id).first<PostDb>();
  if (!post) throw new HttpError(404, "No such post.");
  return post;
}

/** The posts /api/posts lists, newest first. Also a subquery, so their photos load in the same batch. */
const RECENT_POSTS = "FROM posts ORDER BY COALESCE(scheduled_at, created_at) DESC LIMIT 500";

/**
 * The photos of the posts whose ids `postIds` selects (`"?"` with one id bound, or a subquery),
 * in order. A subquery instead of a list of ids: D1 takes at most 100 bound values per query.
 */
function itemsQuery(env: Env, postIds: string, ...binds: string[]): D1PreparedStatement {
  return env.DB.prepare(
    `SELECT id, post_id, position, kv_key, width, height, bytes, alt_text, dhash, original_key, original_type, original_bytes, crop_offset, crop_zoom, crop_cross, alt_suggestion, user_tags FROM items WHERE post_id IN (${postIds}) ORDER BY position`,
  ).bind(...binds);
}

async function itemsOf(env: Env, postId: string): Promise<ItemDb[]> {
  return (await itemsQuery(env, "?", postId).all<ItemDb>()).results;
}

function byPost(items: ItemDb[]): Map<string, ItemDb[]> {
  const map = new Map<string, ItemDb[]>();
  for (const r of items) map.set(r.post_id, [...(map.get(r.post_id) ?? []), r]);
  return map;
}

function present(p: PostDb, items: ItemDb[], open: Open = []) {
  return {
    id: p.id,
    status: p.status,
    caption: p.caption,
    suggestion: p.suggestion,
    lastSuggestion: p.last_suggestion,
    peopleSuggestion: readPeopleSuggestion(p.people_suggestion),
    aspect: p.aspect,
    scheduledAt: p.scheduled_at,
    version: p.version,
    approved: p.status === "approved" && p.approved_version === p.version,
    permalink: p.permalink,
    error: p.error,
    source: p.source,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    publishedAt: p.published_at,
    items: items.map((i) => ({
      id: i.id,
      position: i.position,
      width: i.width,
      height: i.height,
      bytes: i.bytes,
      altText: i.alt_text,
      dhash: i.dhash,
      hasPhoto: !!i.kv_key,
      original: i.original_key ? { type: i.original_type ?? "image/jpeg", bytes: i.original_bytes ?? 0 } : null,
      cropOffset: i.crop_offset,
      altSuggestion: i.alt_suggestion,
      userTags: readTags(i.user_tags),
      cropZoom: i.crop_zoom,
      cropCross: i.crop_cross,
    })),
    /** Suggestion requests a helper has not answered yet: queued (waiting for a helper) or working. */
    suggesting: open,
    problems: postProblems(p.caption, items),
  };
}

function readPeopleSuggestion(json: string | null) {
  if (!json) return null;
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) && list.length ? list : null;
  } catch {
    return null;
  }
}

/** One post as the API shows it, with its photos and open suggestion requests, in one round trip. */
async function postView(env: Env, id: string): Promise<ReturnType<typeof present>> {
  const [post, items, open] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM posts WHERE id = ?").bind(id),
    itemsQuery(env, "?", id),
    openSuggestionsQuery(env, "?", id),
  ]);
  const p = rowsOf<PostDb>(post)[0];
  if (!p) throw new HttpError(404, "No such post.");
  return present(p, rowsOf<ItemDb>(items), openFrom(open).get(id));
}

async function postResponse(env: Env, id: string): Promise<Response> {
  return json(await postView(env, id));
}

/** Read width and height from a baseline or progressive JPEG's SOF marker. */
export function jpegSize(buf: Uint8Array): { width: number; height: number } | null {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = (buf[i + 2] << 8) | buf[i + 3];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (buf[i + 5] << 8) | buf[i + 6], width: (buf[i + 7] << 8) | buf[i + 8] };
    }
    i += 2 + len;
  }
  return null;
}

/** JPEG, PNG or WebP by their magic bytes: the formats every browser can decode for cropping again. */
export function imageType(buf: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | null {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  const tag = (o: number) => String.fromCharCode(buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!);
  if (buf.length >= 12 && tag(0) === "RIFF" && tag(8) === "WEBP") return "image/webp";
  return null;
}

function numberHeader(req: Request, name: string, lo: number, hi: number): number | null {
  const raw = req.headers.get(name);
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null;
}

/**
 * Where the editor put the crop box, so the photo can be cropped again from there:
 * `x-crop-offset` and `x-crop-cross` its position (0..1), `x-crop-zoom` its size (1 = largest).
 * Each is null when absent or invalid.
 */
function cropOf(req: Request): [offset: number | null, zoom: number | null, cross: number | null] {
  return [numberHeader(req, "x-crop-offset", 0, 1), numberHeader(req, "x-crop-zoom", 1, 10), numberHeader(req, "x-crop-cross", 0, 1)];
}

/** Any edit drops the approval: what was approved is no longer what would be published. */
async function bump(env: Env, id: string, now: number) {
  await env.DB.prepare(
    "UPDATE posts SET version = version + 1, approved_version = NULL, status = CASE WHEN status IN ('approved','failed','needs_approval') THEN 'draft' ELSE status END, updated_at = ? WHERE id = ?",
  )
    .bind(now, id)
    .run();
}

function assertEditable(p: PostDb) {
  if (!EDITABLE.has(p.status)) throw new HttpError(409, p.status === "publishing" ? "This post is being published right now." : "This post is already published.");
}

/**
 * Optional precondition for edits made offline: the client sends the version it last saw, and
 * a post that changed since answers 409 with `conflict: true` instead of being overwritten.
 */
function assertVersion(p: PostDb, expected: unknown) {
  if (expected === undefined || expected === null || expected === "") return;
  const n = Number(expected);
  if (!Number.isInteger(n)) throw new HttpError(400, "ifVersion must be a whole number.");
  if (n !== p.version) throw new HttpError(409, "This post changed on the server since this edit was made.", { conflict: true, version: p.version });
}

export async function handleApi(env: Env, req: Request, path: string): Promise<Response> {
  const principal = await authenticate(env, req);
  // Remember the public origin; the cron needs it to build image URLs for Meta. This runs beside
  // the call's own queries instead of before them, and still finishes before the answer goes out.
  const [res, remembered] = await Promise.allSettled([
    apiRoute(env, req, path, principal),
    principal.kind === "session" ? rememberOrigin(env, new URL(req.url).origin) : null,
  ]);
  if (remembered.status === "rejected") throw remembered.reason;
  if (res.status === "rejected") throw res.reason;
  return res.value;
}

async function rememberOrigin(env: Env, origin: string): Promise<void> {
  if (origin.startsWith("http://localhost") || origin.startsWith("http://127.")) return;
  if ((await getSetting(env, "public_origin")) !== origin) await setSetting(env, "public_origin", origin);
}

async function apiRoute(env: Env, req: Request, path: string, principal: Principal): Promise<Response> {
  const now = nowSec();
  const m = req.method;

  if (path === "/api/state" && m === "GET") return state(env, principal, now, new URL(req.url).origin);
  if (path === "/api/due" && m === "GET") {
    requireScope(principal, "read");
    return due(env, now);
  }

  if (path === "/api/posts" && m === "GET") {
    requireScope(principal, "read");
    const [posts, itemRows, openRows] = await env.DB.batch([
      env.DB.prepare(`SELECT * ${RECENT_POSTS}`),
      itemsQuery(env, `SELECT id ${RECENT_POSTS}`),
      openSuggestionsQuery(env, `SELECT id ${RECENT_POSTS}`),
    ]);
    const items = byPost(rowsOf<ItemDb>(itemRows));
    const open = openFrom(openRows);
    return json({ posts: rowsOf<PostDb>(posts).map((p) => present(p, items.get(p.id) ?? [], open.get(p.id))) });
  }

  if (path === "/api/posts" && m === "POST") {
    requireScope(principal, "drafts");
    await assertPostRoom(env);
    const body = await readJson<{ caption?: string; aspect?: string; scheduledAt?: number | null; suggestion?: string }>(req);
    const id = newId();
    const aspect = isAspect(body.aspect) ? body.aspect : "4:5";
    await env.DB.prepare(
      "INSERT INTO posts (id, caption, suggestion, last_suggestion, aspect, scheduled_at, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(id, String(body.caption ?? ""), body.suggestion ?? null, body.suggestion ?? null, aspect, body.scheduledAt ?? null, principal.kind === "token" ? "api" : "ui", now, now)
      .run();
    return postResponse(env, id);
  }

  if (path === "/api/people" && m === "GET") {
    requireScope(principal, "read");
    return people(env, now);
  }

  if (path === "/api/hashes" && m === "GET") {
    requireScope(principal, "read");
    const [own, grid] = await env.DB.batch([
      env.DB.prepare(
        "SELECT items.post_id AS postId, items.id AS itemId, items.dhash AS dhash, posts.status AS status FROM items JOIN posts ON posts.id = items.post_id WHERE items.dhash IS NOT NULL",
      ),
      env.DB.prepare("SELECT grid_hashes.id AS id, grid_hashes.dhash AS dhash, grid.permalink AS permalink FROM grid_hashes LEFT JOIN grid ON grid.id = grid_hashes.id"),
    ]);
    return json({ own: rowsOf(own), grid: rowsOf(grid) });
  }

  if (path === "/api/grid" && m === "GET") {
    requireScope(principal, "read");
    const [grid, settings] = await env.DB.batch([
      env.DB.prepare(
        "SELECT grid.id AS id, position, media_type AS mediaType, grid.permalink AS permalink, timestamp, grid.caption AS caption, children, dhash, (SELECT posts.id FROM posts WHERE posts.ig_media_id = grid.id LIMIT 1) AS postId FROM grid ORDER BY position",
      ),
      settingsQuery(env, ["ig_username", "ig_avatar", "grid_synced_at", "grid_after"]),
    ]);
    const s = settingsFrom(settings);
    return json({
      username: s.ig_username ?? "",
      avatar: !!s.ig_avatar,
      syncedAt: Number(s.grid_synced_at ?? 0),
      more: !!s.grid_after,
      items: rowsOf<{ children: string | null } & Record<string, unknown>>(grid).map((r) => ({ ...r, children: gridChildren(r.children) })),
    });
  }
  if (path === "/api/grid/sync" && m === "POST") {
    requireScope(principal, "approve");
    try {
      await syncGrid(env, now, undefined, true);
    } catch (e) {
      throw new HttpError(502, e instanceof GraphError ? e.message : String(e));
    }
    return json({ ok: true });
  }
  if (path === "/api/grid/more" && m === "POST") {
    requireScope(principal, "read");
    try {
      return json(await loadMoreGrid(env));
    } catch (e) {
      throw new HttpError(502, e instanceof GraphError ? e.message : String(e));
    }
  }
  if (path === "/api/grid/avatar" && m === "GET") {
    requireScope(principal, "read");
    return proxyImage(await getSetting(env, "ig_avatar"));
  }
  const gi = path.match(/^\/api\/grid\/([\w-]+)\/(image|dhash)$/);
  if (gi) {
    requireScope(principal, gi[2] === "image" ? "read" : "approve");
    if (gi[2] === "image" && m === "GET") {
      const row = await env.DB.prepare("SELECT image_url, children FROM grid WHERE id = ?").bind(gi[1]).first<{ image_url: string | null; children: string | null }>();
      // ?n=<index> picks one photo of a carousel; without it, the cover.
      const n = new URL(req.url).searchParams.get("n");
      if (n !== null) return proxyImage(childUrls(row?.children ?? null)[Number(n)] ?? null);
      return proxyImage(row?.image_url ?? null);
    }
    if (gi[2] === "dhash" && m === "POST") {
      const { dhash } = await readJson<{ dhash?: string }>(req);
      if (!dhash || !/^[0-9a-f]{16}$/.test(dhash)) throw new HttpError(400, "dhash must be 16 hex characters.");
      await env.DB.batch([
        env.DB.prepare("UPDATE grid SET dhash = ? WHERE id = ?").bind(dhash, gi[1]),
        env.DB.prepare("INSERT OR REPLACE INTO grid_hashes (id, dhash) SELECT id, ? FROM grid WHERE id = ?").bind(dhash, gi[1]),
      ]);
      return json({ ok: true });
    }
  }

  if (path === "/api/settings/instagram" && m === "POST") {
    requireSession(principal);
    const { token } = await readJson<{ token?: string }>(req);
    const t = String(token ?? "").trim();
    if (t.length < 20) throw new HttpError(400, "That does not look like an Instagram access token.");
    let me: { user_id: string; username: string };
    try {
      me = await new Graph(t, env.GRAPH_BASE).me();
    } catch (e) {
      throw new HttpError(400, `Instagram did not accept this token: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!me.user_id) throw new HttpError(400, "Instagram returned no account id for this token.");
    await storeAccount(env, t, me, 60 * 86400, now);
    return json({ ok: true, username: me.username });
  }
  if (path === "/api/instagram/connect" && m === "POST") {
    requireSession(principal);
    return json({ url: await authorizeUrl(env, req) });
  }
  if (path === "/api/settings/instagram" && m === "DELETE") {
    requireSession(principal);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE key LIKE 'ig_%' OR key = 'grid_after'"),
      env.DB.prepare("DELETE FROM grid"),
      env.DB.prepare("DELETE FROM grid_hashes"),
      env.DB.prepare("DELETE FROM grid_mentions"),
    ]);
    return json({ ok: true });
  }

  const pm = path.match(/^\/api\/posts\/([\w-]+)(?:\/([a-z-]+))?$/);
  if (pm) {
    const [, id, action] = pm;
    if (!action) {
      if (m === "GET") {
        requireScope(principal, "read");
        return postResponse(env, id);
      }
      if (m === "PATCH") {
        requireScope(principal, "approve");
        return patchPost(env, req, id, now);
      }
      if (m === "DELETE") {
        requireScope(principal, "approve");
        const p = await loadPost(env, id);
        if (p.status === "publishing") throw new HttpError(409, "This post is being published right now.");
        await deletePhotos(env, id);
        await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(id).run();
        return json({ ok: true });
      }
    }
    if (action === "items" && m === "POST") {
      requireScope(principal, "drafts");
      return addItem(env, req, id, principal, now);
    }
    if (action === "suggestion" && m === "PUT") {
      requireScope(principal, "drafts");
      const { suggestion } = await readJson<{ suggestion?: string | null }>(req);
      await loadPost(env, id);
      const text = suggestion ? String(suggestion).slice(0, 5000) : null;
      // last_suggestion survives a dismissal so the approve step can still tell an unedited suggestion.
      await env.DB.prepare("UPDATE posts SET suggestion = ?, last_suggestion = COALESCE(?, last_suggestion), updated_at = ? WHERE id = ?").bind(text, text, now, id).run();
      return postResponse(env, id);
    }
    if (action === "people-suggestion" && m === "PUT") {
      // Apps with `drafts` and paired helpers with `suggest` may attach people; neither can tag anyone.
      if (!hasScope(principal, "drafts") && !hasScope(principal, "suggest")) throw new HttpError(403, 'API token lacks the "drafts" or "suggest" scope.');
      const { people: raw } = await readJson<{ people?: unknown }>(req);
      await loadPost(env, id);
      const ids = (await itemsOf(env, id)).map((i) => i.id);
      const list = cleanPeopleSuggestion(raw, ids);
      await env.DB.prepare("UPDATE posts SET people_suggestion = ?, updated_at = ? WHERE id = ?").bind(list.length ? JSON.stringify(list) : null, now, id).run();
      return postResponse(env, id);
    }
    // Approving and publishing need a signed-in person, or a token they created with the opt-in "approve" scope.
    requireScope(principal, "approve");
    if (action === "approve" && m === "POST") return approve(env, req, id, now, false);
    if (action === "publish-now" && m === "POST") return approve(env, req, id, now, true);
    if (action === "unapprove" && m === "POST") {
      const p = await loadPost(env, id);
      if (p.status !== "approved") throw new HttpError(409, "This post is not approved.");
      await env.DB.prepare("UPDATE posts SET status = 'draft', approved_version = NULL, updated_at = ? WHERE id = ?").bind(now, id).run();
      return postResponse(env, id);
    }
    if (action === "retry" && m === "POST") {
      const p = await loadPost(env, id);
      if (p.status !== "failed") throw new HttpError(409, "Only failed posts can be retried.");
      const items = await itemsOf(env, id);
      if (items.some((i) => !i.kv_key)) throw new HttpError(409, "The photos of this post are gone; create it again.");
      await resetForRetry(env, id, now);
      await env.DB.prepare("UPDATE posts SET approved_version = version WHERE id = ?").bind(id).run();
      return postResponse(env, id);
    }
  }

  const im = path.match(/^\/api\/items\/([\w-]+)(\/image|\/original)?$/);
  if (im) {
    const itemId = im[1]!;
    if (im[2] && m === "GET") {
      requireScope(principal, "read");
      return im[2] === "/image" ? photoResponse(env, itemId, "private, max-age=3600") : originalResponse(env, itemId);
    }
    if (im[2] && m === "PUT") {
      requireScope(principal, "drafts");
      return im[2] === "/image" ? replaceImage(env, req, itemId, principal, now) : putOriginal(env, req, itemId, principal);
    }
    requireScope(principal, "approve");
    if (!im[2] && m === "DELETE") {
      const it = await env.DB.prepare("SELECT post_id, kv_key, original_key FROM items WHERE id = ?")
        .bind(itemId)
        .first<{ post_id: string; kv_key: string | null; original_key: string | null }>();
      if (!it) throw new HttpError(404, "No such photo.");
      assertEditable(await loadPost(env, it.post_id));
      if (it.kv_key) await env.PHOTOS.delete(it.kv_key);
      if (it.original_key) await env.PHOTOS.delete(it.original_key);
      await env.DB.prepare("DELETE FROM items WHERE id = ?").bind(itemId).run();
      await renumber(env, it.post_id);
      await bump(env, it.post_id, now);
      return postResponse(env, it.post_id);
    }
  }

  throw new HttpError(404, "Not found.");
}

async function renumber(env: Env, postId: string) {
  const { results } = await env.DB.prepare("SELECT id FROM items WHERE post_id = ? ORDER BY position").bind(postId).all<{ id: string }>();
  if (!results.length) return; // D1 refuses an empty batch: removing the last photo answered 500
  await env.DB.batch(results.map((r, i) => env.DB.prepare("UPDATE items SET position = ? WHERE id = ?").bind(i, r.id)));
}

async function patchPost(env: Env, req: Request, id: string, now: number): Promise<Response> {
  const p = await loadPost(env, id);
  assertEditable(p);
  const body = await readJson<{
    caption?: string;
    aspect?: string;
    scheduledAt?: number | null;
    order?: string[];
    alt?: Record<string, string>;
    tags?: Record<string, unknown>;
    clearSuggestion?: boolean;
    dismissAlt?: unknown;
    clearPeopleSuggestion?: boolean;
    ifVersion?: number;
  }>(req);
  assertVersion(p, body.ifVersion);
  const stmts: D1PreparedStatement[] = [];
  if (typeof body.caption === "string") stmts.push(env.DB.prepare("UPDATE posts SET caption = ? WHERE id = ?").bind(body.caption, id));
  if (body.aspect !== undefined) {
    if (!isAspect(body.aspect)) throw new HttpError(400, "aspect must be 4:5, 1:1 or 1.91:1.");
    stmts.push(env.DB.prepare("UPDATE posts SET aspect = ? WHERE id = ?").bind(body.aspect, id));
  }
  if (body.scheduledAt !== undefined) {
    if (body.scheduledAt !== null && !Number.isFinite(body.scheduledAt)) throw new HttpError(400, "scheduledAt must be unix seconds or null.");
    stmts.push(env.DB.prepare("UPDATE posts SET scheduled_at = ? WHERE id = ?").bind(body.scheduledAt, id));
  }
  // Dismissals are not content edits: they are counted apart and do not drop an approval.
  let dismissals = 0;
  if (body.clearSuggestion) {
    stmts.push(env.DB.prepare("UPDATE posts SET suggestion = NULL WHERE id = ?").bind(id));
    dismissals++;
  }
  if (body.clearPeopleSuggestion) {
    stmts.push(env.DB.prepare("UPDATE posts SET people_suggestion = NULL WHERE id = ?").bind(id));
    dismissals++;
  }
  if (Array.isArray(body.order)) {
    body.order.forEach((itemId, i) => {
      stmts.push(env.DB.prepare("UPDATE items SET position = ? WHERE id = ? AND post_id = ?").bind(i, itemId, id));
    });
  }
  if (body.alt && typeof body.alt === "object") {
    for (const [itemId, text] of Object.entries(body.alt)) {
      const value = String(text).slice(0, MAX_ALT);
      // Taking the suggestion uses it up; other text leaves it standing next to the input.
      stmts.push(
        env.DB.prepare("UPDATE items SET alt_text = ?, alt_suggestion = CASE WHEN alt_suggestion = ? THEN NULL ELSE alt_suggestion END WHERE id = ? AND post_id = ?").bind(value, value, itemId, id),
      );
    }
  }
  // Dismissing alt-text suggestions, like a caption suggestion, is not a content edit.
  const dismissed = Array.isArray(body.dismissAlt) ? body.dismissAlt.filter((x): x is string => typeof x === "string") : [];
  for (const itemId of dismissed) stmts.push(env.DB.prepare("UPDATE items SET alt_suggestion = NULL WHERE id = ? AND post_id = ?").bind(itemId, id));
  if (body.tags && typeof body.tags === "object") {
    for (const [itemId, raw] of Object.entries(body.tags)) {
      let tags: ReturnType<typeof parseTags>;
      try {
        tags = parseTags(raw);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      stmts.push(env.DB.prepare("UPDATE items SET user_tags = ? WHERE id = ? AND post_id = ?").bind(tags.length ? JSON.stringify(tags) : null, itemId, id));
    }
  }
  if (stmts.length) {
    await env.DB.batch(stmts);
    if (body.order) await renumber(env, id);
    const contentChanged = stmts.length > dismissals + dismissed.length;
    if (contentChanged) await bump(env, id, now);
  }
  return postResponse(env, id);
}

async function addItem(env: Env, req: Request, postId: string, principal: Principal, now: number): Promise<Response> {
  const p = await loadPost(env, postId);
  assertEditable(p);
  if (!hasScope(principal, "approve") && p.status !== "draft") throw new HttpError(403, "API tokens can only add photos to drafts.");
  assertVersion(p, req.headers.get("x-if-version"));
  const count = (await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE post_id = ?").bind(postId).first<{ n: number }>())?.n ?? 0;
  if (count >= MAX_ITEMS) throw new HttpError(400, `A post can have ${MAX_ITEMS} photos at most.`);
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BYTES) throw new HttpError(413, "Photos must be 8 MB or smaller.");
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw new HttpError(413, "Photos must be 8 MB or smaller.");
  const size = jpegSize(buf);
  if (!size) throw new HttpError(415, "Only JPEG photos are accepted. The editor converts other formats for you.");
  const dhash = req.headers.get("x-dhash");
  const alt = (req.headers.get("x-alt-text") ? decodeURIComponent(req.headers.get("x-alt-text")!) : "").slice(0, MAX_ALT);
  await assertRoom(env, buf.byteLength);
  const id = newId();
  const kvKey = `photo/${id}`;
  await env.PHOTOS.put(kvKey, buf, { metadata: photoMeta(postId, now) });
  await env.DB.prepare(
    "INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, alt_text, dhash, crop_offset, crop_zoom, crop_cross, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, postId, count, kvKey, size.width, size.height, buf.byteLength, alt, dhash && /^[0-9a-f]{16}$/.test(dhash) ? dhash : null, ...cropOf(req), now)
    .run();
  await bump(env, postId, now);
  await scheduleAutoSuggest(env, postId, now);
  // The new photo's id: uploads run side by side, so the last item of the post may be another one.
  return json({ ...(await postView(env, postId)), addedItemId: id });
}

interface ItemRow {
  post_id: string;
  kv_key: string | null;
  original_key: string | null;
  bytes: number;
  original_bytes: number | null;
}

/** The item and its post, editable by this principal: tokens without `approve` only change drafts, as for new photos. */
async function editableItem(env: Env, itemId: string, principal: Principal): Promise<ItemRow> {
  const it = await env.DB.prepare("SELECT post_id, kv_key, original_key, bytes, original_bytes FROM items WHERE id = ?").bind(itemId).first<ItemRow>();
  if (!it) throw new HttpError(404, "No such photo.");
  const p = await loadPost(env, it.post_id);
  assertEditable(p);
  if (!hasScope(principal, "approve") && p.status !== "draft") throw new HttpError(403, "API tokens can only change photos of drafts.");
  return it;
}

/** Store the photo's original, for cropping again later. Not a content edit: the approved JPEG stays as it is. */
async function putOriginal(env: Env, req: Request, itemId: string, principal: Principal): Promise<Response> {
  const it = await editableItem(env, itemId, principal);
  if (Number(req.headers.get("content-length") ?? 0) > MAX_ORIGINAL_BYTES) throw new HttpError(413, "Originals must be 25 MB or smaller.");
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > MAX_ORIGINAL_BYTES) throw new HttpError(413, "Originals must be 25 MB or smaller.");
  const type = imageType(buf);
  if (!type) throw new HttpError(415, "Originals must be JPEG, PNG or WebP.");
  await assertRoom(env, buf.byteLength - (it.original_key ? (it.original_bytes ?? 0) : 0));
  const key = `original/${itemId}`;
  await env.PHOTOS.put(key, buf, { metadata: photoMeta(it.post_id, nowSec(), { type }) });
  await env.DB.prepare("UPDATE items SET original_key = ?, original_type = ?, original_bytes = ?, crop_offset = COALESCE(?, crop_offset), crop_zoom = COALESCE(?, crop_zoom), crop_cross = COALESCE(?, crop_cross) WHERE id = ?")
    .bind(key, type, buf.byteLength, ...cropOf(req), itemId)
    .run();
  return postResponse(env, it.post_id);
}

async function originalResponse(env: Env, itemId: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT original_key, original_type FROM items WHERE id = ?")
    .bind(itemId)
    .first<{ original_key: string | null; original_type: string | null }>();
  const body = row?.original_key ? await env.PHOTOS.get(row.original_key, "stream") : null;
  if (!body) return new Response("Not found", { status: 404 });
  return new Response(body, { headers: { "content-type": row?.original_type ?? "image/jpeg", "cache-control": "private, max-age=3600" } });
}

/** A new crop of the same photo: replaces the JPEG in place, keeps its place in the post and its alt text. */
async function replaceImage(env: Env, req: Request, itemId: string, principal: Principal, now: number): Promise<Response> {
  const it = await editableItem(env, itemId, principal);
  if (!it.kv_key) throw new HttpError(409, "The photos of this post are gone; create it again.");
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) throw new HttpError(413, "Photos must be 8 MB or smaller.");
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw new HttpError(413, "Photos must be 8 MB or smaller.");
  const size = jpegSize(buf);
  if (!size) throw new HttpError(415, "Only JPEG photos are accepted. The editor converts other formats for you.");
  const dhash = req.headers.get("x-dhash");
  await assertRoom(env, buf.byteLength - it.bytes);
  await env.PHOTOS.put(it.kv_key, buf, { metadata: photoMeta(it.post_id, now) });
  await env.DB.prepare("UPDATE items SET width = ?, height = ?, bytes = ?, dhash = ?, crop_offset = COALESCE(?, crop_offset), crop_zoom = COALESCE(?, crop_zoom), crop_cross = COALESCE(?, crop_cross), container_id = NULL, child_ready = 0 WHERE id = ?")
    .bind(size.width, size.height, buf.byteLength, dhash && /^[0-9a-f]{16}$/.test(dhash) ? dhash : null, ...cropOf(req), itemId)
    .run();
  await bump(env, it.post_id, now);
  return postResponse(env, it.post_id);
}

async function approve(env: Env, req: Request, id: string, now: number, immediately: boolean): Promise<Response> {
  const p = await loadPost(env, id);
  assertEditable(p);
  const { version } = await readJson<{ version?: number }>(req);
  if (version !== p.version) throw new HttpError(409, "This post changed since you looked at it. Review it again before approving.");
  const items = await itemsOf(env, id);
  const problems = postProblems(p.caption, items);
  if (items.some((i) => !i.kv_key)) problems.push("A photo of this post is missing.");
  if (!(await getAccount(env))) problems.push("Connect your Instagram account in Settings first.");
  const when = immediately ? now : p.scheduled_at;
  if (!when) problems.push("Pick a date and time.");
  else if (!immediately && when < now - 300) problems.push("The scheduled time is in the past.");
  if (problems.length) throw new HttpError(422, problems.join(" "));
  await env.DB.prepare(
    "UPDATE posts SET status = 'approved', approved_version = version, scheduled_at = ?, error = NULL, attempts = 0, next_try_at = NULL, updated_at = ? WHERE id = ?",
  )
    .bind(when, now, id)
    .run();
  return postResponse(env, id);
}

async function state(env: Env, principal: Principal, now: number, origin: string): Promise<Response> {
  const [ig, other, bytes, open] = await env.DB.batch([accountQuery(env), settingsQuery(env, ["cron_seen_at"]), ...storageQueries(env)]);
  const igSettings = settingsFrom(ig);
  const account = accountFrom(igSettings);
  return json({
    kind: principal.kind,
    instagramLogin: { configured: loginConfigured(env), redirectUri: `${origin}/api/instagram/callback` },
    instagram: account
      ? {
          username: account.username,
          daysLeft: Math.max(0, Math.floor((account.expiresAt - now) / 86400)),
          refreshedAt: account.refreshedAt,
          refreshError: igSettings.ig_refresh_error ?? null,
        }
      : null,
    cronSeenAt: Number(settingsFrom(other).cron_seen_at ?? 0),
    storage: storageFrom(env, bytes, open),
    now,
  });
}

/**
 * The people list for autocomplete, from this instance's own data only: people tagged on its
 * photos, @mentions in its captions, and @mentions in the captions of the account's posts on
 * Instagram (grid_mentions). The account itself is left out.
 */
async function people(env: Env, now: number): Promise<Response> {
  const seen: PersonSeen[] = [];
  const [taggedRows, captionRows, mirroredRows, settings] = await env.DB.batch([
    env.DB.prepare(
      "SELECT items.user_tags AS tags, COALESCE(posts.published_at, posts.scheduled_at, posts.updated_at) AS at FROM items JOIN posts ON posts.id = items.post_id WHERE items.user_tags IS NOT NULL",
    ),
    // Published posts are on Instagram too; grid_mentions has their captions' mentions already.
    env.DB.prepare("SELECT caption, ig_media_id AS media, COALESCE(published_at, scheduled_at, updated_at) AS at FROM posts WHERE caption LIKE '%@%'"),
    env.DB.prepare("SELECT media_id AS media, username, at FROM grid_mentions"),
    settingsQuery(env, ["ig_username"]),
  ]);
  for (const r of rowsOf<{ tags: string; at: number }>(taggedRows)) for (const t of readTags(r.tags)) seen.push({ username: t.username, at: r.at, kind: "tag" });
  const mirrored = rowsOf<{ media: string; username: string; at: number }>(mirroredRows);
  const inGrid = new Set(mirrored.map((r) => r.media));
  for (const r of rowsOf<{ caption: string; media: string | null; at: number }>(captionRows)) {
    if (!r.media || !inGrid.has(r.media)) for (const u of mentionsIn(r.caption)) seen.push({ username: u, at: r.at, kind: "mention" });
  }
  for (const r of mirrored) seen.push({ username: r.username, at: r.at, kind: "mention" });
  const own = settingsFrom(settings).ig_username;
  return json({ people: rankPeople(seen, now, own ? [own] : []).slice(0, 300) });
}

async function due(env: Env, now: number): Promise<Response> {
  const [counts, ig, bytes, open] = await env.DB.batch([env.DB.prepare("SELECT status, COUNT(*) AS n FROM posts GROUP BY status"), accountQuery(env), ...storageQueries(env)]);
  const by = Object.fromEntries(rowsOf<{ status: string; n: number }>(counts).map((r) => [r.status, r.n]));
  const account = accountFrom(settingsFrom(ig));
  const daysLeft = account ? Math.floor((account.expiresAt - now) / 86400) : null;
  return json({
    drafts: by.draft ?? 0,
    approved: by.approved ?? 0,
    failed: by.failed ?? 0,
    needsApproval: by.needs_approval ?? 0,
    instagramConnected: !!account,
    tokenDaysLeft: daysLeft,
    storage: storageFrom(env, bytes, open),
  });
}

const IMAGE_HOSTS = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/;

type StoredChild = { id: string; mediaType: string; url: string | null };

function parseChildren(raw: string | null): StoredChild[] {
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    return Array.isArray(list) ? (list as StoredChild[]) : [];
  } catch {
    return [];
  }
}

/** Carousel photos for the UI: ids and types only; the photos load through /api/grid/:id/image?n=. */
function gridChildren(raw: string | null): { id: string; mediaType: string }[] | null {
  const list = parseChildren(raw);
  return list.length ? list.map((c) => ({ id: c.id, mediaType: c.mediaType })) : null;
}

const childUrls = (raw: string | null): (string | null)[] => parseChildren(raw).map((c) => c.url);

async function proxyImage(url: string | null): Promise<Response> {
  if (!url) return new Response("Not found", { status: 404 });
  const u = new URL(url);
  if (u.protocol !== "https:" || !IMAGE_HOSTS.test(u.hostname)) return new Response("Not found", { status: 404 });
  const res = await fetch(u.toString());
  if (!res.ok || !res.body) return new Response("Not found", { status: 404 });
  return new Response(res.body, {
    headers: { "content-type": res.headers.get("content-type") ?? "image/jpeg", "cache-control": "private, max-age=3600" },
  });
}
