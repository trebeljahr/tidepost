import { afterEach, describe, expect, it } from "vitest";
import { currentPath, href, setHashBase, setPathBase } from "./api";

const at = (pathname: string, hash = ""): { pathname: string; hash: string } => ({ pathname, hash });

afterEach(() => setHashBase("#"));

describe("hash routes (default)", () => {
  it("links and reads the hash", () => {
    expect(href("/settings")).toBe("#/settings");
    expect(currentPath(at("/", "#/post/abc"))).toBe("/post/abc");
  });

  it("stays under a host's hash prefix", () => {
    setHashBase("#/posts");
    expect(href("/settings")).toBe("#/posts/settings");
    expect(currentPath(at("/", "#/posts/settings"))).toBe("/settings");
    expect(currentPath(at("/", "#/applications"))).toBe("");
  });
});

describe("path routes", () => {
  it("links under the path prefix", () => {
    setPathBase("/posts/");
    expect(href("/settings")).toBe("/posts/settings");
    expect(href("/")).toBe("/posts");
  });

  it("reads the path, not the hash", () => {
    setPathBase("/posts");
    expect(currentPath(at("/posts/post/abc", "#/settings"))).toBe("/post/abc");
    expect(currentPath(at("/posts"))).toBe("/");
    expect(currentPath(at("/posts/"))).toBe("/");
    expect(currentPath(at("/postsx"))).toBe("");
    expect(currentPath(at("/applications"))).toBe("");
  });

  it("owns the whole site at the root", () => {
    setPathBase("/");
    expect(href("/")).toBe("/");
    expect(href("/grid")).toBe("/grid");
    expect(currentPath(at("/grid"))).toBe("/grid");
    expect(currentPath(at("/"))).toBe("/");
  });

  it("goes back to hashes when a host sets a hash base again", () => {
    setPathBase("/posts");
    setHashBase("#");
    expect(href("/grid")).toBe("#/grid");
  });
});
