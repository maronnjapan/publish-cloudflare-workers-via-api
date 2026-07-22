import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

async function text(file) {
  return readFile(file, "utf8");
}

test("all GitHub Actions workflows are valid YAML and deployment is serialized", async () => {
  for (const file of [
    ".github/workflows/deploy-app.yml",
    ".github/workflows/generate-app.yml",
    ".github/workflows/deploy-system.yml",
  ]) {
    const workflow = parse(await text(file));
    assert.equal(typeof workflow, "object");
    assert.equal(typeof workflow.jobs, "object");
  }
  const deploy = parse(await text(".github/workflows/deploy-app.yml"));
  const generate = parse(await text(".github/workflows/generate-app.yml"));
  assert.equal(deploy.concurrency.group, "deploy-app");
  assert.equal(generate.concurrency.group, "deploy-app");
  assert.equal(deploy.concurrency["cancel-in-progress"], false);
  assert.equal(generate.permissions.contents, "write");
});

test("CI executes an exact public npm CLI version and the CLI is not a root workspace", async () => {
  const rootPackage = JSON.parse(await text("package.json"));
  const cliPackage = JSON.parse(await text("cli/package.json"));
  const generateWorkflow = await text(".github/workflows/generate-app.yml");
  assert.equal(rootPackage.workspaces.includes("cli"), false);
  assert.equal(cliPackage.private, undefined);
  assert.equal(cliPackage.publishConfig.access, "public");
  assert.equal(
    rootPackage.config.genCfAppPackage,
    `${cliPackage.name}@${cliPackage.version}`,
  );
  assert.match(generateWorkflow, /npm exec --yes --package="\$CLI_PACKAGE" -- gen-cf-app/);
});

test("CLI publication uses a local npm script and no Actions workflow", async () => {
  const rootPackage = JSON.parse(await text("package.json"));
  const publishScript = await text("scripts/publish-cli.mjs");
  const workflowSources = await Promise.all(
    [
      ".github/workflows/deploy-app.yml",
      ".github/workflows/generate-app.yml",
      ".github/workflows/deploy-system.yml",
    ].map(text),
  );
  await assert.rejects(access(".github/workflows/publish-cli.yml"), { code: "ENOENT" });
  assert.equal(rootPackage.scripts["publish:cli"], "node scripts/publish-cli.mjs");
  assert.match(publishScript, /\["whoami", "--registry", registry\]/);
  assert.match(publishScript, /\["publish", "\.\/cli", "--dry-run"/);
  assert.doesNotMatch(publishScript, /NPM_TOKEN|NODE_AUTH_TOKEN|--provenance/);
  assert.equal(workflowSources.some((source) => /\bnpm publish\b/.test(source)), false);
});

test("system deployment fixes the per-IP quota at ten and installs the 15-minute cron", async () => {
  const portalDeploy = await text("scripts/deploy-portal.mjs");
  const reaperDeploy = await text("scripts/deploy-reaper.mjs");
  assert.match(
    portalDeploy,
    /RATE_LIMIT_PER_IP_PER_DAY", text: "10"/,
  );
  assert.match(portalDeploy, /RATE_LIMIT_GLOBAL_PER_DAY", text: "50"/);
  assert.match(reaperDeploy, /\*\/15 \* \* \* \*/);
});

test("Cloudflare operations use REST calls and generated/system prefixes stay separate", async () => {
  const implementation = await Promise.all(
    [
      "scripts/setup.mjs",
      "scripts/deploy-app.mjs",
      "scripts/deploy-reaper.mjs",
      "scripts/deploy-portal.mjs",
      "system/reaper/src/index.ts",
    ].map(text),
  );
  assert.equal(implementation.some((source) => /\bwrangler\b/.test(source)), false);
  assert.match(implementation[1], /`genapp-\$\{appId\}`/);
  assert.match(implementation[2], /"gensys-reaper"/);
  assert.match(implementation[3], /"gensys-portal"/);
  assert.match(implementation[4], /refusing to delete non-generated Worker/);
});

test("SPEC documents the requested ten-per-IP quota consistently", async () => {
  const spec = await text("SPEC.md");
  assert.match(spec, /RATE_LIMIT_PER_IP_PER_DAY = 10/);
  assert.match(spec, /11 回目\(既定上限 10 の超過\)/);
  assert.doesNotMatch(spec, /既定 5 回\/日\/IP|既定上限 5|RATE_LIMIT_PER_IP_PER_DAY = 5/);
});
