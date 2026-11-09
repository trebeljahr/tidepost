#!/usr/bin/env node
// Deploys the public project page in site/ (static files only), separately from the app.
// Optional custom domain: SITE_DOMAIN in the environment or the gitignored .deploy.env file
// (e.g. SITE_DOMAIN=tidepost.dev). Without it, the page answers on workers.dev only.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const env = { ...process.env };
if (existsSync(".deploy.env")) {
  for (const line of readFileSync(".deploy.env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2];
  }
}

const domain = (env.SITE_DOMAIN ?? "").trim();
let config = "site/wrangler.jsonc";

if (domain) {
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) throw new Error(`SITE_DOMAIN "${domain}" is not a host name.`);
  // site/wrangler.jsonc has only full-line comments, so dropping those lines leaves valid JSON.
  const base = JSON.parse(
    readFileSync(config, "utf8")
      .split("\n")
      .filter((l) => !/^\s*\/\//.test(l))
      .join("\n"),
  );
  base.routes = [{ pattern: domain, custom_domain: true }];
  base.assets.directory = "../site/public";
  delete base.$schema;
  mkdirSync(".wrangler", { recursive: true });
  config = ".wrangler/deploy-site.jsonc";
  writeFileSync(config, JSON.stringify(base, null, 2));
  console.log(`Deploying the project page with custom domain ${domain}`);
}

execFileSync("npx", ["wrangler", "deploy", "--config", config], { stdio: "inherit", env });
