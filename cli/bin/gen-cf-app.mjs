#!/usr/bin/env node

import { randomInt } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { accessSync } from "node:fs";
import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCallback);
const ROOT_PACKAGE_NAME = "gen-cf-app-platform";
const CLI_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_ID_PATTERN = /^[a-z0-9]{10,16}$/;
const NAME_PATTERN = /^[a-zA-Z0-9 _-]{0,40}$/;

class CliError extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseArgs(argv) {
  const options = {
    template: "default",
    name: undefined,
    push: true,
    dryRun: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--template" || arg === "--name") {
      if (i + 1 >= argv.length) {
        throw new CliError(`${arg} requires a value`, 1);
      }
      const value = argv[++i];
      if (arg === "--template") options.template = value;
      else options.name = value;
    } else if (arg === "--no-push") {
      options.push = false;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
      options.push = false;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "gen-cf-app [--template <name>] [--name <string>] [--no-push] [--dry-run] [--json]\n",
      );
      process.exit(0);
    } else {
      throw new CliError(`unknown option: ${arg}`, 1);
    }
  }
  return options;
}

async function assertRepositoryRoot(root) {
  try {
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    if (pkg.name !== ROOT_PACKAGE_NAME) throw new Error("wrong package name");
  } catch {
    throw new CliError("gen-cf-app must be run from the repository root", 2);
  }
}

async function assertCleanWorkingTree(root) {
  try {
    const { stdout } = await execFile("git", ["status", "--porcelain"], { cwd: root });
    if (stdout.trim() !== "") {
      throw new CliError("working tree is dirty", 3);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("unable to inspect git working tree", 3);
  }
}

function makeAppId(now = Date.now()) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const timestamp = Math.floor(now / 1000).toString(36);
  let random = "";
  for (let i = 0; i < 4; i += 1) random += alphabet[randomInt(alphabet.length)];
  const appId = timestamp + random;
  if (!APP_ID_PATTERN.test(appId)) throw new Error("generated app_id is invalid");
  return appId;
}

function isoSeconds(now = Date.now()) {
  return new Date(Math.floor(now / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

async function replacePlaceholders(directory, replacements) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await replacePlaceholders(entryPath, replacements);
      continue;
    }
    if (!entry.isFile()) continue;
    let contents = await readFile(entryPath, "utf8");
    for (const [placeholder, value] of Object.entries(replacements)) {
      contents = contents.replaceAll(placeholder, value);
    }
    await writeFile(entryPath, contents);
  }
}

async function pushWithRetries(root) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) {
      try {
        await execFile("git", ["pull", "--rebase", "origin", "main"], { cwd: root });
      } catch (error) {
        lastError = error;
        continue;
      }
    }
    try {
      await execFile("git", ["push", "origin", "main"], { cwd: root });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new CliError(`git push failed: ${lastError?.message ?? "unknown error"}`, 5);
}

async function pathExists(target) {
  try {
    accessSync(target, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = process.cwd();
  await assertRepositoryRoot(root);
  await assertCleanWorkingTree(root);

  if (options.name !== undefined && !NAME_PATTERN.test(options.name)) {
    throw new CliError("--name must match ^[a-zA-Z0-9 _-]{0,40}$", 6);
  }

  const templatesRoot = path.join(CLI_PACKAGE_ROOT, "templates");
  const templateDirectory = path.resolve(templatesRoot, options.template);
  const templateRelative = path.relative(templatesRoot, templateDirectory);
  if (templateRelative.startsWith("..") || path.isAbsolute(templateRelative)) {
    throw new CliError(`template does not exist: ${options.template}`, 4);
  }
  try {
    if (!(await stat(templateDirectory)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new CliError(`template does not exist: ${options.template}`, 4);
  }

  let appId;
  let appDirectory;
  do {
    appId = makeAppId();
    appDirectory = path.join(root, "apps", appId);
  } while (await pathExists(appDirectory));

  const createdAt = isoSeconds();
  const name = options.name ?? appId;
  await mkdir(path.dirname(appDirectory), { recursive: true });
  await cp(templateDirectory, appDirectory, { recursive: true, errorOnExist: true });
  await replacePlaceholders(appDirectory, {
    __APP_ID__: appId,
    __APP_NAME__: name,
    __CREATED_AT__: createdAt,
  });
  const appTemplate = path.join(appDirectory, "app.json.tmpl");
  const appJson = path.join(appDirectory, "app.json");
  if (!(await pathExists(appTemplate))) {
    throw new Error(`template ${options.template} is missing app.json.tmpl`);
  }
  await rename(appTemplate, appJson);

  if (!options.dryRun) {
    const relativeAppDirectory = path.relative(root, appDirectory);
    await execFile("git", ["add", "--", relativeAppDirectory], { cwd: root });
    await execFile("git", ["commit", "-m", `gen-cf-app: add ${appId}`], { cwd: root });
    if (options.push) await pushWithRetries(root);
  }

  const infra = JSON.parse(await readFile(path.join(root, "infra.json"), "utf8"));
  if (typeof infra.workers_dev_subdomain !== "string" || !infra.workers_dev_subdomain) {
    throw new Error("infra.json does not contain workers_dev_subdomain");
  }
  const url = `https://genapp-${appId}.${infra.workers_dev_subdomain}.workers.dev`;
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ app_id: appId, url })}\n`);
  } else {
    process.stdout.write(`app_id: ${appId}\n`);
    process.stdout.write(`url:    ${url}\n`);
    process.stdout.write(
      "note:   デプロイ完了は GitHub Actions の deploy-app ワークフローを確認してください\n",
    );
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(error instanceof CliError ? error.exitCode : 1);
});
