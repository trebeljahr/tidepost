"use client";

import { type ReactNode, useCallback, useEffect, useState } from "react";
import { type AppState, type Grid, type Post, ApiError, api, href, routePath } from "../lib/api";
import { cn } from "../lib/cn";
import { type SetupState, SignIn } from "./auth";
import { Connect } from "./connect";
import { Editor } from "./editor";
import { Guide } from "./guide";
import { Settings } from "./settings";
import { Notice, btnPrimary } from "./ui";
import { Calendar, GridView, Queue } from "./views";

type Route = { view: "queue" | "calendar" | "grid" | "guide" } | { view: "settings"; pairCode?: string } | { view: "post"; id: string } | { view: "connect"; code: string };

function parse(hash: string): Route {
  const [, a, b] = routePath(hash).split("/");
  if (a === "post" && b) return { view: "post", id: b };
  // A paired helper prints #/pair/<code>: open Settings → AI with the code filled in.
  if (a === "connect" && b) return { view: "connect", code: decodeURIComponent(b) };
  if (a === "pair" && b) return { view: "settings", pairCode: decodeURIComponent(b) };
  if (a === "calendar" || a === "grid" || a === "settings" || a === "guide") return { view: a };
  return { view: "queue" };
}

const TABS = [
  ["queue", "Queue"],
  ["calendar", "Calendar"],
  ["grid", "Grid"],
  ["settings", "Settings"],
] as const;

export interface TidepostAppProps {
  /** Host extension under the caption editor (HQ adds its review panel). */
  captionSlot?: Parameters<typeof Editor>[0]["captionSlot"];
  /** Skip the passkey screen when the host already authenticates requests (HQ's proxy). */
  hostAuthenticated?: boolean;
}

export function TidepostApp({ captionSlot, hostAuthenticated = false }: TidepostAppProps): ReactNode {
  const [auth, setAuth] = useState<{ signedIn: boolean; setup: SetupState } | null>(hostAuthenticated ? { signedIn: true, setup: "closed" } : null);
  const [route, setRoute] = useState<Route>({ view: "queue" });
  const [state, setState] = useState<AppState | null>(null);
  const [posts, setPosts] = useState<Post[]>([]);
  const [grid, setGrid] = useState<Grid | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const on = () => setRoute(parse(location.hash));
    on();
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  const checkAuth = useCallback(() => {
    if (hostAuthenticated) return;
    api<{ signedIn: boolean; setup: SetupState }>("/api/auth/state").then(setAuth, (e) => setError(String(e.message ?? e)));
  }, [hostAuthenticated]);
  useEffect(checkAuth, [checkAuth]);

  // Background loads keep their own error, cleared by the next load that works, so a
  // dropped connection does not leave a stale message on screen.
  const [loadError, setLoadError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    const fail = (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) checkAuth();
      else if (e instanceof ApiError) setLoadError(e.message);
      else setLoadError("Can't reach tidepost right now. It tries again by itself.");
    };
    const ok = () => setLoadError(null);
    api<AppState>("/api/state").then((st) => (setState(st), ok()), fail);
    api<{ posts: Post[] }>("/api/posts").then((r) => (setPosts(r.posts), ok()), fail);
    api<Grid>("/api/grid").then(setGrid, () => undefined);
  }, [checkAuth]);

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

  const go = (hash: string) => {
    location.hash = href(hash);
  };
  const open = (id: string) => go(`/post/${id}`);
  const newPost = async () => {
    try {
      const p = await api<Post>("/api/posts", { json: {} });
      open(p.id);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const ig = state?.instagram;
  const attention = posts.filter((p) => p.status === "failed" || p.status === "needs_approval").length;
  const username = ig?.username ?? grid?.username ?? "";

  return (
    <div className="mx-auto max-w-6xl px-4 py-4">
      <header className="mb-4 flex flex-wrap items-center gap-2">
        <a href={href("/")} className="mr-3 text-lg font-semibold text-zinc-100">
          tidepost
        </a>
        <nav className="flex gap-1">
          {TABS.map(([v, label]) => (
            <a key={v} href={href(`/${v}`)} className={cn("rounded-md px-3 py-1.5 text-sm", route.view === v ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-100")}>
              {label}
              {v === "queue" && attention > 0 && <span className="ml-1.5 rounded-full bg-rose-500 px-1.5 text-xs text-white">{attention}</span>}
            </a>
          ))}
        </nav>
        <span className="flex-1" />
        <button className={btnPrimary} onClick={newPost}>
          New post
        </button>
      </header>

      <div className="mb-4 space-y-2">
        {state && !ig && state.kind === "token" && <Notice tone="warn">Instagram is not connected yet. Connect it on your tidepost itself, signed in with a passkey.</Notice>}
        {state && !ig && state.kind !== "token" && route.view !== "guide" && (
          <Notice tone="warn">
            Instagram is not connected yet. Follow the <a className="underline" href={href("/guide")}>setup guide</a>, then paste your token in <a className="underline" href={href("/settings")}>Settings</a>.
          </Notice>
        )}
        {ig && ig.daysLeft < 14 && <Notice tone="warn">Your Instagram token expires in {ig.daysLeft} days and could not be renewed. Paste a new one in Settings{state?.kind === "token" ? " on your tidepost itself" : ""}.</Notice>}
        {state && state.cronSeenAt > 0 && state.now - state.cronSeenAt > 600 && <Notice tone="warn">The publisher has not run for over 10 minutes. Check the Cron Trigger of this Worker in Cloudflare.</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
        {loadError && !error && <Notice tone="warn">{loadError}</Notice>}
      </div>

      {route.view === "queue" && <Queue posts={posts} onOpen={open} />}
      {route.view === "calendar" && <Calendar posts={posts} onOpen={open} />}
      {route.view === "grid" && <GridView posts={posts} grid={grid} onOpen={open} onSynced={refresh} />}
      {route.view === "settings" && <Settings state={state} onChanged={refresh} pairCode={route.pairCode} />}
      {route.view === "guide" && <Guide />}
      {route.view === "connect" && <Connect code={route.code} />}
      {route.view === "post" && (
        <Editor key={route.id} id={route.id} username={username} avatar={!!grid?.avatar} grid={grid} posts={posts} onChanged={refresh} onClose={() => go("/")} onOpen={open} captionSlot={captionSlot} />
      )}
    </div>
  );
}
