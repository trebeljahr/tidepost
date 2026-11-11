// The read endpoints a host app polls (/api/due, /api/state, /api/posts, /api/grid), pinned
// field by field, so that how the Worker gathers them (batches, fewer round trips) can change
// without changing what they answer.
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { secretSetting } from "../src/settings";
import { hmac, nowSec, sha256 } from "../src/util";

const E = env as unknown as Env;
const SELF = (exports as unknown as { default: Fetcher }).default;
const BASE = "https://tp.example";
const DAY = 86400;
const MB = 1024 * 1024;

async function makeToken(scopes = "read"): Promise<{ token: string; id: string }> {
  const token = `tp_test_${Math.random().toString(36).slice(2)}`;
  const id = crypto.randomUUID();
  await E.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES (?, 'test', ?, ?, 0)").bind(id, await sha256(token), scopes).run();
  return { token, id };
}

async function cookie(): Promise<string> {
  const exp = nowSec() + 3600;
  return `tp_session=${exp}.${await hmac(await secretSetting(E, "session_secret"), `s.${exp}`)}`;
}

async function get<T>(path: string, headers: Record<string, string>, base = BASE): Promise<T> {
  const res = await SELF.fetch(`${base}${path}`, { headers });
  expect(res.status).toBe(200);
  return res.json<T>();
}

let now = 0;

async function seed(): Promise<void> {
  now = nowSec();
  const settings = {
    ig_token: "IGTOKEN-abcdefghijklmnop",
    ig_user_id: "1784",
    ig_username: "rico",
    ig_refreshed_at: String(now - 3600),
    ig_expires_at: String(now + 10 * DAY + 3600),
    ig_refresh_error: "Instagram said no",
    ig_avatar: "https://scontent.cdninstagram.com/a.jpg",
    cron_seen_at: "1700000000",
    grid_synced_at: "1700000100",
    grid_after: "cursor-1",
  };
  const db = E.DB;
  await db.batch([
    ...Object.entries(settings).map(([k, v]) => db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(k, v)),
    db.prepare("INSERT INTO posts (id, status, caption, created_at, updated_at) VALUES ('d1', 'draft', 'Low tide', 10, 10)"),
    db.prepare("INSERT INTO posts (id, status, version, approved_version, scheduled_at, created_at, updated_at) VALUES ('a1', 'approved', 2, 2, 5000, 20, 20)"),
    db.prepare("INSERT INTO posts (id, status, error, scheduled_at, created_at, updated_at) VALUES ('f1', 'failed', 'Rate limited', 3000, 30, 30)"),
    db.prepare("INSERT INTO posts (id, status, created_at, updated_at) VALUES ('n1', 'needs_approval', 40, 40)"),
    db.prepare(
      "INSERT INTO posts (id, status, ig_media_id, permalink, scheduled_at, published_at, created_at, updated_at) VALUES ('p1', 'published', 'g1', 'https://instagram.com/p/g1', 4000, 4000, 5, 5)",
    ),
    db.prepare(
      "INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, alt_text, original_key, original_type, original_bytes, uploaded_at) VALUES ('i1', 'd1', 1, 'photo/i1', 1080, 1350, 1000, 'Sea', 'original/i1', 'image/png', 5000, 0)",
    ),
    db.prepare("INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, uploaded_at) VALUES ('i0', 'd1', 0, 'photo/i0', 1080, 1350, 2000, 0)"),
    db.prepare("INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, uploaded_at) VALUES ('i2', 'a1', 0, 'photo/i2', 1080, 1080, 3000, 0)"),
    db.prepare("INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, uploaded_at) VALUES ('i3', 'p1', 0, NULL, 1080, 1080, 4000, 0)"),
    db.prepare("INSERT INTO suggest_requests (id, post_id, mode, status, created_at) VALUES ('s2', 'd1', 'alt', 'working', 2)"),
    db.prepare("INSERT INTO suggest_requests (id, post_id, mode, status, created_at) VALUES ('s1', 'd1', 'review', 'queued', 1)"),
    db.prepare("INSERT INTO suggest_requests (id, post_id, mode, status, created_at) VALUES ('s3', 'a1', 'draft', 'done', 3)"),
    db.prepare(
      "INSERT INTO grid (id, position, media_type, image_url, permalink, timestamp, caption) VALUES ('g1', 0, 'IMAGE', 'https://scontent.cdninstagram.com/g1.jpg', 'https://instagram.com/p/g1', '2026-11-01T10:00:00+0000', 'Low tide')",
    ),
    db.prepare("INSERT INTO grid (id, position, media_type, children, dhash) VALUES ('g2', 1, 'CAROUSEL_ALBUM', ?, '00000000000000ff')").bind(
      JSON.stringify([{ id: "c1", mediaType: "IMAGE", url: "https://scontent.cdninstagram.com/c1.jpg" }]),
    ),
  ]);
}

const storage = { usedBytes: 1000 + 5000 + 2000 + 3000, limitBytes: 500 * MB, openPosts: 4, maxOpenPosts: 200, nearlyFull: false };

beforeEach(async () => {
  await E.DB.exec("DELETE FROM suggest_requests; DELETE FROM items; DELETE FROM posts; DELETE FROM grid; DELETE FROM settings;");
});

describe("read paths", () => {
  it("/api/due counts posts by status, the token's days left and storage", async () => {
    await seed();
    const { token } = await makeToken();
    expect(await get("/api/due", { authorization: `Bearer ${token}` })).toEqual({
      drafts: 1,
      approved: 1,
      failed: 1,
      needsApproval: 1,
      instagramConnected: true,
      tokenDaysLeft: 10,
      storage,
    });
  });

  it("/api/state reports the account, cron and storage", async () => {
    await seed();
    const { token } = await makeToken();
    const body = await get<Record<string, unknown>>("/api/state", { authorization: `Bearer ${token}` });
    expect(body).toEqual({
      kind: "token",
      instagramLogin: { configured: false, redirectUri: `${BASE}/api/instagram/callback` },
      instagram: { username: "rico", daysLeft: 10, refreshedAt: now - 3600, refreshError: "Instagram said no" },
      cronSeenAt: 1700000000,
      storage,
      now: expect.any(Number),
    });
    expect(Math.abs((body.now as number) - nowSec())).toBeLessThan(5);
  });

  it("/api/posts lists posts newest first with their photos in order and open suggestion requests", async () => {
    await seed();
    const { token } = await makeToken();
    const { posts } = await get<{ posts: { id: string; items: { id: string }[] }[] }>("/api/posts", { authorization: `Bearer ${token}` });
    expect(posts.map((p) => p.id)).toEqual(["a1", "p1", "f1", "n1", "d1"]);
    const byId = Object.fromEntries(posts.map((p) => [p.id, p]));
    expect(byId.d1).toEqual({
      id: "d1",
      status: "draft",
      caption: "Low tide",
      suggestion: null,
      lastSuggestion: null,
      peopleSuggestion: null,
      aspect: "4:5",
      scheduledAt: null,
      version: 1,
      approved: false,
      permalink: null,
      error: null,
      source: "ui",
      createdAt: 10,
      updatedAt: 10,
      publishedAt: null,
      items: [
        {
          id: "i0",
          position: 0,
          width: 1080,
          height: 1350,
          bytes: 2000,
          altText: "",
          dhash: null,
          hasPhoto: true,
          original: null,
          cropOffset: null,
          altSuggestion: null,
          userTags: [],
          cropZoom: null,
          cropCross: null,
        },
        {
          id: "i1",
          position: 1,
          width: 1080,
          height: 1350,
          bytes: 1000,
          altText: "Sea",
          dhash: null,
          hasPhoto: true,
          original: { type: "image/png", bytes: 5000 },
          cropOffset: null,
          altSuggestion: null,
          userTags: [],
          cropZoom: null,
          cropCross: null,
        },
      ],
      suggesting: [
        { mode: "review", status: "queued" },
        { mode: "alt", status: "working" },
      ],
      problems: expect.any(Array),
    });
    expect(byId.a1).toMatchObject({ approved: true, items: [{ id: "i2" }], suggesting: [] });
    expect(byId.f1).toMatchObject({ error: "Rate limited", items: [], suggesting: [] });
    expect(byId.p1).toMatchObject({ permalink: "https://instagram.com/p/g1", publishedAt: 4000, items: [{ id: "i3", hasPhoto: false }] });
  });

  it("/api/posts returns photos for more than 100 posts", async () => {
    const db = E.DB;
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 120; i++) {
      stmts.push(db.prepare("INSERT INTO posts (id, created_at, updated_at) VALUES (?, ?, ?)").bind(`m${i}`, i, i));
      stmts.push(db.prepare("INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, uploaded_at) VALUES (?, ?, 0, 'k', 1080, 1350, 1, 0)").bind(`mi${i}`, `m${i}`));
    }
    await db.batch(stmts);
    const { token } = await makeToken();
    const { posts } = await get<{ posts: { id: string; items: { id: string }[] }[] }>("/api/posts", { authorization: `Bearer ${token}` });
    expect(posts).toHaveLength(120);
    expect(posts[0]).toMatchObject({ id: "m119", items: [{ id: "mi119" }] });
    expect(posts.every((p) => p.items.length === 1 && p.items[0]!.id === `mi${p.id.slice(1)}`)).toBe(true);
  });

  it("/api/grid lists the mirrored grid with account details and links to tidepost's posts", async () => {
    await seed();
    const { token } = await makeToken();
    expect(await get("/api/grid", { authorization: `Bearer ${token}` })).toEqual({
      username: "rico",
      avatar: true,
      syncedAt: 1700000100,
      more: true,
      items: [
        {
          id: "g1",
          position: 0,
          mediaType: "IMAGE",
          permalink: "https://instagram.com/p/g1",
          timestamp: "2026-11-01T10:00:00+0000",
          caption: "Low tide",
          children: null,
          dhash: null,
          postId: "p1",
        },
        { id: "g2", position: 1, mediaType: "CAROUSEL_ALBUM", permalink: null, timestamp: null, caption: null, children: [{ id: "c1", mediaType: "IMAGE" }], dhash: "00000000000000ff", postId: null },
      ],
    });
  });

  it("answers with defaults before Instagram is connected", async () => {
    const { token } = await makeToken();
    const auth = { authorization: `Bearer ${token}` };
    const empty = { usedBytes: 0, limitBytes: 500 * MB, openPosts: 0, maxOpenPosts: 200, nearlyFull: false };
    expect(await get("/api/due", auth)).toEqual({ drafts: 0, approved: 0, failed: 0, needsApproval: 0, instagramConnected: false, tokenDaysLeft: null, storage: empty });
    expect(await get("/api/state", auth)).toMatchObject({ instagram: null, cronSeenAt: 0, storage: empty });
    expect(await get("/api/grid", auth)).toEqual({ username: "", avatar: false, syncedAt: 0, more: false, items: [] });
    expect(await get("/api/posts", auth)).toEqual({ posts: [] });
  });
});

describe("who is calling", () => {
  it("stamps a token's last use and refuses unknown tokens", async () => {
    const { token, id } = await makeToken();
    await get("/api/due", { authorization: `Bearer ${token}` });
    const row = await E.DB.prepare("SELECT last_used_at FROM api_tokens WHERE id = ?").bind(id).first<{ last_used_at: number | null }>();
    expect(Math.abs((row?.last_used_at ?? 0) - nowSec())).toBeLessThan(5);
    const res = await SELF.fetch(`${BASE}/api/due`, { headers: { authorization: "Bearer tp_nope" } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unknown API token." });
  });

  it("remembers the public origin from signed-in calls, but not from localhost", async () => {
    const c = await cookie();
    const origin = () => E.DB.prepare("SELECT value FROM settings WHERE key = 'public_origin'").first<{ value: string }>();
    expect(await get("/api/state", { cookie: c }, "http://localhost:8787")).toMatchObject({ kind: "session" });
    expect(await origin()).toBeNull();
    expect(await get("/api/state", { cookie: c })).toMatchObject({ kind: "session" });
    expect((await origin())?.value).toBe(BASE);
    await get("/api/posts", { cookie: c }, "https://other.example");
    expect((await origin())?.value).toBe("https://other.example");
    // A call that fails still remembers it, as before.
    expect((await SELF.fetch(`${BASE}/api/posts/nope`, { headers: { cookie: c } })).status).toBe(404);
    expect((await origin())?.value).toBe(BASE);
  });

  it("does not remember the origin from token calls", async () => {
    const { token } = await makeToken();
    await get("/api/state", { authorization: `Bearer ${token}` });
    expect(await E.DB.prepare("SELECT value FROM settings WHERE key = 'public_origin'").first()).toBeNull();
  });
});
