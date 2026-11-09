"use client";

import { startRegistration } from "@simplewebauthn/browser";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type AppState, type StorageUse, api, href } from "../lib/api";
import { clearReadCache } from "../lib/offline/store";
import { fmt, relative } from "../lib/time";
import { AiSettings } from "./suggest";
import { Card, Notice, btn, btnDanger, btnPrimary, input } from "./ui";

interface Passkey {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}
interface Token {
  id: string;
  name: string;
  scopes: string;
  created_at: number;
  last_used_at: number | null;
}

/** AGPL-3.0 §13: people using a changed version over a network must be offered its source. Forks: point this at your copy. */
export const SOURCE_URL = "https://github.com/trebeljahr/tidepost";

const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;

function Meter({ value, max }: { value: number; max: number }): ReactNode {
  const share = max > 0 ? Math.min(1, value / max) : 0;
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800" role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
      <div className={share >= 0.95 ? "h-full bg-rose-500" : share >= 0.8 ? "h-full bg-amber-400" : "h-full bg-emerald-500"} style={{ width: `${share * 100}%` }} />
    </div>
  );
}

function StorageCard({ use }: { use: StorageUse }): ReactNode {
  return (
    <Card>
      <h2 className="mb-1 font-medium text-zinc-100">Photo storage</h2>
      <p className="mb-3 text-sm text-zinc-400">
        Photos stay until their post is published or deleted. Past the limit, new photos are refused; nothing is billed or deleted.
      </p>
      <div className="space-y-3 text-sm">
        <div className="space-y-1">
          <div className="flex justify-between text-zinc-300">
            <span>Photos</span>
            <span>
              {mb(use.usedBytes)} of {mb(use.limitBytes)}
            </span>
          </div>
          <Meter value={use.usedBytes} max={use.limitBytes} />
        </div>
        <div className="space-y-1">
          <div className="flex justify-between text-zinc-300">
            <span>Unpublished posts</span>
            <span>
              {use.openPosts} of {use.maxOpenPosts}
            </span>
          </div>
          <Meter value={use.openPosts} max={use.maxOpenPosts} />
        </div>
        <p className="text-xs text-zinc-500">Change the limits with the Worker variables STORAGE_LIMIT_MB and MAX_OPEN_POSTS.</p>
      </div>
    </Card>
  );
}

export function Settings({ state, onChanged, pairCode }: { state: AppState | null; onChanged: () => void; pairCode?: string }): ReactNode {
  const [token, setToken] = useState("");
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "info" | "error"; text: string } | null>(null);

  const load = useCallback(() => {
    api<{ passkeys: Passkey[] }>("/api/passkeys").then((r) => setPasskeys(r.passkeys), () => undefined);
    api<{ tokens: Token[] }>("/api/tokens").then((r) => setTokens(r.tokens), () => undefined);
  }, []);
  useEffect(load, [load]);

  // Coming back from Instagram's sign-in: /?ig=connected#/settings or /?ig_error=…#/settings
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const ok = q.get("ig");
    const err = q.get("ig_error");
    if (!ok && !err) return;
    setMsg(err ? { tone: "error", text: err } : { tone: "info", text: "Instagram connected." });
    history.replaceState(null, "", location.pathname + location.hash);
    onChanged();
  }, [onChanged]);

  const run = async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setMsg(null);
    try {
      const text = await fn();
      if (text) setMsg({ tone: "info", text });
      load();
      onChanged();
    } catch (e) {
      setMsg({ tone: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const ig = state?.instagram;
  if (state?.kind === "token") {
    return (
      <div className="mx-auto max-w-2xl space-y-4">
        <Notice>
          This app is connected to your tidepost. Instagram, passkeys and connected apps are managed on your tidepost itself, signed in with a passkey.
          {ig && <> Instagram: connected as @{ig.username}, token valid for {ig.daysLeft} more days.</>}
        </Notice>
        <About />
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}

      <Card>
        <h2 className="mb-1 font-medium text-zinc-100">Instagram</h2>
        {ig ? (
          <div className="space-y-2 text-sm text-zinc-300">
            <p>
              Connected as <span className="font-medium text-white">@{ig.username}</span>. The token is valid for {ig.daysLeft} more days and renews itself daily (last renewed {relative(ig.refreshedAt)}).
            </p>
            {ig.refreshError && <Notice tone="warn">Last renewal failed: {ig.refreshError}</Notice>}
          </div>
        ) : (
          <p className="text-sm text-zinc-400">
            Not connected yet. Steps are in the{" "}
            <a className="text-sky-300 hover:underline" href={href("/guide")}>
              setup guide
            </a>
            .
          </p>
        )}
        {state?.instagramLogin?.configured && (
          <button
            className={`${btnPrimary} mt-3`}
            disabled={busy}
            onClick={() =>
              run(async () => {
                const { url } = await api<{ url: string }>("/api/instagram/connect", { json: {} });
                location.href = url;
              })
            }
          >
            {ig ? "Reconnect with Instagram" : "Connect Instagram"}
          </button>
        )}
        <details className="mt-3 text-sm text-zinc-400" open={!ig && !state?.instagramLogin?.configured}>
          <summary className="cursor-pointer text-xs text-zinc-500">{state?.instagramLogin?.configured ? "Or paste a token instead" : "Paste a token from your Meta app"}</summary>
          <div className="mt-2 flex gap-2">
            <input className={input} type="password" placeholder={ig ? "Paste a new token to replace the current one" : "Instagram access token"} value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
            <button
              className={btn}
              disabled={busy || token.trim().length < 20}
              onClick={() =>
                run(async () => {
                  const r = await api<{ username: string }>("/api/settings/instagram", { json: { token } });
                  setToken("");
                  return `Connected as @${r.username}.`;
                })
              }
            >
              Use token
            </button>
          </div>
          {state?.instagramLogin && !state.instagramLogin.configured && (
            <p className="mt-2 text-xs text-zinc-500">
              For a “Connect Instagram” button instead, add IG_APP_ID and IG_APP_SECRET as secrets of this Worker in Cloudflare and register <code className="text-zinc-300">{state.instagramLogin.redirectUri}</code> as the OAuth redirect URI in your Meta app.
            </p>
          )}
        </details>
        {ig && (
          <button className="mt-3 text-xs text-zinc-500 hover:text-rose-300" disabled={busy} onClick={() => run(async () => (await api("/api/settings/instagram", { method: "DELETE" }), "Disconnected. Scheduled posts wait until you connect again."))}>
            Disconnect and forget the token
          </button>
        )}
        {state && (
          <p className="mt-3 text-xs text-zinc-500">
            Publisher last ran {state.cronSeenAt ? relative(state.cronSeenAt, state.now) : "never"}
            {state.cronSeenAt && state.now - state.cronSeenAt > 600 ? " — check the Cron Trigger in Cloudflare." : "."}
          </p>
        )}
      </Card>

      {state?.storage && <StorageCard use={state.storage} />}

      <Card>
        <h2 className="mb-2 font-medium text-zinc-100">Passkeys</h2>
        <ul className="mb-3 space-y-1 text-sm">
          {passkeys.map((p) => (
            <li key={p.id} className="flex items-center gap-2 text-zinc-300">
              <span className="flex-1">
                {p.name} <span className="text-xs text-zinc-500">added {fmt(p.created_at, { day: "numeric", month: "short", year: "numeric" })}, used {p.last_used_at ? relative(p.last_used_at) : "never"}</span>
              </span>
              {passkeys.length > 1 && (
                <button className="text-xs text-zinc-500 hover:text-rose-300" onClick={() => run(async () => void (await api(`/api/passkeys/${p.id}`, { method: "DELETE" })))}>
                  remove
                </button>
              )}
            </li>
          ))}
        </ul>
        <button
          className={btn}
          disabled={busy}
          onClick={() =>
            run(async () => {
              const { challengeId, options } = await api<{ challengeId: string; options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>("/api/passkeys/options", { json: {} });
              const response = await startRegistration({ optionsJSON: options });
              await api("/api/passkeys/verify", { json: { challengeId, response, name: navigator.platform || "Passkey" } });
              return "Passkey added.";
            })
          }
        >
          Add a passkey on this device
        </button>
      </Card>

      <AiSettings pairCode={pairCode} />

      <Card>
        <h2 className="mb-1 font-medium text-zinc-100">Connected apps</h2>
        <p className="mb-3 text-sm text-zinc-400">
          Apps and helpers connected to this tidepost. An app asks to connect and shows a code; you check the code and click Allow. Nobody copies a key. Revoke one and it loses access at once.
        </p>
        {tokens.length === 0 ? (
          <p className="text-sm text-zinc-500">None yet.</p>
        ) : (
          <ul className="space-y-1 text-sm">
            {tokens.map((t) => (
              <li key={t.id} className="flex items-center gap-2 text-zinc-300">
                <span className="flex-1">
                  {t.name}{" "}
                  <span className="text-xs text-zinc-500">
                    can {scopeWords(t.scopes)}. Used {t.last_used_at ? relative(t.last_used_at) : "never"}.
                  </span>
                </span>
                <button className="text-xs text-zinc-500 hover:text-rose-300" onClick={() => run(async () => void (await api(`/api/tokens/${t.id}`, { method: "DELETE" })))}>
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <About />

      <Card>
        <h2 className="mb-2 font-medium text-zinc-100">Session</h2>
        <div className="flex gap-2">
          <button className={btn} onClick={() => run(async () => (await api("/api/auth/logout", { json: {} }), await clearReadCache(), location.reload()))}>
            Sign out
          </button>
          <button className={btnDanger} onClick={() => run(async () => (await api("/api/auth/signout-everywhere", { json: {} }), await clearReadCache(), location.reload()))}>
            Sign out on all devices
          </button>
        </div>
      </Card>
    </div>
  );
}

function About(): ReactNode {
  return (
    <Card>
      <h2 className="mb-1 font-medium text-zinc-100">About</h2>
      <p className="text-sm text-zinc-400">
        tidepost is free software under the AGPL-3.0. Source code of this version:{" "}
        <a className="text-sky-300 hover:underline" href={SOURCE_URL} target="_blank" rel="noreferrer">
          {SOURCE_URL.replace(/^https:\/\//, "")}
        </a>
      </p>
    </Card>
  );
}

const SCOPE_WORDS: Record<string, string> = {
  read: "see posts",
  drafts: "add drafts and suggestions",
  suggest: "answer the Suggest button",
  approve: "edit, approve and publish",
};
const scopeWords = (scopes: string) =>
  scopes
    .split(" ")
    .map((x) => SCOPE_WORDS[x] ?? x)
    .join(", ");
