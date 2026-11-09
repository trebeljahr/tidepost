import { describe, expect, it } from "vitest";
import { ApiError, NetworkError } from "./api";
import { describeError } from "./toast";

describe("describeError", () => {
  it("names a full photo store and keeps the Worker's advice", () => {
    const text = describeError(new ApiError(507, "Photo storage is full: 500 MB of 500 MB used. Publish or delete drafts first."), "Upload");
    expect(text.title).toBe("Upload: photo storage is full");
    expect(text.description).toMatch(/Publish or delete drafts/);
  });

  it("names the post limit", () => {
    expect(describeError(new ApiError(429, "There are already 200 unpublished posts.")).title).toBe("Too many unpublished posts");
  });

  it("says when the connection is gone", () => {
    expect(describeError(new NetworkError("offline"), "Saving").title).toBe("No connection");
    expect(describeError(new TypeError("Failed to fetch")).title).toBe("No connection");
  });

  it("drops a bare status as the description", () => {
    expect(describeError(new ApiError(500, "HTTP 500")).description).toBeUndefined();
  });
});
