import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

test("the local demo publishes multiple isolated Workers through the real deploy script", async () => {
  const { stdout } = await execFile(
    process.execPath,
    [path.resolve("scripts/local-demo.mjs"), "--count", "2", "--port", "0", "--once", "--json"],
    { cwd: path.resolve("."), timeout: 30_000 },
  );
  const result = JSON.parse(stdout);

  assert.equal(result.count, 2);
  assert.equal(result.apps.length, 2);
  assert.notEqual(result.apps[0].app_id, result.apps[1].app_id);
  assert.equal(new Set(result.apps.map((app) => app.url)).size, 2);
  assert.equal(result.state.workers.length, 2);
  assert.equal(result.state.registry_apps.length, 2);

  for (const app of result.apps) {
    assert.equal(app.url, `${result.origin}/genapp-${app.app_id}`);
    assert.equal(result.state.d1_tables.includes(`app_${app.app_id}_demo`), true);
    assert.equal(result.state.kv_keys.includes(`${app.app_id}:demo`), true);
    assert.equal(result.state.r2_keys.includes(`${app.app_id}/demo.txt`), true);
    assert.equal(
      result.state.registry_apps.some(
        (record) => record.app_id === app.app_id && record.status === "active",
      ),
      true,
    );
  }
});
