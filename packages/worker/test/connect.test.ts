// "Connect an app" on top of the pairing flow: apps ask for scopes, the person allows on a page.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { secretSetting } from "../src/settings";
import { hmac, sha256 } from "../src/util";

const E = env as unknown as Env;
const SELF = (exports as unknown as { default: Fetcher }).default;
const BASE = "https://tp.example";

async function cookie(): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return `tp_session=${exp}.${await hmac(await secretSetting(E, "session_secret"), `s.${exp}`)}`;
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  SELF.fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function start(name: string, scopes?: string[]) {
  const res = await post("/api/pair/start", scopes ? { name, scopes } : { name });
  expect(res.status).toBe(200);
  return (await res.json()) as { deviceCode: string; userCode: string; verifyUrl: string };
}

const poll = (deviceCode: string) => post("/api/pair/poll", { deviceCode });

describe("connect an app", () => {
  it("an app asks for approve; the person sees it in plain words and allows; the token works once", async () => {
    const s = await start("HQ on the Mac", ["approve"]);
    expect(s.verifyUrl).toBe(`${BASE}/#/connect/${s.userCode}`);
    expect(await (await poll(s.deviceCode)).json()).toEqual({ status: "pending" });

    const c = await cookie();
    const info = await SELF.fetch(`${BASE}/api/pair/${s.userCode.toLowerCase()}`, { headers: { cookie: c } });
    expect(await info.json()).toMatchObject({ name: "HQ on the Mac", scopes: ["approve"], scopeText: ["edit, approve and publish your posts"], status: "pending" });
    expect((await post("/api/pair/allow", { userCode: s.userCode }, { cookie: c, origin: BASE })).status).toBe(200);

    const got = await poll(s.deviceCode);
    const { token, scopes } = (await got.json()) as { token: string; scopes: string[] };
    expect(scopes).toEqual(["approve"]);
    expect((await SELF.fetch(`${BASE}/api/posts`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect((await poll(s.deviceCode)).status).toBe(410);
    expect(await E.DB.prepare("SELECT scopes FROM api_tokens WHERE token_hash = ?").bind(await sha256(token)).first("scopes")).toBe("approve");
  });

  it("AI helpers that ask for nothing still get suggest and land in Settings", async () => {
    const s = await start("claude helper");
    expect(s.verifyUrl).toContain("/#/pair/");
    await post("/api/pair/allow", { userCode: s.userCode }, { cookie: await cookie(), origin: BASE });
    expect(((await (await poll(s.deviceCode)).json()) as { scopes: string[] }).scopes).toEqual(["suggest"]);
  });

  it("deny: the app hears no and no token is made", async () => {
    const s = await start("Script", ["read"]);
    const before = await E.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens").first("n");
    expect((await post("/api/pair/deny", { userCode: s.userCode }, { cookie: await cookie(), origin: BASE })).status).toBe(200);
    expect((await poll(s.deviceCode)).status).toBe(403);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens").first("n")).toBe(before);
  });

  it("only a signed-in person on this site can see, allow or deny", async () => {
    const s = await start("HQ", ["approve"]);
    expect((await SELF.fetch(`${BASE}/api/pair/${s.userCode}`)).status).toBe(401);
    const t = "tp_test_approve_token_for_connect";
    await E.DB.prepare("INSERT INTO api_tokens (id, name, token_hash, scopes, created_at) VALUES ('x', 'x', ?, 'approve', 0)").bind(await sha256(t)).run();
    expect((await post("/api/pair/allow", { userCode: s.userCode }, { authorization: `Bearer ${t}` })).status).toBe(403);
    expect((await post("/api/pair/allow", { userCode: s.userCode }, { cookie: await cookie(), origin: "https://evil.example" })).status).toBe(403);
    expect(await (await poll(s.deviceCode)).json()).toEqual({ status: "pending" });
  });

  it("rejects unknown scopes", async () => {
    expect((await post("/api/pair/start", { name: "x", scopes: ["admin"] })).status).toBe(400);
    expect((await post("/api/pair/start", { name: "x", scopes: ["read", "admin"] })).status).toBe(400);
    expect((await post("/api/pair/start", { name: "x", scopes: [] })).status).toBe(400);
  });
});
