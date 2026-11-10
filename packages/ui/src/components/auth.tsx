"use client";

import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { type ReactNode, useState } from "react";
import { api } from "../lib/api";
import { TidepostMark } from "./mark";
import { Card, Notice, btnPrimary, input } from "./ui";
import { toast } from "sonner";

export type SetupState = "open" | "closed" | "missing_code" | "weak_code";

export function SignIn({ setup, onDone }: { setup: SetupState; onDone: () => void }): ReactNode {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      onDone();
    } catch (e) {
      toast.error("Sign-in did not work", { description: passkeyError(e), duration: 10_000 });
    } finally {
      setBusy(false);
    }
  };

  const register = () =>
    run(async () => {
      const { challengeId, options } = await api<{ challengeId: string; options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>("/api/auth/setup/options", { json: { code } });
      const response = await startRegistration({ optionsJSON: options });
      await api("/api/auth/setup/verify", { json: { code, challengeId, response, name: name || "First passkey" } });
    });

  const login = () =>
    run(async () => {
      const { challengeId, options } = await api<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/api/auth/login/options", { json: {} });
      const response = await startAuthentication({ optionsJSON: options });
      await api("/api/auth/login/verify", { json: { challengeId, response } });
    });

  return (
    <div className="mx-auto mt-16 max-w-md px-4">
      <h1 className="mb-1 flex items-center gap-3 text-2xl font-semibold text-zinc-100">
        <TidepostMark size={40} />
        tidepost
      </h1>
      <p className="mb-6 text-sm text-zinc-400">Your own Instagram scheduler.</p>
      {setup === "missing_code" || setup === "weak_code" ? (
        <Notice tone="warn">
          {setup === "missing_code" ? "This deploy has no SETUP_CODE secret yet." : "SETUP_CODE is shorter than 12 characters."} Set it in Cloudflare: Workers &amp; Pages → tidepost → Settings → Variables and Secrets. Then reload this page.
        </Notice>
      ) : setup === "open" ? (
        <Card>
          <h2 className="mb-2 font-medium text-zinc-100">Set up your passkey</h2>
          <p className="mb-4 text-sm text-zinc-400">Type the SETUP_CODE you chose when you deployed. Your device then creates a passkey for this site. After that, you sign in with the passkey only.</p>
          <label className="mb-1 block text-xs text-zinc-400" htmlFor="code">Setup code</label>
          <input id="code" type="password" autoComplete="off" className={input} value={code} onChange={(e) => setCode(e.target.value)} />
          <label className="mb-1 mt-3 block text-xs text-zinc-400" htmlFor="pkname">Name for this passkey (optional)</label>
          <input id="pkname" className={input} placeholder="MacBook" value={name} onChange={(e) => setName(e.target.value)} />
          <button className={`${btnPrimary} mt-4 w-full`} disabled={busy || code.length < 12} onClick={register}>
            {busy ? "Waiting for your device…" : "Create passkey"}
          </button>
          <button className="mt-3 w-full text-center text-xs text-zinc-500 hover:text-zinc-300" onClick={login} disabled={busy}>
            I already have a passkey for this site
          </button>
        </Card>
      ) : (
        <Card>
          <button className={`${btnPrimary} w-full`} disabled={busy} onClick={login}>
            {busy ? "Waiting for your device…" : "Sign in with passkey"}
          </button>
          <p className="mt-3 text-xs text-zinc-500">Lost your passkeys? Change SETUP_CODE in Cloudflare; this page then lets you register a new one.</p>
        </Card>
      )}
    </div>
  );
}

/** Browsers answer most passkey problems with the same NotAllowedError; say what it usually means. */
function passkeyError(e: unknown): string {
  if (e instanceof Error && (e.name === "NotAllowedError" || /timed out or was not allowed/.test(e.message))) {
    return "The passkey prompt was closed, timed out, or this browser can't make passkeys. Try again, or open this page in Chrome, Safari, Edge or Firefox.";
  }
  if (e instanceof Error && e.name === "InvalidStateError") return "This device already has a passkey for this site. Use “I already have a passkey”.";
  return e instanceof Error ? e.message : String(e);
}
