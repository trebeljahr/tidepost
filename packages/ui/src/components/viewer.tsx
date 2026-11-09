"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { type GridItem, type Post, avatarUrl, gridUrl, photoUrl } from "../lib/api";
import { fmt } from "../lib/time";
import { Carousel } from "./carousel";

/** Caption text with hashtags and mentions highlighted. */
export function CaptionText({ text }: { text: string }): ReactNode {
  const parts = text.split(/(#[\p{L}\p{N}_]+|@[A-Za-z0-9._]+)/gu);
  return <>{parts.map((part, i) => (/^[#@]/.test(part) ? <span key={i} className="text-sky-300">{part}</span> : part))}</>;
}

export interface Slide {
  key: string;
  src: string;
  alt: string;
  video: boolean;
}

export interface Viewed {
  slides: Slide[];
  caption: string | null;
  /** Unix seconds. */
  when: number | null;
  permalink: string | null;
  /** Width / height when known from the post itself; otherwise read from the first photo. */
  ratio: number | null;
}

/** Instagram's "+0000" offsets are not ISO enough for every browser. */
export function igTime(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const t = Date.parse(ts.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/**
 * What the viewer shows for a real post: the photos tidepost published it from (with their alt
 * text) when it has them, else the mirrored carousel photos, else the cover alone.
 */
export function viewedOf(g: GridItem, posts: Post[]): Viewed {
  const own = g.postId ? posts.find((p) => p.id === g.postId) : undefined;
  const photos = own?.items.filter((i) => i.hasPhoto) ?? [];
  const base = { permalink: g.permalink, when: igTime(g.timestamp) ?? own?.publishedAt ?? null };
  if (own && photos.length) {
    const first = photos[0]!;
    return {
      ...base,
      slides: photos.map((i) => ({ key: i.id, src: photoUrl(i), alt: i.altText, video: false })),
      caption: g.caption ?? own.caption,
      ratio: first.width / first.height,
    };
  }
  const slides = g.children?.length
    ? g.children.map((c, n) => ({ key: c.id, src: gridUrl(g.id, n), alt: "", video: c.mediaType === "VIDEO" }))
    : [{ key: g.id, src: gridUrl(g.id), alt: "", video: g.mediaType === "VIDEO" }];
  return { ...base, slides, caption: g.caption ?? null, ratio: null };
}

/**
 * A published post inside tidepost: photos (swipe, arrows, dots), caption, date and alt text.
 * Closes with the button, Esc, a tap beside it, or the browser's back.
 */
export function PostViewer({ post, username, avatar, onClose }: { post: Viewed; username: string; avatar: boolean; onClose: () => void }): ReactNode {
  const [index, setIndex] = useState(0);
  const [loadedRatio, setLoadedRatio] = useState<number | null>(null);
  const ratio = Math.min(1.91, Math.max(0.75, post.ratio ?? loadedRatio ?? 0.8));
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const slide = post.slides[index];
  const count = post.slides.length;

  // Back closes the viewer: it adds one history entry and leaves when that entry is popped.
  useEffect(() => {
    if (!history.state?.tidepostViewer) history.pushState({ ...(history.state ?? {}), tidepostViewer: true }, "");
    const pop = () => closeRef.current();
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const close = () => (history.state?.tidepostViewer ? history.back() : onClose());

  useEffect(() => {
    panel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") return close();
      if (e.target instanceof HTMLElement && e.target.closest("[aria-roledescription=carousel]")) return; // the carousel handles its own
      if (e.key === "ArrowLeft") setIndex((i) => Math.max(0, i - 1));
      if (e.key === "ArrowRight") setIndex((i) => Math.min(count - 1, i + 1));
    };
    window.addEventListener("keydown", key);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", key);
      document.body.style.overflow = overflow;
    };
    // close reads the latest onClose through history; count is stable per post
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count]);

  return (
    <div className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/85 sm:items-center sm:p-4" onClick={close}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Published post"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="flex w-full flex-col overflow-y-auto bg-zinc-950 outline-none sm:max-h-full sm:rounded-xl sm:border sm:border-zinc-800"
        style={{ maxWidth: `min(480px, max(320px, calc((100dvh - 15rem) * ${ratio})))` }}
      >
        <div className="flex items-center gap-2 px-3 py-2.5 text-sm font-semibold text-zinc-100">
          <span className="h-7 w-7 flex-none rounded-full bg-gradient-to-tr from-amber-400 via-rose-500 to-fuchsia-600 p-[2px]">
            {avatar ? <img src={avatarUrl()} alt="" className="block h-full w-full rounded-full object-cover" /> : <span className="block h-full w-full rounded-full bg-zinc-800" />}
          </span>
          <span className="min-w-0 flex-1 truncate">{username || "you"}</span>
          <button onClick={close} className="-mr-1 h-9 w-9 rounded-full text-xl leading-none text-zinc-300 hover:bg-zinc-800 hover:text-white" aria-label="Close">
            ×
          </button>
        </div>
        <Carousel
          count={count}
          index={index}
          onIndex={setIndex}
          ratio={ratio}
          label="Post photos"
          slide={(i) => {
            const s = post.slides[i]!;
            return (
              <>
                <img
                  src={s.src}
                  alt={s.alt}
                  draggable={false}
                  onLoad={i === 0 && !post.ratio ? (e) => setLoadedRatio(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight || null) : undefined}
                  className="absolute inset-0 h-full w-full object-contain"
                />
                {s.video && <span className="absolute bottom-2 left-2 rounded bg-black/60 px-1.5 py-0.5 text-xs text-white">video · still</span>}
              </>
            );
          }}
        />
        <div className="space-y-2 px-3 pb-4 pt-2 text-sm leading-snug text-zinc-100">
          {post.caption ? (
            <p className="whitespace-pre-wrap break-words">
              <span className="font-semibold">{username || "you"}</span> <CaptionText text={post.caption} />
            </p>
          ) : (
            <p className="text-zinc-500">{post.caption === null ? "No caption mirrored yet. It appears after the next grid refresh." : "No caption."}</p>
          )}
          {slide?.alt && (
            <p className="text-xs text-zinc-400">
              <span className="text-zinc-500">Alt text{count > 1 ? ` (photo ${index + 1})` : ""}:</span> {slide.alt}
            </p>
          )}
          <div className="flex items-center justify-between gap-3 pt-1 text-xs text-zinc-500">
            <span>{post.when ? fmt(post.when, { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}</span>
            {post.permalink && (
              <a href={post.permalink} target="_blank" rel="noreferrer" className="text-zinc-400 hover:text-sky-300 hover:underline">
                Open on Instagram ↗
              </a>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
