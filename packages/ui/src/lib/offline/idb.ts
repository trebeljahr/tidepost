/**
 * IndexedDB for the offline queue and the last-seen API responses. One database per origin
 * and API base, so a host that proxies tidepost keeps its own.
 */

import type { Entry, QueueStore } from "./queue";

const VERSION = 1;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name, VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("entries")) db.createObjectStore("entries", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
      if (!db.objectStoreNames.contains("cache")) db.createObjectStore("cache");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function idbStore(db: IDBDatabase): QueueStore {
  const store = (name: string, mode: IDBTransactionMode) => db.transaction(name, mode).objectStore(name);
  const write = async (name: string, fn: (s: IDBObjectStore) => void) => {
    const tx = db.transaction(name, "readwrite");
    fn(tx.objectStore(name));
    await done(tx);
  };
  return {
    list: () => req(store("entries", "readonly").getAll() as IDBRequest<Entry[]>),
    put: (e) => write("entries", (s) => s.put(e)),
    remove: (id) => write("entries", (s) => s.delete(id)),
    getIds: async () => ((await req(store("meta", "readonly").get("ids"))) as Record<string, string> | undefined) ?? {},
    setIds: (ids) => write("meta", (s) => s.put(ids, "ids")),
  };
}

/** Last-seen API responses by path, so the app opens with them offline. */
export interface ReadCache {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  clear(): Promise<void>;
}

export function idbCache(db: IDBDatabase): ReadCache {
  return {
    get: async <T>(key: string) => (await req(db.transaction("cache", "readonly").objectStore("cache").get(key))) as T | undefined,
    set: async (key, value) => {
      const tx = db.transaction("cache", "readwrite");
      tx.objectStore("cache").put(value, key);
      await done(tx);
    },
    clear: async () => {
      const tx = db.transaction("cache", "readwrite");
      tx.objectStore("cache").clear();
      await done(tx);
    },
  };
}

export function memoryCache(): ReadCache {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => m.get(key) as T | undefined,
    set: async (key, value) => void m.set(key, value),
    clear: async () => m.clear(),
  };
}
