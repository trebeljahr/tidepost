import { describe, expect, it } from "vitest";
import { TILE_WIDTH, tileUrl } from "./api";

describe("tileUrl", () => {
  it("asks for a tile-sized copy, after any query the URL already has", () => {
    expect(tileUrl("/api/grid/g1/image")).toBe(`/api/grid/g1/image?w=${TILE_WIDTH}`);
    expect(tileUrl("/api/items/i1/image?v=12.ab")).toBe(`/api/items/i1/image?v=12.ab&w=${TILE_WIDTH}`);
  });

  it("leaves photos still on this device and empty sources alone", () => {
    expect(tileUrl("blob:https://x/1")).toBe("blob:https://x/1");
    expect(tileUrl("")).toBe("");
  });
});
