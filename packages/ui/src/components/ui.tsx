"use client";

import type { ReactNode } from "react";
import type { Status } from "../lib/api";
import { cn } from "../lib/cn";

export const btn =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 min-h-11 px-4 py-2 sm:min-h-0 sm:px-3 sm:py-1.5 text-sm text-zinc-200 hover:border-zinc-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40";
export const btnPrimary =
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-emerald-500 min-h-11 px-4 py-2 sm:min-h-0 sm:px-3 sm:py-1.5 text-sm font-medium text-black hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40";
export const btnDanger =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-rose-800 min-h-11 px-4 py-2 sm:min-h-0 sm:px-3 sm:py-1.5 text-sm text-rose-300 hover:border-rose-500 disabled:opacity-40";
/** Square icon button: 44 px on phones (a safe thumb target), 32 px with a mouse. */
export const iconBtn =
  "inline-flex h-11 w-11 items-center justify-center rounded-md border border-zinc-800 text-zinc-400 hover:border-zinc-600 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-30 sm:h-8 sm:w-8";
export const input =
  "w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-base sm:text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-400 focus:outline-none [color-scheme:dark]";

export const STATUS: Record<Status, { label: string; cls: string }> = {
  draft: { label: "Draft", cls: "bg-zinc-800 text-zinc-300" },
  approved: { label: "Scheduled", cls: "bg-emerald-950 text-emerald-300" },
  publishing: { label: "Publishing", cls: "bg-sky-950 text-sky-300" },
  published: { label: "Published", cls: "bg-zinc-800 text-zinc-400" },
  failed: { label: "Failed", cls: "bg-rose-950 text-rose-300" },
  needs_approval: { label: "Needs approval", cls: "bg-amber-950 text-amber-300" },
};

export function Chip({ status }: { status: Status }): ReactNode {
  const s = STATUS[status];
  return <span className={cn("rounded-full px-2 py-0.5 text-xs", s.cls)}>{s.label}</span>;
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "error"; children: ReactNode }): ReactNode {
  const cls = tone === "error" ? "border-rose-900 bg-rose-950/40 text-rose-200" : tone === "warn" ? "border-amber-900 bg-amber-950/30 text-amber-200" : "border-zinc-800 bg-zinc-900/60 text-zinc-300";
  return <div className={cn("rounded-md border px-3 py-2 text-sm", cls)}>{children}</div>;
}

export function Card({ children, className }: { children: ReactNode; className?: string }): ReactNode {
  return <section className={cn("rounded-xl border border-zinc-800 bg-zinc-950 p-4", className)}>{children}</section>;
}

/** Small labelled tool button (People, Crop): 44 px tall on phones, 28 px with a mouse. */
export const toolBtn =
  "inline-flex h-11 items-center gap-1.5 rounded-md border border-zinc-800 px-2.5 text-xs text-zinc-300 hover:border-zinc-600 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-30 sm:h-7 sm:px-2";
export const toolBtnOn = "border-emerald-700 bg-emerald-950/40 text-emerald-300 hover:border-emerald-500 hover:text-emerald-200";

type IconName = "people" | "crop" | "up" | "down" | "close";
const ICONS: Record<IconName, ReactNode> = {
  people: (
    <>
      <circle cx="8" cy="5.5" r="2.5" />
      <path d="M3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" />
    </>
  ),
  crop: <path d="M4.5 1.5v10h10M1.5 4.5h10v10" />,
  up: <path d="M8 13V3M4 7l4-4 4 4" />,
  down: <path d="M8 3v10M4 9l4 4 4-4" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
};

/** A 16 px line icon in the current text colour. Decorative: label the button around it. */
export function Icon({ name, className }: { name: IconName; className?: string }): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={cn("flex-none", className)} aria-hidden="true" focusable="false">
      {ICONS[name]}
    </svg>
  );
}
