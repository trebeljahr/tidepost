import { cleanPeopleSuggestion, matchPeople, mentionsIn, normalizeUsername, parseTags, rankPeople } from "@starter/shared/people";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { syncGrid } from "../src/maintenance";
import { publishDue } from "../src/publisher";
import { secretSetting } from "../src/settings";
import { hmac, nowSec, randomToken, sha256 } from "../src/util";

const E = env as unknown as Env;
const SELF = (exports as unknown as { default: Fetcher }).default;
const BASE = "https://tp.example";
const NOW = 1_800_000_000;
const DAY = 86400;

async function sessionCookie(): Promise<string> {
  const exp = nowSec() + 3600;
  return `tp_session=${exp}.${await hmac(await secretSetting(E, "session_secret"), `s.${exp}`)}`;
}

async function token(scopes: string): Promise<string> {
  const t = `tp_${randomToken(24)}`;
  await E.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, 0)").bind(crypto.randomUUID(), "app", await sha256(t), scopes).run();
  return t;
}

type Who = { cookie: string } | { token: string };

async function call(who: Who, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = "cookie" in who ? { cookie: who.cookie } : { authorization: `Bearer ${who.token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return SELF.fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function seedPost(opts: { id?: string; photos?: number; status?: string; caption?: string; at?: number } = {}) {
  const id = opts.id ?? "p1";
  const at = opts.at ?? NOW - 30;
  await E.DB.prepare("INSERT INTO posts (id, status, caption, scheduled_at, version, approved_version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, ?, ?)")
    .bind(id, opts.status ?? "draft", opts.caption ?? "", at, at, at)
    .run();
  for (let i = 0; i < (opts.photos ?? 1); i++) {
    const itemId = `${id}-i${i}`;
    await E.PHOTOS.put(`photo/${itemId}`, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    await E.DB.prepare("INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, alt_text, uploaded_at) VALUES (?, ?, ?, ?, 1080, 1350, 4, '', ?)")
      .bind(itemId, id, i, `photo/${itemId}`, NOW - 600)
      .run();
  }
  return id;
}

async function seedAccount() {
  const rows = { ig_token: "IGTOKEN-abcdefghijklmnop", ig_user_id: "17841400000", ig_username: "rico", ig_refreshed_at: String(NOW - 3600), ig_expires_at: String(NOW + 50 * DAY), public_origin: BASE };
  for (const [k, v] of Object.entries(rows)) await E.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(k, v).run();
}

interface Call {
  method: string;
  path: string;
  params: Record<string, string>;
}

function fakeGraph(handler: (c: Call) => unknown) {
  const calls: Call[] = [];
  const fetcher = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const params: Record<string, string> = Object.fromEntries(url.searchParams);
    if (init?.body instanceof URLSearchParams) Object.assign(params, Object.fromEntries(init.body));
    const call = { method: init?.method ?? "GET", path: url.pathname.replace(/^\/v27\.0\//, "/"), params };
    calls.push(call);
    return Response.json(handler(call));
  };
  return { calls, fetcher };
}

function happyGraph() {
  let n = 0;
  return fakeGraph((c) => {
    if (c.path.endsWith("/content_publishing_limit")) return { data: [{ quota_usage: 0, config: { quota_total: 50 } }] };
    if (c.method === "POST" && c.path.endsWith("/media")) return { id: `c${++n}` };
    if (c.method === "POST" && c.path.endsWith("/media_publish")) return { id: "m1" };
    if (c.params.fields === "status_code,status") return { status_code: "FINISHED" };
    if (c.params.fields === "permalink") return { permalink: "https://www.instagram.com/p/abc/" };
    throw new Error(`unexpected call ${c.method} ${c.path}`);
  });
}

let person: Who;
beforeEach(async () => {
  await E.DB.exec("DELETE FROM items; DELETE FROM posts; DELETE FROM settings; DELETE FROM api_tokens; DELETE FROM grid; DELETE FROM grid_mentions;");
  person = { cookie: await sessionCookie() };
});

describe("usernames and tags", () => {
  it("normalizes usernames the way Instagram compares them", () => {
    expect(normalizeUsername("@Some.Name.")).toBe("some.name");
    expect(normalizeUsername("a_b.c9")).toBe("a_b.c9");
    expect(normalizeUsername("no spaces")).toBeNull();
    expect(normalizeUsername("a..b")).toBeNull();
    expect(normalizeUsername("x".repeat(31))).toBeNull();
    expect(normalizeUsername(42)).toBeNull();
  });

  it("validates tags: clamps positions, drops repeats, refuses bad names and too many", () => {
    expect(parseTags([{ username: "@Ana", x: 1.4, y: -0.2 }, { username: "ana", x: 0.1, y: 0.1 }])).toEqual([{ username: "ana", x: 1, y: 0 }]);
    expect(() => parseTags([{ username: "not ok", x: 0, y: 0 }])).toThrow(/not an Instagram username/);
    expect(() => parseTags([{ username: "ana" }])).toThrow(/needs a position/);
    expect(() => parseTags(Array.from({ length: 21 }, (_, i) => ({ username: `p${i}`, x: 0, y: 0 })))).toThrow(/20 people/);
  });

  it("finds caption mentions but not e-mail addresses", () => {
    expect(mentionsIn("With @Ana and @ben_k. Mail me@example.com @ana")).toEqual(["ana", "ben_k"]);
  });

  it("ranks people by how often and how recently they appear; tags count double", () => {
    const ranked = rankPeople(
      [
        { username: "old", at: NOW - 720 * DAY, kind: "tag" },
        { username: "old", at: NOW - 720 * DAY, kind: "tag" },
        { username: "recent", at: NOW - DAY, kind: "mention" },
        { username: "tagged", at: NOW - DAY, kind: "tag" },
        { username: "rico", at: NOW, kind: "tag" },
      ],
      NOW,
      ["Rico"],
    );
    expect(ranked.map((p) => p.username)).toEqual(["tagged", "recent", "old"]);
    expect(ranked[2]).toMatchObject({ tags: 2, mentions: 0, lastAt: NOW - 720 * DAY });
    expect(matchPeople(ranked, "@E").map((p) => p.username)).toEqual(["tagged", "recent"]);
    expect(matchPeople(ranked, "re").map((p) => p.username)).toEqual(["recent"]);
    expect(matchPeople(ranked, "o").map((p) => p.username)).toEqual(["old"]);
  });

  it("keeps people a helper names as a suggestion, only for known photos", () => {
    const people = cleanPeopleSuggestion(["@Ana", { username: "ben", itemId: "i1", x: 0.5, y: 2, reason: "calendar" }, { username: "x y" }, { username: "cat", itemId: "nope" }], ["i1"]);
    expect(people).toEqual([{ username: "ana" }, { username: "ben", itemId: "i1", x: 0.5, y: 1, reason: "calendar" }, { username: "cat" }]);
  });
});

describe("tagging posts", () => {
  it("saves tags per photo, shows them, and an edit drops the approval", async () => {
    await seedPost({ photos: 2, status: "approved" });
    const res = await call(person, "PATCH", "/api/posts/p1", { tags: { "p1-i0": [{ username: "@Ana", x: 0.25, y: 0.75 }], "p1-i1": [] } });
    expect(res.status).toBe(200);
    const post = (await res.json()) as { status: string; items: { userTags: unknown[] }[] };
    expect(post.status).toBe("draft");
    expect(post.items[0]!.userTags).toEqual([{ username: "ana", x: 0.25, y: 0.75 }]);
    expect(post.items[1]!.userTags).toEqual([]);

    const bad = await call(person, "PATCH", "/api/posts/p1", { tags: { "p1-i0": [{ username: "no way", x: 0, y: 0 }] } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/not an Instagram username/);
  });

  it("publishes a single photo with user_tags on its container", async () => {
    await seedAccount();
    await seedPost({ status: "approved" });
    await E.DB.prepare("UPDATE items SET user_tags = ? WHERE id = 'p1-i0'").bind(JSON.stringify([{ username: "ana", x: 0.5, y: 0.4 }])).run();
    const g = happyGraph();
    await publishDue(E, NOW, g.fetcher);
    const create = g.calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(create.params.user_tags!)).toEqual([{ username: "ana", x: 0.5, y: 0.4 }]);
  });

  it("puts each carousel photo's tags on its own child container, not on the carousel", async () => {
    await seedAccount();
    await seedPost({ status: "approved", photos: 3 });
    await E.DB.prepare("UPDATE items SET user_tags = ? WHERE id = 'p1-i0'").bind(JSON.stringify([{ username: "ana", x: 0.1, y: 0.2 }])).run();
    await E.DB.prepare("UPDATE items SET user_tags = ? WHERE id = 'p1-i2'").bind(JSON.stringify([{ username: "ben", x: 0.9, y: 0.8 }, { username: "cat", x: 0.3, y: 0.3 }])).run();
    const g = happyGraph();
    await publishDue(E, NOW, g.fetcher);
    const children = g.calls.filter((c) => c.method === "POST");
    expect(children.map((c) => (c.params.user_tags ? JSON.parse(c.params.user_tags).map((t: { username: string }) => t.username) : null))).toEqual([["ana"], null, ["ben", "cat"]]);
    await publishDue(E, NOW + 60, g.fetcher);
    const carousel = g.calls.filter((c) => c.method === "POST").at(-1)!;
    expect(carousel.params.media_type).toBe("CAROUSEL");
    expect(carousel.params.user_tags).toBeUndefined();
  });
});

describe("people list", () => {
  it("ranks people from tags, captions and the account's mirrored captions, without the account itself", async () => {
    await seedAccount();
    await seedPost({ id: "a", caption: "Dusk with @ben and @rico", at: NOW - 10 * DAY });
    await E.DB.prepare("UPDATE items SET user_tags = ? WHERE id = 'a-i0'").bind(JSON.stringify([{ username: "ana", x: 0.5, y: 0.5 }])).run();
    const g = fakeGraph((c) => {
      if (c.path === "/me") return { user_id: "17841400000", username: "rico" };
      return {
        data: [
          { id: "g1", media_type: "IMAGE", media_url: "https://scontent.cdninstagram.com/1.jpg", timestamp: "2027-01-01T00:00:00+0000", caption: "Swim with @Cat and @ben." },
          { id: "g2", media_type: "IMAGE", media_url: "https://scontent.cdninstagram.com/2.jpg", timestamp: "2026-12-01T00:00:00+0000" },
        ],
      };
    });
    await syncGrid(E, NOW, g.fetcher, true);
    expect(g.calls.find((c) => c.path.endsWith("/media"))!.params.fields).toContain("caption");
    expect((await E.DB.prepare("SELECT username FROM grid_mentions ORDER BY username").all()).results).toEqual([{ username: "ben" }, { username: "cat" }]);

    const res = await call({ token: await token("read") }, "GET", "/api/people");
    const { people } = (await res.json()) as { people: { username: string; tags: number; mentions: number }[] };
    expect(people.map((p) => p.username).sort()).toEqual(["ana", "ben", "cat"]);
    expect(people.find((p) => p.username === "ben")).toMatchObject({ mentions: 2, tags: 0 });
    expect(people.find((p) => p.username === "ana")).toMatchObject({ tags: 1 });
  });
});

describe("people suggestions", () => {
  it("lets an app with drafts attach people, which the person can dismiss without losing the approval", async () => {
    await seedPost({ status: "approved", photos: 2 });
    const app = { token: await token("drafts") };
    const res = await call(app, "PUT", "/api/posts/p1/people-suggestion", { people: ["ana", { username: "ben", itemId: "p1-i1", reason: "in the calendar" }] });
    expect(res.status).toBe(200);
    const post = (await res.json()) as { status: string; peopleSuggestion: unknown; items: { userTags: unknown[] }[] };
    expect(post.peopleSuggestion).toEqual([{ username: "ana" }, { username: "ben", itemId: "p1-i1", reason: "in the calendar" }]);
    // Nobody is tagged by a suggestion, and the approval stays.
    expect(post.items.every((i) => i.userTags.length === 0)).toBe(true);
    expect(post.status).toBe("approved");
    // An app without approve cannot tag people itself.
    expect((await call(app, "PATCH", "/api/posts/p1", { tags: { "p1-i0": [{ username: "ana", x: 0, y: 0 }] } })).status).toBe(403);

    const cleared = (await (await call(person, "PATCH", "/api/posts/p1", { clearPeopleSuggestion: true })).json()) as { status: string; peopleSuggestion: unknown };
    expect(cleared).toMatchObject({ status: "approved", peopleSuggestion: null });
  });

  it("refuses tokens with only read", async () => {
    await seedPost();
    expect((await call({ token: await token("read") }, "PUT", "/api/posts/p1/people-suggestion", { people: ["ana"] })).status).toBe(403);
  });

  it("stores people from a helper's answer as a suggestion", async () => {
    await seedPost({ caption: "Low tide" });
    const helper = await token("suggest");
    await E.DB.prepare("INSERT INTO suggest_requests (id, post_id, mode, caption, status, helper_id, created_at) VALUES ('r1', 'p1', 'review', 'Low tide', 'working', (SELECT id FROM api_tokens LIMIT 1), 0)").run();
    const res = await call({ token: helper }, "POST", "/api/suggest/requests/r1/result", { result: { caption: "Low tide", people: ["@ana"] } });
    expect(res.status).toBe(200);
    const row = await E.DB.prepare("SELECT people_suggestion, suggestion FROM posts WHERE id = 'p1'").first<{ people_suggestion: string; suggestion: string | null }>();
    expect(JSON.parse(row!.people_suggestion)).toEqual([{ username: "ana" }]);
    expect(row!.suggestion).toBeNull();
  });
});
