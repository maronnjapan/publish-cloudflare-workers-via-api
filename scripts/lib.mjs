import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The override is used by the local end-to-end demo so it can exercise the real
// deployment code against an isolated, temporary platform repository.
export const ROOT = process.env.GENAPP_PLATFORM_ROOT
  ? path.resolve(process.env.GENAPP_PLATFORM_ROOT)
  : repositoryRoot;
export const APP_ID_PATTERN = /^[a-z0-9]{10,16}$/;
export const NAME_PATTERN = /^[a-zA-Z0-9 _-]{0,40}$/;

export function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`missing required environment variable: ${name}`);
  return value;
}

export async function readInfra() {
  let infra;
  try {
    infra = JSON.parse(await readFile(path.join(ROOT, "infra.json"), "utf8"));
  } catch (error) {
    throw new Error(`unable to read infra.json: ${error.message}`);
  }
  const fields = [
    "account_id",
    "workers_dev_subdomain",
    "d1_database_id",
    "kv_namespace_id",
    "r2_bucket_name",
    "compatibility_date",
    "github_owner",
    "github_repo",
  ];
  for (const field of fields) {
    if (typeof infra[field] !== "string" || !infra[field]) {
      throw new Error(`infra.json field ${field} must be a non-empty string`);
    }
  }
  return infra;
}

function describeErrors(payload, status) {
  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    return payload.errors
      .map((error) => error.message ?? error.code ?? JSON.stringify(error))
      .join("; ");
  }
  return `HTTP ${status}`;
}

export async function apiRequest(url, token, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (init.body && !(init.body instanceof FormData) && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(url, { ...init, headers });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok || (payload && payload.success === false)) {
    throw new Error(`Cloudflare API request failed (${url}): ${describeErrors(payload, response.status)}`);
  }
  return { response, payload, result: payload?.result };
}

export function accountUrl(infra, suffix) {
  const apiBase = (process.env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4")
    .replace(/\/$/, "");
  return `${apiBase}/accounts/${encodeURIComponent(infra.account_id)}${suffix}`;
}

export async function d1Query(infra, token, sql, params = []) {
  const { result } = await apiRequest(
    accountUrl(infra, `/d1/database/${encodeURIComponent(infra.d1_database_id)}/query`),
    token,
    {
      method: "POST",
      body: JSON.stringify({ sql, params }),
    },
  );
  const first = Array.isArray(result) ? result[0] : result;
  if (!first?.success) {
    const message = first?.error ?? first?.errors?.[0]?.message ?? "D1 query failed";
    throw new Error(message);
  }
  return first;
}

export async function bundle(entryPoint) {
  const output = await build({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["workerd"],
    target: "es2022",
    legalComments: "none",
  });
  const file = output.outputFiles[0];
  if (!file) throw new Error(`esbuild produced no JavaScript for ${entryPoint}`);
  return file.text;
}

export async function uploadWorker(infra, token, scriptName, code, bindings) {
  const metadata = {
    main_module: "worker.js",
    compatibility_date: infra.compatibility_date,
    bindings,
  };
  const body = new FormData();
  body.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "metadata.json",
  );
  body.append(
    "worker.js",
    new Blob([code], { type: "application/javascript+module" }),
    "worker.js",
  );
  await apiRequest(
    accountUrl(infra, `/workers/scripts/${encodeURIComponent(scriptName)}`),
    token,
    { method: "PUT", body },
  );
}

export async function setWorkerSecret(infra, token, scriptName, name, text) {
  await apiRequest(
    accountUrl(
      infra,
      `/workers/scripts/${encodeURIComponent(scriptName)}/secrets`,
    ),
    token,
    {
      method: "PUT",
      body: JSON.stringify({ name, text, type: "secret_text" }),
    },
  );
}

export async function setSubdomain(infra, token, scriptName, enabled) {
  await apiRequest(
    accountUrl(
      infra,
      `/workers/scripts/${encodeURIComponent(scriptName)}/subdomain`,
    ),
    token,
    {
      method: "POST",
      body: JSON.stringify({ enabled, previews_enabled: false }),
    },
  );
}

export function getD1Rows(result) {
  return Array.isArray(result?.results) ? result.results : [];
}
