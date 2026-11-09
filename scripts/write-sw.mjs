#!/usr/bin/env node
// Writes the service worker into the static export, with this build's files to keep for
// offline use. A new build gives a new sw.js, so browsers pick up the new shell.
//
// Usage: node scripts/write-sw.mjs [out-dir]   (default: packages/client/out)

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.cwd(), process.argv[2] ?? "packages/client/out");

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const statics = walk(join(out, "_next", "static"))
  .filter((p) => !p.endsWith(".map"))
  .map((p) => `/${relative(out, p).split("\\").join("/")}`)
  .sort();
const precache = ["/", "/manifest.json", ...statics];

const hash = createHash("sha256");
for (const path of ["index.html", ...statics.map((s) => s.slice(1))]) hash.update(readFileSync(join(out, path)));
const build = hash.digest("hex").slice(0, 12);

const template = readFileSync(join(here, "sw-template.js"), "utf8");
const sw = template.replace("__BUILD__", build).replace("__PRECACHE__", JSON.stringify(precache));
writeFileSync(join(out, "sw.js"), sw);
console.log(`wrote ${join(out, "sw.js")} (${precache.length} files, build ${build})`);
