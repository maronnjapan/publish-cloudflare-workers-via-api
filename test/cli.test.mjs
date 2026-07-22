import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const cli = path.resolve("cli/bin/gen-cf-app.mjs");

async function makeRepository() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "genapp-cli-test-"));
  await mkdir(path.join(directory, "cli", "templates"), { recursive: true });
  await mkdir(path.join(directory, "apps"), { recursive: true });
  await cp(path.resolve("cli/templates/default"), path.join(directory, "cli/templates/default"), {
    recursive: true,
  });
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({ name: "gen-cf-app-platform" }),
  );
  await writeFile(
    path.join(directory, "infra.json"),
    JSON.stringify({ workers_dev_subdomain: "example-subdomain" }),
  );
  await execFile("git", ["init", "-b", "main"], { cwd: directory });
  await execFile("git", ["config", "user.email", "test@example.com"], { cwd: directory });
  await execFile("git", ["config", "user.name", "Test"], { cwd: directory });
  await execFile("git", ["add", "."], { cwd: directory });
  await execFile("git", ["commit", "-m", "fixture"], { cwd: directory });
  return directory;
}

test("dry-run generates a valid isolated app without running git commit", async () => {
  const directory = await makeRepository();
  try {
    const { stdout } = await execFile(
      process.execPath,
      [cli, "--dry-run", "--json", "--name", "my demo"],
      { cwd: directory },
    );
    const result = JSON.parse(stdout);
    assert.match(result.app_id, /^[a-z0-9]{10,16}$/);
    assert.equal(
      result.url,
      `https://genapp-${result.app_id}.example-subdomain.workers.dev`,
    );
    const metadata = JSON.parse(
      await readFile(path.join(directory, "apps", result.app_id, "app.json"), "utf8"),
    );
    assert.deepEqual(
      { app_id: metadata.app_id, name: metadata.name, template: metadata.template, ttl: metadata.ttl_hours },
      { app_id: result.app_id, name: "my demo", template: "default", ttl: 24 },
    );
    assert.equal(Number.isFinite(Date.parse(metadata.created_at)), true);
    const source = await readFile(
      path.join(directory, "apps", result.app_id, "src/index.ts"),
      "utf8",
    );
    assert.equal(source.includes("__APP_ID__"), false);
    assert.equal(source.includes("__APP_NAME__"), false);
    const { stdout: log } = await execFile("git", ["log", "--format=%s"], { cwd: directory });
    assert.equal(log.trim(), "fixture");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("invalid names use exit code 6", async () => {
  const directory = await makeRepository();
  try {
    await assert.rejects(
      execFile(process.execPath, [cli, "--dry-run", "--name", "bad!name"], { cwd: directory }),
      (error) => error.code === 6,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("missing templates use exit code 4", async () => {
  const directory = await makeRepository();
  try {
    await assert.rejects(
      execFile(process.execPath, [cli, "--dry-run", "--template", "missing"], { cwd: directory }),
      (error) => error.code === 4,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("template paths cannot escape cli/templates", async () => {
  const directory = await makeRepository();
  try {
    await assert.rejects(
      execFile(process.execPath, [cli, "--dry-run", "--template", "../../"], { cwd: directory }),
      (error) => error.code === 4,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
