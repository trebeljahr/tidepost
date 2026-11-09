/**
 * The offline write queue: edits, new drafts and photo uploads made without a connection
 * wait here and replay in order once the device is back online.
 *
 * Rules:
 * - Entries for one post replay strictly in order. A failed or conflicting entry holds back
 *   every later entry of the same post until the person retries or discards it.
 * - Every edit carries the post version it was made against (`ifVersion` / `x-if-version`).
 *   The Worker refuses it with a 409 conflict when the post changed on the server since, so a
 *   queued edit never silently overwrites a newer version.
 * - Approve and publish never queue: they stay online-only.
 *
 * This file holds no browser state; `store.ts` binds it to IndexedDB and React.
 */

import type { Aspect } from "@starter/shared/limits";
import type { UserTag } from "@starter/shared/people";
import type { Item, Post } from "../api";

export const LOCAL_PREFIX = "local-";
export const isLocalId = (id: string): boolean => id.startsWith(LOCAL_PREFIX);
export const localId = (): string => `${LOCAL_PREFIX}${crypto.randomUUID()}`;

export interface PatchBody {
  caption?: string;
  scheduledAt?: number | null;
  aspect?: Aspect;
  order?: string[];
  alt?: Record<string, string>;
  /** Each photo's full list of tags, by item id. */
  tags?: Record<string, UserTag[]>;
  clearSuggestion?: boolean;
  /** Item ids whose alt-text suggestion is dismissed. */
  dismissAlt?: string[];
  clearPeopleSuggestion?: boolean;
}

export type Op =
  | { kind: "create"; aspect?: Aspect }
  | { kind: "patch"; body: PatchBody }
  | {
      kind: "photo";
      /** Local id of the new photo, mapped to the server's id once it is uploaded. */
      itemId: string;
      /** The cropped JPEG, exported in the browser at queue time. */
      jpeg: Blob;
      dhash: string;
      alt: string;
      offset: number;
      zoom?: number;
      cross?: number;
      width: number;
      height: number;
      /** The kept copy for cropping again later; optional, as online. */
      original?: Blob;
      /** Set once the JPEG is on the server, so a retry only sends the original. */
      uploadedAs?: string;
    };

export type EntryState = "waiting" | "failed" | "conflict";

export interface Entry {
  id: string;
  seq: number;
  /** A server post id, or a local id from a queued "create". */
  postId: string;
  /** The post version this edit was made against; null for posts created in the queue. */
  baseVersion: number | null;
  op: Op;
  state: EntryState;
  error?: string;
  /** For conflicts: the version the server has now. */
  serverVersion?: number;
  /** Set by "Apply mine anyway": send without the version check. */
  force?: boolean;
  createdAt: number;
}

/** Persistence for the queue. IndexedDB in the browser, a Map in tests. */
export interface QueueStore {
  list(): Promise<Entry[]>;
  put(entry: Entry): Promise<void>;
  remove(id: string): Promise<void>;
  /** Local ids (posts and photos) → server ids, kept so open links and later entries resolve. */
  getIds(): Promise<Record<string, string>>;
  setIds(ids: Record<string, string>): Promise<void>;
}

/** What `send` needs beyond the entry: the server ids and the version check to use. */
export interface SendContext {
  /** Server id of the entry's post; null for "create". */
  postId: string | null;
  /** Version the server must still have, or null to skip the check. */
  ifVersion: number | null;
  /** Maps local ids (in `order` or `alt`) to server ids. */
  resolve: (id: string) => string;
  /** For photos: record the server id as soon as the JPEG is up, before the original goes. */
  uploaded: (serverItemId: string) => Promise<void>;
}

export interface SendResult {
  post: Post;
  /** For photos: the server id of the new item. */
  addedItemId?: string;
}

/** How a send failed, for the replay to decide between stop, conflict and failed. */
export class SendError extends Error {
  /** HTTP status; 0 when the request never got an answer (offline, DNS, timeout). */
  status: number;
  conflictVersion?: number;
  constructor(message: string, status: number, conflictVersion?: number) {
    super(message);
    this.status = status;
    this.conflictVersion = conflictVersion;
  }
}

/** Transient: stop and try again later. Network failures, rate limits, server errors. */
export const isTransient = (e: unknown): boolean => !(e instanceof SendError) || e.status === 0 || e.status === 429 || e.status >= 500;

export type ReplayResult = { outcome: "done" | "offline"; sent: number };

export async function nextSeq(store: QueueStore): Promise<number> {
  const all = await store.list();
  return all.reduce((m, e) => Math.max(m, e.seq), 0) + 1;
}

export async function enqueue(store: QueueStore, postId: string, baseVersion: number | null, op: Op, now = Date.now()): Promise<Entry> {
  const entry: Entry = { id: crypto.randomUUID(), seq: await nextSeq(store), postId, baseVersion, op, state: "waiting", createdAt: now };
  await store.put(entry);
  return entry;
}

const sorted = (list: Entry[]): Entry[] => [...list].sort((a, b) => a.seq - b.seq);

/**
 * Send every waiting entry in order. Stops at the first transient failure ("offline") so the
 * order holds; marks refusals as failed and version mismatches as conflicts.
 */
export async function replay(store: QueueStore, send: (entry: Entry, ctx: SendContext) => Promise<SendResult>): Promise<ReplayResult> {
  const ids = await store.getIds();
  const resolve = (id: string): string => ids[id] ?? id;
  const blocked = new Set<string>();
  const expected = new Map<string, number>();
  let sent = 0;
  for (const entry of sorted(await store.list())) {
    const key = entry.postId;
    if (entry.state !== "waiting" || blocked.has(key)) {
      blocked.add(key);
      continue;
    }
    const postId = entry.op.kind === "create" ? null : resolve(key);
    if (postId !== null && isLocalId(postId)) {
      // Its "create" has not gone through (it failed or was discarded).
      blocked.add(key);
      continue;
    }
    const ifVersion = entry.force ? null : (expected.get(key) ?? entry.baseVersion);
    const ctx: SendContext = {
      postId,
      ifVersion,
      resolve,
      uploaded: async (serverItemId) => {
        if (entry.op.kind !== "photo") return;
        ids[entry.op.itemId] = serverItemId;
        await store.setIds({ ...ids });
        entry.op = { ...entry.op, uploadedAs: serverItemId };
        await store.put(entry);
      },
    };
    try {
      const result = await send(entry, ctx);
      if (entry.op.kind === "create") ids[key] = result.post.id;
      if (entry.op.kind === "photo" && result.addedItemId) ids[entry.op.itemId] = result.addedItemId;
      if (entry.op.kind === "create" || entry.op.kind === "photo") await store.setIds({ ...ids });
      expected.set(key, result.post.version);
      await store.remove(entry.id);
      sent++;
    } catch (e) {
      if (isTransient(e)) return { outcome: "offline", sent };
      const err = e as SendError;
      blocked.add(key);
      if (err.status === 409 && err.conflictVersion !== undefined) {
        await store.put({ ...entry, state: "conflict", serverVersion: err.conflictVersion, error: err.message, force: false });
      } else {
        await store.put({ ...entry, state: "failed", error: err.message, force: false });
      }
    }
  }
  return { outcome: "done", sent };
}

/** Try a failed entry again, or apply a conflicting one without the version check. */
export async function retry(store: QueueStore, id: string, opts: { force?: boolean } = {}): Promise<void> {
  const entry = (await store.list()).find((e) => e.id === id);
  if (!entry) return;
  await store.put({ ...entry, state: "waiting", error: undefined, force: opts.force ?? entry.force });
}

/** Drop an entry. Dropping a queued "create" drops everything queued for that draft. */
export async function discard(store: QueueStore, id: string): Promise<Entry[]> {
  const all = await store.list();
  const entry = all.find((e) => e.id === id);
  if (!entry) return [];
  const gone = entry.op.kind === "create" ? all.filter((e) => e.postId === entry.postId) : [entry];
  for (const e of gone) await store.remove(e.id);
  return gone;
}

/** Drop everything queued for a post (deleting a draft that never reached the server). */
export async function discardPost(store: QueueStore, postId: string): Promise<Entry[]> {
  const gone = (await store.list()).filter((e) => e.postId === postId);
  for (const e of gone) await store.remove(e.id);
  return gone;
}

/** Sync state of one post, for badges. */
export interface PostSync {
  waiting: number;
  failed: number;
  conflict: number;
}

export function syncOf(entries: Entry[], postId: string, ids: Record<string, string> = {}): PostSync {
  const out: PostSync = { waiting: 0, failed: 0, conflict: 0 };
  for (const e of entries) if (e.postId === postId || ids[e.postId] === postId) out[e.state]++;
  return out;
}

/** An empty local draft, as the Worker would create it. */
export function localPost(id: string, createdAt: number, aspect: Aspect = "4:5"): Post {
  const t = Math.floor(createdAt / 1000);
  return {
    id,
    status: "draft",
    caption: "",
    suggestion: null,
    lastSuggestion: null,
    aspect,
    scheduledAt: null,
    version: 0,
    approved: false,
    permalink: null,
    error: null,
    source: "ui",
    createdAt: t,
    updatedAt: t,
    publishedAt: null,
    items: [],
    problems: [],
  };
}

function applyPatch(post: Post, body: PatchBody, resolve: (id: string) => string): Post {
  let next: Post = { ...post };
  if (typeof body.caption === "string") next.caption = body.caption;
  if (body.scheduledAt !== undefined) next.scheduledAt = body.scheduledAt;
  if (body.aspect) next.aspect = body.aspect;
  if (body.clearSuggestion) next.suggestion = null;
  if (body.clearPeopleSuggestion) next.peopleSuggestion = null;
  if (body.tags) {
    const tags = body.tags;
    next.items = next.items.map((it) => {
      const list = tags[it.id] ?? Object.entries(tags).find(([k]) => resolve(k) === it.id)?.[1];
      return list === undefined ? it : { ...it, userTags: list };
    });
  }
  if (body.alt) {
    const alt = body.alt;
    next.items = next.items.map((it) => {
      const text = alt[it.id] ?? Object.entries(alt).find(([k]) => resolve(k) === it.id)?.[1];
      return text === undefined ? it : { ...it, altText: text, altSuggestion: it.altSuggestion === text ? null : it.altSuggestion };
    });
  }
  if (body.dismissAlt?.length) {
    const gone = new Set(body.dismissAlt.map(resolve));
    next.items = next.items.map((it) => (gone.has(it.id) ? { ...it, altSuggestion: null } : it));
  }
  if (body.order) {
    const order = body.order.map(resolve);
    const pos = (it: Item) => {
      const i = order.indexOf(it.id);
      return i === -1 ? order.length + it.position : i;
    };
    next = { ...next, items: [...next.items].sort((a, b) => pos(a) - pos(b)).map((it, i) => ({ ...it, position: i })) };
  }
  return next;
}

/**
 * The posts as they will be once the queue has synced: queued drafts added, queued edits
 * applied, queued photos appended. Badges come from `syncOf`.
 */
export function overlay(posts: Post[], entries: Entry[], ids: Record<string, string> = {}): Post[] {
  const resolve = (id: string): string => ids[id] ?? id;
  const out = posts.map((p) => ({ ...p, items: [...p.items] }));
  const find = (id: string) => out.findIndex((p) => p.id === resolve(id));
  for (const e of sorted(entries)) {
    if (e.op.kind === "create") {
      if (find(e.postId) === -1) out.unshift(localPost(e.postId, e.createdAt, e.op.aspect));
      continue;
    }
    // A conflicting edit is not shown as if it had happened: the server copy stays visible.
    if (e.state === "conflict") continue;
    const i = find(e.postId);
    if (i === -1) continue;
    const post = out[i]!;
    if (e.op.kind === "patch") {
      out[i] = applyPatch(post, e.op.body, resolve);
    } else if (!post.items.some((it) => it.id === resolve(e.op.kind === "photo" ? e.op.itemId : ""))) {
      const op = e.op;
      out[i] = {
        ...post,
        items: [
          ...post.items,
          { id: op.itemId, position: post.items.length, width: op.width, height: op.height, bytes: op.jpeg.size, altText: op.alt, dhash: op.dhash, hasPhoto: true, original: null, cropOffset: op.offset, cropZoom: op.zoom ?? null, cropCross: op.cross ?? null, userTags: [] },
        ],
      };
    }
  }
  return out;
}

/** One post as the queue will leave it (queued drafts of other posts do not leak in). */
export function viewOfPost(post: Post, entries: Entry[], ids: Record<string, string> = {}): Post {
  const id = ids[post.id] ?? post.id;
  return overlay([post], entries, ids).find((p) => p.id === id) ?? post;
}

/** A Map-backed store, for tests and for browsers without IndexedDB (nothing survives a reload). */
export function memoryStore(): QueueStore {
  const entries = new Map<string, Entry>();
  let ids: Record<string, string> = {};
  return {
    list: async () => [...entries.values()].map((e) => ({ ...e })),
    put: async (e) => void entries.set(e.id, { ...e }),
    remove: async (id) => void entries.delete(id),
    getIds: async () => ({ ...ids }),
    setIds: async (next) => void (ids = { ...next }),
  };
}
