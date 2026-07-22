import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "genapp-reaper-test-"));
const output = path.join(temporaryDirectory, "reaper.mjs");
await build({
  entryPoints: [path.resolve("system/reaper/src/index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: output,
});
const { runMaintenance } = await import(`${pathToFileURL(output).href}?${Date.now()}`);

after(async () => {
  await rm(temporaryDirectory, { recursive: true, force: true });
});

test("expired apps are deleted in Worker, D1, KV, R2, registry order", async () => {
  const events = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === "DELETE") {
      events.push("worker");
      assert.match(String(url), /workers\/scripts\/genapp-abc123defg\?force=true$/);
      return new Response(null, { status: 200 });
    }
    events.push("orphan-list");
    return Response.json({ success: true, result: [], result_info: { total_pages: 1 } });
  };

  const DB = {
    prepare(sql) {
      return {
        bind: (..._params) => ({
          all: async () => {
            if (sql.includes("FROM registry_apps") && sql.includes("expires_at")) {
              return { results: [{ app_id: "abc123defg", script_name: "genapp-abc123defg" }] };
            }
            if (sql.includes("sqlite_master")) {
              events.push("d1-list");
              return { results: [{ name: "app_abc123defg_demo" }] };
            }
            return { results: [] };
          },
          run: async () => {
            if (sql.includes("UPDATE registry_apps SET status")) events.push("registry");
            return { success: true };
          },
          first: async () => null,
        }),
      };
    },
    async exec(sql) {
      assert.match(sql, /^DROP TABLE IF EXISTS/);
      events.push("d1-drop");
      return { count: 1 };
    },
  };
  const KV = {
    async list() {
      events.push("kv-list");
      return { keys: [{ name: "abc123defg:key" }], list_complete: true };
    },
    async delete() {
      events.push("kv-delete");
    },
  };
  const BUCKET = {
    async list() {
      events.push("r2-list");
      return { objects: [{ key: "abc123defg/file" }], truncated: false };
    },
    async delete(keys) {
      assert.deepEqual(keys, ["abc123defg/file"]);
      events.push("r2-delete");
    },
  };

  try {
    await runMaintenance(
      { DB, KV, BUCKET, CF_API_TOKEN: "token", ACCOUNT_ID: "account" },
      new Date("2026-07-15T12:00:00Z"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  const expected = [
    "worker",
    "d1-list",
    "d1-drop",
    "kv-list",
    "kv-delete",
    "r2-list",
    "r2-delete",
    "registry",
  ];
  assert.deepEqual(events.slice(0, expected.length), expected);
  assert.equal(events.includes("orphan-list"), true);
});

test("a partial deletion remains active and converges on the next cron", async () => {
  let active = true;
  let bucketAttempts = 0;
  let workerDeletes = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    if (init.method === "DELETE") {
      workerDeletes += 1;
      return new Response(null, { status: workerDeletes === 1 ? 200 : 404 });
    }
    return Response.json({ success: true, result: [], result_info: { total_pages: 1 } });
  };
  const DB = {
    prepare(sql) {
      return {
        bind: () => ({
          all: async () => {
            if (sql.includes("FROM registry_apps") && sql.includes("expires_at")) {
              return {
                results: active
                  ? [{ app_id: "abc123defg", script_name: "genapp-abc123defg" }]
                  : [],
              };
            }
            return { results: [] };
          },
          run: async () => {
            if (sql.includes("UPDATE registry_apps SET status = 'deleted'")) active = false;
            return { success: true };
          },
          first: async () => null,
        }),
      };
    },
    async exec() {
      return { count: 0 };
    },
  };
  const KV = {
    async list() {
      return { keys: [], list_complete: true };
    },
    async delete() {},
  };
  const BUCKET = {
    async list() {
      bucketAttempts += 1;
      if (bucketAttempts === 1) throw new Error("transient R2 error");
      return { objects: [], truncated: false };
    },
    async delete() {},
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    const env = { DB, KV, BUCKET, CF_API_TOKEN: "token", ACCOUNT_ID: "account" };
    await runMaintenance(env, new Date("2026-07-15T12:00:00Z"));
    assert.equal(active, true);
    await runMaintenance(env, new Date("2026-07-15T12:15:00Z"));
    assert.equal(active, false);
  } finally {
    console.error = originalError;
    globalThis.fetch = originalFetch;
  }
  assert.equal(workerDeletes, 2);
});

test("old orphan Workers receive a recovery marker and are fully deleted", async () => {
  const events = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init = {}) => {
    if (init.method === "DELETE") {
      events.push("worker-delete");
      return new Response(null, { status: 200 });
    }
    return Response.json({
      success: true,
      result: [{ id: "genapp-orphan1234", created_on: "2026-07-13T00:00:00Z" }],
      result_info: { total_pages: 1 },
    });
  };
  const DB = {
    prepare(sql) {
      return {
        bind: () => ({
          all: async () => ({ results: [] }),
          first: async () => null,
          run: async () => {
            if (sql.includes("INSERT INTO registry_apps")) events.push("recovery-marker");
            if (sql.includes("UPDATE registry_apps SET status = 'deleted'")) {
              events.push("registry-deleted");
            }
            return { success: true };
          },
        }),
      };
    },
    async exec() {
      return { count: 0 };
    },
  };
  const KV = {
    async list() {
      return { keys: [], list_complete: true };
    },
    async delete() {},
  };
  const BUCKET = {
    async list() {
      return { objects: [], truncated: false };
    },
    async delete() {},
  };
  try {
    await runMaintenance(
      { DB, KV, BUCKET, CF_API_TOKEN: "token", ACCOUNT_ID: "account" },
      new Date("2026-07-15T12:00:00Z"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(events.slice(0, 3), ["recovery-marker", "worker-delete", "registry-deleted"]);
});
