// Photo preparation, the same steps the tidepost editor does in the browser: center-crop to the
// post's shape, at most 1080 px wide, JPEG of at most 8 MB, and a 64-bit dHash for the duplicate
// check. Also a kept copy (short side 1440 px) so the crop can still be moved in the editor.
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import sharp from "sharp";

export const ASPECTS = { "4:5": 4 / 5, "1:1": 1, "1.91:1": 1.91 };
export const OUTPUT_WIDTH = 1080;
export const SOURCE_SHORT_SIDE = 1440;
export const MAX_BYTES = 8 * 1024 * 1024;
export const MAX_ITEMS = 20;
export const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif", ".tif", ".tiff", ".heic", ".heif"]);

export const isImagePath = (path) => IMAGE_EXTENSIONS.has(extname(path).toLowerCase());

/** Size after EXIF rotation, without decoding the whole image. */
export async function orientedSize(path) {
  const meta = await sharp(path).metadata();
  const swap = (meta.orientation ?? 1) >= 5;
  return { width: swap ? meta.height : meta.width, height: swap ? meta.width : meta.height };
}

/** "auto": 1.91:1 when most photos are clearly landscape, otherwise 4:5 (the taller feed tile). */
export async function chooseAspect(paths) {
  let wide = 0;
  for (const p of paths) {
    const size = await orientedSize(p).catch(() => null); // unreadable files fail later, one by one
    if (size && size.width / size.height > 1.3) wide++;
  }
  return wide > paths.length / 2 ? "1.91:1" : "4:5";
}

/** The centered crop box of `aspect` (width / height) in a `w`×`h` image. */
export function centerCrop(w, h, aspect) {
  const ratio = ASPECTS[aspect];
  if (!ratio) throw new Error(`Unknown shape ${aspect}. Use 4:5, 1:1 or 1.91:1.`);
  let cw = w;
  let ch = Math.round(w / ratio);
  if (ch > h) {
    ch = h;
    cw = Math.round(h * ratio);
  }
  return { left: Math.floor((w - cw) / 2), top: Math.floor((h - ch) / 2), width: cw, height: ch };
}

/** dHash as the browser computes it: 9×8 greyscale, each pixel brighter than its right neighbour → 1. */
export async function dhash(input) {
  const { data } = await sharp(input).resize(9, 8, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const grey = (x, y) => {
    const i = (y * 9 + x) * 3;
    return data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
  };
  let hex = "";
  for (let y = 0; y < 8; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) byte = (byte << 1) | (grey(x, y) > grey(x + 1, y) ? 1 : 0);
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Bits that differ between two dHashes; 6 or fewer means "looks like the same photo" in tidepost. */
export function hamming(a, b) {
  let d = 0;
  for (let i = 0; i < 16; i++) {
    let x = Number.parseInt(a[i], 16) ^ Number.parseInt(b[i], 16);
    while (x) {
      d += x & 1;
      x >>= 1;
    }
  }
  return d;
}

/**
 * Prepare one photo for upload.
 * @returns {Promise<{jpeg: Buffer, width: number, height: number, dhash: string, original: Buffer}>}
 */
export async function preparePhoto(path, aspect) {
  const input = await readFile(path).catch((e) => {
    throw new Error(`Cannot read ${path}: ${e.code === "ENOENT" ? "no such file" : e.message}`);
  });
  let rotated;
  try {
    // Apply the EXIF rotation once; every later step works on upright pixels.
    rotated = await sharp(input).rotate().toBuffer({ resolveWithObject: true });
  } catch {
    throw new Error(`${path} is not an image this tool can open. Supported: JPEG, PNG, WebP, AVIF, TIFF${sharp.format.heif?.input?.file ? ", HEIC" : ""}.`);
  }
  const { width: w, height: h } = rotated.info;
  const box = centerCrop(w, h, aspect);
  const width = Math.min(OUTPUT_WIDTH, box.width);
  const height = Math.round((box.height * width) / box.width);
  const cropped = sharp(rotated.data).extract(box).resize(width, height);
  let quality = 90;
  let jpeg = await cropped.clone().jpeg({ quality, mozjpeg: true }).toBuffer();
  while (jpeg.length > MAX_BYTES && quality > 50) {
    quality -= 10;
    jpeg = await cropped.clone().jpeg({ quality, mozjpeg: true }).toBuffer();
  }
  if (jpeg.length > MAX_BYTES) throw new Error(`${path} stays over 8 MB as JPEG.`);
  const scale = Math.min(1, SOURCE_SHORT_SIDE / Math.min(w, h));
  const original = await sharp(rotated.data)
    .resize(Math.round(w * scale), Math.round(h * scale))
    .jpeg({ quality: 90 })
    .toBuffer();
  return { jpeg, width, height, dhash: await dhash(jpeg), original };
}
