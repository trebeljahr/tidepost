import type { Env } from "./env";
import { randomToken, rowsOf } from "./util";

export async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, value)
    .run();
}

export async function deleteSetting(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

/** A random secret generated on first use and kept in D1 (session and media signing keys). */
export async function secretSetting(env: Env, key: string): Promise<string> {
  const existing = await getSetting(env, key);
  if (existing) return existing;
  const fresh = randomToken(32);
  await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").bind(key, fresh).run();
  return (await getSetting(env, key))!;
}

export interface Account {
  token: string;
  userId: string;
  username: string;
  refreshedAt: number;
  expiresAt: number;
}

// Statement builders for `DB.batch`: D1 sits in one region, so every query is a round trip
// from wherever the Worker runs. Endpoints gather what they need in one batch.

/** The settings of the connected account (keys starting with `ig_`). Read with `settingsFrom`. */
export function accountQuery(env: Env): D1PreparedStatement {
  return env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'ig_%'");
}

/** Some settings by key. Read with `settingsFrom`. */
export function settingsQuery(env: Env, keys: string[]): D1PreparedStatement {
  return env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => "?").join(",")})`).bind(...keys);
}

/** Setting rows as key → value; a missing key reads as undefined. */
export function settingsFrom(result: D1Result | undefined): Record<string, string> {
  return Object.fromEntries(rowsOf<{ key: string; value: string }>(result).map((r) => [r.key, r.value]));
}

/** The account from `accountQuery`'s settings, or null when none is connected. */
export function accountFrom(m: Record<string, string>): Account | null {
  if (!m.ig_token || !m.ig_user_id) return null;
  return {
    token: m.ig_token,
    userId: m.ig_user_id,
    username: m.ig_username ?? "",
    refreshedAt: Number(m.ig_refreshed_at ?? 0),
    expiresAt: Number(m.ig_expires_at ?? 0),
  };
}

export async function getAccount(env: Env): Promise<Account | null> {
  return accountFrom(settingsFrom(await accountQuery(env).all()));
}
