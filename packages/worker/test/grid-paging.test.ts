import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { loadMoreGrid, syncGrid } from "../src/maintenance";

const E = env as unknown as Env;
const NOW = 1_800_000_000;

const media = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${from + i}`, media_type: "IMAGE", media_url: `https://scontent.cdninstagram.com/${from + i}.jpg`, permalink: `https://instagram.com/p/${from + i}` }));

/** Fake media endpoint: 70 posts, 30 per page, cursor = start index. */
const fetcher = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname.endsWith("/me")) return Response.json({ user_id: "1784", username: "rico", profile_picture_url: "https://scontent.cdninstagram.com/a.jpg" });
  const start = Number(url.searchParams.get("after") ?? 0);
  const end = Math.min(70, start + Number(url.searchParams.get("limit")));
  const next = end < 70;
  return Response.json({ data: media(start, end - start), paging: { cursors: { after: String(end) }, ...(next ? { next: "https://graph.test/next" } : {}) } });
};

const ids = async () => (await E.DB.prepare("SELECT id FROM grid ORDER BY position").all<{ id: string }>()).results.map((r) => r.id);

beforeEach(async () => {
  await E.DB.exec("DELETE FROM grid; DELETE FROM grid_hashes; DELETE FROM settings;");
  for (const [k, v] of Object.entries({ ig_token: "T", ig_user_id: "1784", ig_username: "rico", ig_refreshed_at: String(NOW), ig_expires_at: String(NOW + 86400 * 50) })) {
    await E.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(k, v).run();
  }
});

describe("grid paging", () => {
  it("loads older pages until the end, in order", async () => {
    await syncGrid(E, NOW, fetcher, true);
    expect((await ids()).length).toBe(30);
    expect(await loadMoreGrid(E, fetcher)).toEqual({ added: 30, done: false });
    expect(await loadMoreGrid(E, fetcher)).toEqual({ added: 10, done: true });
    const all = await ids();
    expect(all).toEqual(Array.from({ length: 70 }, (_, i) => `m${i}`));
    expect(await loadMoreGrid(E, fetcher)).toEqual({ added: 0, done: true });
  });

  it("keeps photo hashes across a re-sync, also for posts loaded by scrolling", async () => {
    await syncGrid(E, NOW, fetcher, true);
    await loadMoreGrid(E, fetcher);
    await E.DB.prepare("INSERT INTO grid_hashes (id, dhash) VALUES ('m45', 'abcdefabcdefabcd'), ('m2', '0123456789abcdef')").run();
    await syncGrid(E, NOW + 1, fetcher, true);
    expect((await ids()).length).toBe(30);
    expect(await E.DB.prepare("SELECT dhash FROM grid WHERE id = 'm2'").first()).toEqual({ dhash: "0123456789abcdef" });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM grid_hashes").first<{ n: number }>())?.n).toBe(2);
    // Scrolling again brings m45 back with its hash.
    await loadMoreGrid(E, fetcher);
    expect(await E.DB.prepare("SELECT dhash FROM grid WHERE id = 'm45'").first()).toEqual({ dhash: "abcdefabcdefabcd" });
  });
});
