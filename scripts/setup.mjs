#!/usr/bin/env node

import { readFile, rename, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { ROOT, apiRequest, requireEnv } from "./lib.mjs";

const execFile = promisify(execFileCallback);
const D1_NAME = "genapp-shared-d1";
const KV_NAME = "genapp-shared-kv";
const R2_NAME = "genapp-shared-r2";
const COMPATIBILITY_DATE = "2026-07-01";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS registry_apps (
  app_id TEXT PRIMARY KEY,
  script_name TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_registry_apps_expiry
  ON registry_apps (status, expires_at);
CREATE TABLE IF NOT EXISTS registry_requests (
  request_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',
  name TEXT,
  template TEXT NOT NULL,
  app_id TEXT,
  url TEXT,
  error TEXT,
  ip_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_registry_requests_status
  ON registry_requests (status, created_at);
CREATE TABLE IF NOT EXISTS registry_rate_limits (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  date_utc TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, key, date_utc)
);`;

function baseUrl(accountId, suffix) {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}${suffix}`;
}

async function readExistingInfra() {
  try {
    return JSON.parse(await readFile(path.join(ROOT, "infra.json"), "utf8"));
  } catch {
    return {};
  }
}

async function findGitHubRepository(existing) {
  if (process.env.GITHUB_REPOSITORY?.includes("/")) {
    const [github_owner, github_repo] = process.env.GITHUB_REPOSITORY.split("/", 2);
    return { github_owner, github_repo };
  }
  if (process.env.GITHUB_OWNER && process.env.GITHUB_REPO) {
    return { github_owner: process.env.GITHUB_OWNER, github_repo: process.env.GITHUB_REPO };
  }
  if (existing.github_owner && existing.github_repo) {
    return { github_owner: existing.github_owner, github_repo: existing.github_repo };
  }
  try {
    const { stdout } = await execFile("git", ["config", "--get", "remote.origin.url"], {
      cwd: ROOT,
    });
    const match = stdout.trim().match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/);
    if (match) return { github_owner: match[1], github_repo: match[2] };
  } catch {
    // The explicit error below explains how to provide these values.
  }
  throw new Error("set GITHUB_REPOSITORY (owner/repo) or GITHUB_OWNER and GITHUB_REPO");
}

async function ensureD1(accountId, token) {
  const list = await apiRequest(
    baseUrl(accountId, `/d1/database?name=${encodeURIComponent(D1_NAME)}&per_page=100`),
    token,
  );
  let database = Array.isArray(list.result)
    ? list.result.find((item) => item.name === D1_NAME)
    : undefined;
  if (!database) {
    const created = await apiRequest(baseUrl(accountId, "/d1/database"), token, {
      method: "POST",
      body: JSON.stringify({ name: D1_NAME }),
    });
    database = created.result;
  }
  if (!database?.uuid) throw new Error("D1 API did not return a database uuid");
  return database.uuid;
}

async function applySchema(accountId, token, databaseId) {
  const { result } = await apiRequest(
    baseUrl(accountId, `/d1/database/${encodeURIComponent(databaseId)}/query`),
    token,
    { method: "POST", body: JSON.stringify({ sql: SCHEMA_SQL, params: [] }) },
  );
  if (!Array.isArray(result) || result.some((query) => query?.success !== true)) {
    throw new Error("one or more D1 schema statements failed");
  }
}

async function ensureKv(accountId, token) {
  const list = await apiRequest(
    baseUrl(accountId, "/storage/kv/namespaces?per_page=1000"),
    token,
  );
  let namespace = Array.isArray(list.result)
    ? list.result.find((item) => item.title === KV_NAME)
    : undefined;
  if (!namespace) {
    namespace = (
      await apiRequest(baseUrl(accountId, "/storage/kv/namespaces"), token, {
        method: "POST",
        body: JSON.stringify({ title: KV_NAME }),
      })
    ).result;
  }
  if (!namespace?.id) throw new Error("KV API did not return a namespace id");
  return namespace.id;
}

async function ensureR2(accountId, token) {
  const list = await apiRequest(
    baseUrl(
      accountId,
      `/r2/buckets?name_contains=${encodeURIComponent(R2_NAME)}&per_page=1000`,
    ),
    token,
  );
  const buckets = Array.isArray(list.result?.buckets)
    ? list.result.buckets
    : Array.isArray(list.result)
      ? list.result
      : [];
  if (!buckets.some((bucket) => bucket.name === R2_NAME)) {
    await apiRequest(baseUrl(accountId, "/r2/buckets"), token, {
      method: "POST",
      body: JSON.stringify({ name: R2_NAME }),
    });
  }
}

async function getWorkersSubdomain(accountId, token) {
  const { result } = await apiRequest(baseUrl(accountId, "/workers/subdomain"), token);
  const subdomain = result?.subdomain;
  if (typeof subdomain !== "string" || !subdomain) {
    throw new Error("the Cloudflare account does not have a workers.dev subdomain");
  }
  return subdomain;
}

async function main() {
  const token = requireEnv("CLOUDFLARE_API_TOKEN");
  const existing = await readExistingInfra();
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? existing.account_id;
  if (!accountId) throw new Error("set CLOUDFLARE_ACCOUNT_ID");
  const github = await findGitHubRepository(existing);

  const d1DatabaseId = await ensureD1(accountId, token);
  await applySchema(accountId, token, d1DatabaseId);
  const kvNamespaceId = await ensureKv(accountId, token);
  await ensureR2(accountId, token);
  const workersDevSubdomain = await getWorkersSubdomain(accountId, token);

  const infra = {
    account_id: accountId,
    workers_dev_subdomain: workersDevSubdomain,
    d1_database_id: d1DatabaseId,
    kv_namespace_id: kvNamespaceId,
    r2_bucket_name: R2_NAME,
    compatibility_date: existing.compatibility_date ?? COMPATIBILITY_DATE,
    ...github,
  };
  const target = path.join(ROOT, "infra.json");
  const temporary = `${target}.tmp`;
  await writeFile(temporary, `${JSON.stringify(infra, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, target);
  process.stdout.write("setup complete; review and commit infra.json\n");
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
