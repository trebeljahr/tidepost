import { describe, expect, it } from "vitest";
import { resist, snapIndex } from "./carousel";
import { igTime, viewedOf } from "./viewer";
import type { GridItem, Post } from "../lib/api";

describe("carousel swipe", () => {
  it("stays on a short, slow drag", () => {
    expect(snapIndex(1, -40, 400, 0.1, 3)).toBe(1);
  });
  it("moves one photo on a long drag or a flick, in the drag's direction", () => {
    expect(snapIndex(1, -120, 400, 0, 3)).toBe(2);
    expect(snapIndex(1, 120, 400, 0, 3)).toBe(0);
    expect(snapIndex(1, -30, 400, -0.8, 3)).toBe(2);
  });
  it("never goes past either end", () => {
    expect(snapIndex(0, 300, 400, 1, 3)).toBe(0);
    expect(snapIndex(2, -300, 400, -1, 3)).toBe(2);
  });
  it("resists only past the ends", () => {
    expect(resist(100, 0, 3)).toBe(30);
    expect(resist(-100, 0, 3)).toBe(-100);
    expect(resist(-100, 2, 3)).toBe(-30);
  });
});

const grid = (over: Partial<GridItem> = {}): GridItem => ({ id: "m1", position: 0, mediaType: "CAROUSEL_ALBUM", permalink: "https://instagram.com/p/x", timestamp: "2026-11-01T10:00:00+0000", dhash: null, ...over });

describe("post viewer data", () => {
  it("reads Instagram's +0000 timestamps", () => {
    expect(igTime("2026-11-01T10:00:00+0000")).toBe(Date.UTC(2026, 10, 1, 10) / 1000);
    expect(igTime(null)).toBeNull();
  });
  it("shows every mirrored carousel photo with the caption", () => {
    const v = viewedOf(grid({ caption: "Low tide", children: [{ id: "a", mediaType: "IMAGE" }, { id: "b", mediaType: "VIDEO" }] }), []);
    expect(v.slides.map((s) => [s.src, s.video])).toEqual([
      ["/api/grid/m1/image?n=0", false],
      ["/api/grid/m1/image?n=1", true],
    ]);
    expect(v.caption).toBe("Low tide");
  });
  it("falls back to the cover when the mirror has no children (older Workers)", () => {
    const v = viewedOf(grid({ mediaType: "IMAGE" }), []);
    expect(v.slides.map((s) => s.src)).toEqual(["/api/grid/m1/image"]);
    expect(v.caption).toBeNull();
  });
  it("prefers the photos and alt text of the tidepost post it was published from", () => {
    const item = { id: "i1", position: 0, width: 1080, height: 1350, bytes: 9, altText: "A heron", dhash: "ab", hasPhoto: true, original: null, cropOffset: null };
    const post = { id: "p1", caption: "From tidepost", publishedAt: 5, items: [item] } as unknown as Post;
    const v = viewedOf(grid({ postId: "p1", caption: null }), [post]);
    expect(v.slides).toEqual([{ key: "i1", src: "/api/items/i1/image?v=9.ab", alt: "A heron", video: false }]);
    expect(v.caption).toBe("From tidepost");
    expect(v.ratio).toBe(0.8);
  });
});
