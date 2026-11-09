import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { sha256 } from "../src/util";

const E = env as unknown as Env;
const SELF = (exports as unknown as { default: Fetcher }).default;
const BASE = "https://tp.example";

async function makeToken(scopes: string): Promise<string> {
  const token = `tp_test_v_${Math.random().toString(36).slice(2)}`;
  await E.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, 0)")
    .bind(crypto.randomUUID(), "test", await sha256(token), scopes)
    .run();
  return token;
}

function fakeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xd9]);
}

describe("ifVersion precondition for offline edits", () => {
  it("applies an edit made against the current version and refuses one made against an older version", async () => {
    const token = await makeToken("read drafts approve");
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const created = (await (await SELF.fetch(`${BASE}/api/posts`, { method: "POST", headers, body: "{}" })).json()) as { id: string; version: number };

    const ok = await SELF.fetch(`${BASE}/api/posts/${created.id}`, { method: "PATCH", headers, body: JSON.stringify({ caption: "first", ifVersion: created.version }) });
    expect(ok.status).toBe(200);
    const after = (await ok.json()) as { version: number; caption: string };
    expect(after.version).toBe(created.version + 1);

    const stale = await SELF.fetch(`${BASE}/api/posts/${created.id}`, { method: "PATCH", headers, body: JSON.stringify({ caption: "stale", ifVersion: created.version }) });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ conflict: true, version: after.version });
    const now = (await (await SELF.fetch(`${BASE}/api/posts/${created.id}`, { headers })).json()) as { caption: string };
    expect(now.caption).toBe("first");

    // Without ifVersion, edits behave as before.
    expect((await SELF.fetch(`${BASE}/api/posts/${created.id}`, { method: "PATCH", headers, body: JSON.stringify({ caption: "plain" }) })).status).toBe(200);
  });

  it("checks x-if-version on photo uploads", async () => {
    const token = await makeToken("read drafts");
    const auth = { authorization: `Bearer ${token}` };
    const created = (await (await SELF.fetch(`${BASE}/api/posts`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" })).json()) as { id: string; version: number };
    const up = (v: number) => SELF.fetch(`${BASE}/api/posts/${created.id}/items`, { method: "POST", headers: { ...auth, "content-type": "image/jpeg", "x-if-version": String(v) }, body: fakeJpeg(1080, 1350) });
    const first = await up(created.version);
    expect(first.status).toBe(200);
    const stale = await up(created.version);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ conflict: true });
  });
});
