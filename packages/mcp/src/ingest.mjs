// Turning a folder of photos into a plan of posts. Pure planning: nothing is uploaded here.
import { readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { MAX_ITEMS, isImagePath } from "./images.mjs";

const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

async function imagesIn(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && !e.name.startsWith(".") && isImagePath(e.name))
    .map((e) => e.name)
    .sort(byName)
    .map((n) => join(dir, n));
}

/** Split a group with more photos than a carousel holds into numbered parts. */
function chunk(group) {
  if (group.images.length <= MAX_ITEMS) return [group];
  const parts = [];
  for (let i = 0; i < group.images.length; i += MAX_ITEMS) {
    parts.push({ ...group, name: `${group.name} (part ${parts.length + 1})`, images: group.images.slice(i, i + MAX_ITEMS) });
  }
  return parts;
}

/**
 * Plan posts from a folder.
 * - "subfolder": each subfolder with photos is one post (photos in name order); loose photos in the folder itself are one post each.
 * - "folder": every photo in the folder (not subfolders) is one post.
 * - "each": every photo in the folder is its own post.
 * - explicit `groups` ([{images: [...], name?, suggestion?, altTexts?}]) win over groupBy; paths may be relative to the folder.
 * @returns {Promise<{name: string, images: string[], suggestion?: string, altTexts?: string[]}[]>}
 */
export async function planFolder(folder, { groupBy = "subfolder", groups } = {}) {
  const root = resolve(folder);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`${folder} is not a folder.`);

  if (groups?.length) {
    const out = [];
    for (const [i, g] of groups.entries()) {
      const images = g.images.map((p) => (isAbsolute(p) ? p : join(root, p)));
      for (const p of images) {
        const s = await stat(p).catch(() => null);
        if (!s?.isFile()) throw new Error(`Group ${i + 1}: ${p} does not exist.`);
        if (!isImagePath(p)) throw new Error(`Group ${i + 1}: ${p} is not a photo (JPEG, PNG, WebP, AVIF, TIFF or HEIC).`);
      }
      if (!images.length) throw new Error(`Group ${i + 1} has no photos.`);
      if (images.length > MAX_ITEMS) throw new Error(`Group ${i + 1} has ${images.length} photos; a post holds ${MAX_ITEMS}.`);
      out.push({ name: g.name || `Group ${i + 1}`, images, suggestion: g.suggestion, altTexts: g.altTexts });
    }
    return out;
  }

  const loose = await imagesIn(root);
  if (groupBy === "each") return loose.map((p) => ({ name: basename(p), images: [p] }));
  if (groupBy === "folder") return loose.length ? chunk({ name: basename(root), images: loose }) : [];
  if (groupBy !== "subfolder") throw new Error(`groupBy must be "subfolder", "folder" or "each".`);

  const out = [];
  const subs = (await readdir(root, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort(byName);
  for (const sub of subs) {
    const images = await imagesIn(join(root, sub));
    if (images.length) out.push(...chunk({ name: sub, images }));
  }
  for (const p of loose) out.push({ name: basename(p), images: [p] });
  return out;
}
