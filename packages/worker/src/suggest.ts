// Paired helpers: device-code pairing, the suggestion request queue a helper long-polls, and the
// heartbeat that shows "helper online". The protocol is documented in the README ("Paired helpers").
//
// What a helper can do is deliberately small: with the `suggest` scope it can take queued requests,
// download that post's photos through expiring links, and write back one result per request. The
// result lands in the post's `suggestion` field (caption) or is returned to the editor (alt text).
// It never changes the caption or alt text itself, and it can never approve or publish.
import { type SuggestMode, SUGGEST_SYSTEM, cleanSuggestion, isSuggestMode, parseSuggestion, sameCaption, suggestPrompt, suggestSchema } from "@starter/shared/suggest";
import { type Principal, authenticate, requireScope, requireSession } from "./auth";
import type { Env } from "./env";
import { signedMediaUrl } from "./media";
import { HttpError, json, newId, nowSec, randomToken, readJson, sha256 } from "./util";

export const PAIR_TTL_S = 600;
export const MAX_PENDING_PAIRINGS = 10;
/** A helper counts as online when it polled or sent a heartbeat this recently. */
export const ONLINE_S = 60;
/** Longest a single long-poll waits, kept short so a free-plan Worker stays within its limits. */
export const MAX_WAIT_S = 25;
const POLL_EVERY_MS = 2000;
/** A taken request without a result after this long counts as lost. */
export const WORK_TIMEOUT_S = 300;

// No 0/O, 1/I/L: the person reads this code off a terminal and types it.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function userCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

export const normalizeCode = (code: string): string => {
  const c = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
};

interface RequestDb {
  id: string;
  post_id: string;
  mode: SuggestMode;
  note: string;
  caption: string | null;
  status: string;
  helper_id: string | null;
  result: string | null;
  error: string | null;
  created_at: number;
  claimed_at: number | null;
  finished_at: number | null;
}

const presentRequest = (r: RequestDb) => ({
  id: r.id,
  postId: r.post_id,
  mode: r.mode,
  status: r.status,
  result: r.result ? JSON.parse(r.result) : null,
  error: r.error,
  createdAt: r.created_at,
  claimedAt: r.claimed_at,
  finishedAt: r.finished_at,
});

async function helpersOnline(env: Env, now: number): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE (' ' || scopes || ' ') LIKE '% suggest %' AND last_used_at >= ?")
    .bind(now - ONLINE_S)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Turn a queued row into the job a helper runs: prompt, answer schema and photo links. */
async function job(env: Env, origin: string, r: RequestDb, now: number) {
  const post = await env.DB.prepare("SELECT caption FROM posts WHERE id = ?").bind(r.post_id).first<{ caption: string }>();
  const { results: items } = await env.DB.prepare("SELECT id, alt_text FROM items WHERE post_id = ? AND kv_key IS NOT NULL ORDER BY position")
    .bind(r.post_id)
    .all<{ id: string; alt_text: string }>();
  const input = { mode: r.mode, caption: r.caption ?? post?.caption ?? "", note: r.note, photos: items.map((i) => ({ id: i.id, altText: i.alt_text })) };
  return {
    id: r.id,
    postId: r.post_id,
    mode: r.mode,
    caption: input.caption,
    note: r.note,
    photos: await Promise.all(items.map(async (i) => ({ id: i.id, altText: i.alt_text, mediaType: "image/jpeg", url: await signedMediaUrl(env, origin, i.id, now) }))),
    system: SUGGEST_SYSTEM,
    prompt: suggestPrompt(input),
    schema: suggestSchema(r.mode, items.map((i) => i.id)),
  };
}

async function claimNext(env: Env, helperId: string, now: number): Promise<RequestDb | null> {
  return env.DB.prepare(
    "UPDATE suggest_requests SET status = 'working', helper_id = ?, claimed_at = ? WHERE id = (SELECT id FROM suggest_requests WHERE status = 'queued' ORDER BY created_at LIMIT 1) AND status = 'queued' RETURNING *",
  )
    .bind(helperId, now)
    .first<RequestDb>();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Routes under /api/pair/*, /api/helpers, /api/suggest/* and POST /api/posts/:id/suggest. Null when the path is not ours. */
export async function handleSuggest(env: Env, req: Request, path: string): Promise<Response | null> {
  const m = req.method;
  const now = nowSec();

  // --- pairing, helper side (no credentials yet) -------------------------------------------
  if (path === "/api/pair/start" && m === "POST") {
    const body = await readJson<{ name?: string }>(req);
    await env.DB.prepare("DELETE FROM pairings WHERE expires_at < ?").bind(now).run();
    const pending = (await env.DB.prepare("SELECT COUNT(*) AS n FROM pairings WHERE status = 'pending'").first<{ n: number }>())?.n ?? 0;
    if (pending >= MAX_PENDING_PAIRINGS) throw new HttpError(429, "Too many pairing requests are waiting. Try again in a few minutes.");
    const deviceCode = `tpd_${randomToken(24)}`;
    const code = userCode();
    const name = String(body.name ?? "").trim().slice(0, 60) || "Helper";
    await env.DB.prepare("INSERT INTO pairings (id, device_hash, user_code, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(newId(), await sha256(deviceCode), code, name, now, now + PAIR_TTL_S)
      .run();
    const origin = new URL(req.url).origin;
    return json({ deviceCode, userCode: code, verifyUrl: `${origin}/#/pair/${code}`, expiresIn: PAIR_TTL_S, interval: 3 });
  }

  if (path === "/api/pair/poll" && m === "POST") {
    const { deviceCode } = await readJson<{ deviceCode?: string }>(req);
    if (typeof deviceCode !== "string") throw new HttpError(400, "Missing deviceCode.");
    const row = await env.DB.prepare("SELECT id, name, status, expires_at FROM pairings WHERE device_hash = ?")
      .bind(await sha256(deviceCode))
      .first<{ id: string; name: string; status: string; expires_at: number }>();
    if (!row || row.expires_at < now) throw new HttpError(410, "This pairing expired. Start the helper again.");
    if (row.status === "denied") throw new HttpError(403, "Pairing was refused.");
    if (row.status === "claimed") throw new HttpError(410, "This pairing was already used.");
    if (row.status === "pending") return json({ status: "pending" });
    // Allowed: mint the token now, exactly once.
    const claimed = await env.DB.prepare("UPDATE pairings SET status = 'claimed' WHERE id = ? AND status = 'allowed' RETURNING id").bind(row.id).first();
    if (!claimed) throw new HttpError(410, "This pairing was already used.");
    const token = `tp_${randomToken(24)}`;
    const tokenId = newId();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, 'suggest', ?)").bind(tokenId, row.name, await sha256(token), now),
      env.DB.prepare("UPDATE pairings SET token_id = ? WHERE id = ?").bind(tokenId, row.id),
    ]);
    return json({ status: "allowed", token, scopes: ["suggest"] });
  }

  const ours =
    path.startsWith("/api/pair/") || path === "/api/helpers" || path.startsWith("/api/suggest/") || /^\/api\/posts\/[\w-]+\/suggest$/.test(path);
  if (!ours) return null;
  const p: Principal = await authenticate(env, req);

  // --- pairing and requests, person side ---------------------------------------------------
  // A signed-in browser, or a host app with the opt-in `approve` scope that embeds the editor.
  // Allowing a pairing mints a token, so that one needs a passkey session.
  if (path === "/api/pair/allow" && m === "POST") {
    requireSession(p);
    const { userCode: code } = await readJson<{ userCode?: string }>(req);
    const row = await env.DB.prepare("UPDATE pairings SET status = 'allowed' WHERE user_code = ? AND status = 'pending' AND expires_at >= ? RETURNING name")
      .bind(normalizeCode(String(code ?? "")), now)
      .first<{ name: string }>();
    if (!row) throw new HttpError(404, "No helper is waiting with this code. Check the code, or start the helper again.");
    return json({ ok: true, name: row.name });
  }

  if (path === "/api/helpers" && m === "GET") {
    requireScope(p, "approve");
    const { results } = await env.DB.prepare("SELECT id, name, created_at, last_used_at FROM api_tokens WHERE (' ' || scopes || ' ') LIKE '% suggest %' ORDER BY created_at").all<{
      id: string;
      name: string;
      created_at: number;
      last_used_at: number | null;
    }>();
    return json({ helpers: results.map((h) => ({ ...h, online: (h.last_used_at ?? 0) >= now - ONLINE_S })), now });
  }

  const ps = path.match(/^\/api\/posts\/([\w-]+)\/suggest$/);
  if (ps && m === "POST") {
    requireScope(p, "approve");
    const body = await readJson<{ mode?: string; note?: string; caption?: string }>(req);
    if (!isSuggestMode(body.mode)) throw new HttpError(400, "mode must be review, alt or draft.");
    const post = await env.DB.prepare("SELECT id FROM posts WHERE id = ?").bind(ps[1]).first();
    if (!post) throw new HttpError(404, "No such post.");
    const id = newId();
    // One open request per post: a new tap replaces the old one.
    await env.DB.batch([
      env.DB.prepare("UPDATE suggest_requests SET status = 'canceled', finished_at = ? WHERE post_id = ? AND status IN ('queued','working')").bind(now, ps[1]),
      env.DB.prepare("INSERT INTO suggest_requests (id, post_id, mode, note, caption, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
        id,
        ps[1],
        body.mode,
        String(body.note ?? "").slice(0, 1000),
        typeof body.caption === "string" ? body.caption.slice(0, 5000) : null,
        now,
      ),
    ]);
    const row = await env.DB.prepare("SELECT * FROM suggest_requests WHERE id = ?").bind(id).first<RequestDb>();
    return json({ ...presentRequest(row!), helpersOnline: await helpersOnline(env, now) });
  }

  // --- helper side, `suggest` scope ---------------------------------------------------------
  if (path === "/api/suggest/heartbeat" && m === "POST") {
    requireScope(p, "suggest");
    return json({ ok: true, now });
  }

  if (path === "/api/suggest/next" && m === "GET") {
    requireScope(p, "suggest");
    if (p.kind !== "token") throw new HttpError(403, "Only a paired helper takes requests.");
    const wait = Math.max(0, Math.min(MAX_WAIT_S, Number(new URL(req.url).searchParams.get("wait") ?? 0) || 0));
    const deadline = Date.now() + wait * 1000;
    const origin = new URL(req.url).origin;
    for (;;) {
      const r = await claimNext(env, p.id, nowSec());
      if (r) return json(await job(env, origin, r, nowSec()));
      if (Date.now() + POLL_EVERY_MS > deadline) return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      await sleep(POLL_EVERY_MS);
    }
  }

  const rq = path.match(/^\/api\/suggest\/requests\/([\w-]+)(\/result)?$/);
  if (rq) {
    const row = await env.DB.prepare("SELECT * FROM suggest_requests WHERE id = ?").bind(rq[1]).first<RequestDb>();
    if (!row) throw new HttpError(404, "No such request.");

    if (rq[2] && m === "POST") {
      requireScope(p, "suggest");
      if (p.kind !== "token" || row.helper_id !== p.id) throw new HttpError(403, "This request belongs to another helper.");
      if (row.status !== "working") throw new HttpError(409, row.status === "canceled" ? "The person canceled this request." : "This request is already finished.");
      const body = await readJson<{ text?: string; result?: Record<string, unknown>; error?: string }>(req);
      if (typeof body.error === "string") {
        await env.DB.prepare("UPDATE suggest_requests SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").bind(body.error.slice(0, 500), now, row.id).run();
        return json({ ok: true });
      }
      const { results: items } = await env.DB.prepare("SELECT id FROM items WHERE post_id = ?").bind(row.post_id).all<{ id: string }>();
      const ids = items.map((i) => i.id);
      let result: ReturnType<typeof cleanSuggestion>;
      try {
        result =
          typeof body.text === "string"
            ? parseSuggestion(body.text, row.mode, ids)
            : body.result && typeof body.result === "object"
              ? cleanSuggestion(body.result, row.mode, ids)
              : (() => {
                  throw new Error("Send text, result or error.");
                })();
      } catch (e) {
        const msg = (e as Error).message;
        await env.DB.prepare("UPDATE suggest_requests SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").bind(msg, now, row.id).run();
        throw new HttpError(422, msg);
      }
      const stmts = [env.DB.prepare("UPDATE suggest_requests SET status = 'done', result = ?, finished_at = ? WHERE id = ?").bind(JSON.stringify(result), now, row.id)];
      const current = await env.DB.prepare("SELECT caption FROM posts WHERE id = ?").bind(row.post_id).first<{ caption: string }>();
      // A caption only ever becomes a suggestion; the caption itself is untouched. A review that
      // changes nothing leaves no suggestion behind, so the person's own words are never marked as AI text.
      if (result.caption && !sameCaption(result.caption, row.caption ?? current?.caption)) stmts.push(env.DB.prepare("UPDATE posts SET suggestion = ?, last_suggestion = ?, updated_at = ? WHERE id = ?").bind(result.caption, result.caption, now, row.post_id));
      await env.DB.batch(stmts);
      return json({ ok: true });
    }

    if (!rq[2] && m === "GET") {
      requireScope(p, "approve");
      return json(presentRequest(row));
    }
    if (!rq[2] && m === "DELETE") {
      requireScope(p, "approve");
      await env.DB.prepare("UPDATE suggest_requests SET status = 'canceled', finished_at = ? WHERE id = ? AND status IN ('queued','working')").bind(now, row.id).run();
      return json({ ok: true });
    }
  }

  throw new HttpError(404, "Not found.");
}

/** Cron housekeeping: expire pairings, give up on lost requests, forget old ones. */
export async function cleanupSuggest(env: Env, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pairings WHERE expires_at < ?").bind(now),
    env.DB.prepare("UPDATE suggest_requests SET status = 'failed', error = 'The helper stopped answering.', finished_at = ? WHERE status = 'working' AND claimed_at < ?").bind(now, now - WORK_TIMEOUT_S),
    env.DB.prepare("UPDATE suggest_requests SET status = 'failed', error = 'No helper took this request.', finished_at = ? WHERE status = 'queued' AND created_at < ?").bind(now, now - 3600),
    env.DB.prepare("DELETE FROM suggest_requests WHERE created_at < ?").bind(now - 86400),
  ]);
}
