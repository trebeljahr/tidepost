"use client";

import { useEffect } from "react";

/**
 * Registers the service worker (scripts/sw-template.js), which keeps the app shell and seen
 * photos for offline use. Production builds only: in `next dev` it would cache stale code.
 */
export function OfflineShell(): null {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
  }, []);
  return null;
}
