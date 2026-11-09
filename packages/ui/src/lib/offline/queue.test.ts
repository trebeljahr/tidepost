import { describe, expect, it } from "vitest";
import type { Post } from "../api";
import { type Entry, type SendContext, type SendResult, SendError, discard, enqueue, localId, localPost, memoryStore, overlay, replay, retry, syncOf, viewOfPost } from "./queue";

/** A tiny stand-in for the Worker: posts with versions, the ifVersion check, a switch for the connection. */
function fakeServer() {
  const posts = new Map<string, Post>();
  let n = 0;
  const calls: string[] = [];
  const state = { online: true, failOriginal: false };
  const bump = (p: Post) => ({ ...p, version: p.version + 1 });
  const check = (p: Post, ctx: SendContext) => {
    if (ctx.ifVersion !== null && ctx.ifVersion !== p.version) throw new SendError("changed", 409, p.version);
  };
  const send = async (e: Entry, ctx: SendContext): Promise<SendResult> => {
    if (!state.online) throw new SendError("offline", 0);
    const op = e.op;
    if (op.kind === "create") {
      const id = `srv${++n}`;
      const p = { ...localPost(id, 0, op.aspect), version: 1 };
      posts.set(id, p);
      calls.push(`create ${id}`);
      return { post: p };
    }
    const p = posts.get(ctx.postId!);
    if (!p) throw new SendError("No such post.", 404);
    if (op.kind === "patch") {
      check(p, ctx);
      const next = bump({ ...p, caption: op.body.caption ?? p.caption, scheduledAt: op.body.scheduledAt !== undefined ? op.body.scheduledAt : p.scheduledAt });
      if (op.body.order) next.items = op.body.order.map((id) => ctx.resolve(id)).map((id) => p.items.find((it) => it.id === id)!).filter(Boolean);
      posts.set(p.id, next);
      calls.push(`patch ${p.id} ${JSON.stringify(op.body)}`);
      return { post: next };
    }
    let itemId = op.uploadedAs;
    let cur = p;
    if (!itemId) {
      check(p, ctx);
      itemId = `item${++n}`;
      cur = bump({ ...p, items: [...p.items, { id: itemId, position: p.items.length, width: op.width, height: op.height, bytes: op.jpeg.size, altText: op.alt, dhash: op.dhash, hasPhoto: true, original: null, cropOffset: op.offset, cropZoom: op.zoom ?? null, cropCross: op.cross ?? null }] });
      posts.set(p.id, cur);
      calls.push(`photo ${p.id} ${op.alt}`);
      await ctx.uploaded(itemId);
    }
    if (op.original) {
      if (state.failOriginal) throw new SendError("offline", 0);
      calls.push(`original ${itemId}`);
    }
    return { post: cur, addedItemId: itemId };
  };
  return { posts, calls, state, send };
}

const photo = (alt: string, original = false) => ({ kind: "photo" as const, itemId: localId(), jpeg: new Blob(["jpeg"]), dhash: "0".repeat(16), alt, offset: 0.5, width: 1080, height: 1350, ...(original ? { original: new Blob(["orig"]) } : {}) });

describe("offline queue", () => {
  it("replays a draft made offline, its photos and its caption in order", async () => {
    const store = memoryStore();
    const srv = fakeServer();
    const id = localId();
    await enqueue(store, id, null, { kind: "create" });
    const a = photo("one");
    const b = photo("two");
    await enqueue(store, id, null, a);
    await enqueue(store, id, null, b);
    await enqueue(store, id, null, { kind: "patch", body: { caption: "Low tide", order: [b.itemId, a.itemId] } });

    const r = await replay(store, srv.send);
    expect(r).toEqual({ outcome: "done", sent: 4 });
    expect(srv.calls.map((c) => c.split(" ")[0])).toEqual(["create", "photo", "photo", "patch"]);
    expect(await store.list()).toEqual([]);
    const ids = await store.getIds();
    const post = srv.posts.get(ids[id]!)!;
    expect(post.caption).toBe("Low tide");
    expect(post.items.map((it) => it.altText)).toEqual(["two", "one"]);
    // Each edit was checked against the version the previous one left: no conflicts with itself.
    expect(post.version).toBe(4);
  });

  it("stops at a dropped connection and resumes later without sending anything twice", async () => {
    const store = memoryStore();
    const srv = fakeServer();
    const id = localId();
    await enqueue(store, id, null, { kind: "create" });
    await enqueue(store, id, null, photo("one"));
    srv.state.online = false;
    expect(await replay(store, srv.send)).toEqual({ outcome: "offline", sent: 0 });
    expect((await store.list()).length).toBe(2);
    srv.state.online = true;
    expect(await replay(store, srv.send)).toEqual({ outcome: "done", sent: 2 });
    expect(srv.calls.filter((c) => c.startsWith("create")).length).toBe(1);
  });

  it("sends a photo's JPEG once, even when its original has to wait", async () => {
    const store = memoryStore();
    const srv = fakeServer();
    const id = localId();
    await enqueue(store, id, null, { kind: "create" });
    await enqueue(store, id, null, photo("one", true));
    srv.state.failOriginal = true;
    expect((await replay(store, srv.send)).outcome).toBe("offline");
    srv.state.failOriginal = false;
    expect((await replay(store, srv.send)).outcome).toBe("done");
    expect(srv.calls.filter((c) => c.startsWith("photo")).length).toBe(1);
    expect(srv.calls.filter((c) => c.startsWith("original")).length).toBe(1);
  });

  it("never overwrites a newer server version: the edit becomes a conflict and holds back later edits of that post", async () => {
    const store = memoryStore();
    const srv = fakeServer();
    srv.posts.set("p1", { ...localPost("p1", 0), caption: "server", version: 3 });
    srv.posts.set("p2", { ...localPost("p2", 0), version: 1 });
    // Both edits to p1 were made offline against version 2; meanwhile another device saved version 3.
    await enqueue(store, "p1", 2, { kind: "patch", body: { caption: "mine" } });
    await enqueue(store, "p1", 2, { kind: "patch", body: { scheduledAt: 100 } });
    await enqueue(store, "p2", 1, { kind: "patch", body: { caption: "other post" } });

    const r = await replay(store, srv.send);
    expect(r.sent).toBe(1); // p2 went through
    expect(srv.posts.get("p1")!.caption).toBe("server");
    expect(srv.posts.get("p2")!.caption).toBe("other post");
    const left = await store.list();
    expect(left.map((e) => e.state)).toEqual(["conflict", "waiting"]);
    expect(left[0]!.serverVersion).toBe(3);
    expect(syncOf(left, "p1")).toEqual({ waiting: 1, failed: 0, conflict: 1 });

    // Replaying again changes nothing until the person decides.
    expect((await replay(store, srv.send)).sent).toBe(0);

    // "Apply mine anyway": sent without the check, and the next edit chains on the new version.
    await retry(store, left[0]!.id, { force: true });
    expect(await replay(store, srv.send)).toEqual({ outcome: "done", sent: 2 });
    expect(srv.posts.get("p1")).toMatchObject({ caption: "mine", scheduledAt: 100, version: 5 });
  });

  it("discarding a conflicting edit lets the next one try (and conflict on its own)", async () => {
    const store = memoryStore();
    const srv = fakeServer();
    srv.posts.set("p1", { ...localPost("p1", 0), version: 3 });
    await enqueue(store, "p1", 2, { kind: "patch", body: { caption: "a" } });
    await enqueue(store, "p1", 3, { kind: "patch", body: { caption: "b" } });
    await replay(store, srv.send);
    const [conflict] = await store.list();
    await discard(store, conflict!.id);
    expect((await replay(store, srv.send)).sent).toBe(1);
    expect(srv.posts.get("p1")!.caption).toBe("b");
  });

  it("marks a refused entry as failed, holds back its post, and drops a queued draft with everything in it", async () => {
    const store = memoryStore();
    const srv = fakeServer();
    await enqueue(store, "gone", 1, { kind: "patch", body: { caption: "x" } });
    await enqueue(store, "gone", 1, { kind: "patch", body: { caption: "y" } });
    await replay(store, srv.send);
    const [failed, held] = await store.list();
    expect(failed).toMatchObject({ state: "failed", error: "No such post." });
    expect(held!.state).toBe("waiting");

    const id = localId();
    const create = await enqueue(store, id, null, { kind: "create" });
    await enqueue(store, id, null, photo("p"));
    await discard(store, create.id);
    expect((await store.list()).filter((e) => e.postId === id)).toEqual([]);
  });

  it("shows queued drafts, edits and photos on top of the last-seen posts", async () => {
    const store = memoryStore();
    const server: Post[] = [{ ...localPost("p1", 0), caption: "old", version: 2 }];
    const id = localId();
    await enqueue(store, id, null, { kind: "create", aspect: "1:1" });
    const ph = photo("new");
    await enqueue(store, id, null, ph);
    await enqueue(store, "p1", 2, { kind: "patch", body: { caption: "new caption" } });
    const view = overlay(server, await store.list());
    expect(view.map((p) => p.id)).toEqual([id, "p1"]);
    expect(view[0]).toMatchObject({ aspect: "1:1", status: "draft" });
    expect(view[0]!.items.map((it) => it.id)).toEqual([ph.itemId]);
    expect(view[1]!.caption).toBe("new caption");
    // The server copy is untouched.
    expect(server[0]!.caption).toBe("old");
  });

  it("shows tags placed offline on a queued photo and dismissed people suggestions", async () => {
    const store = memoryStore();
    const ph = photo("new");
    const server: Post[] = [{ ...localPost("p1", 0), version: 2, peopleSuggestion: [{ username: "ana" }] }];
    await enqueue(store, "p1", 2, ph);
    await enqueue(store, "p1", 2, { kind: "patch", body: { tags: { [ph.itemId]: [{ username: "ana", x: 0.4, y: 0.6 }] }, clearPeopleSuggestion: true } });
    const view = overlay(server, await store.list(), {});
    expect(view[0]!.items[0]!.userTags).toEqual([{ username: "ana", x: 0.4, y: 0.6 }]);
    expect(view[0]!.peopleSuggestion).toBeNull();
    // Once the photo has its server id, the queued tags follow it there.
    const synced: Post[] = [{ ...server[0]!, items: [{ ...view[0]!.items[0]!, id: "srv-item", userTags: [] }] }];
    const later = overlay(synced, (await store.list()).filter((e) => e.op.kind === "patch"), { [ph.itemId]: "srv-item" });
    expect(later[0]!.items[0]!.userTags).toEqual([{ username: "ana", x: 0.4, y: 0.6 }]);
  });

  it("shows one post with only its own queued edits, even while a new draft waits", async () => {
    const store = memoryStore();
    const id = localId();
    await enqueue(store, id, null, { kind: "create" });
    await enqueue(store, id, null, { kind: "patch", body: { caption: "for the new draft" } });
    await enqueue(store, "p1", 2, { kind: "patch", body: { caption: "for p1" } });
    const p1 = { ...localPost("p1", 0), caption: "old", version: 2 };
    expect(viewOfPost(p1, await store.list())).toMatchObject({ id: "p1", caption: "for p1" });
  });

  it("does not paint a conflicting edit over the server copy", async () => {
    const store = memoryStore();
    const e = await enqueue(store, "p1", 1, { kind: "patch", body: { caption: "mine" } });
    await store.put({ ...e, state: "conflict", serverVersion: 2 });
    const p1 = { ...localPost("p1", 0), caption: "theirs", version: 2 };
    expect(viewOfPost(p1, await store.list()).caption).toBe("theirs");
  });
});
