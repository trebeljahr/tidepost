"use client";

import { type ReactNode, useState } from "react";
import { href } from "../lib/api";
import { cn } from "../lib/cn";
import type { Entry } from "../lib/offline/queue";
import { type SyncSnapshot, discard, kick, retry } from "../lib/offline/store";
import { btn, btnDanger } from "./ui";

function describe(e: Entry): string {
  const op = e.op;
  if (op.kind === "create") return "New draft";
  if (op.kind === "photo") return `Photo${op.alt ? ` “${op.alt.slice(0, 40)}”` : ""}`;
  const b = op.body;
  const parts = [
    b.caption !== undefined && `caption “${b.caption.slice(0, 60)}${b.caption.length > 60 ? "…" : ""}”`,
    b.scheduledAt !== undefined && "time",
    b.aspect && `shape ${b.aspect}`,
    b.order && "photo order",
    b.alt && "alt text",
    b.clearSuggestion && "dismissed suggestion",
  ].filter(Boolean);
  return `Edit: ${parts.join(", ") || "no change"}`;
}

/** What waits to sync and what failed, plainly. Hidden when the queue is empty. */
export function SyncStatus({ sync }: { sync: SyncSnapshot }): ReactNode {
  const [open, setOpen] = useState(false);
  const { entries, online, syncing, ids } = sync;
  if (!entries.length && online) return null;
  const waiting = entries.filter((e) => e.state === "waiting").length;
  const stuck = entries.filter((e) => e.state !== "waiting");
  const showList = open || stuck.length > 0;
  const tone = stuck.length ? "border-rose-900 bg-rose-950/40 text-rose-200" : !online ? "border-amber-900 bg-amber-950/30 text-amber-200" : "border-zinc-800 bg-zinc-900/60 text-zinc-300";

  const summary = [
    !online && "Offline.",
    waiting > 0 && `${waiting} change${waiting === 1 ? "" : "s"} waiting to sync${online ? (syncing ? ", sending now…" : ".") : " when you're back online."}`,
    stuck.length > 0 && `${stuck.length} need${stuck.length === 1 ? "s" : ""} you: see below.`,
    !entries.length && "You can still write drafts, add photos and edit captions. They sync when you're back online. Approving and publishing need a connection.",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={cn("rounded-md border px-3 py-2 text-sm", tone)} role="status">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1">{summary}</span>
        {entries.length > 0 && !stuck.length && (
          <button className="text-xs underline" onClick={() => setOpen(!open)}>
            {open ? "Hide" : "Show"} what's waiting
          </button>
        )}
        {online && waiting > 0 && !syncing && (
          <button className="text-xs underline" onClick={() => void kick()}>
            Sync now
          </button>
        )}
      </div>
      {showList && entries.length > 0 && (
        <ul className="mt-2 space-y-2">
          {entries.map((e) => {
            const post = ids[e.postId] ?? e.postId;
            return (
              <li key={e.id} className="rounded border border-zinc-800 bg-zinc-950/60 p-2 text-zinc-300">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn("rounded-full px-2 py-0.5 text-xs", e.state === "waiting" ? "bg-zinc-800 text-zinc-300" : e.state === "conflict" ? "bg-amber-950 text-amber-300" : "bg-rose-950 text-rose-300")}>
                    {e.state === "waiting" ? "Waiting" : e.state === "conflict" ? "Changed elsewhere" : "Failed"}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{describe(e)}</span>
                  <a className="text-xs text-sky-300 underline" href={href(`/post/${post}`)}>
                    Open post
                  </a>
                </div>
                {e.state === "conflict" && (
                  <p className="mt-1 text-xs text-amber-200">
                    This post changed on the server after you made this edit offline (now version {e.serverVersion}, your edit was made on version {e.baseVersion}). Open the post to compare. Nothing was overwritten.
                  </p>
                )}
                {e.state === "failed" && <p className="mt-1 text-xs text-rose-200">{e.error}</p>}
                {e.state !== "waiting" && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {e.state === "conflict" ? (
                      <button className={cn(btn, "py-1 text-xs")} onClick={() => void retry(e.id, { force: true })}>
                        Apply my edit anyway
                      </button>
                    ) : (
                      <button className={cn(btn, "py-1 text-xs")} onClick={() => void retry(e.id)}>
                        Try again
                      </button>
                    )}
                    <button className={cn(btnDanger, "py-1 text-xs")} onClick={() => void discard(e.id)}>
                      {e.op.kind === "create" ? "Discard this draft" : e.state === "conflict" ? "Keep the server version" : "Discard"}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
