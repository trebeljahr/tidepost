#!/usr/bin/env node
// tidepost-helper: answers the Suggest button of your tidepost with an AI CLI you are already
// signed in to. Default: Claude Code (`claude -p`), so suggestions run on your own subscription.
//
//   npx tidepost-helper https://posts.example.com
//
// First run: it shows a code; type it in tidepost under Settings → AI → Paired helper and click
// Allow. The token it gets has only the `suggest` scope: it can take suggestion requests and write
// back one answer per request. It cannot read your other posts, change captions, approve or publish.
//
// Protocol (also in tidepost's README, "Paired helpers"):
//   POST /api/pair/start {name}            → {deviceCode, userCode, verifyUrl, interval}
//   POST /api/pair/poll  {deviceCode}      → {status: "pending"} | {status: "allowed", token}
//   GET  /api/suggest/next?wait=25          → 204, or a job {id, mode, system, prompt, schema, photos: [{id, url}]}
//   POST /api/suggest/requests/:id/result   {text} | {result} | {error}
//   POST /api/suggest/heartbeat             keeps "helper online" lit while a job runs
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";

const HELP = `Usage: tidepost-helper <tidepost url> [options]

Options:
  --cmd "<command>"   Run this instead of Claude Code. It gets the prompt on stdin, runs in a
                      folder with the photos (photo-1.jpg, …; also listed in $TIDEPOST_PHOTOS)
                      and prints its answer on stdout.
  --name "<name>"     Name shown in tidepost (default: this computer's name).
  --once              Answer one request, then exit.
  --forget            Delete the saved token for this tidepost and exit.
  -h, --help          Show this help.`;

const DEFAULT_CMD = ["claude", "-p", "--output-format", "text", "--allowedTools", "Read"];
const JOB_TIMEOUT_MS = 180_000;
const CONFIG = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "tidepost-helper", "config.json");

function parseArgs(argv) {
  const out = { url: null, cmd: null, name: null, once: false, forget: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      console.log(HELP);
      process.exit(0);
    } else if (a === "--cmd") out.cmd = argv[++i];
    else if (a === "--name") out.name = argv[++i];
    else if (a === "--once") out.once = true;
    else if (a === "--forget") out.forget = true;
    else if (!out.url) out.url = a;
    else fail(`Unknown argument: ${a}\n\n${HELP}`);
  }
  if (!out.url) fail(HELP);
  try {
    out.origin = new URL(out.url).origin;
  } catch {
    fail(`Not a URL: ${out.url}`);
  }
  return out;
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const log = (msg) => console.log(`[${new Date().toLocaleTimeString()}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loadConfig() {
  try {
    return JSON.parse(await readFile(CONFIG, "utf8"));
  } catch {
    return {};
  }
}

async function saveConfig(cfg) {
  await mkdir(join(CONFIG, ".."), { recursive: true });
  await writeFile(CONFIG, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  await chmod(CONFIG, 0o600);
}

async function request(origin, path, { token, method = "GET", body } = {}) {
  const headers = { "user-agent": "tidepost-helper" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

async function pair(origin, name) {
  const start = await request(origin, "/api/pair/start", { method: "POST", body: { name } });
  if (start.status !== 200) fail(`Could not start pairing: ${start.data?.error ?? `HTTP ${start.status}`}`);
  const { deviceCode, userCode, verifyUrl, interval } = start.data;
  console.log(`\n  Pair this helper with tidepost.\n\n  Code:  ${userCode}\n\n  Open ${verifyUrl}\n  (or Settings → AI → Paired helper), check that the code matches, and click Allow.\n`);
  for (;;) {
    await sleep((interval ?? 3) * 1000);
    const r = await request(origin, "/api/pair/poll", { method: "POST", body: { deviceCode } });
    if (r.status === 200 && r.data?.status === "allowed") return r.data.token;
    if (r.status !== 200) fail(`Pairing ended: ${r.data?.error ?? `HTTP ${r.status}`}`);
  }
}

function run(cmd, prompt, cwd, env) {
  return new Promise((resolve, reject) => {
    const [bin, ...args] = cmd;
    const child = spawn(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], shell: cmd.length === 1 });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), JOB_TIMEOUT_MS);
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === "ENOENT" ? `${bin} is not installed or not on PATH.` : e.message));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`${bin} took longer than ${JOB_TIMEOUT_MS / 1000} s.`));
      else if (code !== 0) reject(new Error(`${bin} exited with ${code}: ${(err || out).trim().slice(-300)}`));
      else resolve(out);
    });
    child.stdin.end(prompt);
  });
}

async function answer(origin, token, job, cmd) {
  const dir = await mkdtemp(join(tmpdir(), "tidepost-"));
  const beat = setInterval(() => void request(origin, "/api/suggest/heartbeat", { token, method: "POST" }).catch(() => undefined), 20_000);
  try {
    const files = [];
    for (const [i, p] of job.photos.entries()) {
      const res = await fetch(p.url);
      if (!res.ok) throw new Error(`Could not download photo ${i + 1} (HTTP ${res.status}).`);
      const file = `photo-${i + 1}.jpg`;
      await writeFile(join(dir, file), Buffer.from(await res.arrayBuffer()));
      files.push(`${file} (id "${p.id}")`);
    }
    const photos = files.length ? `\n\nThe photos are these files in the current folder, in order: ${files.join(", ")}. Look at each one before you answer.` : "";
    const prompt = `${job.system}\n\n${job.prompt}${photos}\n\nReply with the JSON object only.`;
    const text = await run(cmd, prompt, dir, { TIDEPOST_PHOTOS: files.map((_, i) => join(dir, `photo-${i + 1}.jpg`)).join("\n") });
    const r = await request(origin, `/api/suggest/requests/${job.id}/result`, { token, method: "POST", body: { text } });
    if (r.status !== 200) throw new Error(r.data?.error ?? `HTTP ${r.status}`);
    log(`Answered: ${job.mode}.`);
  } catch (e) {
    log(`Failed: ${e.message}`);
    await request(origin, `/api/suggest/requests/${job.id}/result`, { token, method: "POST", body: { error: e.message } }).catch(() => undefined);
  } finally {
    clearInterval(beat);
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = await loadConfig();
  if (opts.forget) {
    delete cfg[opts.origin];
    await saveConfig(cfg);
    console.log(`Forgot the token for ${opts.origin}. Remove the helper in tidepost too (Settings → AI).`);
    return;
  }
  const cmd = opts.cmd ? [opts.cmd] : DEFAULT_CMD;
  let token = cfg[opts.origin]?.token;
  if (!token) {
    token = await pair(opts.origin, opts.name || `${hostname()} (tidepost-helper)`);
    cfg[opts.origin] = { token };
    await saveConfig(cfg);
    log(`Paired. Token saved to ${CONFIG}.`);
  }
  log(`Online at ${opts.origin}. Waiting for Suggest requests (Ctrl-C to stop).`);
  let backoff = 1000;
  for (;;) {
    let r;
    try {
      r = await request(opts.origin, "/api/suggest/next?wait=25", { token });
    } catch (e) {
      log(`Network error: ${e.message}. Retrying.`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60_000);
      continue;
    }
    backoff = 1000;
    if (r.status === 204) continue;
    if (r.status === 401 || r.status === 403) {
      delete cfg[opts.origin];
      await saveConfig(cfg);
      fail("tidepost no longer accepts this helper's token (removed in Settings?). Run the helper again to pair.");
    }
    if (r.status !== 200) {
      log(`tidepost answered HTTP ${r.status}: ${r.data?.error ?? ""}`);
      await sleep(10_000);
      continue;
    }
    log(`Request: ${r.data.mode} with ${r.data.photos.length} photo(s).`);
    await answer(opts.origin, token, r.data, cmd);
    if (opts.once) return;
  }
}

main().catch((e) => fail(e.message));
