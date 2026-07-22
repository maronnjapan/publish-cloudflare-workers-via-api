interface Env {
  DB: D1Database;
  KV: KVNamespace;
  BUCKET: R2Bucket;
  CF_API_TOKEN: string;
  ACCOUNT_ID: string;
}

interface RegisteredApp {
  app_id: string;
  script_name: string;
}

interface WorkerScript {
  id?: string;
  name?: string;
  created_on?: string;
}

const MAX_APPS_PER_RUN = 20;
const SUBREQUEST_BUDGET = 900;
const DAY_MS = 24 * 60 * 60 * 1000;

class RunBudget {
  used = 0;

  async call<T>(operation: () => Promise<T>): Promise<T> {
    if (this.used >= SUBREQUEST_BUDGET) throw new Error("subrequest budget reached; retry next cron");
    this.used += 1;
    return operation();
  }
}

function apiUrl(env: Env, suffix: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.ACCOUNT_ID)}${suffix}`;
}

async function deleteWorker(env: Env, scriptName: string, budget: RunBudget): Promise<void> {
  if (!scriptName.startsWith("genapp-")) {
    throw new Error(`refusing to delete non-generated Worker: ${scriptName}`);
  }
  const response = await budget.call(() =>
    fetch(apiUrl(env, `/workers/scripts/${encodeURIComponent(scriptName)}?force=true`), {
      method: "DELETE",
      headers: { authorization: `Bearer ${env.CF_API_TOKEN}` },
    }),
  );
  if (!response.ok && response.status !== 404) {
    throw new Error(`Worker delete failed for ${scriptName}: HTTP ${response.status}`);
  }
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

async function deleteD1Tables(env: Env, appId: string, budget: RunBudget): Promise<void> {
  const tableRows = await budget.call(() =>
    env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'app_' || ?1 || '\\_%' ESCAPE '\\'",
    )
      .bind(appId)
      .all<{ name: string }>(),
  );
  for (const row of tableRows.results) {
    if (!row.name.startsWith(`app_${appId}_`)) continue;
    await budget.call(() => env.DB.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(row.name)}`));
  }
}

async function deleteKvKeys(env: Env, appId: string, budget: RunBudget): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await budget.call(() => env.KV.list({ prefix: `${appId}:`, cursor, limit: 1000 }));
    for (const key of page.keys) await budget.call(() => env.KV.delete(key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

async function deleteR2Objects(env: Env, appId: string, budget: RunBudget): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await budget.call(() =>
      env.BUCKET.list({ prefix: `${appId}/`, cursor, limit: 1000 }),
    );
    const keys = page.objects.map((object) => object.key);
    for (let offset = 0; offset < keys.length; offset += 1000) {
      await budget.call(() => env.BUCKET.delete(keys.slice(offset, offset + 1000)));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

async function deleteAppData(env: Env, appId: string, budget: RunBudget): Promise<void> {
  await deleteD1Tables(env, appId, budget);
  await deleteKvKeys(env, appId, budget);
  await deleteR2Objects(env, appId, budget);
}

async function reapRegisteredApps(env: Env, now: string, budget: RunBudget): Promise<void> {
  const expired = await budget.call(() =>
    env.DB.prepare(
      `SELECT app_id, script_name
       FROM registry_apps
       WHERE status = 'active' AND expires_at <= ?1
       ORDER BY expires_at
       LIMIT 20`,
    )
      .bind(now)
      .all<RegisteredApp>(),
  );

  for (const app of expired.results.slice(0, MAX_APPS_PER_RUN)) {
    try {
      await deleteWorker(env, app.script_name, budget);
      await deleteAppData(env, app.app_id, budget);
      await budget.call(() =>
        env.DB.prepare(
          "UPDATE registry_apps SET status = 'deleted', deleted_at = ?2 WHERE app_id = ?1",
        )
          .bind(app.app_id, now)
          .run(),
      );
    } catch (error) {
      console.error(`failed to reap ${app.app_id}`, error);
      if (budget.used >= SUBREQUEST_BUDGET) return;
    }
  }
}

async function listWorkerScripts(env: Env, budget: RunBudget): Promise<WorkerScript[]> {
  const scripts: WorkerScript[] = [];
  let page = 1;
  let totalPages = 1;
  do {
    const response = await budget.call(() =>
      fetch(apiUrl(env, `/workers/scripts?per_page=100&page=${page}`), {
        headers: { authorization: `Bearer ${env.CF_API_TOKEN}` },
      }),
    );
    if (!response.ok) throw new Error(`List Workers failed: HTTP ${response.status}`);
    const payload = (await response.json()) as {
      success?: boolean;
      errors?: Array<{ message?: string }>;
      result?: WorkerScript[];
      result_info?: { total_pages?: number };
    };
    if (payload.success === false || !Array.isArray(payload.result)) {
      throw new Error(payload.errors?.[0]?.message ?? "List Workers returned an invalid response");
    }
    scripts.push(...payload.result);
    totalPages = payload.result_info?.total_pages ?? 1;
    page += 1;
  } while (page <= totalPages);
  return scripts;
}

async function cleanOrphans(env: Env, nowMs: number, budget: RunBudget): Promise<void> {
  let scripts: WorkerScript[];
  try {
    scripts = await listWorkerScripts(env, budget);
  } catch (error) {
    console.error("orphan scan failed", error);
    return;
  }

  for (const script of scripts) {
    const scriptName = script.id ?? script.name ?? "";
    if (!scriptName.startsWith("genapp-")) continue;
    const createdMs = Date.parse(script.created_on ?? "");
    if (!Number.isFinite(createdMs) || createdMs > nowMs - DAY_MS) continue;
    const appId = scriptName.slice("genapp-".length);
    try {
      const active = await budget.call(() =>
        env.DB.prepare(
          "SELECT 1 AS present FROM registry_apps WHERE app_id = ?1 AND status = 'active' LIMIT 1",
        )
          .bind(appId)
          .first<{ present: number }>(),
      );
      if (active) continue;
      const createdAt = new Date(createdMs).toISOString();
      const expiresAt = new Date(createdMs + DAY_MS).toISOString();
      // Persist a recovery marker before deleting the Worker. If any later storage
      // operation fails, the normal registered-app path retries it on the next cron.
      await budget.call(() =>
        env.DB.prepare(
          `INSERT INTO registry_apps
             (app_id, script_name, name, url, created_at, expires_at, status)
           VALUES (?1, ?2, ?1, '', ?3, ?4, 'active')
           ON CONFLICT(app_id) DO UPDATE SET
             script_name = excluded.script_name,
             expires_at = excluded.expires_at,
             status = 'active',
             deleted_at = NULL`,
        )
          .bind(appId, scriptName, createdAt, expiresAt)
          .run(),
      );
      await deleteWorker(env, scriptName, budget);
      await deleteAppData(env, appId, budget);
      await budget.call(() =>
        env.DB.prepare(
          "UPDATE registry_apps SET status = 'deleted', deleted_at = ?2 WHERE app_id = ?1",
        )
          .bind(appId, new Date(nowMs).toISOString())
          .run(),
      );
    } catch (error) {
      console.error(`failed to clean orphan ${scriptName}`, error);
      if (budget.used >= SUBREQUEST_BUDGET) return;
    }
  }
}

async function runMaintenance(env: Env, now = new Date()): Promise<void> {
  const budget = new RunBudget();
  const nowIso = now.toISOString();
  await reapRegisteredApps(env, nowIso, budget);
  if (budget.used < SUBREQUEST_BUDGET) await cleanOrphans(env, now.getTime(), budget);
  if (budget.used >= SUBREQUEST_BUDGET) return;

  const ninetyDaysAgo = new Date(now.getTime() - 90 * DAY_MS).toISOString();
  const fifteenMinutesAgo = new Date(now.getTime() - 15 * 60 * 1000).toISOString();
  const sevenDaysAgoDate = new Date(now.getTime() - 7 * DAY_MS).toISOString().slice(0, 10);

  await budget.call(() =>
    env.DB.prepare(
      "DELETE FROM registry_apps WHERE status = 'deleted' AND deleted_at < ?1",
    )
      .bind(ninetyDaysAgo)
      .run(),
  );
  await budget.call(() =>
    env.DB.prepare(
      `UPDATE registry_requests
       SET status = 'failed', error = 'timeout', updated_at = ?1
       WHERE status IN ('pending', 'generating') AND created_at < ?2`,
    )
      .bind(nowIso, fifteenMinutesAgo)
      .run(),
  );
  await budget.call(() =>
    env.DB.prepare("DELETE FROM registry_requests WHERE created_at < ?1")
      .bind(ninetyDaysAgo)
      .run(),
  );
  await budget.call(() =>
    env.DB.prepare("DELETE FROM registry_rate_limits WHERE date_utc < ?1")
      .bind(sevenDaysAgoDate)
      .run(),
  );
}

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runMaintenance(env).catch((error) => {
        console.error("reaper run failed", error);
      }),
    );
  },
} satisfies ExportedHandler<Env>;

export { runMaintenance };
