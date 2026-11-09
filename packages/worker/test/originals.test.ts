import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { imageType } from "../src/api";
import type { Env } from "../src/env";
import { deletePhotos } from "../src/publisher";
import { sha256 } from "../src/util";

const E = env as unknown as Env;
const SELF = (exports as unknown as { default: Fetcher }).default;
const BASE = "https://tp.example";

function fakeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xd9]);
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function makeToken(scopes: string): Promise<string> {
  const token = `tp_test_${scopes.replace(/ /g, "_")}_${Math.random().toString(36).slice(2)}`;
  await E.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, 0)")
    .bind(crypto.randomUUID(), "test", await sha256(token), scopes)
    .run();
  return token;
}

function send(token: string, path: string, method: string, body?: Uint8Array, headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(`${BASE}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...headers }, body });
}

interface PostJson {
  id: string;
  version: number;
  status: string;
  items: { id: string; width: number; height: number; original: { type: string; bytes: number } | null; cropOffset: number | null; cropZoom: number | null; cropCross: number | null }[];
}

async function draftWithPhoto(token: string): Promise<{ post: PostJson; itemId: string }> {
  const created = (await (await SELF.fetch(`${BASE}/api/posts`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ caption: "hi" }),
  })).json()) as PostJson;
  const res = await send(token, `/api/posts/${created.id}/items`, "POST", fakeJpeg(1080, 1350), { "content-type": "image/jpeg", "x-crop-offset": "0.25" });
  expect(res.status).toBe(200);
  const post = (await res.json()) as PostJson;
  return { post, itemId: post.items[0]!.id };
}

describe("originals", () => {
  it("names the photo it added, for uploads that run side by side", async () => {
    const token = await makeToken("read drafts");
    const { post } = await draftWithPhoto(token);
    const res = await send(token, `/api/posts/${post.id}/items`, "POST", fakeJpeg(1080, 1350), { "content-type": "image/jpeg" });
    const body = (await res.json()) as PostJson & { addedItemId: string };
    expect(body.items.map((i) => i.id)).toContain(body.addedItemId);
    expect(body.addedItemId).not.toBe(post.items[0]!.id);
  });

  it("sniffs JPEG, PNG and WebP", () => {
    expect(imageType(fakeJpeg(10, 10))).toBe("image/jpeg");
    expect(imageType(PNG)).toBe("image/png");
    expect(imageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(imageType(new TextEncoder().encode("GIF89a"))).toBeNull();
  });

  it("keeps the original and the crop position, and serves the original back", async () => {
    const token = await makeToken("read drafts");
    const { post, itemId } = await draftWithPhoto(token);
    expect(post.items[0]).toMatchObject({ original: null, cropOffset: 0.25 });

    const put = await send(token, `/api/items/${itemId}/original`, "PUT", PNG, { "content-type": "image/png" });
    expect(put.status).toBe(200);
    const after = (await put.json()) as PostJson;
    expect(after.items[0]).toMatchObject({ original: { type: "image/png", bytes: PNG.byteLength }, cropOffset: 0.25 });
    expect(after.version).toBe(post.version); // the original is not a content edit

    const got = await send(token, `/api/items/${itemId}/original`, "GET");
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG);

    expect((await send(token, `/api/items/${itemId}/original`, "PUT", new TextEncoder().encode("GIF89a"))).status).toBe(415);
  });

  it("replaces the crop in place and drops the approval", async () => {
    const token = await makeToken("read drafts approve");
    const { post, itemId } = await draftWithPhoto(token);
    const res = await send(token, `/api/items/${itemId}/image`, "PUT", fakeJpeg(1080, 1080), { "content-type": "image/jpeg", "x-crop-offset": "0.9", "x-dhash": "00ff00ff00ff00ff" });
    expect(res.status).toBe(200);
    const after = (await res.json()) as PostJson;
    expect(after.items).toHaveLength(1);
    expect(after.items[0]).toMatchObject({ id: itemId, width: 1080, height: 1080, cropOffset: 0.9 });
    expect(after.version).toBe(post.version + 1);
    expect((await send(token, `/api/items/${itemId}/image`, "PUT", PNG)).status).toBe(415);
  });

  it("keeps a smaller crop box's size and place, clamped; older uploads have none", async () => {
    const token = await makeToken("read drafts");
    const { post, itemId } = await draftWithPhoto(token);
    expect(post.items[0]).toMatchObject({ cropZoom: null, cropCross: null });
    const res = await send(token, `/api/items/${itemId}/image`, "PUT", fakeJpeg(1080, 1350), { "content-type": "image/jpeg", "x-crop-offset": "0.4", "x-crop-zoom": "1.5", "x-crop-cross": "2" });
    expect(((await res.json()) as PostJson).items[0]).toMatchObject({ cropOffset: 0.4, cropZoom: 1.5, cropCross: 1 });
    const kept = await send(token, `/api/items/${itemId}/original`, "PUT", PNG, { "content-type": "image/png", "x-crop-zoom": "nope" });
    expect(((await kept.json()) as PostJson).items[0]).toMatchObject({ cropZoom: 1.5, cropCross: 1 });
  });

  it("lets drafts tokens change photos of drafts only", async () => {
    const drafts = await makeToken("read drafts");
    const { post, itemId } = await draftWithPhoto(drafts);
    await E.DB.prepare("UPDATE posts SET status = 'approved' WHERE id = ?").bind(post.id).run();
    expect((await send(drafts, `/api/items/${itemId}/original`, "PUT", PNG)).status).toBe(403);
    expect((await send(drafts, `/api/items/${itemId}/image`, "PUT", fakeJpeg(1080, 1080))).status).toBe(403);
    expect((await send(await makeToken("read"), `/api/items/${itemId}/original`, "PUT", PNG)).status).toBe(403);
  });

  it("deletes originals with the photos after publishing and with the photo", async () => {
    const token = await makeToken("read drafts approve");
    const { post, itemId } = await draftWithPhoto(token);
    await send(token, `/api/items/${itemId}/original`, "PUT", PNG);
    expect(await E.PHOTOS.get(`original/${itemId}`)).not.toBeNull();
    await deletePhotos(E, post.id);
    expect(await E.PHOTOS.get(`original/${itemId}`)).toBeNull();
    expect(await E.DB.prepare("SELECT original_key FROM items WHERE id = ?").bind(itemId).first()).toEqual({ original_key: null });

    const second = await draftWithPhoto(token);
    await send(token, `/api/items/${second.itemId}/original`, "PUT", PNG);
    expect((await send(token, `/api/items/${second.itemId}`, "DELETE")).status).toBe(200);
    expect(await E.PHOTOS.get(`original/${second.itemId}`)).toBeNull();
  });
});
