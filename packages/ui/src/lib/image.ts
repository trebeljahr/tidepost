import { ASPECTS, type Aspect, MAX_BYTES } from "@starter/shared/limits";
import { PHOTO_WORKERS, processPhoto } from "./photo-worker";

/** A photo picked in the browser, before upload. */
export interface Pending {
  key: string;
  name: string;
  src: string; // object URL of a copy to show while cropping
  file?: Blob; // a kept copy made earlier, if any; exportJpeg makes one from `source` otherwise
  /** The sharpest photo at hand to crop from: the picked file itself, or the stored original. */
  source?: Blob;
  /** `source` is the picked file: the upload makes the kept copy from it. */
  picked?: boolean;
  w: number;
  h: number;
  offset: number; // 0..1 along the side the full-size box slides on
  zoom?: number; // 1 = the largest box of the post's shape; larger = a smaller box
  cross?: number; // 0..1 along the other side, once the box is smaller than the photo
  alt: string;
  dhash?: string;
  duplicateOf?: string;
}

/**
 * Width of the JPEG that is published. Instagram shows feed photos 1080 px wide; Meta's
 * publishing API takes up to 1440 px but scales them down, so wider only costs upload time.
 */
export const OUTPUT_WIDTH = 1080;
/** JPEG quality of the published photo. Instagram encodes every photo again, so this one has to carry all the detail. */
export const OUTPUT_QUALITY = 0.92;
/** JPEG quality of the kept copy used for cropping again. */
const SOURCE_QUALITY = 0.85;

/**
 * The kept copy of a picked photo: its short side at most 1350 px, the least that still gives a
 * full 1080 px crop in every shape (4:5 from a 3:2 photo needs 1350 px of height).
 */
export const SOURCE_SHORT_SIDE = 1350;
/** Canvas size browsers handle safely on phones (Safari's limit is about 16.7 million pixels). */
const SOURCE_MAX_PIXELS = 12_000_000;
/** The copy shown while cropping: quick to make (canvas only), never uploaded. */
const PREVIEW_SHORT_SIDE = SOURCE_SHORT_SIDE; // the crop editor measures in these pixels (MIN_CROP_WIDTH)
const PREVIEW_QUALITY = 0.85;

/** Scale factor for the kept copy; never enlarges. */
export function sourceScale(w: number, h: number): number {
  return Math.min(1, SOURCE_SHORT_SIDE / Math.min(w, h), Math.sqrt(SOURCE_MAX_PIXELS / (w * h)));
}

/** Formats the Worker keeps as originals (every browser decodes them for cropping again). */
export const ORIGINAL_TYPES = ["image/jpeg", "image/png", "image/webp"];

/** File types the photo pickers ask for. Naming HEIC stops iOS from converting every photo to JPEG before the page gets it. */
export const PICK_TYPES = "image/*,image/heic,image/heif";

const undecodable = (name: string) => (e: unknown): never => {
  if (e instanceof Error && e.message === "undecodable") throw new Error(`${name} is not an image this browser can open. HEIC photos: export them as JPEG first.`);
  throw e;
};

/**
 * A picked photo, ready to crop: only a small copy for the screen is made now, in a worker. The
 * file stays at hand; the upload cuts the published JPEG and the kept copy from it.
 */
export async function readFile(file: File): Promise<Pending> {
  const r = await processPhoto(file, { kind: "fit", shortSide: PREVIEW_SHORT_SIDE, maxPixels: SOURCE_MAX_PIXELS, quality: PREVIEW_QUALITY, filter: "fast", keepTypes: ORIGINAL_TYPES, keepBytes: MAX_BYTES }, true).catch(undecodable(file.name));
  const preview = r.blob ?? file;
  return { key: `${file.name}-${Math.random().toString(36).slice(2)}`, name: file.name, src: URL.createObjectURL(preview), source: file, picked: true, w: r.width, h: r.height, offset: 0.5, alt: "" };
}

/** Read several picked photos side by side, in the order given. A photo that fails comes back as its Error. */
export async function readFiles(files: File[], onProgress?: (done: number) => void): Promise<(Pending | Error)[]> {
  const out: (Pending | Error)[] = [];
  let next = 0;
  let done = 0;
  const lane = async (): Promise<void> => {
    while (next < files.length) {
      const i = next++;
      out[i] = await readFile(files[i]!).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
      onProgress?.(++done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PHOTO_WORKERS, files.length) }, lane));
  return out;
}

/** A stored original, opened for cropping again. The caller revokes `src`. */
export async function readOriginal(blob: Blob, key: string, crop: Crop): Promise<Pending> {
  const src = URL.createObjectURL(blob);
  const image = await loadImage(src).catch((e: unknown) => {
    URL.revokeObjectURL(src);
    throw e;
  });
  return { key, name: key, src, source: blob, w: image.naturalWidth, h: image.naturalHeight, ...crop, alt: "" };
}

export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("cannot decode image"));
    image.src = src;
  });
}

/** Where the crop box sits, as stored with each photo. */
export type Crop = Pick<Pending, "offset" | "zoom" | "cross">;
type CropSource = Pick<Pending, "w" | "h"> & Crop;
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export type Corner = "nw" | "ne" | "sw" | "se";

/**
 * Smallest crop box width, in pixels of the original. Half of the 1080 px Instagram shows: a
 * smaller box would look soft, and Instagram's minimum is 320.
 */
export const MIN_CROP_WIDTH = 540;

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/** The largest box of the shape that fits, and whether it slides horizontally. */
function fullBox(p: Pick<Pending, "w" | "h">, aspect: Aspect): { w: number; h: number; horizontal: boolean } {
  const ratio = ASPECTS[aspect];
  return p.w / p.h > ratio ? { w: p.h * ratio, h: p.h, horizontal: true } : { w: p.w, h: p.w / ratio, horizontal: false };
}

/** How far the box may zoom in: down to MIN_CROP_WIDTH, never below 1. */
export function maxZoom(p: Pick<Pending, "w" | "h">, aspect: Aspect): number {
  return Math.max(1, fullBox(p, aspect).w / MIN_CROP_WIDTH);
}

/** The crop box for the post's shape: `zoom` sets its size, `offset` and `cross` its place. */
export function cropBox(p: CropSource, aspect: Aspect): Box {
  const full = fullBox(p, aspect);
  const z = clamp(p.zoom ?? 1, 1, maxZoom(p, aspect));
  const w = Math.round(full.w / z);
  const h = Math.round(full.h / z);
  const main = clamp(p.offset, 0, 1);
  const cross = clamp(p.cross ?? 0.5, 0, 1);
  const fx = full.horizontal ? main : cross;
  const fy = full.horizontal ? cross : main;
  return { x: Math.round((p.w - w) * fx), y: Math.round((p.h - h) * fy), w, h };
}

/** The crop that gives this box (width and top-left corner), kept inside the photo and the zoom limits. */
export function cropFromBox(p: Pick<Pending, "w" | "h">, aspect: Aspect, box: Pick<Box, "x" | "y" | "w">): Required<Crop> {
  const full = fullBox(p, aspect);
  const zoom = clamp(full.w / box.w, 1, maxZoom(p, aspect));
  const w = full.w / zoom;
  const h = full.h / zoom;
  const fx = p.w - w > 0.5 ? clamp(box.x / (p.w - w), 0, 1) : 0.5;
  const fy = p.h - h > 0.5 ? clamp(box.y / (p.h - h), 0, 1) : 0.5;
  return full.horizontal ? { offset: fx, cross: fy, zoom } : { offset: fy, cross: fx, zoom };
}

/** The crop after dragging the box by `dx`, `dy` pixels of the original. */
export function moveCrop(p: CropSource, aspect: Aspect, dx: number, dy: number): Required<Crop> {
  const b = cropBox(p, aspect);
  return cropFromBox(p, aspect, { x: b.x + dx, y: b.y + dy, w: b.w });
}

/** The crop after dragging one corner to (`px`, `py`) in pixels of the original; the opposite corner stays put. */
export function resizeCrop(p: CropSource, aspect: Aspect, corner: Corner, px: number, py: number): Required<Crop> {
  const ratio = ASPECTS[aspect];
  const b = cropBox(p, aspect);
  const east = corner.endsWith("e");
  const south = corner.startsWith("s");
  const ax = east ? b.x : b.x + b.w;
  const ay = south ? b.y : b.y + b.h;
  const room = Math.min(east ? p.w - ax : ax, (south ? p.h - ay : ay) * ratio);
  const wanted = Math.max((east ? px - ax : ax - px), (south ? py - ay : ay - py) * ratio);
  const w = Math.max(Math.min(MIN_CROP_WIDTH, fullBox(p, aspect).w), Math.min(wanted, room));
  const h = w / ratio;
  return cropFromBox(p, aspect, { x: east ? ax : ax - w, y: south ? ay : ay - h, w });
}

/** The crop at `zoom` (1 = largest box), keeping the box's centre where it can. */
export function zoomTo(p: CropSource, aspect: Aspect, zoom: number): Required<Crop> {
  const b = cropBox(p, aspect);
  const full = fullBox(p, aspect);
  const z = clamp(zoom, 1, maxZoom(p, aspect));
  const w = full.w / z;
  const h = full.h / z;
  return cropFromBox(p, aspect, { x: b.x + b.w / 2 - w / 2, y: b.y + b.h / 2 - h / 2, w });
}

/** The crop after scaling the box by `factor` around its centre (a pinch: >1 zooms in, so the box shrinks). */
export function zoomCrop(p: CropSource, aspect: Aspect, factor: number): Required<Crop> {
  return zoomTo(p, aspect, (fullBox(p, aspect).w / cropBox(p, aspect).w) * factor);
}

/** Request headers that store a photo's crop with it, so it can be cropped again from the same place. */
export function cropHeaders(c: Crop): Record<string, string> {
  return { "x-crop-offset": String(c.offset), "x-crop-zoom": String(c.zoom ?? 1), "x-crop-cross": String(c.cross ?? 0.5) };
}

/** The crop box as fractions of the photo, so it is the same on the full-size file as on the copy it was set on. */
function relativeBox(p: Pending, aspect: Aspect): Box {
  const b = cropBox(p, aspect);
  return { x: b.x / p.w, y: b.y / p.h, w: b.w / p.w, h: b.h / p.h };
}

async function sourceOf(p: Pending, sharpest: boolean): Promise<Blob> {
  const blob = sharpest ? (p.source ?? p.file) : (p.file ?? p.source);
  if (blob) return blob;
  return (await fetch(p.src)).blob();
}

export interface Exported {
  blob: Blob;
  width: number;
  height: number;
  dhash: string;
  /** The kept copy to store as the original, for a picked photo: made from the same decode, or the file itself when it is small enough. */
  original?: Blob;
}

/**
 * Crop, resize to at most 1080 px wide with a Lanczos filter and encode once as JPEG (sRGB),
 * staying under 8 MB, from the full-size photo. For a picked photo, the kept copy comes from the same decode, and the
 * result is remembered for its current crop: see prepareExport.
 */
export function exportJpeg(p: Pending, aspect: Aspect, urgent = true): Promise<Exported> {
  if (!p.picked) return makeExport(p, aspect, urgent);
  const at = `${aspect}@${p.offset}@${p.zoom ?? 1}@${p.cross ?? 0.5}`;
  const hit = prepared.get(p.key);
  if (hit?.at === at) return hit.job;
  const job = makeExport(p, aspect, urgent);
  prepared.set(p.key, { at, job });
  job.catch(() => {
    if (prepared.get(p.key)?.job === job) prepared.delete(p.key);
  });
  return job;
}

/** Picked photos' exports for their latest crop, by key: made while the person still crops, so Upload only has to send them. */
const prepared = new Map<string, { at: string; job: Promise<Exported> }>();

/** Start a picked photo's export in the background, behind anything someone waits for. */
export function prepareExport(p: Pending, aspect: Aspect): void {
  exportJpeg(p, aspect, false).catch(() => undefined);
}

/** Drop a remembered export (the photo was uploaded or removed). */
export function forgetExport(key: string): void {
  prepared.delete(key);
}

async function makeExport(p: Pending, aspect: Aspect, urgent: boolean): Promise<Exported> {
  const source = await sourceOf(p, true);
  const keep = p.picked && !p.file;
  const r = await processPhoto(
    source,
    {
      kind: "crop",
      rect: relativeBox(p, aspect),
      ratio: ASPECTS[aspect],
      maxWidth: OUTPUT_WIDTH,
      quality: OUTPUT_QUALITY,
      maxBytes: MAX_BYTES,
      encode: true,
      filter: "lanczos",
      ...(keep ? { original: { shortSide: SOURCE_SHORT_SIDE, maxPixels: SOURCE_MAX_PIXELS, quality: SOURCE_QUALITY, filter: "lanczos", keepTypes: ORIGINAL_TYPES, keepBytes: MAX_BYTES } as const } : {}),
    },
    urgent,
  ).catch(undecodable(p.name));
  if (!r.blob) throw new Error("JPEG export failed");
  return { blob: r.blob, width: r.width, height: r.height, dhash: r.dhash, original: keep ? (r.original ?? source) : p.file };
}

/** 64-bit difference hash: 9×8 greyscale, compare neighbours. Robust to resizing and re-encoding. */
export function dhashOf(source: CanvasImageSource): string {
  const c = document.createElement("canvas");
  c.width = 9;
  c.height = 8;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return "0000000000000000";
  ctx.drawImage(source, 0, 0, 9, 8);
  const d = ctx.getImageData(0, 0, 9, 8).data;
  const grey = (x: number, y: number): number => {
    const i = (y * 9 + x) * 4;
    return d[i]! * 0.299 + d[i + 1]! * 0.587 + d[i + 2]! * 0.114;
  };
  let hex = "";
  for (let y = 0; y < 8; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) byte = (byte << 1) | (grey(x, y) > grey(x + 1, y) ? 1 : 0);
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export async function dhashOfUrl(url: string): Promise<string> {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const src = URL.createObjectURL(await res.blob());
  try {
    return dhashOf(await loadImage(src));
  } finally {
    URL.revokeObjectURL(src);
  }
}
