#!/usr/bin/env node

import { access, readFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import {
  APP_ID_PATTERN,
  NAME_PATTERN,
  ROOT,
  bundle,
  d1Query,
  getD1Rows,
  readInfra,
  requireEnv,
  setSubdomain,
  uploadWorker,
} from "./lib.mjs";

const execFile = promisify(execFileCallback);

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function parseAppMetadata(text, expectedAppId) {
  let metadata;
  try {
    metadata = JSON.parse(text);
  } catch {
    throw new Error("app.json is not valid JSON");
  }
  if (!APP_ID_PATTERN.test(expectedAppId) || metadata.app_id !== expectedAppId) {
    throw new Error("app.json app_id is invalid or does not match its directory");
  }
  if (typeof metadata.name !== "string" || !NAME_PATTERN.test(metadata.name)) {
    throw new Error("app.json name is invalid");
  }
  if (typeof metadata.template !== "string" || !metadata.template) {
    throw new Error("app.json template must be a non-empty string");
  }
  if (
    typeof metadata.created_at !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(metadata.created_at) ||
    !Number.isFinite(Date.parse(metadata.created_at))
  ) {
    throw new Error("app.json created_at must be an ISO 8601 timestamp");
  }
  if (metadata.ttl_hours !== 24) throw new Error("app.json ttl_hours must be exactly 24");
  return metadata;
}

async function enforceAppLimit(infra, token, appId) {
  const result = await d1Query(
    infra,
    token,
    `SELECT
       (SELECT COUNT(*) FROM registry_apps WHERE status = 'active') AS active_count,
       EXISTS(SELECT 1 FROM registry_apps WHERE app_id = ?1 AND status = 'active') AS already_active`,
    [appId],
  );
  const row = getD1Rows(result)[0] ?? {};
  const activeCount = Number(row.active_count ?? 0);
  const alreadyActive = Number(row.already_active ?? 0) === 1;
  if (activeCount >= 400 && !alreadyActive) {
    throw new Error("active application limit (400) has been reached");
  }
}

function deployedWorkerUrl(infra, scriptName) {
  const localBase = process.env.GENAPP_WORKER_BASE_URL;
  if (localBase) {
    return `${localBase.replace(/\/$/, "")}/${encodeURIComponent(scriptName)}`;
  }
  return `https://${scriptName}.${infra.workers_dev_subdomain}.workers.dev`;
}

async function main() {
  const appId = process.argv[2];
  if (!appId) throw new Error("usage: node scripts/deploy-app.mjs <app_id>");
  if (!APP_ID_PATTERN.test(appId)) throw new Error("invalid app_id");

  const appDirectory = path.join(ROOT, "apps", appId);
  if (!(await exists(appDirectory))) {
    process.stdout.write(`apps/${appId} does not exist; skipping\n`);
    return;
  }

  const token = requireEnv("CLOUDFLARE_API_TOKEN");
  const infra = await readInfra();
  const metadata = parseAppMetadata(
    await readFile(path.join(appDirectory, "app.json"), "utf8"),
    appId,
  );
  const entryPoint = path.join(appDirectory, "src", "index.ts");
  if (!(await exists(entryPoint))) throw new Error("app entry point src/index.ts does not exist");

  await enforceAppLimit(infra, token, appId);
  if (await exists(path.join(appDirectory, "package.json"))) {
    await execFile("npm", ["install", "--prefix", appDirectory], { cwd: ROOT });
  }
  const code = await bundle(entryPoint);
  const scriptName = `genapp-${appId}`;
  const bindings = [
    { type: "d1", name: "DB", id: infra.d1_database_id },
    { type: "kv_namespace", name: "KV", namespace_id: infra.kv_namespace_id },
    { type: "r2_bucket", name: "BUCKET", bucket_name: infra.r2_bucket_name },
    { type: "plain_text", name: "APP_ID", text: appId },
  ];
  await uploadWorker(infra, token, scriptName, code, bindings);
  await setSubdomain(infra, token, scriptName, true);

  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.parse(createdAt) + 24 * 60 * 60 * 1000).toISOString();
  const url = deployedWorkerUrl(infra, scriptName);
  await d1Query(
    infra,
    token,
    `INSERT INTO registry_apps
       (app_id, script_name, name, url, created_at, expires_at, status)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active')
     ON CONFLICT(app_id) DO UPDATE SET
       expires_at = excluded.expires_at,
       status = 'active',
       deleted_at = NULL`,
    [appId, scriptName, metadata.name, url, createdAt, expiresAt],
  );
  process.stdout.write(`${url}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
