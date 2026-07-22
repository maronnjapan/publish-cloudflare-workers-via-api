#!/usr/bin/env node

import {
  APP_ID_PATTERN,
  d1Query,
  getD1Rows,
  readInfra,
  requireEnv,
} from "./lib.mjs";

const VALID_STATUSES = new Set(["generating", "deployed", "failed"]);

async function main() {
  const [requestId, status, appId] = process.argv.slice(2);
  if (!requestId || !VALID_STATUSES.has(status)) {
    throw new Error(
      "usage: node scripts/update-request.mjs <request_id> <generating|deployed|failed> [app_id]",
    );
  }
  if (status === "deployed" && (!appId || !APP_ID_PATTERN.test(appId))) {
    throw new Error("deployed status requires a valid app_id");
  }

  const infra = await readInfra();
  const token = requireEnv("CLOUDFLARE_API_TOKEN");
  const existing = await d1Query(
    infra,
    token,
    "SELECT status FROM registry_requests WHERE request_id = ?1",
    [requestId],
  );
  if (getD1Rows(existing).length === 0) {
    process.stderr.write(`warning: request ${requestId} does not exist\n`);
    return;
  }

  const now = new Date().toISOString();
  if (status === "generating") {
    await d1Query(
      infra,
      token,
      "UPDATE registry_requests SET status = 'generating', updated_at = ?2 WHERE request_id = ?1",
      [requestId, now],
    );
  } else if (status === "deployed") {
    const url = `https://genapp-${appId}.${infra.workers_dev_subdomain}.workers.dev`;
    await d1Query(
      infra,
      token,
      `UPDATE registry_requests
       SET status = 'deployed', app_id = ?2, url = ?3, error = NULL, updated_at = ?4
       WHERE request_id = ?1`,
      [requestId, appId, url, now],
    );
  } else {
    await d1Query(
      infra,
      token,
      `UPDATE registry_requests
       SET status = 'failed', error = 'ci_failed', updated_at = ?2
       WHERE request_id = ?1 AND status <> 'failed'`,
      [requestId, now],
    );
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
