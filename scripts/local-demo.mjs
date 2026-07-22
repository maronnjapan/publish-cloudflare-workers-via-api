#!/usr/bin/env node

import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startLocalCloudflare } from "./local-cloudflare.mjs";

const execFile = promisify(execFileCallback);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function usage() {
  return `Usage: npm run local:demo -- [options]

Options:
  --count <number>  Number of Workers to publish (default: 3, max: 20)
  --port <number>   Local HTTP port (default: 8787; 0 chooses a free port)
  --once            Verify publication and exit instead of keeping Workers running
  --json            Print the result as one JSON line
  --help            Show this help
`;
}

function integerOption(argv, index, name, { minimum, maximum }) {
  const raw = argv[index + 1];
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error(`${name} requires an integer`);
  const value = Number(raw);
  if (value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function parseArgs(argv) {
  const options = { count: 3, port: 8787, once: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--count") {
      options.count = integerOption(argv, index, "--count", { minimum: 1, maximum: 20 });
      index += 1;
    } else if (argument === "--port") {
      options.port = integerOption(argv, index, "--port", { minimum: 0, maximum: 65535 });
      index += 1;
    } else if (argument === "--once") {
      options.once = true;
    } else if (argument === "--json") {
      options.json = true;
    } else if (argument === "--help" || argument === "-h") {
      process.stdout.write(usage());
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${argument}`);
    }
  }
  return options;
}

async function initializeWorkspace(workspace) {
  const infra = {
    account_id: "local-account",
    workers_dev_subdomain: "local",
    d1_database_id: "local-d1",
    kv_namespace_id: "local-kv",
    r2_bucket_name: "local-r2",
    compatibility_date: "2026-07-01",
    github_owner: "local",
    github_repo: "local",
  };
  await writeFile(
    path.join(workspace, "package.json"),
    `${JSON.stringify({ name: "gen-cf-app-platform", private: true }, null, 2)}\n`,
  );
  await writeFile(path.join(workspace, "infra.json"), `${JSON.stringify(infra, null, 2)}\n`);
  await writeFile(path.join(workspace, ".gitignore"), "node_modules/\n");
  await execFile("git", ["init", "-b", "main"], { cwd: workspace });
  await execFile("git", ["config", "user.email", "local-demo@example.invalid"], { cwd: workspace });
  await execFile("git", ["config", "user.name", "genapp local demo"], { cwd: workspace });
  await execFile("git", ["add", "."], { cwd: workspace });
  await execFile("git", ["commit", "-m", "local demo fixture"], { cwd: workspace });
}

async function generateApps(workspace, count) {
  const apps = [];
  for (let number = 1; number <= count; number += 1) {
    const { stdout } = await execFile(
      process.execPath,
      [
        path.join(ROOT, "cli/bin/gen-cf-app.mjs"),
        "--no-push",
        "--json",
        "--name",
        `Local demo ${number}`,
      ],
      { cwd: workspace },
    );
    apps.push(JSON.parse(stdout));
  }
  return apps;
}

async function deployApps(workspace, apps, origin) {
  const environment = {
    ...process.env,
    GENAPP_PLATFORM_ROOT: workspace,
    CLOUDFLARE_API_TOKEN: "local-demo-token",
    CLOUDFLARE_API_BASE_URL: `${origin}/client/v4`,
    GENAPP_WORKER_BASE_URL: origin,
  };
  for (const app of apps) {
    const { stdout } = await execFile(
      process.execPath,
      [path.join(ROOT, "scripts/deploy-app.mjs"), app.app_id],
      { cwd: ROOT, env: environment },
    );
    app.url = stdout.trim();
  }
}

async function requireOk(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response;
}

async function verifyApps(apps, origin) {
  for (const app of apps) {
    const info = await (await requireOk(`${app.url}/`)).json();
    if (info.app_id !== app.app_id) throw new Error(`${app.url} returned the wrong app_id`);
    if ((await (await requireOk(`${app.url}/health`)).text()) !== "ok") {
      throw new Error(`${app.url}/health returned an unexpected response`);
    }
    for (const resource of ["d1", "kv", "r2"]) {
      const result = await (await requireOk(`${app.url}/demo/${resource}`)).json();
      const expected = resource === "d1" ? "hello from D1" : resource === "kv" ? "hello from KV" : "hello from R2";
      if (result.value !== expected) throw new Error(`${app.url}/demo/${resource} failed`);
    }
  }

  const state = await (await requireOk(`${origin}/__local/state`)).json();
  if (state.registry_apps.length !== apps.length || state.workers.length !== apps.length) {
    throw new Error("local registry does not contain every published Worker");
  }
  for (const app of apps) {
    if (!state.d1_tables.includes(`app_${app.app_id}_demo`)) {
      throw new Error(`D1 data for ${app.app_id} is not namespaced`);
    }
    if (!state.kv_keys.includes(`${app.app_id}:demo`)) {
      throw new Error(`KV data for ${app.app_id} is not namespaced`);
    }
    if (!state.r2_keys.includes(`${app.app_id}/demo.txt`)) {
      throw new Error(`R2 data for ${app.app_id} is not namespaced`);
    }
  }
  return state;
}

function printResult(options, apps, origin, state, workspace) {
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ count: apps.length, origin, apps, state })}\n`);
    return;
  }
  process.stdout.write(`Published and verified ${apps.length} local Workers:\n`);
  for (const app of apps) process.stdout.write(`  ${app.app_id}  ${app.url}\n`);
  process.stdout.write(`\nShared-resource state: ${origin}/__local/state\n`);
  if (!options.once) {
    process.stdout.write(`Temporary platform repository: ${workspace}\n`);
    process.stdout.write("Press Ctrl+C to stop and remove the temporary repository.\n");
  }
}

async function waitForSignal() {
  return new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "genapp-local-demo-"));
  let localCloudflare;
  try {
    await initializeWorkspace(workspace);
    const apps = await generateApps(workspace, options.count);
    localCloudflare = await startLocalCloudflare({ port: options.port });
    await deployApps(workspace, apps, localCloudflare.origin);
    const state = await verifyApps(apps, localCloudflare.origin);
    printResult(options, apps, localCloudflare.origin, state, workspace);
    if (!options.once) await waitForSignal();
  } finally {
    if (localCloudflare) await localCloudflare.close();
    await rm(workspace, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
