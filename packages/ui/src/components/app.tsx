"use client";

import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type AppState, type Grid, type Post, ApiError, NetworkError, api, currentPath, go as goTo, href, onRouteChange } from "../lib/api";
import { overlay } from "../lib/offline/queue";
import { cachedGet, isOnline, onSynced, queueNewPost, serverIdOf, startOffline, useSync } from "../lib/offline/store";
import { cn } from "../lib/cn";
import { type SetupState, SignIn } from "./auth";
import { Connect } from "./connect";
import { Editor } from "./editor";
import { Guide } from "./guide";
import { TidepostMark } from "./mark";
import { Settings } from "./settings";
import { SyncStatus } from "./sync";
import { Notice, btnPrimary } from "./ui";
import { Calendar, GridView, Queue } from "./views";
import { showError } from "../lib/toast";
import { Toaster } from "sonner";

type Route = { view: "queue" | "calendar" | "grid" | "guide" } | { view: "settings"; pairCode?: string } | { view: "post"; id: string } | { view: "connect"; code: string };

function parse(path: string): Route {
  const [, a, b] = path.split("/");
  if (a === "post" && b) return { view: "post", id: b };
  // A paired helper prints #/pair/<code>: open Settings → AI with the code filled in.
  if (a === "connect" && b) return { view: "connect", code: decodeURIComponent(b) };
  if (a === "pair" && b) return { view: "settings", pairCode: decodeURIComponent(b) };
  if (a === "calendar" || a === "grid" || a === "settings" || a === "guide") return { view: a };
  return { view: "queue" };
}

// Below lg the sidebar lists and the grid are separate pages; from lg on the sidebar
// (new post, queue or calendar) sits left of the grid or the open post.
const TABS = [
  ["queue", "Queue", "lg:hidden"],
  ["calendar", "Calendar", "lg:hidden"],
  ["grid", "Grid", "lg:hidden"],
  ["settings", "Settings", ""],
] as const;

export interface TidepostAppProps {
  /** Host extension under the caption editor (HQ adds its review panel). */
  captionSlot?: Parameters<typeof Editor>[0]["captionSlot"];
  /** Skip the passkey screen when the host already authenticates requests (HQ's proxy). */
  hostAuthenticated?: boolean;
  /** Error toasts (sonner). Pass false when the host already renders its own `<Toaster />` from sonner. */
  toaster?: boolean;
}

export function TidepostApp({ toaster = true, ...props }: TidepostAppProps): ReactNode {
  return (
    <>
      {toaster && <Toaster theme="dark" position="bottom-center" richColors closeButton visibleToasts={4} />}
      <AppBody {...props} />
    </>
  );
}

function AppBody({ captionSlot, hostAuthenticated = false }: Omit<TidepostAppProps, "toaster">): ReactNode {
  const [auth, setAuth] = useState<{ signedIn: boolean; setup: SetupState } | null>(hostAuthenticated ? { signedIn: true, setup: "closed" } : null);
  const [route, setRoute] = useState<Route>({ view: "queue" });
  const [list, setList] = useState<"queue" | "calendar">("queue");
  const [state, setState] = useState<AppState | null>(null);
  const [posts, setPosts] = useState<Post[]>([]);
  const [grid, setGrid] = useState<Grid | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sync = useSync();
  useEffect(startOffline, []);

  useEffect(() => {
    const on = () => {
      const r = parse(currentPath());
      setRoute(r);
      if (r.view === "queue" || r.view === "calendar") setList(r.view);
    };
    on();
    return onRouteChange(on);
  }, []);

  const checkAuth = useCallback(() => {
    if (hostAuthenticated) return;
    // Kept for offline: a phone in airplane mode still opens on the last-seen posts.
    cachedGet<{ signedIn: boolean; setup: SetupState }>("/api/auth/state").then(setAuth, (e) => setError(String(e.message ?? e)));
  }, [hostAuthenticated]);
  useEffect(checkAuth, [checkAuth]);

  // Background loads keep their own error, cleared by the next load that works, so a
  // dropped connection does not leave a stale message on screen.
  const [loadError, setLoadError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    const fail = (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) checkAuth();
      else if (e instanceof ApiError) setLoadError(e.message);
      else if (e instanceof NetworkError) setLoadError("Can't reach tidepost, and there is no copy from an earlier visit yet.");
      else setLoadError("Can't reach tidepost right now. It tries again by itself.");
    };
    const ok = () => setLoadError(null);
    cachedGet<AppState>("/api/state").then((st) => (setState(st), ok()), fail);
    cachedGet<{ posts: Post[] }>("/api/posts").then((r) => (setPosts(r.posts), ok()), fail);
    cachedGet<Grid>("/api/grid").then(setGrid, () => undefined);
  }, [checkAuth]);
  useEffect(() => onSynced(refresh), [refresh]);

  // A queued draft that reached the server: move its open link to the real id.
  useEffect(() => {
    if (route.view !== "post") return;
    const real = serverIdOf(route.id);
    if (real) goTo(`/post/${real}`, { replace: true });
  }, [route, sync.ids]);

  useEffect(() => {
    if (!auth?.signedIn) return;
    refresh();
    const t = setInterval(refresh, 30_000);
    window.addEventListener("online", refresh);
    return () => {
      clearInterval(t);
      window.removeEventListener("online", refresh);
    };
  }, [auth?.signedIn, refresh]);

  if (!auth) return <p className="p-6 text-sm text-zinc-500">{error ?? "Loading…"}</p>;
  if (!auth.signedIn) return <SignIn setup={auth.setup} onDone={checkAuth} />;

  const go = (path: string) => goTo(path);
  const open = (id: string) => go(`/post/${id}`);
  const newPost = async () => {
    try {
      if (!isOnline()) return open(await queueNewPost());
      const p = await api<Post>("/api/posts", { json: {} });
      open(p.id);
      refresh();
    } catch (e) {
      if (e instanceof NetworkError) return open(await queueNewPost());
      showError(e, "New post");
    }
  };

  // The posts as they will be once the queue has synced.
  const shown = sync.entries.length ? overlay(posts, sync.entries, sync.ids) : posts;
  const ig = state?.instagram;
  const attention = shown.filter((p) => p.status === "failed" || p.status === "needs_approval").length;
  const username = ig?.username ?? grid?.username ?? "";

  const postId = route.view === "post" ? route.id : undefined;
  const listView = route.view === "queue" || route.view === "calendar";
  const side = route.view !== "connect";
  const main =
    route.view === "post" ? (
      <Editor key={route.id} id={route.id} username={username} avatar={!!grid?.avatar} grid={grid} posts={shown} onChanged={refresh} onClose={() => go("/")} onOpen={open} captionSlot={captionSlot} />
    ) : route.view === "settings" ? (
      <Settings state={state} onChanged={refresh} pairCode={route.pairCode} />
    ) : route.view === "guide" ? (
      <Guide />
    ) : route.view === "connect" ? (
      <Connect code={route.code} />
    ) : (
      <GridView posts={shown} grid={grid} onOpen={open} onSynced={refresh} />
    );

  return (
    <div className="mx-auto max-w-7xl px-4 py-4">
      <header className="mb-4 flex flex-wrap items-center gap-2">
        <a href={href("/")} className="mr-3 flex items-center gap-2 text-lg font-semibold text-zinc-100">
          <TidepostMark size={26} />
          tidepost
        </a>
        <nav className="flex gap-1">
          {TABS.map(([v, label, cls]) => (
            <a key={v} href={href(`/${v}`)} className={cn("rounded-md px-3 py-1.5 text-sm", cls, route.view === v ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-100")}>
              {label}
              {v === "queue" && attention > 0 && <span className="ml-1.5 rounded-full bg-rose-500 px-1.5 text-xs text-white">{attention}</span>}
            </a>
          ))}
        </nav>
        <span className="flex-1" />
        <button className={cn(btnPrimary, "lg:hidden")} onClick={newPost}>
          New post
        </button>
      </header>

      <div className="mb-4 space-y-2">
        <SyncStatus sync={sync} />
        {state && !ig && state.kind === "token" && <Notice tone="warn">Instagram is not connected yet. Connect it on your tidepost itself, signed in with a passkey.</Notice>}
        {state && !ig && state.kind !== "token" && route.view !== "guide" && (
          <Notice tone="warn">
            Instagram is not connected yet. Follow the <a className="underline" href={href("/guide")}>setup guide</a>, then paste your token in <a className="underline" href={href("/settings")}>Settings</a>.
          </Notice>
        )}
        {ig && ig.daysLeft < 14 && <Notice tone="warn">Your Instagram token expires in {ig.daysLeft} days and could not be renewed. Paste a new one in Settings{state?.kind === "token" ? " on your tidepost itself" : ""}.</Notice>}
        {state?.storage?.nearlyFull && (
          <Notice tone="warn">
            Photo storage is nearly full. See <a className="underline" href={href("/settings")}>Settings</a>; publish or delete drafts to make room.
          </Notice>
        )}
        {state && state.cronSeenAt > 0 && state.now - state.cronSeenAt > 600 && <Notice tone="warn">The publisher has not run for over 10 minutes. Check the Cron Trigger of this Worker in Cloudflare.</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
        {loadError && !error && (sync.online || !posts.length) && <Notice tone="warn">{loadError}</Notice>}
      </div>

      {side ? (
        <div className="grid gap-6 lg:grid-cols-[340px_minmax(0,1fr)]">
          <aside className={cn("space-y-3", !listView && "hidden lg:block")}>
            <button className={cn(btnPrimary, "hidden w-full py-2 lg:flex")} onClick={newPost}>
              New post
            </button>
            <div className="hidden gap-1 text-sm lg:flex">
              {(["queue", "calendar"] as const).map((v) => (
                <button key={v} onClick={() => setList(v)} className={cn("flex-1 rounded-md px-2 py-1", list === v ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:text-zinc-300")}>
                  {v === "queue" ? "Queue" : "Calendar"}
                  {v === "queue" && attention > 0 && <span className="ml-1.5 rounded-full bg-rose-500 px-1.5 text-xs text-white">{attention}</span>}
                </button>
              ))}
            </div>
            {list === "calendar" ? <Calendar posts={shown} active={postId} onOpen={open} /> : <Queue posts={shown} sync={sync} active={postId} onOpen={open} />}
          </aside>
          <main className={cn("min-w-0", listView && "hidden lg:block")}>{main}</main>
        </div>
      ) : (
        main
      )}
    </div>
  );
}
