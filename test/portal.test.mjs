import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "genapp-portal-test-"));
const output = path.join(temporaryDirectory, "portal.mjs");
await build({
  entryPoints: [path.resolve("system/portal/src/index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: output,
});
const { applyRateLimit, ipKey, retryAfterUtcMidnight, route } = await import(
  `${pathToFileURL(output).href}?${Date.now()}`
);

after(async () => {
  await rm(temporaryDirectory, { recursive: true, force: true });
});

class RateLimitDatabase {
  counters = new Map();
  requestInserts = 0;
  failedDispatchUpdates = 0;

  prepare(sql) {
    return {
      bind: (...params) => ({
        first: async () => {
          if (sql.includes("INSERT INTO registry_rate_limits")) {
            const counterKey = params.join("|");
            const count = (this.counters.get(counterKey) ?? 0) + 1;
            this.counters.set(counterKey, count);
            return { count };
          }
          if (sql.includes("SELECT count FROM registry_rate_limits")) {
            return { count: this.counters.get(["ip", ...params].join("|")) ?? 0 };
          }
          return null;
        },
        run: async () => {
          if (sql.includes("SET count = CASE")) {
            const counterKey = ["ip", ...params].join("|");
            this.counters.set(counterKey, Math.max(0, (this.counters.get(counterKey) ?? 0) - 1));
          }
          if (sql.includes("INSERT INTO registry_requests")) this.requestInserts += 1;
          if (sql.includes("error = 'dispatch_failed'")) this.failedDispatchUpdates += 1;
          return { success: true };
        },
      }),
    };
  }
}

test("IPv4 stays unchanged and IPv6 addresses are normalized to a canonical /64", () => {
  assert.equal(ipKey("203.0.113.7"), "203.0.113.7");
  assert.equal(ipKey("2001:0DB8:0012:0034:abcd::1"), "2001:db8:12:34::/64");
  assert.equal(ipKey("2001:db8:0:0:ffff::1"), "2001:db8::/64");
  assert.equal(ipKey("::1"), "::/64");
});

test("per-IP daily limit permits ten requests and rejects the eleventh", async () => {
  const DB = new RateLimitDatabase();
  const env = {
    DB,
    RATE_LIMIT_PER_IP_PER_DAY: "10",
    RATE_LIMIT_GLOBAL_PER_DAY: "50",
  };
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    assert.equal(await applyRateLimit(env, "203.0.113.7", "2026-07-15"), true);
  }
  assert.equal(await applyRateLimit(env, "203.0.113.7", "2026-07-15"), false);
  assert.equal(DB.counters.get("global|*|2026-07-15"), 10);
});

test("a global rejection refunds the IP counter", async () => {
  const DB = new RateLimitDatabase();
  const env = {
    DB,
    RATE_LIMIT_PER_IP_PER_DAY: "10",
    RATE_LIMIT_GLOBAL_PER_DAY: "1",
  };
  assert.equal(await applyRateLimit(env, "203.0.113.1", "2026-07-15"), true);
  assert.equal(await applyRateLimit(env, "203.0.113.2", "2026-07-15"), false);
  assert.equal(DB.counters.get("ip|203.0.113.2|2026-07-15"), 0);
});

test("a new UTC date uses a fresh quota row", async () => {
  const DB = new RateLimitDatabase();
  const env = {
    DB,
    RATE_LIMIT_PER_IP_PER_DAY: "1",
    RATE_LIMIT_GLOBAL_PER_DAY: "50",
  };
  assert.equal(await applyRateLimit(env, "203.0.113.7", "2026-07-15"), true);
  assert.equal(await applyRateLimit(env, "203.0.113.7", "2026-07-15"), false);
  assert.equal(await applyRateLimit(env, "203.0.113.7", "2026-07-16"), true);
});

test("the eleventh POST neither creates a request nor dispatches a workflow", async () => {
  const DB = new RateLimitDatabase();
  const env = {
    DB,
    RATE_LIMIT_PER_IP_PER_DAY: "10",
    RATE_LIMIT_GLOBAL_PER_DAY: "50",
    GITHUB_OWNER: "owner",
    GITHUB_REPO: "repo",
    GITHUB_DISPATCH_TOKEN: "token",
  };
  const originalFetch = globalThis.fetch;
  let dispatches = 0;
  globalThis.fetch = async () => {
    dispatches += 1;
    return new Response(null, { status: 204 });
  };
  try {
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      const response = await route(
        new Request("https://portal.example/api/apps", {
          method: "POST",
          headers: {
            host: "portal.example",
            origin: "https://portal.example",
            "cf-connecting-ip": "203.0.113.7",
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "demo", template: "default" }),
        }),
        env,
      );
      assert.equal(response.status, attempt <= 10 ? 202 : 429);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(dispatches, 10);
  assert.equal(DB.requestInserts, 10);
});

test("a non-204 workflow response marks the request dispatch_failed", async () => {
  const DB = new RateLimitDatabase();
  const env = {
    DB,
    RATE_LIMIT_PER_IP_PER_DAY: "10",
    RATE_LIMIT_GLOBAL_PER_DAY: "50",
    GITHUB_OWNER: "owner",
    GITHUB_REPO: "repo",
    GITHUB_DISPATCH_TOKEN: "token",
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("failure", { status: 500 });
  try {
    const response = await route(
      new Request("https://portal.example/api/apps", {
        method: "POST",
        headers: {
          host: "portal.example",
          origin: "https://portal.example",
          "cf-connecting-ip": "203.0.113.9",
          "content-type": "application/json",
        },
        body: "{}",
      }),
      env,
    );
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, "dispatch_failed");
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(DB.requestInserts, 1);
  assert.equal(DB.failedDispatchUpdates, 1);
});

test("POST validates Origin before input and rate limiting", async () => {
  const neverDatabase = {
    prepare() {
      throw new Error("database must not be touched");
    },
  };
  const missingOrigin = await route(
    new Request("https://portal.example/api/apps", {
      method: "POST",
      headers: { host: "portal.example", "content-type": "application/json" },
      body: "{}",
    }),
    { DB: neverDatabase },
  );
  assert.equal(missingOrigin.status, 403);
  assert.equal((await missingOrigin.json()).error, "origin_mismatch");

  const invalidInput = await route(
    new Request("https://portal.example/api/apps", {
      method: "POST",
      headers: {
        host: "portal.example",
        origin: "https://portal.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "invalid!" }),
    }),
    { DB: neverDatabase },
  );
  assert.equal(invalidInput.status, 400);
  assert.equal((await invalidInput.json()).error, "invalid_input");
});

test("Retry-After points to the next UTC midnight", () => {
  assert.equal(retryAfterUtcMidnight(new Date("2026-07-15T23:59:30.000Z")), "30");
});
