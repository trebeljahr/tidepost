import { ASPECTS } from "@starter/shared/limits";
import { describe, expect, it } from "vitest";
import { MIN_CROP_WIDTH, cropBox, cropFromBox, cropHeaders, maxZoom, moveCrop, resizeCrop, zoomCrop, zoomTo } from "./image";

const landscape = { w: 2000, h: 1350 };
const ratioOf = (b: { w: number; h: number }) => b.w / b.h;

describe("cropBox", () => {
  it("keeps the old full-size box when there is no zoom", () => {
    expect(cropBox({ ...landscape, offset: 0 }, "4:5")).toEqual({ x: 0, y: 0, w: 1080, h: 1350 });
    expect(cropBox({ ...landscape, offset: 1 }, "4:5")).toEqual({ x: 920, y: 0, w: 1080, h: 1350 });
    expect(cropBox({ w: 1350, h: 2000, offset: 0.5 }, "1.91:1")).toMatchObject({ x: 0, w: 1350, h: 707 });
  });

  it("shrinks with zoom and moves along both sides", () => {
    const b = cropBox({ ...landscape, offset: 0, zoom: 2, cross: 1 }, "1:1");
    expect(b).toEqual({ x: 0, y: 675, w: 675, h: 675 });
  });

  it("never zooms past the smallest box", () => {
    expect(cropBox({ ...landscape, offset: 0.5, zoom: 50 }, "4:5").w).toBe(MIN_CROP_WIDTH);
    expect(maxZoom({ w: 400, h: 500 }, "4:5")).toBe(1);
  });
});

describe("crop gestures", () => {
  const start = { ...landscape, offset: 0.5, zoom: 1.5, cross: 0.5 };

  it("round-trips a box through cropFromBox", () => {
    const b = cropBox(start, "4:5");
    const again = cropBox({ ...landscape, ...cropFromBox(landscape, "4:5", b) }, "4:5");
    expect(again).toEqual(b);
  });

  it("moves and stops at the edges", () => {
    const moved = cropBox({ ...landscape, ...moveCrop(start, "4:5", -5000, 5000) }, "4:5");
    expect(moved.x).toBe(0);
    expect(moved.y + moved.h).toBe(landscape.h);
  });

  it("resizes from a corner, keeps the opposite corner and the shape", () => {
    const b = cropBox(start, "4:5");
    const c = cropBox({ ...landscape, ...resizeCrop(start, "4:5", "se", b.x + b.w + 100, b.y + b.h + 100) }, "4:5");
    expect(c.x).toBe(b.x);
    expect(c.y).toBe(b.y);
    expect(c.w).toBeGreaterThan(b.w);
    expect(ratioOf(c)).toBeCloseTo(ASPECTS["4:5"], 2);
  });

  it("resizing stops at the photo's edge and at the smallest box", () => {
    const b = cropBox(start, "4:5");
    const big = cropBox({ ...landscape, ...resizeCrop(start, "4:5", "nw", -9999, -9999) }, "4:5");
    expect(big.x + big.w).toBe(b.x + b.w);
    expect(big.y).toBe(0);
    const small = cropBox({ ...landscape, ...resizeCrop(start, "4:5", "nw", b.x + b.w, b.y + b.h) }, "4:5");
    expect(small.w).toBe(MIN_CROP_WIDTH);
  });

  it("pinches around the centre", () => {
    const b = cropBox(start, "4:5");
    const z = cropBox({ ...landscape, ...zoomCrop(start, "4:5", 1.25) }, "4:5");
    expect(z.w).toBeLessThan(b.w);
    expect(z.x + z.w / 2).toBeCloseTo(b.x + b.w / 2, -1);
    expect(zoomTo(start, "4:5", 1).zoom).toBe(1);
  });

  it("sends the crop as headers", () => {
    expect(cropHeaders({ offset: 0.25 })).toEqual({ "x-crop-offset": "0.25", "x-crop-zoom": "1", "x-crop-cross": "0.5" });
  });
});
