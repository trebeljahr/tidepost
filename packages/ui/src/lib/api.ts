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
}

export type Status = "draft" | "approved" | "publishing" | "published" | "failed" | "needs_approval";

export interface Post {
  id: string;
  status: Status;
  caption: string;
  suggestion: string | null;
  /** The latest caption suggestion, kept after it is taken or dismissed (to flag unedited AI text). */
  lastSuggestion: string | null;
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
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let BASE = "";
/** Hosts that proxy tidepost under another path (HQ) set this once, e.g. "/api/tidepost". Default: same origin. */
export function setApiBase(base: string): void {
  BASE = base.replace(/\/$/, "");
}
let HEADERS: Record<string, string> = {};
/** Extra headers on every API call, for a host's own checks, such as a CSRF token. */
export function setApiHeaders(headers: Record<string, string>): void {
  HEADERS = { ...headers };
}

let HASH = "#";
/** Hosts that route by hash themselves mount tidepost under a prefix, e.g. "#/posts". Default: "#". */
export function setHashBase(base: string): void {
  HASH = base.replace(/\/$/, "") || "#";
}
/** A link inside tidepost: `href("/settings")` → "#/settings", or "#/posts/settings" under a host prefix. */
export const href = (path: string): string => HASH + path;
/** The tidepost part of `location.hash`: "/post/abc", or "" when the hash is outside tidepost. */
export const routePath = (hash: string): string => (hash.startsWith(HASH) ? hash.slice(HASH.length) : "");

const url = (path: string): string => (BASE ? BASE + path.replace(/^\/api/, "") : path);

export async function api<T>(path: string, init: { method?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { ...HEADERS, ...init.headers };
  let body = init.body;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  const res = await fetch(url(path), { method: init.method ?? (body ? "POST" : "GET"), headers, body, credentials: "same-origin" });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

/** A photo's JPEG. Pass the item, not only its id, where the photo can change: a new crop keeps the id, so the URL carries its size and hash to skip the browser's cached copy. */
export const photoUrl = (item: string | Pick<Item, "id" | "bytes" | "dhash">): string =>
  typeof item === "string" ? url(`/api/items/${item}/image`) : url(`/api/items/${item.id}/image?v=${item.bytes}.${item.dhash ?? ""}`);
export const originalUrl = (itemId: string): string => url(`/api/items/${itemId}/original`);
export const gridUrl = (id: string): string => url(`/api/grid/${id}/image`);
export const avatarUrl = (): string => url("/api/grid/avatar");
