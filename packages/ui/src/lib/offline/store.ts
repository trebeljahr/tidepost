/**
 * The offline layer the components use: last-seen reads, the write queue in IndexedDB, and
 * the replay when the device is back online. See queue.ts for the rules.
 */

import type { Aspect } from "@starter/shared/limits";
import { useSyncExternalStore } from "react";
import { ApiError, NetworkError, type Post, api, apiBase, onNetwork, setLocalPhoto } from "../api";
import { type ReadCache, idbCache, idbStore, memoryCache, openDb } from "./idb";
import { cropHeaders } from "../image";
import {
  type Entry,
  type Op,
  type PatchBody,
  type QueueStore,
  type SendContext,
  type SendResult,
  SendError,
  discard as discardEntry,
  discardPost as discardPostEntries,
  enqueue,
  isLocalId,
  localId,
  memoryStore,
  overlay,
  replay,
  retry as retryEntry,
  viewOfPost,
} from "./queue";

export interface SyncSnapshot {
  entries: Entry[];
  ids: Record<string, string>;
  online: boolean;
  syncing: boolean;
}

let backend: Promise<{ store: QueueStore; cache: ReadCache }> | null = null;
function open(): Promise<{ store: QueueStore; cache: ReadCache }> {
  backend ??= (async () => {
    try {
      if (typeof indexedDB === "undefined") throw new Error("no IndexedDB");
      const db = await openDb(`tidepost-offline${apiBase() ? `:${apiBase()}` : ""}`);
      return { store: idbStore(db), cache: idbCache(db) };
    } catch {
      // Private windows in some browsers: the queue still works until the tab closes.
      return { store: memoryStore(), cache: memoryCache() };
    }
  })();
  return backend;
}

let snap: SyncSnapshot = { entries: [], ids: {}, online: typeof navigator === "undefined" ? true : navigator.onLine, syncing: false };
const listeners = new Set<() => void>();
const syncedListeners = new Set<() => void>();
const set = (next: Partial<SyncSnapshot>) => {
  snap = { ...snap, ...next };
  listeners.forEach((fn) => fn());
};

async function reload(): Promise<void> {
  const { store } = await open();
  const [entries, ids] = await Promise.all([store.list(), store.getIds()]);
  entries.sort((a, b) => a.seq - b.seq);
  // Queued photos show from their stored JPEG until they are on the server.
  const live = new Set<string>();
  for (const e of entries) {
    if (e.op.kind === "photo") {
      live.add(e.op.itemId);
      if (!shown.has(e.op.itemId)) {
        shown.add(e.op.itemId);
        setLocalPhoto(e.op.itemId, URL.createObjectURL(e.op.jpeg));
      }
    }
  }
  for (const id of shown) {
    if (!live.has(id)) {
      shown.delete(id);
      setLocalPhoto(id, null);
    }
  }
  set({ entries, ids });
}
const shown = new Set<string>();

let started = false;
/** Load the queue and start listening for the connection. Safe to call more than once. */
export function startOffline(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  void reload().then(() => kick());
  window.addEventListener("online", () => (set({ online: true }), void kick()));
  window.addEventListener("offline", () => set({ online: false }));
  onNetwork((online) => {
    if (online === snap.online) return;
    set({ online });
    if (online) void kick();
  });
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export function useSync(): SyncSnapshot {
  return useSyncExternalStore(subscribe, () => snap, () => snap);
}
/** Called after the queue sent something, so the app reloads posts from the server. */
export function onSynced(fn: () => void): () => void {
  syncedListeners.add(fn);
  return () => void syncedListeners.delete(fn);
}

function toSendError(e: unknown): unknown {
  if (e instanceof ApiError) {
    const data = e.data as { conflict?: boolean; version?: number } | null;
    return new SendError(e.message, e.status, data?.conflict && typeof data.version === "number" ? data.version : undefined);
  }
  if (e instanceof NetworkError) return new SendError(e.message, 0);
  return e;
}

function mapBody(body: PatchBody, resolve: (id: string) => string): PatchBody {
  return {
    ...body,
    order: body.order?.map(resolve),
    alt: body.alt ? Object.fromEntries(Object.entries(body.alt).map(([k, v]) => [resolve(k), v])) : undefined,
    tags: body.tags ? Object.fromEntries(Object.entries(body.tags).map(([k, v]) => [resolve(k), v])) : undefined,
  };
}

async function send(entry: Entry, ctx: SendContext): Promise<SendResult> {
  try {
    const op = entry.op;
    if (op.kind === "create") return { post: await api<Post>("/api/posts", { json: { aspect: op.aspect } }) };
    const id = ctx.postId!;
    if (op.kind === "patch") {
      const body = { ...mapBody(op.body, ctx.resolve), ...(ctx.ifVersion !== null ? { ifVersion: ctx.ifVersion } : {}) };
      return { post: await api<Post>(`/api/posts/${id}`, { method: "PATCH", json: body }) };
    }
    let itemId = op.uploadedAs;
    let post: Post | null = null;
    if (!itemId) {
      const added = await api<Post & { addedItemId?: string }>(`/api/posts/${id}/items`, {
        method: "POST",
        body: op.jpeg,
        headers: {
          "content-type": "image/jpeg",
          "x-dhash": op.dhash,
          "x-alt-text": encodeURIComponent(op.alt),
          ...cropHeaders(op),
          ...(ctx.ifVersion !== null ? { "x-if-version": String(ctx.ifVersion) } : {}),
        },
      });
      itemId = added.addedItemId;
      post = added;
      if (itemId) await ctx.uploaded(itemId);
    }
    if (itemId && op.original) {
      try {
        post = await api<Post>(`/api/items/${itemId}/original`, { method: "PUT", body: op.original, headers: { "content-type": op.original.type || "image/jpeg" } });
      } catch (e) {
        // As online: a photo without its original still works. Only a dropped connection retries.
        if (e instanceof NetworkError) throw e;
      }
    }
    return { post: post ?? (await api<Post>(`/api/posts/${id}`)), addedItemId: itemId };
  } catch (e) {
    throw toSendError(e);
  }
}

let running: Promise<void> | null = null;
/** Replay the queue now, if online. One run at a time, across tabs where the browser has Web Locks. */
export function kick(): Promise<void> {
  if (running) return running;
  if (!snap.online || !snap.entries.some((e) => e.state === "waiting")) return Promise.resolve();
  running = (async () => {
    set({ syncing: true });
    try {
      const { store } = await open();
      const run = async () => {
        const r = await replay(store, send);
        if (r.outcome === "offline") set({ online: false });
        return r.sent;
      };
      const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
      const sent = locks ? await locks.request("tidepost-offline-sync", run) : await run();
      await reload();
      if (sent > 0) syncedListeners.forEach((fn) => fn());
    } finally {
      running = null;
      set({ syncing: false });
    }
  })();
  return running;
}

/** Whether the last request reached the Worker (or the browser says it is online). */
export const isOnline = (): boolean => snap.online;

const resolveId = (id: string): string => snap.ids[id] ?? id;

/** True when a write for this post has to wait in the queue: offline, a queued draft, or earlier edits still waiting. */
export function mustQueue(postId: string): boolean {
  const id = resolveId(postId);
  return !snap.online || isLocalId(id) || snap.entries.some((e) => resolveId(e.postId) === id);
}

/** True when this post has nothing waiting, so online-only steps (approve, publish) may run. */
export function settled(postId: string): boolean {
  const id = resolveId(postId);
  return snap.online && !isLocalId(id) && !snap.entries.some((e) => resolveId(e.postId) === id);
}

async function add(postId: string, baseVersion: number | null, op: Op): Promise<void> {
  const { store } = await open();
  await enqueue(store, postId, baseVersion, op);
  await reload();
  void kick();
}

/** The post as the queue will leave it. */
export function viewOf(post: Post): Post {
  return viewOfPost(post, snap.entries, snap.ids);
}

/** Map a local id to its server id once the queue sent it (for open links). */
export const serverIdOf = (id: string): string | null => (isLocalId(id) && snap.ids[id] ? snap.ids[id]! : null);

/**
 * One post for the editor: from the Worker (kept for offline), or the kept copy, or, for a
 * draft that only exists in the queue, built from the queue. Queued edits are applied on top.
 */
export async function loadPost(id: string): Promise<Post> {
  await open();
  if (!snap.entries.length) await reload();
  const real = resolveId(id);
  if (isLocalId(real)) {
    const local = overlay([], snap.entries, snap.ids).find((p) => p.id === real);
    if (!local) throw new Error("This draft is no longer waiting to sync. It was sent or discarded.");
    return local;
  }
  try {
    return viewOf(await cachedGet<Post>(`/api/posts/${real}`));
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    const { cache } = await open();
    const list = await cache.get<{ posts: Post[] }>("/api/posts").catch(() => undefined);
    const kept = list?.posts.find((p) => p.id === real);
    if (!kept) throw new Error("This post was not opened before going offline, so there is no copy of it here.");
    return viewOf(kept);
  }
}

/** A draft made while offline (or while other drafts wait). Returns its local id. */
export async function queueNewPost(aspect?: Aspect): Promise<string> {
  const id = localId();
  await add(id, null, { kind: "create", aspect });
  return id;
}

/**
 * Edit a post: straight to the Worker when nothing waits and the connection is up, otherwise
 * into the queue with the version it was made against. A request that never got an answer
 * also queues, so a flaky connection does not lose the edit.
 */
export async function editPost(post: Post, body: PatchBody): Promise<Post> {
  if (!mustQueue(post.id)) {
    try {
      return await api<Post>(`/api/posts/${post.id}`, { method: "PATCH", json: body });
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e;
    }
  }
  await add(post.id, isLocalId(post.id) ? null : post.version, { kind: "patch", body });
  return viewOf(post);
}

/** Queue a cropped photo. The upload path for online posts stays in the editor. */
export async function queuePhoto(post: Post, photo: { jpeg: Blob; dhash: string; alt: string; offset: number; zoom?: number; cross?: number; width: number; height: number; original?: Blob }): Promise<Post> {
  await add(post.id, isLocalId(post.id) ? null : post.version, { kind: "photo", itemId: localId(), ...photo });
  return viewOf(post);
}

/** Remove a photo that has not reached the server yet. */
export async function dropQueuedPhoto(itemId: string): Promise<void> {
  const entry = snap.entries.find((e) => e.op.kind === "photo" && e.op.itemId === itemId);
  if (entry) await discard(entry.id);
}

export async function retry(entryId: string, opts: { force?: boolean } = {}): Promise<void> {
  const { store } = await open();
  await retryEntry(store, entryId, opts);
  await reload();
  void kick();
}

export async function discard(entryId: string): Promise<void> {
  const { store } = await open();
  await discardEntry(store, entryId);
  await reload();
  void kick(); // later entries of the same post may go now
}

/** Delete a draft that only exists in the queue. */
export async function discardLocalPost(postId: string): Promise<void> {
  const { store } = await open();
  await discardPostEntries(store, postId);
  await reload();
}

/**
 * GET with the last answer kept: online it refreshes the copy, offline it returns the copy.
 * Throws when offline with nothing kept.
 */
export async function cachedGet<T>(path: string): Promise<T> {
  const { cache } = await open();
  try {
    const data = await api<T>(path);
    void cache.set(path, data).catch(() => undefined);
    return data;
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    const kept = await cache.get<T>(path).catch(() => undefined);
    if (kept === undefined) throw e;
    return kept;
  }
}

/** Forget the kept answers and photos (on sign-out). Queued writes stay: they are unsent work. */
export async function clearReadCache(): Promise<void> {
  const { cache } = await open();
  await cache.clear().catch(() => undefined);
  if (typeof caches !== "undefined") await caches.delete("tidepost-photos").catch(() => false);
}

export { isLocalId };
