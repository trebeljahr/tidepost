"use client";

import { type ReactNode, useEffect, useState } from "react";
import { api, href } from "../lib/api";
import { Card, Notice, btn, btnPrimary } from "./ui";
import { showError } from "../lib/toast";

interface Request {
  name: string;
  userCode: string;
  status: "pending" | "allowed" | "denied";
  scopes: string[];
  scopeText: string[];
}

/** The page an app sends you to: check the code, then Allow or Deny. */
export function Connect({ code }: { code: string }): ReactNode {
  const [req, setReq] = useState<Request | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"allowed" | "denied" | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Request>(`/api/pair/${encodeURIComponent(code)}`).then(setReq, (e) => setError(e instanceof Error ? e.message : String(e)));
  }, [code]);

  const answer = async (what: "allow" | "deny") => {
    setBusy(true);
    try {
      await api(`/api/pair/${what}`, { json: { userCode: code } });
      setDone(what === "allow" ? "allowed" : "denied");
    } catch (e) {
      showError(e, what === "allow" ? "Allowing the app" : "Denying the app");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto mt-8 max-w-md">
      <Card>
        {error && <Notice tone="error">{error}</Notice>}
        {!req && !error && <p className="text-sm text-zinc-400">Loading…</p>}
        {req && done && (
          <div className="space-y-2 text-sm text-zinc-300">
            <p className="text-base font-medium text-zinc-100">{done === "allowed" ? `${req.name} is connected.` : `${req.name} was not connected.`}</p>
            <p>{done === "allowed" ? "You can close this page and go back to it." : "Nothing changed."}</p>
            <a className="text-sky-300 hover:underline" href={href("/settings")}>
              See connected apps
            </a>
          </div>
        )}
        {req && !done && req.status === "pending" && (
          <div className="space-y-4 text-sm text-zinc-300">
            <h1 className="text-lg font-semibold text-zinc-100">Connect “{req.name}”?</h1>
            <div>
              <p className="mb-1 text-zinc-400">It will be able to:</p>
              <ul className="list-disc space-y-0.5 pl-5">
                {req.scopeText.map((t, i) => (
                  <li key={t} className={req.scopes[i] === "approve" ? "text-amber-200" : undefined}>
                    {t}
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 text-center">
              <p className="text-xs text-zinc-500">The app should show this code</p>
              <p className="mt-1 font-mono text-2xl tracking-widest text-zinc-100">{req.userCode}</p>
            </div>
            <p className="text-xs text-zinc-500">Only allow it if you started this yourself just now and the codes match. You can revoke it any time in Settings.</p>
            <div className="flex gap-2">
              <button className={`${btnPrimary} flex-1`} disabled={busy} onClick={() => answer("allow")}>
                Allow
              </button>
              <button className={`${btn} flex-1`} disabled={busy} onClick={() => answer("deny")}>
                Deny
              </button>
            </div>
          </div>
        )}
        {req && !done && req.status !== "pending" && <p className="text-sm text-zinc-400">This request was already {req.status}.</p>}
      </Card>
    </div>
  );
}
