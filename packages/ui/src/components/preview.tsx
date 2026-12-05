"use client";

import { type ReactNode, useEffect, useState } from "react";
import { type Grid, type GridItem, type Post, avatarUrl, gridUrl, photoUrl, tileUrl } from "../lib/api";
import { fmt } from "../lib/time";
import { cn } from "../lib/cn";
import { Carousel } from "./carousel";
import { CaptionText, PostViewer, viewedOf } from "./viewer";

const FOLD = 125;

/** The post as it will look in the Instagram feed: carousel, dots, caption fold. */
export function FeedPreview({ post, username, avatar }: { post: Post; username: string; avatar: boolean }): ReactNode {
  const [index, setIndex] = useState(0);
  const [more, setMore] = useState(false);
  const items = post.items.filter((i) => i.hasPhoto);
  useEffect(() => setIndex((i) => Math.min(i, Math.max(0, items.length - 1))), [items.length]);
  const first = items[0];
  const ratio = first ? first.width / first.height : 0.8;
  const caption = post.caption;
  const folded = [...caption].length > FOLD && !more;
  const shown = folded ? [...caption].slice(0, FOLD).join("").trimEnd() : caption;
  const mismatched = first && items.some((it) => Math.abs(it.width / it.height - ratio) > 0.02);
  return (
    <div className="mx-auto w-full max-w-[420px] overflow-hidden rounded-xl border border-zinc-800 bg-black">
      <div className="flex items-center gap-2 px-3 py-2.5 text-sm font-semibold text-zinc-100">
        <span className="h-7 w-7 rounded-full bg-gradient-to-tr from-amber-400 via-rose-500 to-fuchsia-600 p-[2px]">
          {avatar ? <img src={avatarUrl()} alt="" className="block h-full w-full rounded-full object-cover" /> : <span className="block h-full w-full rounded-full bg-zinc-800" />}
        </span>
        {username || "you"}
      </div>
      {items.length ? (
        <Carousel
          count={items.length}
          index={Math.min(index, items.length - 1)}
          onIndex={setIndex}
          ratio={ratio}
          label="Post photos"
          slide={(i) => <img src={photoUrl(items[i]!)} alt={items[i]!.altText} draggable={false} className="absolute inset-0 h-full w-full object-cover" />}
        />
      ) : (
        <div className="flex items-center justify-center bg-zinc-900 text-sm text-zinc-600" style={{ aspectRatio: String(ratio) }}>
          No photos yet
        </div>
      )}
      <div className="px-3 pb-3 pt-2 text-sm leading-snug text-zinc-100">
        {caption ? (
          <p className="whitespace-pre-wrap break-words">
            <span className="font-semibold">{username || "you"}</span>{" "}
            <CaptionText text={shown} />
            {folded && (
              <button onClick={() => setMore(true)} className="text-zinc-400">
                … more
              </button>
            )}
          </p>
        ) : (
          <p className="text-zinc-500">No caption yet.</p>
        )}
        {mismatched && <p className="mt-2 text-xs text-amber-300">Instagram crops every photo in a carousel to the first photo&apos;s shape.</p>}
      </div>
    </div>
  );
}

/** A real post's tile: the photo tidepost published it from when it still has it, else the mirrored cover. */
function coverOf(g: GridItem, posts: Post[]): string {
  const first = g.postId ? posts.find((p) => p.id === g.postId)?.items.find((i) => i.hasPhoto) : undefined;
  return first ? photoUrl(first) : gridUrl(g.id);
}

/** The profile grid: planned posts on top in posting order, then the account's real posts (3:4 tiles). */
export function ProfileGrid({
  posts,
  grid,
  highlight,
  compact = false,
  showDrafts = true,
  onOpen,
}: {
  posts: Post[];
  grid: Grid | null;
  highlight?: string;
  compact?: boolean;
  showDrafts?: boolean;
  onOpen?: (id: string) => void;
}): ReactNode {
  const planned = posts
    .filter((p) => p.items.some((i) => i.hasPhoto))
    .filter((p) => p.status === "approved" || p.status === "publishing" || (showDrafts && p.status === "draft") || p.id === highlight)
    .sort((a, b) => (b.scheduledAt ?? Number.MAX_SAFE_INTEGER) - (a.scheduledAt ?? Number.MAX_SAFE_INTEGER));
  const [viewing, setViewing] = useState<string | null>(null);
  const viewed = viewing ? grid?.items.find((g) => g.id === viewing) : undefined;
  type Tile = { key: string; src: string; planned: boolean; post?: Post; multi: boolean };
  let tiles: Tile[] = [
    ...planned.map((p) => ({ key: p.id, src: p.items[0] ? photoUrl(p.items[0]) : "", planned: true, post: p, multi: p.items.length > 1 })),
    ...(grid?.items ?? []).map((g) => ({ key: g.id, src: coverOf(g, posts), planned: false, multi: g.mediaType === "CAROUSEL_ALBUM" })),
  ];
  if (compact) tiles = tiles.slice(0, 9);
  return (
    <div className={cn("grid grid-cols-3", compact ? "gap-0.5" : "gap-1")}>
      {tiles.map((t) => {
        const body = (
          <>
            <img src={tileUrl(t.src)} alt="" loading="lazy" className={cn("absolute inset-0 h-full w-full object-cover", t.post?.status === "draft" && "opacity-60")} />
            {t.multi && <span className="absolute right-1 top-1 text-xs text-white drop-shadow">▣</span>}
            {t.planned && t.post && (
              <>
                <span className={cn("absolute left-1 top-1 h-2 w-2 rounded-full", t.post.status === "draft" ? "bg-zinc-300" : "bg-emerald-400")} />
                {!compact && (
                  <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-1.5 pb-1 pt-4 text-left text-[11px] text-white">
                    {t.post.status === "draft" ? "draft · " : ""}
                    {fmt(t.post.scheduledAt)}
                  </span>
                )}
              </>
            )}
          </>
        );
        const cls = cn("relative block overflow-hidden bg-zinc-900", t.key === highlight && "ring-2 ring-inset ring-emerald-400");
        // Real posts open in the viewer here, not on Instagram; the viewer links there.
        return (
          <button
            key={t.key}
            type="button"
            className={cls}
            style={{ aspectRatio: "3 / 4" }}
            onClick={() => (t.planned ? onOpen?.(t.key) : setViewing(t.key))}
            title={t.planned ? "Open post" : "View post"}
          >
            {body}
          </button>
        );
      })}
      {!tiles.length && <p className="col-span-3 py-8 text-center text-sm text-zinc-500">Nothing here yet.</p>}
      {viewed && <PostViewer key={viewed.id} post={viewedOf(viewed, posts)} username={grid?.username ?? ""} avatar={!!grid?.avatar} onClose={() => setViewing(null)} />}
    </div>
  );
}
