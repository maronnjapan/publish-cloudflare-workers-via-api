import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const rootDirectory = fileURLToPath(new URL("../", import.meta.url));
const registry = "https://registry.npmjs.org/";
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";

function usage() {
  console.log(`Usage: npm run publish:cli [-- --dry-run]

Publishes the package in cli/ using the npm account logged in on this machine.

Options:
  --dry-run  Run every local check and npm's publish dry-run without publishing
  --help     Show this help`);
}

function run(args) {
  const result = spawnSync(npmCommand, args, {
    cwd: rootDirectory,
    stdio: "inherit",
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const options = new Set(process.argv.slice(2));
if (options.has("--help")) {
  usage();
  process.exit(0);
}
for (const option of options) {
  if (option !== "--dry-run") {
    console.error(`Unknown option: ${option}`);
    usage();
    process.exit(2);
  }
}

const [rootPackage, cliPackage] = await Promise.all(
  ["package.json", "cli/package.json"].map(async (path) =>
    JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), "utf8")),
  ),
);
const expectedPackage = `${cliPackage.name}@${cliPackage.version}`;

if (rootPackage.config?.genCfAppPackage !== expectedPackage) {
  throw new Error(
    `Version mismatch: package.json config.genCfAppPackage must be ${expectedPackage}`,
  );
}
if (cliPackage.publishConfig?.registry !== registry) {
  throw new Error(`cli/package.json publishConfig.registry must be ${registry}`);
}
if (cliPackage.publishConfig?.access !== "public") {
  throw new Error("cli/package.json publishConfig.access must be public");
}

console.log(`Preparing ${expectedPackage} for local npm publication.`);
run(["run", "check"]);
run(["test"]);
run(["publish", "./cli", "--dry-run", "--access", "public", "--registry", registry]);

if (options.has("--dry-run")) {
  console.log(`Dry-run complete. ${expectedPackage} was not published.`);
  process.exit(0);
}

run(["whoami", "--registry", registry]);
run(["publish", "./cli", "--access", "public", "--registry", registry]);
