import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

test("the packed public npm CLI includes its templates and runs without repository CLI sources", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "genapp-npm-test-"));
  const packed = path.join(temporary, "packed");
  const repository = path.join(temporary, "repository");
  await mkdir(packed);
  await mkdir(repository);
  try {
    const { stdout: packOutput } = await execFile(
      "npm",
      ["pack", path.resolve("cli"), "--pack-destination", packed, "--json"],
      { cwd: repository },
    );
    const pack = JSON.parse(packOutput)[0];
    const paths = pack.files.map((file) => file.path);
    assert.equal(pack.name, "gen-cf-app");
    assert.equal(paths.includes("bin/gen-cf-app.mjs"), true);
    assert.equal(paths.includes("templates/default/app.json.tmpl"), true);
    assert.equal(paths.includes("templates/default/src/index.ts"), true);

    await writeFile(
      path.join(repository, "package.json"),
      `${JSON.stringify({ name: "gen-cf-app-platform", private: true }, null, 2)}\n`,
    );
    await writeFile(
      path.join(repository, "infra.json"),
      `${JSON.stringify({ workers_dev_subdomain: "npm-package-test" }, null, 2)}\n`,
    );
    await writeFile(path.join(repository, ".gitignore"), "node_modules/\n");
    await execFile("git", ["init", "-b", "main"], { cwd: repository });
    await execFile("git", ["config", "user.email", "test@example.com"], { cwd: repository });
    await execFile("git", ["config", "user.name", "Test"], { cwd: repository });
    await execFile("git", ["add", "."], { cwd: repository });
    await execFile("git", ["commit", "-m", "fixture"], { cwd: repository });

    const tarball = path.join(packed, pack.filename);
    await execFile(
      "npm",
      ["install", "--no-save", "--package-lock=false", tarball],
      { cwd: repository },
    );
    const { stdout } = await execFile(
      path.join(repository, "node_modules", ".bin", "gen-cf-app"),
      ["--dry-run", "--json", "--name", "from npm"],
      { cwd: repository },
    );
    const generated = JSON.parse(stdout);
    const metadata = JSON.parse(
      await readFile(path.join(repository, "apps", generated.app_id, "app.json"), "utf8"),
    );
    assert.equal(metadata.name, "from npm");
    assert.equal(metadata.template, "default");
    assert.equal(metadata.ttl_hours, 24);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
