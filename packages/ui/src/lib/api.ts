import type { PeopleSuggestionEntry, UserTag } from "@starter/shared/people";

export interface Item {
  id: string;
  position: number;
  width: number;
  height: number;
  bytes: number;
  altText: string;
  dhash: string | null;
  hasPhoto: boolean;
  /** The photo as picked, kept so it can be cropped again; null for photos added without one. */
  original: { type: string; bytes: number } | null;
  /** Where the crop box sits along the original's long side, 0..1. */
  cropOffset: number | null;
  /** Alt text a helper proposed, shown next to the input until used or dismissed (older Workers leave it out). */
  altSuggestion?: string | null;
  /** People tagged on this photo; Instagram shows them on it. Older Workers leave it out. */
  userTags?: UserTag[];
  /** The crop box's size (1 = the largest box of the post's shape) and place along the other side; null on older photos. */
  cropZoom: number | null;
  cropCross: number | null;
}

export type Status = "draft" | "approved" | "publishing" | "published" | "failed" | "needs_approval";

export interface Post {
  id: string;
  status: Status;
  caption: string;
  suggestion: string | null;
  /** The latest caption suggestion, kept after it is taken or dismissed (to flag unedited AI text). */
  lastSuggestion: string | null;
  /** People a paired helper or app thinks were there; shown as tags to place, never applied by itself. */
  peopleSuggestion?: PeopleSuggestionEntry[] | null;
  aspect: "4:5" | "1:1" | "1.91:1";
  scheduledAt: number | null;
  version: number;
  approved: boolean;
  permalink: string | null;
  error: string | null;
  source: string;
  createdAt: number;
  updatedAt: number;
  publishedAt: number | null;
  items: Item[];
  /** Suggestion requests no helper has answered yet: queued (waiting for a helper) or working (older Workers leave it out). */
  suggesting?: { mode: string; status: "queued" | "working" }[];
  problems: string[];
}

export interface AppState {
  kind: "session" | "token";
  instagram: { username: string; daysLeft: number; refreshedAt: number; refreshError: string | null } | null;
  /** Whether this instance has IG_APP_ID/IG_APP_SECRET for the Connect button, and the redirect URI to register at Meta. */
  instagramLogin?: { configured: boolean; redirectUri: string };
  cronSeenAt: number;
  /** Photo storage and unpublished posts against this instance's limits (older Workers leave it out). */
  storage?: StorageUse;
  now: number;
}

export interface GridItem {
  id: string;
  position: number;
  mediaType: string;
  permalink: string | null;
  timestamp: string | null;
  dhash: string | null;
  /** The caption on Instagram; null before the mirror stored captions (older Workers leave it out). */
  caption?: string | null;
  /** A carousel's photos and videos in order; their images load from gridUrl(id, n). */
  children?: { id: string; mediaType: string }[] | null;
  /** The tidepost post this was published from, if any. */
  postId?: string | null;
}

export interface StorageUse {
  usedBytes: number;
  limitBytes: number;
  openPosts: number;
  maxOpenPosts: number;
  nearlyFull: boolean;
}

export interface Grid {
  username: string;
  avatar: boolean;
  syncedAt: number;
  /** Older posts are available; POST /api/grid/more loads the next page. */
  more?: boolean;
  items: GridItem[];
}

export class ApiError extends Error {
  status: number;
  /** The parsed error body, for fields beyond `error` (a conflict's `version`). */
  data: unknown;
  constructor(status: number, message: string, data: unknown = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

/** The request never got an answer: offline, DNS, a dropped connection. */
export class NetworkError extends Error {}

type NetworkListener = (online: boolean) => void;
const networkListeners = new Set<NetworkListener>();
/** Hear whether the last API call reached the Worker; the offline queue uses it to pause and resume. */
export function onNetwork(fn: NetworkListener): () => void {
  networkListeners.add(fn);
  return () => void networkListeners.delete(fn);
}
const reached = (online: boolean) => networkListeners.forEach((fn) => fn(online));

/** Object URLs for photos that wait in the offline queue (their ids start with "local-"). */
const localPhotos = new Map<string, string>();
export function setLocalPhoto(itemId: string, objectUrl: string | null): void {
  const old = localPhotos.get(itemId);
  if (old && old !== objectUrl) URL.revokeObjectURL(old);
  if (objectUrl) localPhotos.set(itemId, objectUrl);
  else localPhotos.delete(itemId);
}

let BASE = "";
/** Hosts that proxy tidepost under another path (HQ) set this once, e.g. "/api/tidepost". Default: same origin. */
export function setApiBase(base: string): void {
  BASE = base.replace(/\/$/, "");
}
/** The API base in use, "" for same origin. */
export const apiBase = (): string => BASE;
let HEADERS: Record<string, string> = {};
/** Extra headers on every API call, for a host's own checks, such as a CSRF token. */
export function setApiHeaders(headers: Record<string, string>): void {
  HEADERS = { ...headers };
}

let HASH = "#";
/** Path prefix when the host routes by path (see setPathBase); null routes by hash. */
let PATH: string | null = null;
/** Hosts that route by hash themselves mount tidepost under a prefix, e.g. "#/posts". Default: "#". */
export function setHashBase(base: string): void {
  HASH = base.replace(/\/$/, "") || "#";
  PATH = null;
}
/**
 * Hosts that route by path mount tidepost under a path prefix instead, e.g. "/posts":
 * links become "/posts/settings" and tidepost moves with the History API. The host
 * turns clicks on same-origin links into `pushState` plus a `popstate` event;
 * without that, each link loads the page again.
 */
export function setPathBase(base: string): void {
  PATH = base.replace(/\/+$/, "");
}
/** A link inside tidepost: `href("/settings")` → "#/settings", "#/posts/settings" under a hash prefix, "/posts/settings" under a path prefix. */
export const href = (path: string): string => {
  if (PATH === null) return HASH + path;
  return path === "/" ? PATH || "/" : PATH + path;
};
/** The tidepost part of `location.hash`: "/post/abc", or "" when the hash is outside tidepost. */
export const routePath = (hash: string): string => (hash.startsWith(HASH) ? hash.slice(HASH.length) : "");
/** The tidepost part of the address: "/post/abc", "/" at the start, or "" when the address is outside tidepost. */
export function currentPath(at: Pick<Location, "hash" | "pathname"> = location): string {
  if (PATH === null) return routePath(at.hash);
  const path = at.pathname.replace(/\/+$/, "") || "/";
  if (path === (PATH || "/")) return "/";
  return path.startsWith(`${PATH}/`) ? path.slice(PATH.length) : "";
}
/** Opens a page inside tidepost: a new hash, or a history entry under a path prefix. */
export function go(path: string, { replace = false }: { replace?: boolean } = {}): void {
  const to = href(path);
  if (PATH === null) {
    if (replace) location.replace(to);
    else location.hash = to;
    return;
  }
  if (replace) history.replaceState(history.state, "", to);
  else history.pushState(null, "", to);
  window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
}
/** Calls back whenever the tidepost address may have changed. Returns the unsubscribe. */
export function onRouteChange(callback: () => void): () => void {
  const type = PATH === null ? "hashchange" : "popstate";
  window.addEventListener(type, callback);
  return () => window.removeEventListener(type, callback);
}

const url = (path: string): string => (BASE ? BASE + path.replace(/^\/api/, "") : path);

export async function api<T>(path: string, init: { method?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { ...HEADERS, ...init.headers };
  let body = init.body;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  let res: Response;
  let text: string;
  try {
    res = await fetch(url(path), { method: init.method ?? (body ? "POST" : "GET"), headers, body, credentials: "same-origin" });
    text = await res.text();
  } catch {
    reached(false);
    throw new NetworkError("Can't reach tidepost. Check the connection.");
  }
  reached(true);
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, data);
  }
  return data as T;
}

/** A photo's JPEG. Pass the item, not only its id, where the photo can change: a new crop keeps the id, so the URL carries its size and hash to skip the browser's cached copy. */
export const photoUrl = (item: string | Pick<Item, "id" | "bytes" | "dhash">): string => {
  const id = typeof item === "string" ? item : item.id;
  if (id.startsWith("local-")) return localPhotos.get(id) ?? "";
  return typeof item === "string" ? url(`/api/items/${item}/image`) : url(`/api/items/${item.id}/image?v=${item.bytes}.${item.dhash ?? ""}`);
};
export const originalUrl = (itemId: string): string => url(`/api/items/${itemId}/original`);
/** A real post's cover, or with `n` one photo of its carousel. */
export const gridUrl = (id: string, n?: number): string => url(n === undefined ? `/api/grid/${id}/image` : `/api/grid/${id}/image?n=${n}`);
export const avatarUrl = (): string => url("/api/grid/avatar");
/** Width the profile grid's tiles ask for: about a third of a phone-wide grid at 2x. */
export const TILE_WIDTH = 600;
/** A photo URL for a grid tile. A host that shrinks photos (HQ's proxy) answers `w` with a small copy; the Worker ignores it and sends the photo as it is. */
export const tileUrl = (src: string): string => (!src || src.startsWith("blob:") || src.startsWith("data:") ? src : `${src}${src.includes("?") ? "&" : "?"}w=${TILE_WIDTH}`);
