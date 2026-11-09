"use client";

import { toast } from "sonner";
import { ApiError, NetworkError } from "./api";

/** A short title for what went wrong, by HTTP status; the Worker's own message goes underneath. */
const TITLES: Record<number, string> = {
  400: "That request was not accepted",
  401: "You are signed out",
  403: "Not allowed",
  404: "Not found",
  409: "This changed in the meantime",
  413: "File too large",
  415: "File type not supported",
  429: "Too many unpublished posts",
  502: "tidepost is not reachable",
  504: "tidepost took too long",
  507: "Photo storage is full",
};

export interface ErrorText {
  title: string;
  description?: string;
}

/** Plain words for any error the UI can hit. */
export function describeError(e: unknown, action?: string): ErrorText {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof NetworkError || (e instanceof TypeError && /fetch|network|load failed/i.test(message))) {
    return { title: "No connection", description: action ? `${action} did not reach tidepost. Check your connection and try again.` : "tidepost could not be reached. Check your connection and try again." };
  }
  if (e instanceof ApiError) {
    const title = TITLES[e.status] ?? (e.status >= 500 ? "Something went wrong on the server" : "Something went wrong");
    return { title: action ? `${action}: ${title.charAt(0).toLowerCase()}${title.slice(1)}` : title, description: message !== `HTTP ${e.status}` ? message : undefined };
  }
  return { title: action ? `${action} failed` : "Something went wrong", description: message || undefined };
}

/**
 * Show an error as a toast. The same message is shown once, not stacked, and errors stay until
 * closed when they explain what to do (long text), so they are not missed.
 */
export function showError(e: unknown, action?: string): ErrorText {
  const text = describeError(e, action);
  const id = `${text.title}|${text.description ?? ""}`;
  toast.error(text.title, { id, description: text.description, duration: (text.description?.length ?? 0) > 80 ? 12_000 : 6_000 });
  return text;
}

/** A warning about the person's own action that still went through (for example extra photos left out). */
export function showWarning(title: string, description?: string): void {
  toast.warning(title, { id: `${title}|${description ?? ""}`, description, duration: 8_000 });
}
