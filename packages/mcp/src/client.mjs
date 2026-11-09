// A small tidepost API client with exactly the calls this server needs. There is no call for
// writing a caption, approving or publishing, and the token it asks for (read + drafts) could not
// make one anyway.
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const SCOPES = ["read", "drafts"];

export const defaultConfigPath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "tidepost-mcp", "config.json");

export class TidepostError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function loadConfig(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
}

async function saveConfig(path, cfg) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600); // also when the file existed with wider permissions
}

export class TidepostClient {
  /** @param {{url: string, name?: string, configPath?: string, fetch?: typeof fetch}} opts */
  constructor({ url, name = "tidepost-mcp", configPath = defaultConfigPath(), fetch: f = fetch }) {
    this.origin = new URL(url).origin;
    this.name = name;
    this.configPath = configPath;
    this.fetch = f;
    this.token = null;
    /** A pairing in progress: {userCode, verifyUrl, deviceCode, expiresAt, interval, promise}. */
    this.pairing = null;
  }

  async loadToken() {
    if (this.token) return this.token;
    this.token = (await loadConfig(this.configPath))[this.origin]?.token ?? null;
    return this.token;
  }

  async saveToken(token) {
    const cfg = await loadConfig(this.configPath);
    if (token) cfg[this.origin] = { token, savedAt: new Date().toISOString() };
    else delete cfg[this.origin];
    await saveConfig(this.configPath, cfg);
    this.token = token;
  }

  async raw(path, { method = "GET", json, body, headers = {}, auth = true } = {}) {
    const h = { "user-agent": "tidepost-mcp", ...headers };
    if (auth) {
      const token = await this.loadToken();
      if (!token) throw new TidepostError("Not connected to tidepost yet. Call the connect tool first.", 401);
      h.authorization = `Bearer ${token}`;
    }
    if (json !== undefined) h["content-type"] = "application/json";
    let res;
    try {
      res = await this.fetch(this.origin + path, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body });
    } catch (e) {
      throw new TidepostError(`Cannot reach ${this.origin}: ${e.message}`, 0);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.status === 401 && auth) {
      await this.saveToken(null);
      throw new TidepostError("tidepost no longer accepts this server's token (revoked in Settings → Connected apps?). Call connect to pair again.", 401);
    }
    if (!res.ok) throw new TidepostError(data?.error ?? `HTTP ${res.status}`, res.status);
    return data;
  }

  // Pairing, the way a TV app signs in: the person checks the code and clicks Allow.

  /** Start pairing, or return the one in progress. Polls in the background until allowed. */
  async startPairing() {
    if (this.pairing && this.pairing.expiresAt > Date.now()) return this.pairing;
    const start = await this.raw("/api/pair/start", { method: "POST", json: { name: this.name, scopes: SCOPES }, auth: false });
    const pairing = {
      userCode: start.userCode,
      verifyUrl: start.verifyUrl,
      expiresAt: Date.now() + (start.expiresIn ?? 600) * 1000,
      status: "pending",
      error: null,
    };
    pairing.promise = this.pollPairing(start.deviceCode, (start.interval ?? 3) * 1000, pairing);
    pairing.promise.catch(() => undefined);
    this.pairing = pairing;
    return pairing;
  }

  async pollPairing(deviceCode, intervalMs, pairing) {
    while (Date.now() < pairing.expiresAt) {
      await new Promise((r) => setTimeout(r, intervalMs));
      let r;
      try {
        r = await this.raw("/api/pair/poll", { method: "POST", json: { deviceCode }, auth: false });
      } catch (e) {
        if (e.status === 0) continue; // a dropped connection: keep waiting
        pairing.status = "failed";
        pairing.error = e.message;
        if (this.pairing === pairing) this.pairing = null;
        throw e;
      }
      if (r?.status === "allowed" && r.token) {
        await this.saveToken(r.token);
        pairing.status = "allowed";
        if (this.pairing === pairing) this.pairing = null;
        return r.token;
      }
    }
    pairing.status = "failed";
    pairing.error = "The pairing code expired. Call connect again for a new one.";
    if (this.pairing === pairing) this.pairing = null;
    throw new Error(pairing.error);
  }

  // The calls this server makes.

  listPosts() {
    return this.raw("/api/posts");
  }

  getPost(id) {
    return this.raw(`/api/posts/${encodeURIComponent(id)}`);
  }

  /** A new empty draft in this shape. No caption: captions are the person's to write. */
  createDraft(aspect) {
    return this.raw("/api/posts", { method: "POST", json: { aspect } });
  }

  addPhoto(postId, photo, altText = "") {
    return this.raw(`/api/posts/${encodeURIComponent(postId)}/items`, {
      method: "POST",
      body: photo.jpeg,
      headers: { "content-type": "image/jpeg", "x-dhash": photo.dhash, "x-alt-text": encodeURIComponent(altText.slice(0, 1000)), "x-crop-offset": "0.5" },
    });
  }

  /** The kept copy, so the person can move the crop in the editor later. */
  putOriginal(itemId, original) {
    return this.raw(`/api/items/${encodeURIComponent(itemId)}/original`, { method: "PUT", body: original, headers: { "content-type": "image/jpeg", "x-crop-offset": "0.5" } });
  }

  /** Shown next to the caption in the editor; used only if the person takes it. */
  setSuggestion(postId, suggestion) {
    return this.raw(`/api/posts/${encodeURIComponent(postId)}/suggestion`, { method: "PUT", json: { suggestion } });
  }
}
