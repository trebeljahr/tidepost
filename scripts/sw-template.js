// tidepost's service worker: keeps the app shell and the photos you have seen, so the app
// opens and shows your last-seen posts without a connection. scripts/write-sw.mjs fills in
// BUILD and PRECACHE and writes it to packages/client/out/sw.js.
//
// It never caches API data (the app keeps that in IndexedDB) and never touches writes.
// It makes no requests of its own beyond the files of this app.

const BUILD = "__BUILD__";
const PRECACHE = __PRECACHE__;
const SHELL = `tidepost-shell-${BUILD}`;
const PHOTOS = "tidepost-photos";
const MAX_PHOTOS = 1500;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      // One by one: a single missing file must not stop the rest from being kept.
      await Promise.all(PRECACHE.map((path) => cache.add(new Request(path, { cache: "reload" })).catch(() => undefined)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key.startsWith("tidepost-shell-") && key !== SHELL) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

const PHOTO = /^\/api\/(items\/[\w-]+\/image|grid\/[\w-]+\/image|grid\/avatar)$/;

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) {
    if (PHOTO.test(url.pathname)) event.respondWith(photo(req, url));
    return; // all other API calls go to the network untouched
  }
  if (url.pathname.startsWith("/media/") || url.pathname === "/version.json" || url.pathname === "/sw.js") return;
  if (req.mode === "navigate") return event.respondWith(page(req, url));
  if (url.pathname.startsWith("/_next/static/")) return event.respondWith(cacheFirst(req, SHELL));
  event.respondWith(networkFirst(req, SHELL));
});

/** Pages: the network when it answers, else the kept copy (every route is the one-page app). */
async function page(req, url) {
  try {
    const res = await fetch(req);
    if (res.ok) (await caches.open(SHELL)).put(url.pathname, res.clone());
    return res;
  } catch {
    const cache = await caches.open(SHELL);
    return (await cache.match(url.pathname)) ?? (await cache.match("/")) ?? Response.error();
  }
}

async function cacheFirst(req, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

async function networkFirst(req, name) {
  const cache = await caches.open(name);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch {
    return (await cache.match(req)) ?? Response.error();
  }
}

/**
 * Photos. A post photo's URL carries its size and hash (?v=), so a kept copy is always right:
 * cache first. The avatar and photos without ?v= change in place: network first.
 */
async function photo(req, url) {
  const versioned = url.searchParams.has("v") || (url.pathname.startsWith("/api/grid/") && url.pathname !== "/api/grid/avatar");
  const cache = await caches.open(PHOTOS);
  if (versioned) {
    const hit = await cache.match(req);
    if (hit) return hit;
  }
  try {
    const res = await fetch(req);
    if (res.ok) {
      await cache.put(req, res.clone());
      void trim(cache);
    }
    return res;
  } catch {
    return (await cache.match(req, { ignoreSearch: !versioned })) ?? Response.error();
  }
}

let trimming = false;
async function trim(cache) {
  if (trimming) return;
  trimming = true;
  try {
    const keys = await cache.keys();
    // Oldest first: Cache Storage keeps insertion order.
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_PHOTOS))) await cache.delete(key);
  } finally {
    trimming = false;
  }
}
