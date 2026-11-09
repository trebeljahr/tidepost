// People tagged on photos, the "people" list built from the account's own posts, and people
// suggestions from a paired helper or app. Used by the Worker (validation, ranking) and the UI
// (autocomplete). A suggestion is only ever shown; a person places every tag themselves.
// No runtime imports from other shared files: the client bundles them from source.

/**
 * People tagged on one photo (`user_tags` on an image or carousel-child container, checked
 * 2026-11-10). Meta documents no number; the Instagram app stops at 20 per photo.
 * Collaborators are left out: Meta documents them for Instagram API with Facebook Login only.
 */
export const MAX_USER_TAGS = 20;
/** Instagram usernames: letters, digits, periods and underscores, at most 30. */
export const MAX_USERNAME = 30;

/** One tag on one photo. x and y are fractions of the photo's width and height from the top left, as Instagram expects. */
export interface UserTag {
  username: string;
  x: number;
  y: number;
}

const USERNAME_RE = new RegExp(`^[a-z0-9._]{1,${MAX_USERNAME}}$`);

/**
 * "@Some.Name." → "some.name". Instagram usernames are case-insensitive and cannot start or
 * end with a period, so a sentence-ending period after a mention is dropped. Null when it is
 * not a username.
 */
export function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const u = raw.trim().replace(/^@+/, "").replace(/^\.+|\.+$/g, "").toLowerCase();
  return USERNAME_RE.test(u) && !u.includes("..") ? u : null;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** Validate one photo's tags (from the editor or the API). Throws with a message a person can act on. */
export function parseTags(raw: unknown): UserTag[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("Tags must be a list of { username, x, y }.");
  const out: UserTag[] = [];
  const seen = new Set<string>();
  for (const t of raw) {
    const r = (t ?? {}) as Record<string, unknown>;
    const username = normalizeUsername(r.username);
    if (!username) throw new Error(`"${String(r.username ?? "")}" is not an Instagram username.`);
    const x = Number(r.x);
    const y = Number(r.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`The tag for @${username} needs a position on the photo.`);
    if (seen.has(username)) continue;
    seen.add(username);
    // Rounded: Instagram takes any float, and short numbers keep the request small.
    out.push({ username, x: Math.round(clamp01(x) * 1000) / 1000, y: Math.round(clamp01(y) * 1000) / 1000 });
  }
  if (out.length > MAX_USER_TAGS) throw new Error(`A photo can have ${MAX_USER_TAGS} people tagged at most.`);
  return out;
}

/** Tags as stored in D1 (JSON text, maybe NULL or damaged): never throws. */
export function readTags(json: string | null | undefined): UserTag[] {
  if (!json) return [];
  try {
    return parseTags(JSON.parse(json));
  } catch {
    return [];
  }
}

/** Usernames @mentioned in a caption, normalized, each once. */
export function mentionsIn(caption: string): string[] {
  const out = new Set<string>();
  for (const m of caption.matchAll(/(?:^|[^\p{L}\p{N}_.])@([A-Za-z0-9._]+)/gu)) {
    const u = normalizeUsername(m[1]);
    if (u) out.add(u);
  }
  return [...out];
}

/** One sighting of a username in the account's own data. */
export interface PersonSeen {
  username: string;
  /** Unix seconds: when the post went out, or is planned to. */
  at: number;
  kind: "tag" | "mention";
}

export interface Person {
  username: string;
  /** Times tagged on a photo of this account. */
  tags: number;
  /** Times @mentioned in a caption. */
  mentions: number;
  lastAt: number;
  score: number;
}

/** A sighting counts half as much after this many days, so the people of recent posts come first. */
export const PEOPLE_HALF_LIFE_DAYS = 180;

/**
 * The people list for autocomplete, best first: frequency weighted by recency. Being tagged on a
 * photo (they were there) counts twice as much as a caption mention.
 */
export function rankPeople(seen: PersonSeen[], now: number, exclude: string[] = []): Person[] {
  const skip = new Set(exclude.map((u) => normalizeUsername(u)).filter(Boolean));
  const by = new Map<string, Person>();
  for (const s of seen) {
    const username = normalizeUsername(s.username);
    if (!username || skip.has(username)) continue;
    const p = by.get(username) ?? { username, tags: 0, mentions: 0, lastAt: 0, score: 0 };
    if (s.kind === "tag") p.tags++;
    else p.mentions++;
    p.lastAt = Math.max(p.lastAt, s.at);
    const ageDays = Math.max(0, now - s.at) / 86400;
    p.score += (s.kind === "tag" ? 2 : 1) * 0.5 ** (ageDays / PEOPLE_HALF_LIFE_DAYS);
    by.set(username, p);
  }
  return [...by.values()].sort((a, b) => b.score - a.score || b.lastAt - a.lastAt || a.username.localeCompare(b.username));
}

/** Autocomplete: people whose username starts with the typed text first, then ones that contain it; each group keeps the ranking. */
export function matchPeople(people: Person[], typed: string, limit = 8): Person[] {
  const q = typed.trim().replace(/^@+/, "").toLowerCase();
  if (!q) return people.slice(0, limit);
  const starts = people.filter((p) => p.username.startsWith(q));
  const contains = people.filter((p) => !p.username.startsWith(q) && p.username.includes(q));
  return [...starts, ...contains].slice(0, limit);
}

/** A person a helper or app thinks was there. Position and photo are optional; the person places the tag. */
export interface PeopleSuggestionEntry {
  username: string;
  /** The photo they appear on, if the helper knows. */
  itemId?: string;
  x?: number;
  y?: number;
  /** Why, in a few words ("in your calendar for this day"). */
  reason?: string;
}

export const MAX_PEOPLE_SUGGESTED = 30;

/** Validate a people suggestion: unknown usernames and photos are dropped, never an error. */
export function cleanPeopleSuggestion(raw: unknown, itemIds: string[]): PeopleSuggestionEntry[] {
  if (!Array.isArray(raw)) return [];
  const known = new Set(itemIds);
  const out: PeopleSuggestionEntry[] = [];
  const seen = new Set<string>();
  for (const e of raw) {
    const r = (typeof e === "string" ? { username: e } : (e ?? {})) as Record<string, unknown>;
    const username = normalizeUsername(r.username);
    if (!username) continue;
    const itemId = typeof r.itemId === "string" && known.has(r.itemId) ? r.itemId : undefined;
    const key = `${username}/${itemId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: PeopleSuggestionEntry = { username };
    if (itemId) entry.itemId = itemId;
    const x = Number(r.x);
    const y = Number(r.y);
    if (itemId && r.x !== undefined && r.y !== undefined && Number.isFinite(x) && Number.isFinite(y)) {
      entry.x = clamp01(x);
      entry.y = clamp01(y);
    }
    if (typeof r.reason === "string" && r.reason.trim()) entry.reason = r.reason.trim().slice(0, 200);
    out.push(entry);
    if (out.length >= MAX_PEOPLE_SUGGESTED) break;
  }
  return out;
}
