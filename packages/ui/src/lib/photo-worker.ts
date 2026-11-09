import { resizeRgba } from "./resample";

/** How to scale: "lanczos" for what gets uploaded, "fast" (canvas only) for previews on screen. */
export type Filter = "lanczos" | "fast";
/** Shrink a whole photo so its short side is at most `shortSide`. */
export interface Fit {
  shortSide: number;
  maxPixels: number;
  quality: number;
  filter: Filter;
  /** Return no blob when the photo needs no shrinking and is already one of these types, at most `keepBytes`. */
  keepTypes: string[];
  keepBytes: number;
}
export interface FitJob extends Fit {
  kind: "fit";
}
/** Crop to a shape and shrink to at most `maxWidth` (the published JPEG), or only hash it. Optionally also the kept copy, from the same decode. */
export interface CropJob {
  kind: "crop";
  /** The crop box as fractions of the photo's width and height. */
  rect: { x: number; y: number; w: number; h: number };
  /** The post's width/height ratio, for the output's exact height. */
  ratio: number;
  maxWidth: number;
  quality: number;
  maxBytes: number;
  encode: boolean;
  filter: Filter;
  original?: Fit;
}
export type PhotoJob = FitJob | CropJob;
export interface PhotoResult {
  blob?: Blob;
  width: number;
  height: number;
  dhash: string;
  /** The kept copy, when the job asked for one and the photo needed shrinking or converting. */
  original?: Blob;
}

type Surface = OffscreenCanvas | HTMLCanvasElement;
type Ctx2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
interface Deps {
  resize: typeof resizeRgba;
  canvas: (w: number, h: number) => Surface;
}

/**
 * Decoded photo in, JPEG and dHash out. Runs in the photo worker and, where workers cannot draw,
 * on the page. Self-contained like resizeRgba: everything it uses comes in through `deps`.
 */
export async function runPhotoJob(image: CanvasImageSource & { width: number; height: number }, type: string, size: number, job: PhotoJob, deps: Deps): Promise<PhotoResult> {
  const ctxOf = (c: Surface): Ctx2D => {
    const ctx = c.getContext("2d", { willReadFrequently: true }) as Ctx2D | null;
    if (!ctx) throw new Error("This browser cannot draw images (no canvas).");
    return ctx;
  };
  const jpeg = (c: Surface, q: number): Promise<Blob> =>
    "convertToBlob" in c ? c.convertToBlob({ type: "image/jpeg", quality: q }) : new Promise((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("JPEG export failed"))), "image/jpeg", q));
  const free = (c: Surface): void => {
    // Phones run out of canvas memory long before they run out of RAM: give it back at once.
    c.width = 0;
    c.height = 0;
  };
  // Same as dhashOf: 9×8 greyscale through the canvas, compare neighbours.
  const dhash = (c: Surface): string => {
    const small = deps.canvas(9, 8);
    const sctx = ctxOf(small);
    sctx.drawImage(c, 0, 0, 9, 8);
    const d = sctx.getImageData(0, 0, 9, 8).data;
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
  };
  type Rect = { x: number; y: number; w: number; h: number };
  /** How often a w × h area can be halved on the GPU and still be `reserve` times dw × dh. */
  const levels = (w: number, h: number, dw: number, dh: number, reserve: number): number => {
    let n = 0;
    while (w >= dw * reserve && h >= dh * reserve) {
      w = Math.floor(w / 2);
      h = Math.floor(h / 2);
      n++;
    }
    return n;
  };
  /** `r` of the image, halved `times` on the GPU (a draw to exactly half size averages each 2×2 block). */
  const halved = (r: Rect, times: number): Surface => {
    let src: CanvasImageSource = image;
    let { x, y, w, h } = r;
    let prev: Surface | null = null;
    for (let i = 0; i <= times; i++) {
      const hw = i === 0 ? w : Math.floor(w / 2);
      const hh = i === 0 ? h : Math.floor(h / 2);
      if (i === 0 && times > 0) continue; // the first halving reads the image itself
      const step = deps.canvas(hw, hh);
      const sctx = ctxOf(step);
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = "low"; // plain bilinear: Chrome's "high" blurs exact halves
      sctx.drawImage(src, x, y, i === 0 ? w : hw * 2, i === 0 ? h : hh * 2, 0, 0, hw, hh);
      if (prev) free(prev);
      prev = step;
      src = step;
      x = 0;
      y = 0;
      w = hw;
      h = hh;
    }
    return prev!;
  };
  /** Canvas only, one draw: quick, and fine for the screen (Safari's 2×2 filter skips pixels when shrinking a lot). */
  const fast = (r: Rect, dw: number, dh: number): Surface => {
    const out = deps.canvas(dw, dh);
    const octx = ctxOf(out);
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = "high";
    octx.drawImage(image, r.x, r.y, r.w, r.h, 0, 0, dw, dh);
    return out;
  };
  /** Pixels of `r`, halved on the GPU only while still at least 4× too big for every target, read back once. */
  const pixelsOf = (r: Rect, times: number): { px: Uint8ClampedArray; w: number; h: number } => {
    const base = halved(r, times);
    const px = ctxOf(base).getImageData(0, 0, base.width, base.height).data;
    const res = { px, w: base.width, h: base.height };
    free(base);
    return res;
  };
  /** Lanczos from read-back pixels: `part` of the photo, where the pixels cover `whole` of it. */
  const lanczos = (pix: { px: Uint8ClampedArray; w: number; h: number }, whole: Rect, part: Rect, dw: number, dh: number): Surface => {
    const fx = pix.w / whole.w;
    const fy = pix.h / whole.h;
    const x = Math.round((part.x - whole.x) * fx);
    const y = Math.round((part.y - whole.y) * fy);
    const w = Math.min(pix.w - x, Math.round(part.w * fx));
    const h = Math.min(pix.h - y, Math.round(part.h * fy));
    const out = deps.canvas(dw, dh);
    const octx = ctxOf(out);
    const img = octx.createImageData(dw, dh);
    deps.resize(pix.px, w, h, dw, dh, img.data, { x, y, stride: pix.w });
    octx.putImageData(img, 0, 0);
    return out;
  };
  /** Size of the whole-photo copy for `fit`, or null when the file can be kept as it is. */
  const fitSize = (fit: Fit): { w: number; h: number } | null => {
    const iw = image.width;
    const ih = image.height;
    const s = Math.min(1, fit.shortSide / Math.min(iw, ih), Math.sqrt(fit.maxPixels / (iw * ih)));
    if (s === 1 && fit.keepTypes.includes(type) && size <= fit.keepBytes) return null;
    return { w: Math.round(iw * s), h: Math.round(ih * s) };
  };
  const whole: Rect = { x: 0, y: 0, w: image.width, h: image.height };

  if (job.kind === "fit") {
    const to = fitSize(job);
    if (!to) return { width: whole.w, height: whole.h, dhash: "" };
    const c = job.filter === "fast" ? fast(whole, to.w, to.h) : lanczos(pixelsOf(whole, levels(whole.w, whole.h, to.w, to.h, 4)), whole, whole, to.w, to.h);
    const blob = await jpeg(c, job.quality);
    const hash = dhash(c);
    free(c);
    return { blob, width: to.w, height: to.h, dhash: hash };
  }

  const bx = Math.round(job.rect.x * whole.w);
  const by = Math.round(job.rect.y * whole.h);
  const box: Rect = { x: bx, y: by, w: Math.min(whole.w - bx, Math.round(job.rect.w * whole.w)), h: Math.min(whole.h - by, Math.round(job.rect.h * whole.h)) };
  const dw = Math.min(job.maxWidth, box.w);
  const dh = Math.round(dw / job.ratio);
  const keep = job.original && job.encode ? fitSize(job.original) : null;
  let out: Surface;
  let pix: { px: Uint8ClampedArray; w: number; h: number } | null = null;
  let area = box;
  if (job.filter === "fast") {
    out = fast(box, dw, dh);
  } else {
    // With a kept copy to make too, read the whole photo back once and cut both from it.
    if (keep) area = whole;
    const times = keep ? Math.min(levels(box.w, box.h, dw, dh, 4), levels(whole.w, whole.h, keep.w, keep.h, 4)) : levels(box.w, box.h, dw, dh, 4);
    pix = pixelsOf(area, times);
    out = lanczos(pix, area, box, dw, dh);
  }
  const hash = dhash(out);
  if (!job.encode) {
    free(out);
    return { width: dw, height: dh, dhash: hash };
  }
  let quality = job.quality;
  let blob = await jpeg(out, quality);
  while (blob.size > job.maxBytes && quality > 0.5) {
    quality -= 0.1;
    blob = await jpeg(out, quality);
  }
  free(out);
  let original: Blob | undefined;
  if (keep && job.original) {
    const c = pix ? lanczos(pix, whole, whole, keep.w, keep.h) : fast(whole, keep.w, keep.h);
    pix = null;
    original = await jpeg(c, job.original.quality);
    free(c);
  }
  return { blob, width: dw, height: dh, dhash: hash, original };
}

// ---------------------------------------------------------------------------------------------
// The worker pool. Built from source text so it works in any host bundler (no worker entry file).

/**
 * Photos processed side by side: one per spare core, at most 3. Each one holds a full-size decode
 * and its pixels (about 130 MB for 12 MP) while it runs, which is what phones can spare.
 */
export const PHOTO_WORKERS = Math.min(3, Math.max(1, (typeof navigator === "object" ? navigator.hardwareConcurrency || 2 : 2) - 1));

const WORKER_SOURCE = (): string => `
const resize = (${resizeRgba.toString()});
const run = (${runPhotoJob.toString()});
const deps = { resize, canvas: (w, h) => new OffscreenCanvas(w, h) };
self.onmessage = async (e) => {
  const { id, blob, bitmap, job } = e.data;
  let image = bitmap;
  try {
    if (!image) {
      try {
        image = await createImageBitmap(blob, { imageOrientation: "from-image" });
      } catch {
        self.postMessage({ id, undecodable: true });
        return;
      }
    }
    const result = await run(image, blob ? blob.type : "", blob ? blob.size : 0, job, deps);
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message ? err.message : err) });
  } finally {
    if (image && image.close) image.close();
  }
};`;

interface Reply {
  id: number;
  result?: PhotoResult;
  error?: string;
  undecodable?: boolean;
}
interface Slot {
  worker: Worker;
  busy: boolean;
}

let pool: Slot[] | null | false = null; // false: workers do not work here, use the page
const waiting = new Map<number, (r: Reply) => void>();
let nextId = 1;

function workers(): Slot[] | false {
  if (pool !== null) return pool;
  try {
    if (typeof Worker !== "function" || typeof OffscreenCanvas !== "function" || typeof createImageBitmap !== "function") throw new Error("no workers");
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE()], { type: "text/javascript" }));
    pool = Array.from({ length: PHOTO_WORKERS }, () => {
      const worker = new Worker(url);
      worker.onmessage = (e: MessageEvent<Reply>) => {
        waiting.get(e.data.id)?.(e.data);
        waiting.delete(e.data.id);
      };
      worker.onerror = () => {
        // The worker cannot run here (a bundler rewrote the code, or a CSP): answer every open job on the page.
        pool = false;
        for (const [id, done] of waiting) done({ id, error: "worker failed" });
        waiting.clear();
      };
      return { worker, busy: false };
    });
  } catch {
    pool = false;
  }
  return pool;
}

function inWorker(slot: Slot, msg: { blob?: Blob; bitmap?: ImageBitmap; job: PhotoJob }): Promise<Reply> {
  const id = nextId++;
  return new Promise<Reply>((resolve) => {
    waiting.set(id, resolve);
    slot.worker.postMessage({ id, ...msg }, msg.bitmap ? [msg.bitmap] : []);
  });
}

/**
 * One photo per lane at a time (a lane is a worker, or the page): each job holds a full-size
 * decode, so queued jobs wait here instead of piling up in memory. Urgent jobs go first.
 */
const lanes = { free: -1, queue: [] as { urgent: boolean; go: () => void }[] };
async function lane<T>(urgent: boolean, run: () => Promise<T>): Promise<T> {
  if (lanes.free < 0) lanes.free = workers() ? PHOTO_WORKERS : 1;
  if (lanes.free === 0) {
    await new Promise<void>((go) => {
      const at = urgent ? lanes.queue.findIndex((q) => !q.urgent) : -1;
      lanes.queue.splice(at < 0 ? lanes.queue.length : at, 0, { urgent, go });
    });
  } else {
    lanes.free--;
  }
  try {
    return await run();
  } finally {
    const next = lanes.queue.shift();
    if (next) next.go();
    else lanes.free++;
  }
}

function pageCanvas(w: number, h: number): Surface {
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(w, h);
  return Object.assign(document.createElement("canvas"), { width: w, height: h });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("cannot decode image"));
    image.src = src;
  });
}

/** Decode on the page: createImageBitmap first, <img> for what it refuses (HEIC in some Safari versions). */
async function decodeOnPage(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  try {
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    const url = URL.createObjectURL(blob);
    try {
      return await loadImage(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

/**
 * Run a job on a photo: in a worker when the browser has them, else on the page. Throws
 * "undecodable" for files the browser cannot open. `urgent` jobs jump the queue (someone waits for them).
 */
export function processPhoto(blob: Blob, job: PhotoJob, urgent = false): Promise<PhotoResult> {
  return lane(urgent, async () => {
    const slots = workers();
    if (slots) {
      const slot = slots.find((x) => !x.busy) ?? slots[0]!;
      slot.busy = true;
      let reply: Reply;
      try {
        reply = await inWorker(slot, { blob, job });
        if (reply.undecodable) {
          // The worker cannot decode it (HEIC in some Safari versions): decode on the page, resize in the worker.
          const image = await decodeOnPage(blob).catch(() => {
            throw new Error("undecodable");
          });
          const bitmap = image instanceof HTMLImageElement ? await createImageBitmap(image) : image;
          reply = await inWorker(slot, { bitmap, job });
        }
      } finally {
        slot.busy = false;
      }
      if (reply.result) return reply.result;
      if (reply.error !== "worker failed") throw new Error(reply.error ?? "photo processing failed");
    }
    const image = await decodeOnPage(blob).catch(() => {
      throw new Error("undecodable");
    });
    try {
      const w = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
      const h = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
      return await runPhotoJob(Object.assign(image, { width: w, height: h }), blob.type, blob.size, job, { resize: resizeRgba, canvas: pageCanvas });
    } finally {
      if (!(image instanceof HTMLImageElement)) image.close();
    }
  });
}
