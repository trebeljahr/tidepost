import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { storageUse, sweepOrphans } from "../src/storage";
import { sha256 } from "../src/util";

const E = env as unknown as Env;
const SELF = (exports as unknown as { default: Fetcher }).default;
const BASE = "https://tp.example";
const MB = 1024 * 1024;

function fakeJpeg(width: number, height: number, pad = 0): Uint8Array {
  const head = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const out = new Uint8Array(head.length + pad + 2);
  out.set(head);
  out.set([0xff, 0xd9], head.length + pad);
  return out;
}

async function makeToken(scopes: string): Promise<string> {
  const token = `tp_test_${Math.random().toString(36).slice(2)}`;
  await E.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, 0)").bind(crypto.randomUUID(), "test", await sha256(token), scopes).run();
  return token;
}

async function reset(): Promise<void> {
  await E.DB.exec("DELETE FROM items; DELETE FROM posts; DELETE FROM settings;");
  for (const k of (await E.PHOTOS.list()).keys) await E.PHOTOS.delete(k.name);
}

function call(token: string, path: string, init: { method?: string; json?: unknown; body?: Uint8Array } = {}): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (init.json !== undefined) headers["content-type"] = "application/json";
  return SELF.fetch(`${BASE}${path}`, { method: init.method ?? "POST", headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
}

describe("storage guardrails", () => {
  it("counts photos and originals, and refuses uploads past the limit", async () => {
    await reset();
    const limited = { ...E, STORAGE_LIMIT_MB: "1" } as Env;
    expect((await storageUse(limited)).limitBytes).toBe(MB);
    const token = await makeToken("read drafts");
    const post = (await (await call(token, "/api/posts", { json: {} })).json()) as { id: string };
    expect((await call(token, `/api/posts/${post.id}/items`, { body: fakeJpeg(1080, 1350, 1000) })).status).toBe(200);
    const use = await storageUse(E);
    expect(use.usedBytes).toBeGreaterThan(1000);
    expect(use.openPosts).toBe(1);
    // Default limit (500 MB) is far away; a photo near the 8 MB cap still fits.
    expect(use.nearlyFull).toBe(false);
  });

  it("answers 507 when the store is full and 429 at the post limit", async () => {
    await reset();
    const token = await makeToken("read drafts");
    const post = (await (await call(token, "/api/posts", { json: {} })).json()) as { id: string };
    // Pretend 500 MB are already stored.
    await E.DB.prepare("INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, uploaded_at) VALUES ('big', ?, 0, 'photo/big', 1080, 1350, ?, 0)").bind(post.id, 500 * MB).run();
    const full = await call(token, `/api/posts/${post.id}/items`, { body: fakeJpeg(1080, 1350) });
    expect(full.status).toBe(507);
    expect(((await full.json()) as { error: string }).error).toMatch(/storage is full/);
    expect((await storageUse(E)).nearlyFull).toBe(true);

    await reset();
    for (let i = 0; i < 200; i++) await E.DB.prepare("INSERT INTO posts (id, created_at, updated_at) VALUES (?, 0, 0)").bind(`p${i}`).run();
    const tooMany = await call(token, "/api/posts", { json: {} });
    expect(tooMany.status).toBe(429);
  });

  it("reports storage in /api/due", async () => {
    await reset();
    const token = await makeToken("read");
    const due = (await (await call(token, "/api/due", { method: "GET" })).json()) as { storage: { usedBytes: number; limitBytes: number } };
    expect(due.storage).toMatchObject({ usedBytes: 0, limitBytes: 500 * MB });
  });

  it("sweeps only old photos that no item points to, once a day", async () => {
    await reset();
    const now = Math.floor(Date.now() / 1000);
    await E.DB.prepare("INSERT INTO posts (id, created_at, updated_at) VALUES ('p', 0, 0)").run();
    await E.DB.prepare("INSERT INTO items (id, post_id, position, kv_key, width, height, bytes, uploaded_at) VALUES ('kept', 'p', 0, 'photo/kept', 1080, 1350, 4, 0)").run();
    await E.PHOTOS.put("photo/kept", "x", { metadata: { at: now - 3 * 86400 } });
    await E.PHOTOS.put("photo/orphan", "x", { metadata: { at: now - 3 * 86400 } });
    await E.PHOTOS.put("original/orphan", "x", { metadata: { at: now - 3 * 86400 } });
    await E.PHOTOS.put("photo/young", "x", { metadata: { at: now - 60 } });
    await E.PHOTOS.put("photo/undated", "x");
    expect(await sweepOrphans(E, now)).toBe(2);
    const left = (await E.PHOTOS.list()).keys.map((k) => k.name).sort();
    expect(left).toEqual(["photo/kept", "photo/undated", "photo/young"]);
    await E.PHOTOS.put("photo/orphan2", "x", { metadata: { at: now - 3 * 86400 } });
    expect(await sweepOrphans(E, now + 60)).toBe(0); // not again the same day
  });
});
