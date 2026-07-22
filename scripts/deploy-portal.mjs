#!/usr/bin/env node

import path from "node:path";
import {
  ROOT,
  bundle,
  readInfra,
  requireEnv,
  setSubdomain,
  setWorkerSecret,
  uploadWorker,
} from "./lib.mjs";

async function main() {
  const cloudflareToken = requireEnv("CLOUDFLARE_API_TOKEN");
  const githubToken = requireEnv("GH_DISPATCH_TOKEN");
  const infra = await readInfra();
  const scriptName = "gensys-portal";
  const code = await bundle(path.join(ROOT, "system", "portal", "src", "index.ts"));
  await uploadWorker(infra, cloudflareToken, scriptName, code, [
    { type: "d1", name: "DB", id: infra.d1_database_id },
    { type: "plain_text", name: "RATE_LIMIT_PER_IP_PER_DAY", text: "10" },
    { type: "plain_text", name: "RATE_LIMIT_GLOBAL_PER_DAY", text: "50" },
    { type: "plain_text", name: "GITHUB_OWNER", text: infra.github_owner },
    { type: "plain_text", name: "GITHUB_REPO", text: infra.github_repo },
  ]);
  await setWorkerSecret(
    infra,
    cloudflareToken,
    scriptName,
    "GITHUB_DISPATCH_TOKEN",
    githubToken,
  );
  await setSubdomain(infra, cloudflareToken, scriptName, true);
  process.stdout.write("deployed gensys-portal\n");
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
