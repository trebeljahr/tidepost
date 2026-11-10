#!/usr/bin/env node
// Writes every tidepost icon file from the one drawing in packages/shared/src/icon.ts.
// Run after changing the drawing: `pnpm run icons` (builds shared first). The outputs
// are committed, so builds and deploys do not need sharp.

import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { iconSvg } = createRequire(import.meta.url)(join(root, "packages/shared/dist/icon.js"));

const rounded = iconSvg();
// iOS and Android round or mask the corners themselves, so these fill the square.
const square = iconSvg({ radius: 0 });
// Android may cut a maskable icon down to a circle of 80% of its width.
const maskable = iconSvg({ radius: 0, scale: 0.8 });

const png = (svg, size) => sharp(Buffer.from(svg), { density: (72 * size) / 64 }).resize(size, size).png({ compressionLevel: 9 }).toBuffer();

const files = {
  "packages/client/public/icon.svg": rounded,
  "packages/client/public/apple-touch-icon.png": () => png(square, 180),
  "packages/client/public/icon-192.png": () => png(rounded, 192),
  "packages/client/public/icon-512.png": () => png(rounded, 512),
  "packages/client/public/icon-maskable-512.png": () => png(maskable, 512),
  "site/public/favicon.svg": rounded,
  "site/public/apple-touch-icon.png": () => png(square, 180),
};

for (const [path, content] of Object.entries(files)) {
  const out = join(root, path);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, typeof content === "string" ? `${content}\n` : await content());
  console.log(`wrote ${path}`);
}
