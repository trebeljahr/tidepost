"use client";

import { type Aspect, DUPLICATE_DISTANCE, MAX_ALT, MAX_CAPTION, MAX_HASHTAGS, MAX_ITEMS, MAX_MENTIONS, MAX_ORIGINAL_BYTES, captionStats, hamming } from "@starter/shared/limits";
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { type Grid, type Item, NetworkError, type Post, api, originalUrl, photoUrl } from "../lib/api";
import { isLocalId } from "../lib/offline/queue";
import { cachedGet, discardLocalPost, dropQueuedPhoto, editPost, loadPost, mustQueue, onSynced, queuePhoto, settled, useSync } from "../lib/offline/store";
import { type Corner, type Crop, type Exported, ORIGINAL_TYPES, OUTPUT_WIDTH, PICK_TYPES, type Pending, cropBox, cropHeaders, exportJpeg, forgetExport, maxZoom, moveCrop, prepareExport, readFiles, readOriginal, resizeCrop, zoomCrop, zoomTo } from "../lib/image";
import { fmt, fromLocalInput, relative, toLocalInput } from "../lib/time";
import { cn } from "../lib/cn";
import { sameCaption } from "@starter/shared/suggest";
import { FeedPreview, ProfileGrid } from "./preview";
import { AltSuggestion, SuggestBar, SuggestingLine, SuggestionView } from "./suggest";
import { PeopleSuggestionBar, TagPhoto, TagSummary, suggestedFor, usePeople } from "./people";
import { toast } from "sonner";
import { showError, showWarning } from "../lib/toast";
import { Card, Chip, Icon, Notice, btn, btnDanger, btnPrimary, iconBtn, input, toolBtn, toolBtnOn } from "./ui";

interface Hashes {
  own: { postId: string; itemId: string; dhash: string; status: string }[];
  grid: { id: string; dhash: string; permalink: string | null }[];
}

/** Press this long without moving to see only the crop. */
const HOLD_MS = 350;
/** Movement (CSS px) that turns a press into a drag. */
const DRAG_SLOP = 6;

type Gesture =
  | { kind: "press"; x: number; y: number; start: Pending; timer: ReturnType<typeof setTimeout> }
  | { kind: "move"; x: number; y: number; start: Pending }
  | { kind: "resize"; corner: Corner; start: Pending }
  | { kind: "pinch"; dist: number; start: Pending }
  | { kind: "preview" }
  /** Fingers still down after a pinch or a drag: they change nothing until all are lifted. */
  | { kind: "idle" };

const CORNERS: { corner: Corner; cls: string }[] = [
  { corner: "nw", cls: "-left-5 -top-5 cursor-nwse-resize" },
  { corner: "ne", cls: "-right-5 -top-5 cursor-nesw-resize" },
  { corner: "sw", cls: "-bottom-5 -left-5 cursor-nesw-resize" },
  { corner: "se", cls: "-bottom-5 -right-5 cursor-nwse-resize" },
];

/**
 * The photo with the crop box on top. Drag moves the box, a corner (or a pinch, or ctrl + wheel)
 * resizes it at the post's shape, and press-and-hold shows only what stays.
 */
function CropView({ p, aspect, onChange }: { p: Pending; aspect: Aspect; onChange: (p: Pending) => void }): ReactNode {
  const frame = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const latest = useRef(p);
  latest.current = p;
  const [preview, setPreview] = useState(false);
  const box = cropBox(p, aspect);
  const zoomMax = maxZoom(p, aspect);
  const zoom = Math.min(p.zoom ?? 1, zoomMax);

  const set = useCallback((crop: Crop) => onChange({ ...latest.current, ...crop }), [onChange]);
  /** Pixels of the original per CSS pixel of the frame. */
  const scale = (): { sx: number; sy: number; rect: DOMRect } | null => {
    const rect = frame.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? { sx: p.w / rect.width, sy: p.h / rect.height, rect } : null;
  };
  const end = () => {
    const g = gesture.current;
    if (g?.kind === "press") clearTimeout(g.timer);
    gesture.current = null;
    setPreview(false);
  };
  const pinchDist = (): number => {
    const [a, b] = [...pointers.current.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };

  // Trackpad pinch arrives as ctrl + wheel; plain wheel still scrolls the page.
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      set(zoomCrop(latest.current, aspect, Math.exp(-e.deltaY / 200)));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [aspect, set]);
  useEffect(() => end, []);

  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId); // keep getting moves when the finger leaves the photo
    } catch {
      // the pointer is already gone
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const prev = gesture.current;
    if (prev?.kind === "press") clearTimeout(prev.timer);
    if (pointers.current.size >= 2) {
      setPreview(false);
      gesture.current = { kind: "pinch", dist: pinchDist(), start: latest.current };
      return;
    }
    const corner = (e.target as HTMLElement).closest<HTMLElement>("[data-corner]")?.dataset.corner as Corner | undefined;
    if (corner) {
      gesture.current = { kind: "resize", corner, start: latest.current };
      return;
    }
    const timer = setTimeout(() => {
      if (gesture.current?.kind !== "press") return;
      gesture.current = { kind: "preview" };
      setPreview(true);
    }, HOLD_MS);
    gesture.current = { kind: "press", x: e.clientX, y: e.clientY, start: latest.current, timer };
  };

  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    if (e.pointerType === "mouse" && e.buttons === 0) {
      // The button came up outside the window: the drag is over.
      pointers.current.delete(e.pointerId);
      end();
      return;
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    const s = scale();
    if (!g || !s) return;
    if (g.kind === "press") {
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < DRAG_SLOP) return;
      clearTimeout(g.timer);
      gesture.current = { kind: "move", x: g.x, y: g.y, start: g.start };
    }
    const now = gesture.current;
    if (now?.kind === "move") set(moveCrop(now.start, aspect, (e.clientX - now.x) * s.sx, (e.clientY - now.y) * s.sy));
    else if (now?.kind === "resize") set(resizeCrop(now.start, aspect, now.corner, (e.clientX - s.rect.left) * s.sx, (e.clientY - s.rect.top) * s.sy));
    else if (now?.kind === "pinch" && now.dist > 0) set(zoomCrop(now.start, aspect, pinchDist() / now.dist));
  };

  const up = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    end();
    // Lifting one finger of a pinch ends it; the finger still down does not start a drag.
    if (pointers.current.size > 0) gesture.current = { kind: "idle" };
  };

  const pct = (n: number, of: number) => `${(n / of) * 100}%`;
  return (
    <div className="space-y-2">
      <div
        ref={frame}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onContextMenu={(e) => e.preventDefault()}
        className={cn("relative mx-auto touch-none select-none overflow-hidden rounded-lg", preview ? "bg-transparent" : "bg-black", !preview && "cursor-move")}
        style={{ aspectRatio: `${p.w} / ${p.h}`, width: `min(100%, calc(55svh * ${p.w / p.h}))`, WebkitTouchCallout: "none" }}
        aria-label="Crop: drag to move, drag a corner to resize, press and hold to preview"
      >
        {preview ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div
              className="relative overflow-hidden rounded-sm"
              style={box.w / box.h > p.w / p.h ? { width: "100%", aspectRatio: `${box.w} / ${box.h}` } : { height: "100%", aspectRatio: `${box.w} / ${box.h}` }}
            >
              <img src={p.src} alt="" draggable={false} className="absolute max-w-none" style={{ width: pct(p.w, box.w), height: pct(p.h, box.h), left: `-${pct(box.x, box.w)}`, top: `-${pct(box.y, box.h)}` }} />
            </div>
          </div>
        ) : (
          <>
            <img src={p.src} alt="" draggable={false} className="pointer-events-none absolute inset-0 h-full w-full" />
            <div
              className="absolute ring-2 ring-emerald-400"
              style={{ left: pct(box.x, p.w), top: pct(box.y, p.h), width: pct(box.w, p.w), height: pct(box.h, p.h), boxShadow: "0 0 0 9999px rgba(0,0,0,0.6)" }}
            >
              <div className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3">
                {Array.from({ length: 9 }, (_, i) => (
                  <div key={i} className="border border-white/15" />
                ))}
              </div>
              {zoomMax > 1.01 &&
                CORNERS.map(({ corner, cls }) => (
                  // 40 px hit area for a thumb; the visible handle is the small square in its middle.
                  <div key={corner} data-corner={corner} className={cn("absolute flex h-10 w-10 items-center justify-center", cls)}>
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-sm border-2 border-emerald-400 bg-zinc-950" />
                  </div>
                ))}
            </div>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500">
        {zoomMax > 1.01 && (
          <label className="flex items-center gap-2">
            Size
            <input
              type="range"
              min={1}
              max={zoomMax}
              step={0.01}
              value={zoom}
              onChange={(e) => set(zoomTo(p, aspect, Number(e.target.value)))}
              className="w-28 accent-emerald-400"
              aria-label="Crop size"
            />
          </label>
        )}
        <span>{preview ? "Showing only the crop." : "Press and hold the photo to see only the crop."}</span>
        {box.w < OUTPUT_WIDTH && <span className="text-amber-300/80">{box.w} px wide: Instagram shows {OUTPUT_WIDTH}, so it may look softer.</span>}
      </div>
    </div>
  );
}

/** The kept copy to store with an uploaded photo, if the Worker takes its type and size. */
function keptCopy(ex: Exported): Blob | undefined {
  const o = ex.original;
  return o && o.size <= MAX_ORIGINAL_BYTES && ORIGINAL_TYPES.includes(o.type) ? o : undefined;
}

function Uploader({ post, hashes, onUploaded }: { post: Post; hashes: Hashes | null; onUploaded: (p: Post) => void }): ReactNode {
  const [pending, setPending] = useState<Pending[]>([]);
  const [sel, setSel] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);

  const [over, setOver] = useState(false);
  const room = MAX_ITEMS - post.items.length;
  const aspect = post.aspect;

  const add = async (files: FileList | File[]) => {

    const list = [...files].filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|heic|avif)$/i.test(f.name));
    const take = list.slice(0, Math.max(0, room - pending.length));
    setBusy(`Reading ${take.length} photo${take.length === 1 ? "" : "s"}…`);
    // A few side by side, in workers; each one shows up as soon as it is ready, in the order picked.
    const read = await readFiles(take, (done) => setBusy(`Read ${done} of ${take.length} photos…`));
    const out: Pending[] = [];
    read.forEach((r, i) => {
      if (r instanceof Error) showError(r, `Reading ${take[i]!.name}`);
      else out.push(r);
    });
    setBusy(null);
    if (list.length > room - pending.length) showWarning(`A post holds ${MAX_ITEMS} photos`, "The extra ones were left out.");
    setPending((p) => [...p, ...out]);
  };

  const remove = (i: number) => {
    const gone = pending[i];
    if (gone) {
      URL.revokeObjectURL(gone.src);
      forgetExport(gone.key);
    }
    setPending((p) => p.filter((_, j) => j !== i));
    setSel((s) => Math.max(0, Math.min(s, pending.length - 2)));
  };

  /** Offline (or with earlier changes still waiting): crop each photo now and queue it, in order. */
  const queueAll = async (list: Pending[]) => {
    let latest: Post = post;
    for (let i = 0; i < list.length; i++) {
      setBusy(`Saving photo ${i + 1} of ${list.length} on this device…`);
      const p = list[i]!;
      const ex = await exportJpeg(p, aspect);
      latest = await queuePhoto(latest, { jpeg: ex.blob, dhash: ex.dhash, alt: p.alt.slice(0, MAX_ALT), offset: p.offset, zoom: p.zoom, cross: p.cross, width: ex.width, height: ex.height, original: keptCopy(ex) });
      URL.revokeObjectURL(p.src);
      forgetExport(p.key);
    }
    setPending([]);
    setSel(0);
    toast.info(`${list.length} photo${list.length === 1 ? "" : "s"} saved on this device`, { description: "They upload when you're back online." });
    onUploaded(latest);
  };

  const upload = async () => {
    setBusy("Preparing…");

    const list = pending;
    if (mustQueue(post.id)) {
      try {
        await queueAll(list);
      } catch (e) {
        showError(e, "Saving the photos for later");
      } finally {
        setBusy(null);
      }
      return;
    }
    const ids: (string | undefined)[] = [];
    const notKept: number[] = [];
    let latest: Post | null = null;
    let done = 0;
    let next = 0;
    // Three at a time: one photo's upload overlaps with the next one's. Most were cropped and
    // encoded in the background already (prepareExport); the rest are made in the photo workers.
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        const p = list[i]!;
        const ex = await exportJpeg(p, aspect);
        const added = await api<Post & { addedItemId?: string }>(`/api/posts/${post.id}/items`, {
          method: "POST",
          body: ex.blob,
          headers: { "content-type": "image/jpeg", "x-dhash": ex.dhash, "x-alt-text": encodeURIComponent(p.alt.slice(0, MAX_ALT)), ...cropHeaders(p) },
        });
        ids[i] = added.addedItemId;
        latest = added;
        forgetExport(p.key);
        // The kept copy goes up too, so the photo can be cropped again later. A photo without one still works.
        const keep = keptCopy(ex);
        if (added.addedItemId && keep) {
          try {
            latest = await api<Post>(`/api/items/${added.addedItemId}/original`, { method: "PUT", body: keep, headers: { "content-type": keep.type } });
          } catch {
            notKept.push(i + 1);
          }
        } else {
          notKept.push(i + 1);
        }
        done++;
        setBusy(`Uploaded ${done} of ${list.length}…`);
      }
    };
    try {
      setBusy(`Uploading ${list.length} photo${list.length === 1 ? "" : "s"}…`);
      const results = await Promise.allSettled(Array.from({ length: Math.min(3, list.length) }, worker));
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      // Side-by-side uploads land in any order: put them back in the order they were picked, after the photos already there.
      const mine = ids.filter((id): id is string => !!id);
      if (latest && mine.length > 1) {
        const before = (latest as Post).items.map((it) => it.id).filter((id) => !mine.includes(id));
        latest = await api<Post>(`/api/posts/${post.id}`, { method: "PATCH", json: { order: [...before, ...mine] } });
      }
      if (failed) throw failed.reason;
      for (const p of list) URL.revokeObjectURL(p.src);
      setPending([]);
      setSel(0);
      if (notKept.length) showWarning(`Photo ${notKept.sort((a, b) => a - b).join(", ")}: original not kept`, "The photo is in the post. To crop it again later, add the file again.");
    } catch (e) {
      // Photos that made it stay in the post; take them out of the list so a retry does not add them twice.
      const left = list.filter((_, i) => !ids[i]);
      for (const p of list.filter((_, i) => ids[i])) URL.revokeObjectURL(p.src);
      if (e instanceof NetworkError && left.length) {
        // The connection dropped: keep the rest on this device and send them later.
        try {
          await queueAll(left);
          return;
        } catch {
          // fall through to the error below
        }
      }
      setPending(left);
      setSel(0);
      showError(e, left.length < list.length ? `Upload stopped after ${list.length - left.length} of ${list.length} photos` : "Upload");
    } finally {
      setBusy(null);
      if (latest) onUploaded(latest);
    }
  };

  /** Move a picked photo earlier or later, before upload. */
  const shift = (i: number, by: number) => {
    const j = i + by;
    if (j < 0 || j >= pending.length) return;
    setPending((ps) => {
      const out = [...ps];
      const [moved] = out.splice(i, 1);
      out.splice(j, 0, moved!);
      return out;
    });
    setSel(j);
  };
  const dragFrom = useRef<number | null>(null);

  // Duplicate check on the cropped result, against queued and published photos and the grid.
  const current = pending[sel];
  useEffect(() => {
    if (!current || current.dhash || !hashes) return;
    let stop = false;
    const t = setTimeout(() => {
      exportJpeg(current, aspect)
        .then(({ dhash }) => {
          if (stop) return;
          const own = hashes.own.find((h) => h.postId !== post.id && hamming(h.dhash, dhash) <= DUPLICATE_DISTANCE);
          const grid = hashes.grid.find((h) => hamming(h.dhash, dhash) <= DUPLICATE_DISTANCE);
          const duplicateOf = own ? (own.status === "published" ? "a photo you already published with tidepost" : "a photo in another planned post") : grid ? "a photo already on your profile" : undefined;
          setPending((ps) => ps.map((x) => (x.key === current.key ? { ...x, dhash, duplicateOf } : x)));
        })
        .catch(() => undefined); // the upload reports it
    }, 300); // not on every step of a drag
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [current, aspect, hashes, post.id]);

  // The other photos are cropped and encoded in the background too, so Upload mostly only has to send.
  useEffect(() => {
    const t = setTimeout(() => {
      for (const p of pending) prepareExport(p, aspect);
    }, 600);
    return () => clearTimeout(t);
  }, [pending, aspect]);

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        void add(e.dataTransfer.files);
      }}
      className={cn("rounded-lg border border-dashed p-3", over ? "border-emerald-400 bg-emerald-950/20" : "border-zinc-700")}
    >
      {!pending.length ? (
        <label className="flex cursor-pointer flex-col items-center gap-1 py-6 text-sm text-zinc-400">
          <span className="text-zinc-200">{busy ?? "Drop photos here or click to choose"}</span>
          <span className="text-xs">
            Cropped to {aspect} in your browser, saved as JPEG, 1080 px wide. {room} of {MAX_ITEMS} slots left.
          </span>
          <input type="file" accept={PICK_TYPES} multiple className="hidden" onChange={(e) => e.target.files && void add(e.target.files)} disabled={room <= 0} />
        </label>
      ) : (
        <div className="space-y-3">
          {current && <CropView p={current} aspect={aspect} onChange={(np) => setPending((ps) => ps.map((x) => (x.key === np.key ? { ...np, dhash: undefined, duplicateOf: undefined } : x)))} />}
          {current?.duplicateOf && <Notice tone="warn">This looks like {current.duplicateOf}. You can still add it.</Notice>}
          {current && pending.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <button className={btn} disabled={sel === 0 || !!busy} onClick={() => shift(sel, -1)} aria-label="Move this photo earlier">
                ← Earlier
              </button>
              <span className="text-sm text-zinc-400">
                Photo {sel + 1} of {pending.length}
              </span>
              <button className={btn} disabled={sel === pending.length - 1 || !!busy} onClick={() => shift(sel, 1)} aria-label="Move this photo later">
                Later →
              </button>
              <button className={cn(btnDanger, "ml-auto")} disabled={!!busy} onClick={() => remove(sel)}>
                Remove
              </button>
            </div>
          )}
          {current && (
            <input className={input} placeholder="Alt text: describe the photo for people who can't see it" maxLength={MAX_ALT} value={current.alt} onChange={(e) => setPending((ps) => ps.map((x) => (x.key === current.key ? { ...x, alt: e.target.value } : x)))} />
          )}
          <div className="flex gap-2 overflow-x-auto pb-1">
            {pending.map((p, i) => {
              const box = cropBox(p, aspect);
              return (
                <div
                  key={p.key}
                  className="w-20 flex-none sm:w-16"
                  draggable={!busy}
                  onDragStart={(e) => {
                    dragFrom.current = i;
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(e) => {
                    if (dragFrom.current !== null) e.preventDefault();
                  }}
                  onDrop={(e) => {
                    if (dragFrom.current === null) return;
                    e.preventDefault();
                    e.stopPropagation(); // not a file drop
                    shift(dragFrom.current, i - dragFrom.current);
                    dragFrom.current = null;
                  }}
                  onDragEnd={() => (dragFrom.current = null)}
                >
                  <button
                    onClick={() => setSel(i)}
                    className={cn("relative block w-full overflow-hidden rounded bg-zinc-900", i === sel ? "ring-2 ring-emerald-400" : "ring-1 ring-zinc-700")}
                    style={{ aspectRatio: `${box.w} / ${box.h}`, maxHeight: "6rem" }}
                    aria-label={`Photo ${i + 1}`}
                  >
                    <span className="absolute left-1 top-1 z-10 rounded bg-black/70 px-1 text-[10px] text-zinc-200">{i + 1}</span>
                    <img src={p.src} alt="" className="absolute max-w-none" style={{ width: `${(p.w / box.w) * 100}%`, left: `${(-box.x / box.w) * 100}%`, top: `${(-box.y / box.h) * 100}%` }} />
                    {p.duplicateOf && <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-400" />}
                  </button>
                </div>
              );
            })}
            {pending.length < room && (
              <label className="flex w-20 flex-none cursor-pointer items-center justify-center rounded border border-dashed border-zinc-700 text-xl text-zinc-500 hover:text-zinc-200 sm:w-16" style={{ height: "5rem" }}>
                +
                <input type="file" accept={PICK_TYPES} multiple className="hidden" onChange={(e) => e.target.files && void add(e.target.files)} />
              </label>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button className={btnPrimary} onClick={upload} disabled={!!busy}>
              {busy ?? `Add ${pending.length} photo${pending.length === 1 ? "" : "s"}`}
            </button>
            <button className={btn} onClick={() => (pending.forEach((p) => URL.revokeObjectURL(p.src)), setPending([]))} disabled={!!busy}>
              Cancel
            </button>
            <span className="text-xs text-zinc-500">Drag the green box to choose what stays. Drag a thumbnail, or use Earlier and Later, to change the order.</span>
          </div>
        </div>
      )}

    </div>
  );
}

/** Where an item's crop box was saved; older photos have only an offset. */
const cropOfItem = (item: Item): Crop => ({ offset: item.cropOffset ?? 0.5, zoom: item.cropZoom ?? 1, cross: item.cropCross ?? 0.5 });

async function openOriginal(item: Item, crop: Crop): Promise<Pending> {
  const res = await fetch(originalUrl(item.id), { credentials: "same-origin" });
  if (!res.ok) throw new Error(`The original of this photo could not be loaded (HTTP ${res.status}).`);
  return readOriginal(await res.blob(), item.id, crop);
}

/** Crop an item's JPEG again from its original, at the post's shape; replaces the photo in place. */
async function saveCrop(item: Item, p: Pending, aspect: Aspect): Promise<Post> {
  const { blob, dhash } = await exportJpeg(p, aspect);
  return api<Post>(`/api/items/${item.id}/image`, { method: "PUT", body: blob, headers: { "content-type": "image/jpeg", "x-dhash": dhash, ...cropHeaders(p) } });
}

async function recrop(item: Item, aspect: Aspect): Promise<Post> {
  const p = await openOriginal(item, cropOfItem(item));
  try {
    return await saveCrop(item, p, aspect);
  } finally {
    URL.revokeObjectURL(p.src);
  }
}

/** The crop box over a photo's original. */
function Recropper({ item, aspect, onSaved, onClose }: { item: Item; aspect: Aspect; onSaved: (p: Post) => void; onClose: () => void }): ReactNode {
  const [p, setP] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let src: string | null = null;
    openOriginal(item, cropOfItem(item)).then(
      (opened) => {
        src = opened.src;
        if (live) setP(opened);
        else URL.revokeObjectURL(opened.src);
      },
      (e: unknown) => {
        if (live) setError(showError(e, "Loading the original").title);
      },
    );
    return () => {
      live = false;
      if (src) URL.revokeObjectURL(src);
    };
  }, [item]);

  const save = async () => {
    if (!p) return;
    setBusy(true);

    try {
      onSaved(await saveCrop(item, p, aspect));
      onClose();
    } catch (e) {
      showError(e, "Saving the crop");
    } finally {
      setBusy(false);
    }
  };

  // Opened from a photo's row: bring the whole crop view on screen, which on a phone is below the fold.
  const panel = useRef<HTMLDivElement>(null);
  const loaded = !!p;
  useEffect(() => {
    if (loaded) panel.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [loaded]);

  return (
    <div ref={panel} className="w-full scroll-my-4 space-y-2 rounded-lg border border-zinc-700 p-3">
      {p ? <CropView p={p} aspect={aspect} onChange={setP} /> : !error && <p className="text-sm text-zinc-400">Loading the original…</p>}
      {error && <Notice tone="error">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <button className={btnPrimary} onClick={save} disabled={!p || busy}>
          {busy ? "Saving…" : "Save crop"}
        </button>
        <button className={btn} onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <span className="text-xs text-zinc-500">Drag the green box to choose what stays, its corners to resize it. Saving removes an approval.</span>
      </div>
    </div>
  );
}

function Counter({ value, max, label }: { value: number; max: number; label: string }): ReactNode {
  return (
    <span className={cn(value > max ? "font-medium text-rose-400" : value > max * 0.9 ? "text-amber-300" : "text-zinc-500")}>
      {value}/{max} {label}
    </span>
  );
}

export type CaptionSlot = (post: Post, setCaption: (text: string) => void, ctx: { caption: string; update: (post: Post) => void }) => ReactNode;

export function Editor({
  id,
  username,
  avatar,
  grid,
  posts,
  onChanged,
  onClose,
  onOpen,
  captionSlot,
}: {
  id: string;
  username: string;
  avatar: boolean;
  grid: Grid | null;
  posts: Post[];
  onChanged: () => void;
  onClose: () => void;
  onOpen: (id: string) => void;
  /**
   * Host extension below the caption (for example a review panel). Gets the saved post,
   * a setter for the editor text, the current (maybe unsaved) text, and `update` to show a
   * post the host got back from the API (for example after it attached a suggestion).
   */
  captionSlot?: CaptionSlot;
}): ReactNode {
  const [post, setPost] = useState<Post | null>(null);
  const [caption, setCaption] = useState("");
  const [when, setWhen] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hashes, setHashes] = useState<Hashes | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The photo whose crop is open, from its original. */
  const [cropping, setCropping] = useState<string | null>(null);
  /** The photo whose people tags are open. */
  const [tagging, setTagging] = useState<string | null>(null);
  const people = usePeople();
  /** Alt text proposals by item id, shown next to the inputs until used or dismissed. */
  const [altSuggest, setAltSuggest] = useState<Record<string, string>>({});

  const accept = useCallback(
    (p: Post) => {
      setPost(p);
      setCaption(p.caption);
      setWhen(toLocalInput(p.scheduledAt));
      onChanged();
    },
    [onChanged],
  );

  useEffect(() => {
    loadPost(id).then(
      (p) => {
        setPost(p);
        setCaption(p.caption);
        setWhen(toLocalInput(p.scheduledAt));
      },
      (e) => setError(String(e.message ?? e)),
    );
    cachedGet<Hashes>("/api/hashes").then(setHashes, () => setHashes({ own: [], grid: [] }));
  }, [id]);

  // When queued changes reach the server, show the server's copy, but keep text being typed.
  const live = useRef({ post, caption, when });
  live.current = { post, caption, when };
  const refresh = useCallback(() => {
    if (isLocalId(id)) return; // the app moves the link to the server id
    loadPost(id).then(
      (p) => {
        const { post: was, caption: text, when: at } = live.current;
        setPost(p);
        if (!was || text === was.caption) setCaption(p.caption);
        if (!was || fromLocalInput(at) === was.scheduledAt) setWhen(toLocalInput(p.scheduledAt));
      },
      () => undefined,
    );
  }, [id]);
  useEffect(() => onSynced(refresh), [refresh]);
  // A helper is working on suggestions for this post: look again until they are in.
  const suggesting = (post?.suggesting?.length ?? 0) > 0;
  useEffect(() => {
    if (!suggesting) return;
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [suggesting, refresh]);
  const sync = useSync();

  if (!post) return <p className="p-6 text-sm text-zinc-400">{error ?? "Loading…"}</p>;

  const local = isLocalId(post.id);
  /** Approve, publish and the other server-side steps: online, and nothing of this post still waiting. */
  const canAct = settled(post.id);
  const waitingHere = sync.entries.some((e) => e.postId === post.id || sync.ids[e.postId] === post.id);

  const editable = ["draft", "approved", "failed", "needs_approval"].includes(post.status);
  const cropItem = post.items.find((it) => it.id === cropping && it.original && it.hasPhoto);
  const tagItem = post.items.find((it) => it.id === tagging);
  const stats = captionStats(caption);
  const dirty = caption !== post.caption || fromLocalInput(when) !== post.scheduledAt;
  const unedited = sameCaption(caption, post.lastSuggestion);
  /** The alt-text proposal for a photo: from a Suggest tap in this tab, or the one kept on the server. */
  const altFor = (it: Item): string | undefined => {
    const text = altSuggest[it.id] ?? it.altSuggestion ?? undefined;
    return text && text !== it.altText ? text : undefined;
  };
  /** People and Crop: under the alt text with a mouse, in the bottom row on phones. */
  const toolButtons = (it: Item, i: number): ReactNode => (
    <>
      {it.hasPhoto && (
        <button
          className={cn(toolBtn, tagging === it.id && toolBtnOn)}
          disabled={!!busy}
          aria-pressed={tagging === it.id}
          aria-label={`Tag people on photo ${i + 1}`}
          onClick={() => setTagging(tagging === it.id ? null : it.id)}
        >
          <Icon name="people" className="h-3.5 w-3.5" />
          People
          {it.userTags?.length ? <span className="rounded-full bg-zinc-800 px-1.5 text-[10px] leading-4 text-zinc-200 tabular-nums">{it.userTags.length}</span> : null}
        </button>
      )}
      {it.original && it.hasPhoto && sync.online && (
        <button className={cn(toolBtn, cropping === it.id && toolBtnOn)} disabled={!!busy} aria-pressed={cropping === it.id} aria-label={`Crop photo ${i + 1}`} onClick={() => setCropping(cropping === it.id ? null : it.id)}>
          <Icon name="crop" className="h-3.5 w-3.5" />
          Crop
        </button>
      )}
    </>
  );
  /** Move earlier, move later, remove: beside the alt text with a mouse, under it on phones. */
  const orderButtons = (it: Item, i: number): ReactNode => (
    <>
      <button className={iconBtn} disabled={i === 0 || !!busy} onClick={() => move(i, i - 1)} aria-label={`Move photo ${i + 1} earlier`} title="Move earlier">
        <Icon name="up" />
      </button>
      <button className={iconBtn} disabled={i === post.items.length - 1 || !!busy} onClick={() => move(i, i + 1)} aria-label={`Move photo ${i + 1} later`} title="Move later">
        <Icon name="down" />
      </button>
      <button
        className={cn(iconBtn, "ml-1 hover:border-rose-700 hover:text-rose-300")}
        disabled={!!busy || (!isLocalId(it.id) && !canAct)}
        title={!isLocalId(it.id) && !canAct ? "Removing an uploaded photo needs a connection, with nothing of this post still waiting." : "Remove photo"}
        onClick={() => run("Removing…", async () => (isLocalId(it.id) ? (await dropQueuedPhoto(it.id), loadPost(post.id)) : api<Post>(`/api/items/${it.id}`, { method: "DELETE" })))}
        aria-label={`Remove photo ${i + 1}`}
      >
        <Icon name="close" />
      </button>
    </>
  );
  const dropAlt = (itemId: string) =>
    setAltSuggest((a) => {
      const { [itemId]: _gone, ...rest } = a;
      return rest;
    });

  const run = async (label: string, fn: () => Promise<Post | null>) => {
    setBusy(label);

    try {
      const p = await fn();
      if (p) accept(p);
    } catch (e) {
      showError(e, label.replace(/…$/, "") || "Saving");
    } finally {
      setBusy(null);
    }
  };

  // Only what changed, so a queued save describes itself plainly and touches nothing else.
  const save = (): Promise<Post> => {
    const at = fromLocalInput(when);
    return editPost(post, { ...(caption !== post.caption ? { caption } : {}), ...(at !== post.scheduledAt ? { scheduledAt: at } : {}) });
  };
  const patch = (body: Parameters<typeof editPost>[1]) => run("Saving…", () => editPost(post, body));

  /** Cropping again downloads the originals, so a new shape needs a connection once there are photos. */
  const reshapeOffline = mustQueue(post.id) && post.items.length > 0;
  /** A new shape: every photo with its original is cropped again at its saved position. */
  const reshape = (aspect: Aspect) =>
    run("Saving…", async () => {
      if (!post.items.length) return editPost(post, { aspect });
      let latest = await api<Post>(`/api/posts/${post.id}`, { method: "PATCH", json: { aspect } });
      const withOriginal = latest.items.filter((it) => it.original && it.hasPhoto);
      for (let i = 0; i < withOriginal.length; i++) {
        setBusy(`Cropping ${i + 1} of ${withOriginal.length} to ${aspect}…`);
        latest = await recrop(withOriginal[i]!, aspect);
      }
      setCropping(null);
      return latest;
    });

  const move = (from: number, to: number) => {
    const order = post.items.map((i) => i.id);
    order.splice(to, 0, ...order.splice(from, 1));
    void patch({ order });
  };

  const approve = (now: boolean) =>
    run(now ? "Publishing…" : "Approving…", async () => {
      const saved = dirty ? await save() : post;
      return api<Post>(`/api/posts/${post.id}/${now ? "publish-now" : "approve"}`, { json: { version: saved.version } });
    });

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_420px]">
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <button className={btn} onClick={onClose}>
            ← Back
          </button>
          <Chip status={post.status} />
          {post.approved && <span className="text-sm text-emerald-300">Goes out {fmt(post.scheduledAt)} ({relative(post.scheduledAt)})</span>}
          {post.permalink && (
            <a className="text-sm text-sky-300 hover:underline" href={post.permalink} target="_blank" rel="noreferrer">
              View on Instagram ↗
            </a>
          )}
        </div>

        {post.error && <Notice tone={post.status === "failed" ? "error" : "warn"}>{post.error}</Notice>}

        <Card>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h2 className="mr-auto font-medium text-zinc-100">Photos</h2>
            <span className="text-xs text-zinc-500">Shape</span>
            {(["4:5", "1:1", "1.91:1"] as const).map((a) => (
              <button key={a} className={cn(btn, "px-2 py-1 text-xs", post.aspect === a && "border-emerald-500 text-emerald-300")} disabled={!editable || !!busy || reshapeOffline} title={reshapeOffline ? "Changing the shape crops the photos again from their originals; that needs a connection." : undefined} onClick={() => reshape(a)}>
                {a}
              </button>
            ))}
          </div>
          {editable && post.items.length > 0 && <PeopleSuggestionBar entries={post.peopleSuggestion ?? []} onDismiss={() => patch({ clearPeopleSuggestion: true })} />}
          {post.items.length > 0 && (
            <div className="mb-3 space-y-2">
              {post.items.map((it, i) => (
                <Fragment key={it.id}>
                  <div className="-mx-1 rounded-lg p-1 hover:bg-zinc-900/40">
                  <div className="flex items-start gap-3">
                    <div className={cn("relative flex-none overflow-hidden rounded-md bg-zinc-900", post.aspect === "1.91:1" ? "w-24" : "w-16")} style={{ aspectRatio: post.aspect === "4:5" ? "4 / 5" : post.aspect === "1:1" ? "1 / 1" : "1.91 / 1" }}>
                      <img src={photoUrl(it)} alt={it.altText} className="h-full w-full object-cover" />
                      <span className="absolute top-1 left-1 rounded bg-black/70 px-1 text-[10px] leading-4 font-medium text-zinc-200 tabular-nums">{i + 1}</span>
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start gap-2">
                        <input
                          key={`${it.id}:${it.altText}`}
                          className={cn(input, "min-w-0 flex-1 py-1.5")}
                          placeholder="Alt text: describe the photo"
                          aria-label={`Alt text for photo ${i + 1}`}
                          maxLength={MAX_ALT}
                          defaultValue={it.altText}
                          disabled={!editable}
                          onBlur={(e) => e.target.value !== it.altText && patch({ alt: { [it.id]: e.target.value } })}
                        />
                        {editable && <div className="hidden flex-none gap-1 sm:flex">{orderButtons(it, i)}</div>}
                      </div>
                      {editable && altFor(it) !== undefined && (
                        <AltSuggestion
                          text={altFor(it) ?? ""}
                          onUse={() => {
                            const text = altFor(it) ?? "";
                            dropAlt(it.id);
                            void patch({ alt: { [it.id]: text } });
                          }}
                          onDismiss={() => {
                            dropAlt(it.id);
                            if (it.altSuggestion) void patch({ dismissAlt: [it.id] });
                          }}
                        />
                      )}
                      <TagSummary tags={it.userTags ?? []} />
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {editable && <div className="hidden gap-1.5 sm:flex">{toolButtons(it, i)}</div>}
                        <span className="text-xs text-zinc-500 tabular-nums sm:px-1">
                          {it.width}×{it.height} · {(it.bytes / 1024).toFixed(0)} KB
                        </span>
                      </div>
                    </div>
                  </div>
                  {editable && (
                    <div className="mt-2 flex items-center gap-1.5 sm:hidden">
                      {toolButtons(it, i)}
                      <div className="ml-auto flex gap-1">{orderButtons(it, i)}</div>
                    </div>
                  )}
                  </div>
                  {editable && cropItem?.id === it.id && <Recropper key={cropItem.id} item={cropItem} aspect={post.aspect} onSaved={accept} onClose={() => setCropping(null)} />}
                </Fragment>
              ))}
              {tagItem && (
                <TagPhoto
                  key={tagItem.id}
                  item={tagItem}
                  people={people}
                  suggested={suggestedFor(post, tagItem)}
                  editable={editable}
                  busy={!!busy}
                  onChange={(tags) => void patch({ tags: { [tagItem.id]: tags } })}
                  onClose={() => setTagging(null)}
                />
              )}
            </div>
          )}
          {editable && post.items.length < MAX_ITEMS && <Uploader post={post} hashes={hashes} onUploaded={accept} />}
        </Card>

        <Card>
          <div className="mb-2 flex items-center gap-3 text-xs">
            <h2 className="mr-auto text-base font-medium text-zinc-100">Caption</h2>
            <Counter value={stats.chars} max={MAX_CAPTION} label="characters" />
            <Counter value={stats.hashtags} max={MAX_HASHTAGS} label="#" />
            <Counter value={stats.mentions} max={MAX_MENTIONS} label="@" />
          </div>
          <textarea className={cn(input, "min-h-40 font-[inherit]")} value={caption} disabled={!editable} onChange={(e) => setCaption(e.target.value)} placeholder="Write your caption." />
          {editable && post.suggesting && post.suggesting.length > 0 && <SuggestingLine requests={post.suggesting} />}
          {editable && (
            <SuggestionView
              post={post}
              caption={caption}
              onTake={() => {
                const text = post.suggestion ?? "";
                setCaption(text);
                void patch({ caption: text });
              }}
              onDismiss={() => patch({ clearSuggestion: true })}
            />
          )}
          {editable && canAct && <SuggestBar post={post} caption={caption} onPost={(p) => setPost(p)} onAlt={(alt) => setAltSuggest((a) => ({ ...a, ...alt }))} />}
          {editable && !canAct && <p className="mt-2 text-xs text-zinc-500">Suggestions need a connection, with this post's changes synced.</p>}
        </Card>

        {!local && captionSlot?.(post, setCaption, { caption, update: setPost })}

        <Card>
          <h2 className="mb-2 font-medium text-zinc-100">When</h2>
          <input type="datetime-local" className={cn(input, "max-w-xs")} value={when} disabled={!editable} onChange={(e) => setWhen(e.target.value)} />
          <p className="mt-1 text-xs text-zinc-500">Your browser&apos;s time zone ({Intl.DateTimeFormat().resolvedOptions().timeZone}). The publisher checks once a minute.</p>
        </Card>

        {post.problems.length > 0 && editable && (
          <Notice tone="warn">
            <ul className="list-disc pl-4">
              {post.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </Notice>
        )}
        {editable && unedited && (
          <Notice tone="warn">The caption is the suggested text, unedited. Approving publishes words you did not write yourself.</Notice>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {editable && (
            <button className={btn} disabled={!dirty || !!busy} onClick={() => run("Saving…", save)}>
              Save
            </button>
          )}
          {editable && !post.approved && post.status !== "failed" && (
            <button className={btnPrimary} disabled={!!busy || !when || !canAct} onClick={() => approve(false)} title="Nothing is published without this">
              Approve for {when ? fmt(fromLocalInput(when)) : "…"}
            </button>
          )}
          {post.approved && (
            <button className={btn} disabled={!!busy || !canAct} onClick={() => run("…", () => api<Post>(`/api/posts/${post.id}/unapprove`, { json: {} }))}>
              Unapprove
            </button>
          )}
          {editable && post.status !== "failed" && (
            <button className={btn} disabled={!!busy || !canAct} onClick={() => approve(true)}>
              Publish now
            </button>
          )}
          {post.status === "failed" && (
            <button className={btnPrimary} disabled={!!busy || !canAct} onClick={() => run("Retrying…", () => api<Post>(`/api/posts/${post.id}/retry`, { json: {} }))}>
              Retry now
            </button>
          )}
          {busy && <span className="text-sm text-zinc-400">{busy}</span>}
        </div>
        {!canAct && (
          <p className="text-xs text-zinc-500">
            {!sync.online ? "Offline. Your edits are saved on this device and sync when you're back online. Approving and publishing need a connection." : waitingHere || local ? "This post has changes waiting to sync. Approving and publishing open up once they are on the server." : null}
          </p>
        )}
        {dirty && post.approved && <p className="text-xs text-amber-300">Saving these changes removes the approval. Approve again afterwards.</p>}

        {post.status !== "publishing" && (
          <div className="mt-10 flex flex-wrap items-center justify-end gap-3 border-t border-zinc-800 pt-4">
            {confirmDelete ? (
              <>
                <span className="w-full text-sm text-zinc-400 sm:w-auto">{post.status === "published" ? "Removes it from tidepost only, not from Instagram." : "Delete this post and its photos? This cannot be undone."}</span>
                <button className={btn} onClick={() => setConfirmDelete(false)}>
                  Keep
                </button>
                <button
                  className={btnDanger}
                  disabled={!local && !canAct}
                  onClick={() => run("Deleting…", async () => (local ? await discardLocalPost(post.id) : await api(`/api/posts/${post.id}`, { method: "DELETE" }), onChanged(), onClose(), null))}
                >
                  Delete for good
                </button>
              </>
            ) : (
              <button className={btnDanger} onClick={() => setConfirmDelete(true)}>
                Delete post…
              </button>
            )}
          </div>
        )}
      </div>

      <div className="space-y-4">
        <FeedPreview post={{ ...post, caption }} username={username} avatar={avatar} />
        <Card>
          <h3 className="mb-2 text-sm font-medium text-zinc-300">On your profile</h3>
          <ProfileGrid posts={posts.map((p) => (p.id === post.id ? { ...post, scheduledAt: fromLocalInput(when) } : p))} grid={grid} highlight={post.id} compact onOpen={onOpen} />
        </Card>
      </div>
    </div>
  );
}
