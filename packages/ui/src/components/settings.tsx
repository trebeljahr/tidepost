"use client";

import { startRegistration } from "@simplewebauthn/browser";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type AppState, api, href } from "../lib/api";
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

export function Settings({ state, onChanged, pairCode }: { state: AppState | null; onChanged: () => void; pairCode?: string }): ReactNode {
  const [token, setToken] = useState("");
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [newToken, setNewToken] = useState<{ name: string; read: boolean; drafts: boolean; suggest: boolean; approve: boolean }>({ name: "", read: true, drafts: false, suggest: false, approve: false });
  const [shown, setShown] = useState<string | null>(null);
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
          This app reaches tidepost through an API token. Instagram, passkeys and API tokens are managed on your tidepost itself, signed in with a passkey.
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
        <h2 className="mb-1 font-medium text-zinc-100">API tokens</h2>
        <p className="mb-3 text-sm text-zinc-400">
          For scripts and helpers you run yourself. <b>read</b> lists posts; <b>drafts</b> creates drafts, adds photos and attaches caption suggestions; <b>suggest</b> answers the Suggest button (paired helpers get it). <b>approve</b> is for a private app you host yourself (for example a dashboard that embeds this editor): it can edit, approve and publish posts, so treat it like your passkey. No token can change Instagram settings, passkeys or tokens.
        </p>
        <ul className="mb-3 space-y-1 text-sm">
          {tokens.map((t) => (
            <li key={t.id} className="flex items-center gap-2 text-zinc-300">
              <span className="flex-1">
                {t.name} <span className="text-xs text-zinc-500">({t.scopes}) used {t.last_used_at ? relative(t.last_used_at) : "never"}</span>
              </span>
              <button className="text-xs text-zinc-500 hover:text-rose-300" onClick={() => run(async () => void (await api(`/api/tokens/${t.id}`, { method: "DELETE" })))}>
                revoke
              </button>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <input className={`${input} max-w-xs`} placeholder="Name, e.g. phone shortcut" value={newToken.name} onChange={(e) => setNewToken({ ...newToken, name: e.target.value })} />
          <label className="flex items-center gap-1 text-sm text-zinc-300">
            <input type="checkbox" checked={newToken.read} onChange={(e) => setNewToken({ ...newToken, read: e.target.checked })} /> read
          </label>
          <label className="flex items-center gap-1 text-sm text-zinc-300">
            <input type="checkbox" checked={newToken.drafts} onChange={(e) => setNewToken({ ...newToken, drafts: e.target.checked })} /> drafts
          </label>
          <label className="flex items-center gap-1 text-sm text-zinc-300">
            <input type="checkbox" checked={newToken.suggest} onChange={(e) => setNewToken({ ...newToken, suggest: e.target.checked })} /> suggest
          </label>
          <label className="flex items-center gap-1 text-sm text-amber-300" title="Can edit, approve and publish posts. Only for an app you host yourself.">
            <input type="checkbox" checked={newToken.approve} onChange={(e) => setNewToken({ ...newToken, approve: e.target.checked })} /> approve and publish
          </label>
          <button
            className={btn}
            disabled={busy || (!newToken.read && !newToken.drafts && !newToken.suggest && !newToken.approve)}
            onClick={() =>
              run(async () => {
                if (newToken.approve && !confirm("This token can edit, approve and publish posts to your Instagram. Create it?")) return;
                const scopes = [newToken.read && "read", newToken.drafts && "drafts", newToken.suggest && "suggest", newToken.approve && "approve"].filter(Boolean);
                const r = await api<{ token: string }>("/api/tokens", { json: { name: newToken.name || "API token", scopes } });
                setShown(r.token);
                setNewToken({ name: "", read: true, drafts: false, suggest: false, approve: false });
              })
            }
          >
            Create
          </button>
        </div>
        {shown && (
          <div className="mt-3">
            <Notice>
              Copy it now; it is not shown again: <code className="break-all text-emerald-300">{shown}</code>
            </Notice>
          </div>
        )}
      </Card>

      <About />

      <Card>
        <h2 className="mb-2 font-medium text-zinc-100">Session</h2>
        <div className="flex gap-2">
          <button className={btn} onClick={() => run(async () => (await api("/api/auth/logout", { json: {} }), location.reload()))}>
            Sign out
          </button>
          <button className={btnDanger} onClick={() => run(async () => (await api("/api/auth/signout-everywhere", { json: {} }), location.reload()))}>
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
