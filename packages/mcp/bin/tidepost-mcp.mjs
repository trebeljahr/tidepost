#!/usr/bin/env node
// tidepost-mcp: an MCP server (stdio) that lets an agent turn folders of photos into tidepost
// drafts and attach caption suggestions. It never writes a caption, approves or publishes.
//
//   claude mcp add tidepost -- npx tidepost-mcp https://posts.example.com
//   npx tidepost-mcp https://posts.example.com --pair     pair in a terminal first (optional)
import { hostname } from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TidepostClient } from "../src/client.mjs";
import { createServer } from "../src/server.mjs";

const HELP = `Usage: tidepost-mcp <tidepost url> [options]

Runs an MCP server on stdin/stdout. Add it to Claude Code with:
  claude mcp add tidepost -- npx tidepost-mcp <tidepost url>

Options:
  --pair            Pair with tidepost in this terminal and exit (otherwise the connect tool does it).
  --forget          Delete the saved token for this tidepost and exit.
  --name "<name>"   Name shown in tidepost under Connected apps (default: this computer's name).
  -h, --help        Show this help.

The token is saved in ~/.config/tidepost-mcp/config.json (permissions 0600) and has the
scopes read and drafts: it can list posts, create drafts, add photos and suggest captions.`;

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const args = process.argv.slice(2);
const opts = { url: null, pair: false, forget: false, name: null };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-h" || a === "--help") {
    console.log(HELP);
    process.exit(0);
  } else if (a === "--pair") opts.pair = true;
  else if (a === "--forget") opts.forget = true;
  else if (a === "--name") opts.name = args[++i];
  else if (!opts.url) opts.url = a;
  else fail(`Unknown argument: ${a}\n\n${HELP}`);
}
if (!opts.url) fail(HELP);
try {
  new URL(opts.url);
} catch {
  fail(`Not a URL: ${opts.url}`);
}

const client = new TidepostClient({ url: opts.url, name: opts.name || `${hostname()} (tidepost-mcp)` });

if (opts.forget) {
  await client.saveToken(null);
  console.log(`Forgot the token for ${client.origin}. Revoke it in tidepost too (Settings → Connected apps).`);
  process.exit(0);
}

if (opts.pair) {
  if (await client.loadToken()) {
    console.log(`Already paired with ${client.origin}. Use --forget first to pair again.`);
    process.exit(0);
  }
  const p = await client.startPairing();
  console.log(`\n  Connect tidepost-mcp to tidepost.\n\n  Code:  ${p.userCode}\n\n  Open ${p.verifyUrl}, check that the code matches, and click Allow.\n`);
  try {
    await p.promise;
  } catch (e) {
    fail(e.message);
  }
  console.log(`Paired. Token saved to ${client.configPath}.`);
  process.exit(0);
}

// stdout carries the protocol; anything for people goes to stderr.
await createServer(client).connect(new StdioServerTransport());
console.error(`tidepost-mcp: serving ${client.origin} on stdio.`);
