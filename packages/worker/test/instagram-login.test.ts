import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { authorizeUrl, handleCallback, handleDataDeletion, handleDeauthorize, parseSignedRequest } from "../src/instagram-login";
import { b64url } from "../src/util";

const base = env as unknown as Env;
const E: Env = { ...base, IG_APP_ID: "123456", IG_APP_SECRET: "app-secret-xyz", GRAPH_BASE: "https://graph.test/v27.0", IG_API_BASE: "https://api.ig.test" };
const ORIGIN = "https://tp.example";

const setting = async (k: string) => (await E.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(k).first<{ value: string }>())?.value ?? null;

async function signed(payload: object, secret = "app-secret-xyz"): Promise<string> {
  const p = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(p)))}.${p}`;
}

beforeEach(async () => {
  await E.DB.exec("DELETE FROM settings; DELETE FROM challenges; DELETE FROM grid;");
});
afterEach(() => vi.restoreAllMocks());

describe("Connect Instagram", () => {
  it("builds the authorize URL with a single-use state", async () => {
    const url = new URL(await authorizeUrl(E, new Request(`${ORIGIN}/api/instagram/connect`)));
    expect(url.origin + url.pathname).toBe("https://www.instagram.com/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("123456");
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/instagram/callback`);
    expect(url.searchParams.get("scope")).toBe("instagram_business_basic,instagram_business_content_publish");
    const state = url.searchParams.get("state")!;
    expect(await E.DB.prepare("SELECT kind FROM challenges WHERE id = ?").bind(state).first()).toEqual({ kind: "ig" });
  });

  it("refuses a callback whose state did not start here", async () => {
    const res = await handleCallback(E, new Request(`${ORIGIN}/api/instagram/callback?code=abc&state=forged`));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("ig_error=");
    expect(await setting("ig_token")).toBeNull();
  });

  it("swaps the code for a long-lived token and stores the account", async () => {
    const url = new URL(await authorizeUrl(E, new Request(`${ORIGIN}/api/instagram/connect`)));
    const state = url.searchParams.get("state")!;
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const u = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${u.origin}${u.pathname}`);
      if (u.pathname === "/oauth/access_token") {
        const form = init?.body as FormData;
        expect(form.get("code")).toBe("thecode");
        expect(form.get("redirect_uri")).toBe(`${ORIGIN}/api/instagram/callback`);
        return Response.json({ data: [{ access_token: "SHORT", user_id: "1784", permissions: "instagram_business_basic" }] });
      }
      if (u.pathname === "/access_token") {
        expect(u.searchParams.get("grant_type")).toBe("ig_exchange_token");
        expect(u.searchParams.get("access_token")).toBe("SHORT");
        return Response.json({ access_token: "LONG-TOKEN", token_type: "bearer", expires_in: 5183944 });
      }
      if (u.pathname === "/v27.0/me") return Response.json({ user_id: "1784", username: "rico" });
      throw new Error(`unexpected ${u}`);
    });
    const res = await handleCallback(E, new Request(`${ORIGIN}/api/instagram/callback?code=thecode%23_&state=${state}`));
    expect(res.headers.get("location")).toBe(`${ORIGIN}/?ig=connected#/settings`);
    expect(await setting("ig_token")).toBe("LONG-TOKEN");
    expect(await setting("ig_username")).toBe("rico");
    expect(calls).toEqual(["POST https://api.ig.test/oauth/access_token", "GET https://graph.test/access_token", "GET https://graph.test/v27.0/me"]);
    // The state is single use.
    const again = await handleCallback(E, new Request(`${ORIGIN}/api/instagram/callback?code=thecode&state=${state}`));
    expect(again.headers.get("location")).toContain("ig_error=");
  });

  it("does not leak the app secret in error messages", async () => {
    const url = new URL(await authorizeUrl(E, new Request(`${ORIGIN}/api/instagram/connect`)));
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ error_message: "bad secret app-secret-xyz" }, { status: 400 }));
    const res = await handleCallback(E, new Request(`${ORIGIN}/api/instagram/callback?code=x&state=${url.searchParams.get("state")}`));
    expect(decodeURIComponent(res.headers.get("location")!)).not.toContain("app-secret-xyz");
  });
});

describe("Meta callbacks", () => {
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ ig_token: "T", ig_user_id: "1784", ig_username: "rico" })) {
      await E.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(k, v).run();
    }
  });

  const post = async (body: string) => {
    const form = new FormData();
    form.set("signed_request", body);
    return new Request(`${ORIGIN}/api/instagram/data-deletion`, { method: "POST", body: form });
  };

  it("verifies the signed_request", async () => {
    expect(await parseSignedRequest(E, await signed({ user_id: "1784" }))).toEqual({ user_id: "1784" });
    expect(await parseSignedRequest(E, await signed({ user_id: "1784" }, "wrong"))).toBeNull();
  });

  it("deletes the account on a valid data-deletion request and returns a confirmation", async () => {
    const res = await handleDataDeletion(E, await post(await signed({ user_id: "1784" })));
    const body = (await res.json()) as { url: string; confirmation_code: string };
    expect(body.url).toBe(`${ORIGIN}/privacy/#deletion`);
    expect(body.confirmation_code).toBeTruthy();
    expect(await setting("ig_token")).toBeNull();
  });

  it("ignores forged or foreign deauthorize requests", async () => {
    expect((await handleDeauthorize(E, await post(await signed({ user_id: "1784" }, "wrong")))).status).toBe(400);
    await handleDeauthorize(E, await post(await signed({ user_id: "999" })));
    expect(await setting("ig_token")).toBe("T");
    await handleDeauthorize(E, await post(await signed({ user_id: "1784" })));
    expect(await setting("ig_token")).toBeNull();
  });
});
