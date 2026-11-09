// "Connect Instagram": Business Login for the Instagram API with Instagram Login.
// The owner's own Meta app (Instagram app ID + secret as Worker secrets) sends them to
// instagram.com, Instagram redirects back to /api/instagram/callback, and the Worker swaps the
// code for a 60-day token. Deauthorize and data-deletion callbacks forget the account.
import type { Env } from "./env";
import { Graph } from "./graph";
import { getSetting } from "./settings";
import { HttpError, b64url, fromB64url, newId, nowSec, safeEqual } from "./util";

const SCOPES = "instagram_business_basic,instagram_business_content_publish";
const STATE_TTL = 600;

export const loginConfigured = (env: Env): boolean => !!(env.IG_APP_ID && env.IG_APP_SECRET);
const oauthBase = (env: Env): string => env.IG_OAUTH_BASE ?? "https://www.instagram.com";
const apiBase = (env: Env): string => env.IG_API_BASE ?? "https://api.instagram.com";
const graphRoot = (env: Env): string => env.GRAPH_BASE.replace(/\/v\d+\.\d+\/?$/, "");
const redirectUri = (req: Request): string => `${new URL(req.url).origin}/api/instagram/callback`;

/** Save a working token and the account it belongs to; used by both "Connect" and "paste a token". */
export async function storeAccount(env: Env, token: string, me: { user_id: string; username?: string }, expiresIn: number, now = nowSec()): Promise<void> {
  const previous = await getSetting(env, "ig_user_id");
  const rows: Record<string, string> = {
    ig_token: token,
    ig_user_id: String(me.user_id),
    ig_username: me.username ?? "",
    ig_refreshed_at: String(now),
    ig_expires_at: String(now + expiresIn),
    grid_dirty: "1",
  };
  const stmts = Object.entries(rows).map(([k, v]) => env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(k, v));
  stmts.push(env.DB.prepare("DELETE FROM settings WHERE key IN ('ig_refresh_error','ig_refresh_tried_at','ig_avatar')"));
  if (previous && previous !== String(me.user_id)) stmts.push(env.DB.prepare("DELETE FROM grid"), env.DB.prepare("DELETE FROM grid_hashes"), env.DB.prepare("DELETE FROM grid_mentions"));
  await env.DB.batch(stmts);
}

/** Start: a single-use state value, then the Instagram authorize URL. Needs a passkey session (checked by the caller). */
export async function authorizeUrl(env: Env, req: Request): Promise<string> {
  if (!loginConfigured(env)) throw new HttpError(400, "Set IG_APP_ID and IG_APP_SECRET in Cloudflare first (see the setup guide).");
  const state = newId();
  await env.DB.prepare("INSERT INTO challenges (id, challenge, kind, expires_at) VALUES (?, ?, 'ig', ?)").bind(state, state, nowSec() + STATE_TTL).run();
  const q = new URLSearchParams({ client_id: env.IG_APP_ID!, redirect_uri: redirectUri(req), response_type: "code", scope: SCOPES, state, enable_fb_login: "0" });
  return `${oauthBase(env)}/oauth/authorize?${q}`;
}

const back = (req: Request, params: Record<string, string>): Response =>
  Response.redirect(`${new URL(req.url).origin}/?${new URLSearchParams(params)}#/settings`, 302);

/**
 * Instagram sends the browser here. The session cookie is SameSite=Strict, so it does not come
 * along on this cross-site redirect; the single-use state value proves the flow started from a
 * signed-in tidepost.
 */
export async function handleCallback(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const state = url.searchParams.get("state") ?? "";
  const denied = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  const row = state
    ? await env.DB.prepare("DELETE FROM challenges WHERE id = ? AND kind = 'ig' AND expires_at >= ? RETURNING id").bind(state, nowSec()).first<{ id: string }>()
    : null;
  if (!row) return back(req, { ig_error: "This Instagram sign-in expired or did not start here. Try Connect again." });
  if (denied) return back(req, { ig_error: `Instagram: ${denied}` });
  const code = (url.searchParams.get("code") ?? "").replace(/#_$/, "");
  if (!code || !loginConfigured(env)) return back(req, { ig_error: "Instagram returned no code." });
  try {
    const form = new FormData();
    form.set("client_id", env.IG_APP_ID!);
    form.set("client_secret", env.IG_APP_SECRET!);
    form.set("grant_type", "authorization_code");
    form.set("redirect_uri", redirectUri(req));
    form.set("code", code);
    const shortRes = await fetch(`${apiBase(env)}/oauth/access_token`, { method: "POST", body: form });
    const shortBody = (await shortRes.json().catch(() => ({}))) as { data?: { access_token?: string }[]; access_token?: string; error_message?: string; error?: { message?: string } };
    const short = shortBody.data?.[0]?.access_token ?? shortBody.access_token;
    if (!shortRes.ok || !short) throw new Error(shortBody.error_message ?? shortBody.error?.message ?? `code exchange failed (HTTP ${shortRes.status})`);

    const q = new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: env.IG_APP_SECRET!, access_token: short });
    const longRes = await fetch(`${graphRoot(env)}/access_token?${q}`);
    const longBody = (await longRes.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: { message?: string } };
    if (!longRes.ok || !longBody.access_token) throw new Error(longBody.error?.message ?? `long-lived token exchange failed (HTTP ${longRes.status})`);

    const me = await new Graph(longBody.access_token, env.GRAPH_BASE).me();
    if (!me.user_id) throw new Error("Instagram returned no account id.");
    await storeAccount(env, longBody.access_token, me, Number(longBody.expires_in ?? 60 * 86400));
    return back(req, { ig: "connected" });
  } catch (e) {
    // Never echo the secret or tokens; messages come from Meta's error fields.
    const msg = String((e as Error)?.message ?? e).split(env.IG_APP_SECRET!).join("[secret]");
    return back(req, { ig_error: `Could not connect: ${msg.slice(0, 200)}` });
  }
}

/** Meta's signed_request: base64url(HMAC-SHA256(payload, app secret)) "." base64url(JSON payload). */
export async function parseSignedRequest(env: Env, signed: string): Promise<{ user_id?: string } | null> {
  if (!env.IG_APP_SECRET) return null;
  const [sig, payload] = signed.split(".");
  if (!sig || !payload) return null;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.IG_APP_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const want = b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
  if (!(await safeEqual(want, sig))) return null;
  try {
    return JSON.parse(new TextDecoder().decode(fromB64url(payload)));
  } catch {
    return null;
  }
}

async function forgetIfOwner(env: Env, userId: string | undefined): Promise<void> {
  const current = await getSetting(env, "ig_user_id");
  if (!current || (userId && String(userId) !== current)) return;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM settings WHERE key LIKE 'ig_%' OR key = 'grid_after'"),
    env.DB.prepare("DELETE FROM grid"),
    env.DB.prepare("DELETE FROM grid_hashes"),
    env.DB.prepare("DELETE FROM grid_mentions"),
  ]);
}

async function signedPayload(env: Env, req: Request): Promise<{ user_id?: string } | null> {
  const form = await req.formData().catch(() => null);
  const signed = form?.get("signed_request");
  return typeof signed === "string" ? parseSignedRequest(env, signed) : null;
}

/** Someone removed the app in Instagram's settings: forget the token. */
export async function handleDeauthorize(env: Env, req: Request): Promise<Response> {
  const payload = await signedPayload(env, req);
  if (!payload) return new Response("Bad signed_request", { status: 400 });
  await forgetIfOwner(env, payload.user_id);
  return new Response("ok");
}

/** Data deletion request: forget the token and the mirrored grid, answer with a status URL and code. */
export async function handleDataDeletion(env: Env, req: Request): Promise<Response> {
  const payload = await signedPayload(env, req);
  if (!payload) return new Response("Bad signed_request", { status: 400 });
  await forgetIfOwner(env, payload.user_id);
  const code = newId();
  return Response.json({ url: `${new URL(req.url).origin}/privacy/#deletion`, confirmation_code: code });
}
