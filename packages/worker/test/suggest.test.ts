import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { secretSetting } from "../src/settings";
import { AUTO_SETTLE_S, MAX_PENDING_PAIRINGS, cleanupSuggest, normalizeCode } from "../src/suggest";
import { hmac, nowSec, sha256 } from "../src/util";

const E = env as unknown as Env;
const SELF = (exports as unknown as { default: Fetcher }).default;
const BASE = "https://tp.example";

async function sessionCookie(): Promise<string> {
  const exp = nowSec() + 3600;
  return `tp_session=${exp}.${await hmac(await secretSetting(E, "session_secret"), `s.${exp}`)}`;
}

type Who = { cookie: string } | { token: string } | null;

async function call(who: Who, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (who && "cookie" in who) headers.cookie = who.cookie;
  if (who && "token" in who) headers.authorization = `Bearer ${who.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return SELF.fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function seedPost(id = "p1", caption = "Low tide at dusk") {
  await E.DB.prepare("INSERT INTO posts (id, caption, created_at, updated_at) VALUES (?, ?, 0, 0)").bind(id, caption).run();
  await E.DB.prepare("INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, alt_text, uploaded_at) VALUES (?, ?, 0, ?, 1080, 1350, 4, '', 0)")
    .bind(`${id}-i0`, id, `photo/${id}-i0`)
    .run();
  await E.PHOTOS.put(`photo/${id}-i0`, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
}

/** Run the whole device-code pairing and return the helper's token. */
async function pair(person: Who, name = "laptop"): Promise<string> {
  const start = (await (await call(null, "POST", "/api/pair/start", { name })).json()) as { deviceCode: string; userCode: string };
  expect((await call(person, "POST", "/api/pair/allow", { userCode: start.userCode })).status).toBe(200);
  const res = (await (await call(null, "POST", "/api/pair/poll", { deviceCode: start.deviceCode })).json()) as { token: string };
  return res.token;
}

let person: Who;
beforeEach(async () => {
  for (const t of ["suggest_requests", "pairings", "api_tokens", "items", "posts"]) await E.DB.prepare(`DELETE FROM ${t}`).run();
  await E.DB.prepare("DELETE FROM settings WHERE key = 'auto_suggest'").run();
  person = { cookie: await sessionCookie() };
});

describe("pairing", () => {
  it("shows a code, waits for Allow, then hands out a suggest-only token exactly once", async () => {
    const startRes = await call(null, "POST", "/api/pair/start", { name: "studio mac" });
    expect(startRes.status).toBe(200);
    const start = (await startRes.json()) as { deviceCode: string; userCode: string; verifyUrl: string };
    expect(start.userCode).toMatch(/^[A-HJ-KM-NP-Z2-9]{4}-[A-HJ-KM-NP-Z2-9]{4}$/);
    expect(start.verifyUrl).toBe(`${BASE}/#/pair/${start.userCode}`);

    // Only the hash of the device code is stored.
    const row = await E.DB.prepare("SELECT device_hash FROM pairings").first<{ device_hash: string }>();
    expect(row?.device_hash).toBe(await sha256(start.deviceCode));

    expect(await (await call(null, "POST", "/api/pair/poll", { deviceCode: start.deviceCode })).json()).toEqual({ status: "pending" });

    // Allowing needs a signed-in browser.
    expect((await call(null, "POST", "/api/pair/allow", { userCode: start.userCode })).status).toBe(401);
    // Typed loosely by a person: lower case, no dash.
    const allow = await call(person, "POST", "/api/pair/allow", { userCode: start.userCode.toLowerCase().replace("-", "") });
    expect(await allow.json()).toEqual({ ok: true, name: "studio mac" });

    const done = (await (await call(null, "POST", "/api/pair/poll", { deviceCode: start.deviceCode })).json()) as { status: string; token: string; scopes: string[] };
    expect(done.status).toBe("allowed");
    expect(done.token).toMatch(/^tp_/);
    expect(done.scopes).toEqual(["suggest"]);
    const tok = await E.DB.prepare("SELECT name, scopes FROM api_tokens WHERE token_hash = ?").bind(await sha256(done.token)).first();
    expect(tok).toEqual({ name: "studio mac", scopes: "suggest" });

    // A second poll with the same device code gets nothing.
    expect((await call(null, "POST", "/api/pair/poll", { deviceCode: start.deviceCode })).status).toBe(410);
  });

  it("refuses unknown codes, expired pairings and unknown device codes", async () => {
    expect((await call(person, "POST", "/api/pair/allow", { userCode: "AAAA-BBBB" })).status).toBe(404);
    expect((await call(null, "POST", "/api/pair/poll", { deviceCode: "tpd_nope" })).status).toBe(410);
    const start = (await (await call(null, "POST", "/api/pair/start", {})).json()) as { deviceCode: string; userCode: string };
    await E.DB.prepare("UPDATE pairings SET expires_at = ?").bind(nowSec() - 1).run();
    expect((await call(person, "POST", "/api/pair/allow", { userCode: start.userCode })).status).toBe(404);
    expect((await call(null, "POST", "/api/pair/poll", { deviceCode: start.deviceCode })).status).toBe(410);
  });

  it("caps how many pairings can wait at once", async () => {
    for (let i = 0; i < MAX_PENDING_PAIRINGS; i++) expect((await call(null, "POST", "/api/pair/start", {})).status).toBe(200);
    expect((await call(null, "POST", "/api/pair/start", {})).status).toBe(429);
  });

  it("normalizes typed codes", () => {
    expect(normalizeCode(" kq7m 3xfd ")).toBe("KQ7M-3XFD");
  });
});

describe("scopes", () => {
  it("a suggest token cannot read posts, write drafts, approve, publish or pair", async () => {
    await seedPost();
    const token = { token: await pair(person) };
    expect((await call(token, "GET", "/api/posts")).status).toBe(403);
    expect((await call(token, "POST", "/api/posts", { caption: "x" })).status).toBe(403);
    expect((await call(token, "PUT", "/api/posts/p1/suggestion", { suggestion: "x" })).status).toBe(403);
    expect((await call(token, "PATCH", "/api/posts/p1", { caption: "x" })).status).toBe(403);
    expect((await call(token, "POST", "/api/posts/p1/approve", { version: 1 })).status).toBe(403);
    expect((await call(token, "POST", "/api/posts/p1/publish-now", { version: 1 })).status).toBe(403);
    expect((await call(token, "POST", "/api/posts/p1/suggest", { mode: "review" })).status).toBe(403);
    expect((await call(token, "POST", "/api/pair/allow", { userCode: "AAAA-BBBB" })).status).toBe(403);
    expect((await call(token, "GET", "/api/helpers")).status).toBe(403);
    expect((await call(token, "POST", "/api/tokens", { scopes: ["drafts"] })).status).toBe(403);
  });

  it("a drafts token cannot take suggestion requests", async () => {
    const res = (await (await call(person, "POST", "/api/tokens", { name: "script", scopes: ["drafts"] })).json()) as { token: string };
    expect((await call({ token: res.token }, "GET", "/api/suggest/next")).status).toBe(403);
    expect((await call({ token: res.token }, "POST", "/api/suggest/heartbeat")).status).toBe(403);
  });

  it("an approve token (a host app embedding the editor) can ask for suggestions but not pair or take jobs", async () => {
    await seedPost();
    const res = (await (await call(person, "POST", "/api/tokens", { name: "host", scopes: ["approve"] })).json()) as { token: string };
    const host = { token: res.token };
    const q = await call(host, "POST", "/api/posts/p1/suggest", { mode: "review" });
    expect(q.status).toBe(200);
    const { id } = (await q.json()) as { id: string };
    expect((await call(host, "GET", `/api/suggest/requests/${id}`)).status).toBe(200);
    expect((await call(host, "GET", "/api/helpers")).status).toBe(200);
    expect((await call(host, "GET", "/api/suggest/next?wait=0")).status).toBe(403);
    expect((await call(host, "POST", "/api/pair/allow", { userCode: "AAAA-BBBB" })).status).toBe(403);
  });

  it("tokens can be created with the suggest scope by hand (for bots like Eos)", async () => {
    const res = await call(person, "POST", "/api/tokens", { name: "bot", scopes: ["suggest", "bogus"] });
    const { id } = (await res.json()) as { id: string };
    expect(await E.DB.prepare("SELECT scopes FROM api_tokens WHERE id = ?").bind(id).first()).toEqual({ scopes: "suggest" });
  });
});

describe("queue", () => {
  it("runs a review request from the Suggest tap to a suggestion, never touching the caption", async () => {
    await seedPost();
    const token = { token: await pair(person) };

    // Nothing queued: the long-poll returns 204.
    expect((await call(token, "GET", "/api/suggest/next?wait=0")).status).toBe(204);

    const queued = (await (await call(person, "POST", "/api/posts/p1/suggest", { mode: "review", note: "keep it short" })).json()) as { id: string; status: string; helpersOnline: number };
    expect(queued.status).toBe("queued");
    expect(queued.helpersOnline).toBe(1);

    const jobRes = await call(token, "GET", "/api/suggest/next?wait=0");
    expect(jobRes.status).toBe(200);
    const job = (await jobRes.json()) as { id: string; mode: string; caption: string; note: string; prompt: string; system: string; photos: { id: string; url: string }[] };
    expect(job).toMatchObject({ id: queued.id, mode: "review", caption: "Low tide at dusk", note: "keep it short" });
    expect(job.prompt).toContain("Low tide at dusk");
    expect(job.photos).toHaveLength(1);
    // The photo link works without credentials and expires.
    const photo = await SELF.fetch(job.photos[0].url);
    expect(photo.status).toBe(200);

    // Taken once: a second poll finds nothing.
    expect((await call(token, "GET", "/api/suggest/next?wait=0")).status).toBe(204);

    const answer = '```json\n{"caption": "Low tide at dusk.", "notes": ["Added a full stop."]}\n```';
    expect((await call(token, "POST", `/api/suggest/requests/${job.id}/result`, { text: answer })).status).toBe(200);

    const status = (await (await call(person, "GET", `/api/suggest/requests/${job.id}`)).json()) as { status: string; result: unknown };
    expect(status).toMatchObject({ status: "done", result: { caption: "Low tide at dusk.", notes: ["Added a full stop."] } });

    const post = (await (await call(person, "GET", "/api/posts/p1")).json()) as { caption: string; suggestion: string; lastSuggestion: string; approved: boolean; version: number };
    expect(post.caption).toBe("Low tide at dusk");
    expect(post.suggestion).toBe("Low tide at dusk.");
    expect(post.lastSuggestion).toBe("Low tide at dusk.");
    expect(post.version).toBe(1);
    expect(post.approved).toBe(false);

    // Finished requests take no second answer.
    expect((await call(token, "POST", `/api/suggest/requests/${job.id}/result`, { text: answer })).status).toBe(409);
  });

  it("reviews the editor text sent with the tap, even when it is not saved yet", async () => {
    await seedPost();
    const token = { token: await pair(person) };
    await call(person, "POST", "/api/posts/p1/suggest", { mode: "review", caption: "Unsaved words" });
    const job = (await (await call(token, "GET", "/api/suggest/next?wait=0")).json()) as { caption: string; prompt: string };
    expect(job.caption).toBe("Unsaved words");
    expect(job.prompt).toContain("Unsaved words");
  });

  it("returns alt text to the editor without writing the alt-text fields", async () => {
    await seedPost();
    const token = { token: await pair(person) };
    const { id } = (await (await call(person, "POST", "/api/posts/p1/suggest", { mode: "alt" })).json()) as { id: string };
    await call(token, "GET", "/api/suggest/next?wait=0");
    const res = await call(token, "POST", `/api/suggest/requests/${id}/result`, { result: { alt: { "p1-i0": "Wet sand under a pink sky.", "other-post-item": "x" } } });
    expect(res.status).toBe(200);
    const status = (await (await call(person, "GET", `/api/suggest/requests/${id}`)).json()) as { result: unknown };
    expect(status.result).toEqual({ alt: { "p1-i0": "Wet sand under a pink sky." } });
    expect(await E.DB.prepare("SELECT alt_text, alt_suggestion FROM items WHERE id = 'p1-i0'").first()).toEqual({ alt_text: "", alt_suggestion: "Wet sand under a pink sky." });
    expect(await E.DB.prepare("SELECT suggestion FROM posts WHERE id = 'p1'").first()).toEqual({ suggestion: null });
  });

  it("a review without changes leaves no suggestion", async () => {
    await seedPost();
    const token = { token: await pair(person) };
    const { id } = (await (await call(person, "POST", "/api/posts/p1/suggest", { mode: "review" })).json()) as { id: string };
    await call(token, "GET", "/api/suggest/next?wait=0");
    await call(token, "POST", `/api/suggest/requests/${id}/result`, { result: { caption: "Low tide at dusk\n", notes: [] } });
    expect(await E.DB.prepare("SELECT suggestion, last_suggestion FROM posts WHERE id = 'p1'").first()).toEqual({ suggestion: null, last_suggestion: null });
  });

  it("lets only the helper that took a request answer it", async () => {
    await seedPost();
    const a = { token: await pair(person, "a") };
    const b = { token: await pair(person, "b") };
    const { id } = (await (await call(person, "POST", "/api/posts/p1/suggest", { mode: "draft" })).json()) as { id: string };
    expect((await call(a, "GET", "/api/suggest/next?wait=0")).status).toBe(200);
    expect((await call(b, "POST", `/api/suggest/requests/${id}/result`, { result: { caption: "hijack" } })).status).toBe(403);
    // A person's session cannot post results either.
    expect((await call(person, "POST", `/api/suggest/requests/${id}/result`, { result: { caption: "x" } })).status).toBe(403);
  });

  it("records a bad answer as failed and a helper's own error message", async () => {
    await seedPost();
    const token = { token: await pair(person) };
    const first = (await (await call(person, "POST", "/api/posts/p1/suggest", { mode: "review" })).json()) as { id: string };
    await call(token, "GET", "/api/suggest/next?wait=0");
    expect((await call(token, "POST", `/api/suggest/requests/${first.id}/result`, { text: "Sorry, I can't." })).status).toBe(422);
    expect(await (await call(person, "GET", `/api/suggest/requests/${first.id}`)).json()).toMatchObject({ status: "failed", error: "The model did not answer with JSON." });

    const second = (await (await call(person, "POST", "/api/posts/p1/suggest", { mode: "review" })).json()) as { id: string };
    await call(token, "GET", "/api/suggest/next?wait=0");
    await call(token, "POST", `/api/suggest/requests/${second.id}/result`, { error: "claude: not logged in" });
    expect(await (await call(person, "GET", `/api/suggest/requests/${second.id}`)).json()).toMatchObject({ status: "failed", error: "claude: not logged in" });
  });

  it("a new tap replaces the open request, and canceled requests are not handed out", async () => {
    await seedPost();
    const token = { token: await pair(person) };
    const one = (await (await call(person, "POST", "/api/posts/p1/suggest", { mode: "review" })).json()) as { id: string };
    const two = (await (await call(person, "POST", "/api/posts/p1/suggest", { mode: "alt" })).json()) as { id: string };
    expect(await (await call(person, "GET", `/api/suggest/requests/${one.id}`)).json()).toMatchObject({ status: "canceled" });
    expect((await call(person, "DELETE", `/api/suggest/requests/${two.id}`)).status).toBe(200);
    expect((await call(token, "GET", "/api/suggest/next?wait=0")).status).toBe(204);
  });

  it("rejects unknown modes and posts", async () => {
    await seedPost();
    expect((await call(person, "POST", "/api/posts/p1/suggest", { mode: "publish" })).status).toBe(400);
    expect((await call(person, "POST", "/api/posts/nope/suggest", { mode: "review" })).status).toBe(404);
  });

  it("a long-poll picks up a request queued while it waits", async () => {
    await seedPost();
    const token = { token: await pair(person) };
    const poll = call(token, "GET", "/api/suggest/next?wait=6");
    await new Promise((r) => setTimeout(r, 500));
    await call(person, "POST", "/api/posts/p1/suggest", { mode: "review" });
    expect((await poll).status).toBe(200);
  });
});

describe("heartbeat", () => {
  it("shows a helper online after it polls, and offline after a minute of silence", async () => {
    const token = { token: await pair(person, "desk") };
    let list = (await (await call(person, "GET", "/api/helpers")).json()) as { helpers: { name: string; online: boolean }[] };
    expect(list.helpers).toEqual([expect.objectContaining({ name: "desk", online: false })]);
    expect(await (await call(token, "POST", "/api/suggest/heartbeat")).json()).toMatchObject({ ok: true });
    list = (await (await call(person, "GET", "/api/helpers")).json()) as typeof list;
    expect(list.helpers[0].online).toBe(true);
    await E.DB.prepare("UPDATE api_tokens SET last_used_at = ?").bind(nowSec() - 120).run();
    list = (await (await call(person, "GET", "/api/helpers")).json()) as typeof list;
    expect(list.helpers[0].online).toBe(false);
  });
});

describe("cleanup", () => {
  it("fails lost work, expires pairings and forgets old requests", async () => {
    await seedPost();
    const now = nowSec();
    await E.DB.prepare("INSERT INTO suggest_requests (id, post_id, mode, status, claimed_at, created_at) VALUES ('w', 'p1', 'review', 'working', ?, ?)").bind(now - 600, now - 600).run();
    await E.DB.prepare("INSERT INTO suggest_requests (id, post_id, mode, status, created_at) VALUES ('old', 'p1', 'review', 'done', ?)").bind(now - 90000).run();
    await call(null, "POST", "/api/pair/start", {});
    await E.DB.prepare("UPDATE pairings SET expires_at = ?").bind(now - 1).run();
    await cleanupSuggest(E, now);
    expect(await E.DB.prepare("SELECT status FROM suggest_requests WHERE id = 'w'").first()).toEqual({ status: "failed" });
    expect(await E.DB.prepare("SELECT id FROM suggest_requests WHERE id = 'old'").first()).toBeNull();
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM pairings").first<{ n: number }>())?.n).toBe(0);
  });
});

/** Minimal JPEG header with an SOF0 segment. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 1350 >> 8, 1350 & 255, 1080 >> 8, 1080 & 255, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xd9]);

async function upload(who: Who, postId: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "image/jpeg" };
  if (who && "cookie" in who) headers.cookie = who.cookie;
  if (who && "token" in who) headers.authorization = `Bearer ${who.token}`;
  return SELF.fetch(`${BASE}/api/posts/${postId}/items`, { method: "POST", headers, body: JPEG });
}

/** Let the settle time pass for every queued request. */
const settle = () => E.DB.prepare("UPDATE suggest_requests SET not_before = 0").run();

type Job = { id: string; mode: string; photos: { id: string }[] };
type PostView = { caption: string; suggestion: string | null; items: { id: string; altText: string; altSuggestion: string | null }[]; suggesting: { mode: string; status: string }[]; version: number };

describe("automatic suggestions", () => {
  it("is off by default: photos queue nothing", async () => {
    await call(person, "POST", "/api/posts", {}).then(async (r) => {
      const { id } = (await r.json()) as { id: string };
      await pair(person);
      expect((await upload(person, id)).status).toBe(200);
    });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM suggest_requests").first<{ n: number }>())?.n).toBe(0);
    expect(await (await call(person, "GET", "/api/suggest/auto")).json()).toMatchObject({ on: false, helpers: 1 });
  });

  it("only signed-in people and approve tokens turn it on; helpers cannot", async () => {
    const helper = { token: await pair(person) };
    expect((await call(helper, "PUT", "/api/suggest/auto", { on: true })).status).toBe(403);
    expect((await call(person, "PUT", "/api/suggest/auto", { on: "yes" })).status).toBe(400);
    expect(await (await call(person, "PUT", "/api/suggest/auto", { on: true })).json()).toMatchObject({ on: true });
  });

  it("queues nothing while no helper is paired", async () => {
    await call(person, "PUT", "/api/suggest/auto", { on: true });
    const { id } = (await (await call(person, "POST", "/api/posts", {})).json()) as { id: string };
    await upload(person, id);
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM suggest_requests").first<{ n: number }>())?.n).toBe(0);
  });

  it("turns a batch of new photos into one alt-text and one caption request, shown as suggestions only", async () => {
    const helper = { token: await pair(person) };
    await call(person, "PUT", "/api/suggest/auto", { on: true });
    const { id } = (await (await call(person, "POST", "/api/posts", {})).json()) as { id: string };
    await upload(person, id);
    await upload(person, id);
    const after = (await (await upload(person, id)).json()) as PostView;
    expect(after.suggesting).toEqual([
      { mode: "alt", status: "queued" },
      { mode: "draft", status: "queued" },
    ]);

    // Nothing is handed out until the uploads settle.
    expect((await call(helper, "GET", "/api/suggest/next?wait=0")).status).toBe(204);
    const row = await E.DB.prepare("SELECT MIN(not_before) AS t FROM suggest_requests").first<{ t: number }>();
    expect(row!.t).toBeGreaterThanOrEqual(nowSec() + AUTO_SETTLE_S - 2);
    await settle();

    const alt = (await (await call(helper, "GET", "/api/suggest/next?wait=0")).json()) as Job;
    expect(alt.mode).toBe("alt");
    expect(alt.photos).toHaveLength(3);
    // The caption was written while the helper worked on alt text: the caption request reviews it.
    await call(person, "PATCH", `/api/posts/${id}`, { caption: "Low tide" });
    const cap = (await (await call(helper, "GET", "/api/suggest/next?wait=0")).json()) as Job;
    expect(cap.mode).toBe("review");

    const ids = alt.photos.map((p) => p.id);
    await call(helper, "POST", `/api/suggest/requests/${alt.id}/result`, { result: { alt: Object.fromEntries(ids.map((i, n) => [i, `Photo ${n + 1}`])) } });
    await call(helper, "POST", `/api/suggest/requests/${cap.id}/result`, { result: { caption: "Low tide.", notes: [] } });

    const post = (await (await call(person, "GET", `/api/posts/${id}`)).json()) as PostView;
    expect(post.suggesting).toEqual([]);
    expect(post.caption).toBe("Low tide");
    expect(post.suggestion).toBe("Low tide.");
    expect(post.items.map((i) => [i.altText, i.altSuggestion])).toEqual([
      ["", "Photo 1"],
      ["", "Photo 2"],
      ["", "Photo 3"],
    ]);

    // One tap uses a suggestion; dismissing another is not an edit.
    const used = (await (await call(person, "PATCH", `/api/posts/${id}`, { alt: { [ids[0]!]: "Photo 1" } })).json()) as PostView;
    expect(used.items[0]).toMatchObject({ altText: "Photo 1", altSuggestion: null });
    const dismissed = (await (await call(person, "PATCH", `/api/posts/${id}`, { dismissAlt: [ids[1]] })).json()) as PostView;
    expect(dismissed.items[1]).toMatchObject({ altText: "", altSuggestion: null });
    expect(dismissed.version).toBe(used.version);
    // Typing other alt text keeps the suggestion next to the input.
    const typed = (await (await call(person, "PATCH", `/api/posts/${id}`, { alt: { [ids[2]!]: "Mine" } })).json()) as PostView;
    expect(typed.items[2]).toMatchObject({ altText: "Mine", altSuggestion: "Photo 3" });
  });

  it("works for drafts made by an API token, and skips the caption when the draft brought a suggestion", async () => {
    await pair(person);
    await call(person, "PUT", "/api/suggest/auto", { on: true });
    const tok = await E.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES ('t-d', 'agent', ?, 'read drafts', 0)").bind(await sha256("tp_drafts")).run();
    expect(tok.success).toBe(true);
    const agent = { token: "tp_drafts" };
    const { id } = (await (await call(agent, "POST", "/api/posts", { suggestion: "From the agent" })).json()) as { id: string };
    const post = (await (await upload(agent, id)).json()) as PostView;
    expect(post.suggesting).toEqual([{ mode: "alt", status: "queued" }]);
  });

  it("does not ask again for a caption once one was suggested, nor step on a Suggest tap", async () => {
    const helper = { token: await pair(person) };
    await call(person, "PUT", "/api/suggest/auto", { on: true });
    await seedPost("p2", "");
    await E.DB.prepare("UPDATE posts SET last_suggestion = 'old' WHERE id = 'p2'").run();
    await E.DB.prepare("UPDATE items SET alt_text = 'set' WHERE post_id = 'p2'").run();
    const one = (await (await upload(person, "p2")).json()) as PostView;
    expect(one.suggesting).toEqual([{ mode: "alt", status: "queued" }]);

    // A person's tap replaces the automatic request and further photos leave it alone.
    await call(person, "POST", "/api/posts/p2/suggest", { mode: "draft" });
    const two = (await (await upload(person, "p2")).json()) as PostView;
    expect(two.suggesting).toEqual([{ mode: "draft", status: "queued" }]);
    const job = (await (await call(helper, "GET", "/api/suggest/next?wait=0")).json()) as Job;
    expect(job.mode).toBe("draft");
  });
});
