import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { syncGrid } from "../src/maintenance";
import { sha256 } from "../src/util";

const E = env as unknown as Env;
const SELF = (exports as unknown as { default: Fetcher }).default;
const NOW = 1_800_000_000;

let fields = "";
const fetcher = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname.endsWith("/me")) return Response.json({ user_id: "1784", username: "rico" });
  fields = url.searchParams.get("fields") ?? "";
  return Response.json({
    data: [
      {
        id: "album",
        media_type: "CAROUSEL_ALBUM",
        media_url: "https://scontent.cdninstagram.com/cover.jpg",
        permalink: "https://instagram.com/p/album",
        timestamp: "2026-11-01T10:00:00+0000",
        caption: "Low tide #sea",
        children: {
          data: [
            { id: "c1", media_type: "IMAGE", media_url: "https://scontent.cdninstagram.com/c1.jpg" },
            { id: "c2", media_type: "VIDEO", media_url: "https://scontent.cdninstagram.com/c2.mp4", thumbnail_url: "https://scontent.cdninstagram.com/c2.jpg" },
          ],
        },
      },
      { id: "single", media_type: "IMAGE", media_url: "https://scontent.cdninstagram.com/s.jpg", permalink: "https://instagram.com/p/single" },
    ],
  });
};

beforeEach(async () => {
  await E.DB.exec("DELETE FROM grid; DELETE FROM grid_hashes; DELETE FROM settings; DELETE FROM items; DELETE FROM posts;");
  for (const [k, v] of Object.entries({ ig_token: "T", ig_user_id: "1784", ig_username: "rico", ig_refreshed_at: String(NOW), ig_expires_at: String(NOW + 86400 * 50) })) {
    await E.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(k, v).run();
  }
});

async function readToken(): Promise<string> {
  const token = `tp_test_read_${Math.random().toString(36).slice(2)}`;
  await E.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES (?, 'test', ?, 'read', 0)").bind(crypto.randomUUID(), await sha256(token)).run();
  return token;
}

describe("grid details for the post viewer", () => {
  it("mirrors captions and carousel photos, and links posts tidepost published", async () => {
    await syncGrid(E, NOW, fetcher, true);
    expect(fields).toContain("caption");
    expect(fields).toContain("children{");
    await E.DB.prepare("INSERT INTO posts (id, status, ig_media_id, created_at, updated_at) VALUES ('p1', 'published', 'album', 0, 0)").run();

    const res = await SELF.fetch("https://tp.example/api/grid", { headers: { authorization: `Bearer ${await readToken()}` } });
    const body = await res.json<{ items: Record<string, unknown>[] }>();
    expect(body.items[0]).toMatchObject({
      id: "album",
      caption: "Low tide #sea",
      timestamp: "2026-11-01T10:00:00+0000",
      postId: "p1",
      children: [
        { id: "c1", mediaType: "IMAGE" },
        { id: "c2", mediaType: "VIDEO" },
      ],
    });
    // The stored image addresses stay on the server.
    expect(JSON.stringify(body)).not.toContain("cdninstagram");
    expect(body.items[1]).toMatchObject({ id: "single", caption: null, children: null, postId: null });

    const row = await E.DB.prepare("SELECT children FROM grid WHERE id = 'album'").first<{ children: string }>();
    expect(JSON.parse(row!.children)[1].url).toBe("https://scontent.cdninstagram.com/c2.jpg");
  });

  it("answers 404 for a carousel photo that is not there", async () => {
    await syncGrid(E, NOW, fetcher, true);
    const auth = { authorization: `Bearer ${await readToken()}` };
    expect((await SELF.fetch("https://tp.example/api/grid/album/image?n=5", { headers: auth })).status).toBe(404);
    expect((await SELF.fetch("https://tp.example/api/grid/single/image?n=0", { headers: auth })).status).toBe(404);
  });
});
