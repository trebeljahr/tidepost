import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TidepostClient } from "../src/client.mjs";
import { centerCrop, dhash, hamming } from "../src/images.mjs";
import { createServer } from "../src/server.mjs";

/** A stand-in for tidepost with the calls the MCP server may make, and a log of every request. */
function fakeTidepost() {
  const state = { posts: new Map(), requests: [], pairings: new Map(), tokens: new Map(), n: 0 };
  const id = () => `id${++state.n}`;
  const present = (p) => ({ ...p, items: p.items.map(({ jpeg: _j, ...it }) => it) });
  const server = httpServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    state.requests.push({ method: req.method, path, headers: req.headers, json: req.headers["content-type"] === "application/json" ? JSON.parse(body.toString() || "{}") : null, bytes: body.length });
    const send = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const json = state.requests.at(-1).json;
    if (path === "/api/pair/start") {
      const deviceCode = `dev${++state.n}`;
      state.pairings.set(deviceCode, { scopes: json.scopes, name: json.name, polls: 0 });
      return send(200, { deviceCode, userCode: "ABCD-EFGH", verifyUrl: `${origin()}/#/connect/ABCD-EFGH`, expiresIn: 600, interval: 0.02 });
    }
    if (path === "/api/pair/poll") {
      const p = state.pairings.get(json.deviceCode);
      if (!p) return send(410, { error: "gone" });
      if (++p.polls < 2) return send(200, { status: "pending" });
      const token = `tok${++state.n}`;
      state.tokens.set(token, p.scopes);
      state.pairings.delete(json.deviceCode);
      return send(200, { status: "allowed", token });
    }
    const scopes = state.tokens.get((req.headers.authorization ?? "").replace("Bearer ", ""));
    if (!scopes) return send(401, { error: "Sign in." });
    if (path === "/api/posts" && req.method === "GET") return send(200, { posts: [...state.posts.values()].map(present) });
    if (path === "/api/posts" && req.method === "POST") {
      const p = { id: id(), status: "draft", caption: json.caption ?? "", suggestion: null, aspect: json.aspect ?? "4:5", scheduledAt: null, version: 1, items: [], problems: [] };
      state.posts.set(p.id, p);
      return send(200, present(p));
    }
    if (path === "/api/hashes") return send(200, { own: [...state.posts.values()].flatMap((p) => p.items.map((it) => ({ postId: p.id, itemId: it.id, dhash: it.dhash, status: p.status }))), grid: [] });
    let m = path.match(/^\/api\/posts\/([\w-]+)(?:\/(items|suggestion))?$/);
    if (m) {
      const p = state.posts.get(m[1]);
      if (!p) return send(404, { error: "No such post." });
      if (!m[2] && req.method === "GET") return send(200, present(p));
      if (m[2] === "items" && req.method === "POST") {
        const size = await sharp(body).metadata();
        const it = { id: id(), position: p.items.length, width: size.width, height: size.height, bytes: body.length, altText: decodeURIComponent(req.headers["x-alt-text"] ?? ""), dhash: req.headers["x-dhash"], format: size.format, original: null };
        p.items.push(it);
        p.version++;
        return send(200, { ...present(p), addedItemId: it.id });
      }
      if (m[2] === "suggestion" && req.method === "PUT") {
        p.suggestion = json.suggestion;
        return send(200, present(p));
      }
    }
    m = path.match(/^\/api\/items\/([\w-]+)\/original$/);
    if (m && req.method === "PUT") {
      const p = [...state.posts.values()].find((x) => x.items.some((it) => it.id === m[1]));
      p.items.find((it) => it.id === m[1]).original = { type: "image/jpeg", bytes: body.length };
      return send(200, present(p));
    }
    send(404, { error: `Not in the fake: ${req.method} ${path}` });
  });
  let port = 0;
  const origin = () => `http://127.0.0.1:${port}`;
  return {
    state,
    origin,
    start: () =>
      new Promise((r) =>
        server.listen(0, "127.0.0.1", () => {
          port = server.address().port;
          r();
        }),
      ),
    stop: () => new Promise((r) => server.close(r)),
  };
}

const fake = fakeTidepost();
let dir;
let mcp;
let client;

/** A photo of random blocks, so every test photo has its own dHash. `_color` only labels it. */
async function photo(path, width, height, _color) {
  const cols = 18;
  const rows = 16;
  const raw = Buffer.alloc(cols * rows * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(Math.random() * 256);
  await sharp(raw, { raw: { width: cols, height: rows, channels: 3 } })
    .resize(width, height, { kernel: "nearest", fit: "fill" })
    .png()
    .toFile(path);
  return path;
}

async function call(name, args = {}) {
  const r = await mcp.callTool({ name, arguments: args });
  const text = r.content[0].text;
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // plain text
  }
  return { isError: !!r.isError, text, data };
}

beforeAll(async () => {
  await fake.start();
  dir = await mkdtemp(join(tmpdir(), "tidepost-mcp-test-"));
});
afterAll(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  fake.state.posts.clear();
  fake.state.requests.length = 0;
  client = new TidepostClient({ url: fake.origin(), name: "test", configPath: join(dir, `config-${Math.random()}.json`) });
  const server = createServer(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(b);
});

/** Nothing the MCP server sent may write a caption, edit, approve or publish. */
function assertNoCaptionWrites() {
  for (const r of fake.state.requests) {
    expect(r.method).not.toBe("PATCH");
    expect(r.path).not.toMatch(/approve|publish|retry|unapprove/);
    if (r.json) expect(r.json).not.toHaveProperty("caption");
  }
}

describe("tidepost-mcp", () => {
  it("pairs through the Allow flow with read and drafts, and keeps the token private", async () => {
    const before = await call("list_posts");
    expect(before.isError).toBe(true);
    expect(before.text).toContain("ABCD-EFGH");
    expect(before.text).toContain("/#/connect/ABCD-EFGH");

    const r = await call("connect");
    expect(r.text).toMatch(/^Connected/);
    expect(fake.state.requests.find((q) => q.path === "/api/pair/start").json).toEqual({ name: "test", scopes: ["read", "drafts"] });
    expect((await stat(client.configPath)).mode & 0o777).toBe(0o600);
    expect((await call("list_posts")).data).toEqual([]);
  });

  it("creates a draft: center-cropped to 4:5, 1080 px wide, JPEG with dHash and alt text, original kept, suggestion beside the caption", async () => {
    await call("connect");
    const a = await photo(join(dir, "tall.png"), 2000, 3000, "#36c");
    const b = await photo(join(dir, "square.png"), 2400, 2400, "#c63");
    const r = await call("create_draft", { images: [a, b], aspect: "4:5", alt_texts: ["A tall one", "A square one"], suggestion: "Low tide." });
    expect(r.isError).toBe(false);
    const post = fake.state.posts.get(r.data.post.id);
    expect(post.caption).toBe("");
    expect(post.suggestion).toBe("Low tide.");
    expect(post.items.map((it) => [it.width, it.height, it.format])).toEqual([
      [1080, 1350, "jpeg"],
      [1080, 1350, "jpeg"],
    ]);
    expect(post.items.map((it) => it.altText)).toEqual(["A tall one", "A square one"]);
    expect(post.items.every((it) => /^[0-9a-f]{16}$/.test(it.dhash) && it.original)).toBe(true);
    expect(post.items.every((it) => it.bytes <= 8 * 1024 * 1024)).toBe(true);
    assertNoCaptionWrites();
  });

  it('picks 1.91:1 for landscape photos with aspect "auto"', async () => {
    await call("connect");
    const wide = await photo(join(dir, "wide.png"), 3000, 1500, "#393");
    const r = await call("create_draft", { images: [wide] });
    const post = fake.state.posts.get(r.data.post.id);
    expect(post.aspect).toBe("1.91:1");
    expect(post.items[0].width).toBe(1080);
    expect(post.items[0].height).toBe(565);
  });

  it("ingests a folder by subfolder, in name order, and a second run adds nothing", async () => {
    await call("connect");
    const root = join(dir, "trip");
    await mkdir(join(root, "01 beach"), { recursive: true });
    await mkdir(join(root, "02 town"), { recursive: true });
    await photo(join(root, "01 beach", "b.png"), 1600, 2000, "#06c");
    await photo(join(root, "01 beach", "a.png"), 2000, 1600, "#0c6");
    await photo(join(root, "02 town", "x.png"), 1600, 2000, "#c06");
    await photo(join(root, "loose.png"), 1600, 2000, "#666");

    const plan = await call("ingest_folder", { folder: root, dry_run: true });
    expect(plan.data.posts.map((p) => [p.name, p.photos.map((f) => f.split("/").pop())])).toEqual([
      ["01 beach", ["a.png", "b.png"]],
      ["02 town", ["x.png"]],
      ["loose.png", ["loose.png"]],
    ]);
    expect(fake.state.posts.size).toBe(0);

    const r = await call("ingest_folder", { folder: root, aspect: "4:5" });
    expect(r.data.created.map((c) => c.post.photos)).toEqual([2, 1, 1]);
    expect(fake.state.posts.size).toBe(3);

    const again = await call("ingest_folder", { folder: root, aspect: "4:5" });
    expect(again.data.created.every((c) => c.post === null && c.photos.every((p) => p.skipped))).toBe(true);
    expect(fake.state.posts.size).toBe(3);
    assertNoCaptionWrites();
  });

  it("follows explicit groups with their suggestions", async () => {
    await call("connect");
    const root = join(dir, "groups");
    await mkdir(root, { recursive: true });
    await photo(join(root, "1.png"), 1600, 2000, "#a00");
    await photo(join(root, "2.png"), 1600, 2000, "#0a0");
    await photo(join(root, "3.png"), 1600, 2000, "#00a");
    const r = await call("ingest_folder", { folder: root, aspect: "4:5", groups: [{ images: ["3.png", "1.png"], suggestion: "Two." }, { images: ["2.png"] }] });
    const [first, second] = r.data.created.map((c) => fake.state.posts.get(c.post.id));
    expect(first.items.length).toBe(2);
    expect(first.suggestion).toBe("Two.");
    expect(first.caption).toBe("");
    expect(second.items.length).toBe(1);
    assertNoCaptionWrites();
  });

  it("only adds photos to drafts and only writes suggestions", async () => {
    await call("connect");
    const p = await photo(join(dir, "add.png"), 1600, 2000, "#456");
    const created = await call("create_draft", { images: [p], aspect: "4:5" });
    fake.state.posts.get(created.data.post.id).status = "approved";
    const r = await call("add_photos", { post_id: created.data.post.id, images: [await photo(join(dir, "add2.png"), 1600, 2000, "#654")] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/only be added to drafts/);
    const s = await call("suggest_caption", { post_id: created.data.post.id, suggestion: "Maybe this." });
    expect(s.data.caption).toBe("");
    expect(s.data.suggestion).toBe("Maybe this.");
    const tools = (await mcp.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["add_photos", "connect", "create_draft", "get_post", "ingest_folder", "list_posts", "suggest_caption"]);
    assertNoCaptionWrites();
  });
});

describe("images", () => {
  it("center-crops to the shape", () => {
    expect(centerCrop(3000, 2000, "4:5")).toEqual({ left: 700, top: 0, width: 1600, height: 2000 });
    expect(centerCrop(2000, 3000, "1.91:1")).toEqual({ left: 0, top: 976, width: 2000, height: 1047 });
  });

  it("hashes like the browser: a re-encoded copy matches, a different photo does not", async () => {
    const a = await sharp(await photo(join(dir, "hash-a.png"), 1200, 1500)).toBuffer();
    const b = await sharp(await photo(join(dir, "hash-b.png"), 1200, 1500)).toBuffer();
    const h = await dhash(a);
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(hamming(await dhash(await sharp(a).resize(540).jpeg({ quality: 70 }).toBuffer()), h)).toBeLessThanOrEqual(6);
    expect(hamming(await dhash(b), h)).toBeGreaterThan(6);
  });

});
