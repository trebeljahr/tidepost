import { describe, expect, it } from "vitest";
import { resizeRgba } from "./resample";

/** An RGBA image from a function of (x, y) → grey level. */
function image(w: number, h: number, grey: (x: number, y: number) => number): Uint8ClampedArray {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = grey(x, y);
      px[i + 3] = 255;
    }
  return px;
}
const at = (px: Uint8ClampedArray, w: number, x: number, y: number): number => px[(y * w + x) * 4]!;

describe("resizeRgba", () => {
  it("keeps a flat colour exactly flat, alpha opaque", () => {
    const src = new Uint8ClampedArray(400 * 300 * 4);
    for (let i = 0; i < src.length; i += 4) src.set([200, 100, 50, 255], i);
    const out = resizeRgba(src, 400, 300, 123, 77);
    for (let i = 0; i < out.length; i += 4) expect([...out.subarray(i, i + 4)]).toEqual([200, 100, 50, 255]);
  });

  it("averages detail finer than the new size instead of skipping pixels", () => {
    // 1 px stripes shrunk 3×: a 2×2 canvas filter picks stripes and gives black or white; a filter gives grey.
    const out = resizeRgba(
      image(300, 300, (x) => (x % 2 ? 255 : 0)),
      300,
      300,
      100,
      100,
    );
    for (let x = 5; x < 95; x++) expect(Math.abs(at(out, 100, x, 50) - 128)).toBeLessThan(12);
  });

  it("keeps an edge sharp: a hard step stays within about two pixels", () => {
    const out = resizeRgba(
      image(600, 10, (x) => (x < 300 ? 0 : 255)),
      600,
      10,
      200,
      10,
    );
    expect(at(out, 200, 97, 5)).toBeLessThan(10);
    expect(at(out, 200, 102, 5)).toBeGreaterThan(245);
  });

  it("reads a part of a larger image", () => {
    // Left half black, right half white: resizing only the right half gives white.
    const big = image(400, 200, (x) => (x < 200 ? 0 : 255));
    const out = resizeRgba(big, 200, 200, 50, 50, undefined, { x: 200, y: 0, stride: 400 });
    expect(Math.min(...[...out].filter((_, i) => i % 4 === 0))).toBe(255);
  });
});
