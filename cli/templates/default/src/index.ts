export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  BUCKET: R2Bucket;
  APP_ID: string;
}

export const table = (env: Env, name: string): string => `app_${env.APP_ID}_${name}`;
export const kvKey = (env: Env, key: string): string => `${env.APP_ID}:${key}`;
export const r2Key = (env: Env, key: string): string => `${env.APP_ID}/${key}`;
export const KV_TTL = 90_000;

const APP_NAME = "__APP_NAME__";
const CREATED_AT = "__CREATED_AT__";
const EXPIRES_AT = new Date(Date.parse(CREATED_AT) + 24 * 60 * 60 * 1000).toISOString();

function json(value: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(value), { ...init, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET") return new Response("method not allowed", { status: 405 });

    if (url.pathname === "/health") return new Response("ok", { status: 200 });
    if (url.pathname === "/") {
      return json({
        app_id: env.APP_ID,
        name: APP_NAME,
        created_at: CREATED_AT,
        expires_at: EXPIRES_AT,
      });
    }

    if (url.pathname === "/demo/d1") {
      const tableName = table(env, "demo");
      await env.DB.exec(
        `CREATE TABLE IF NOT EXISTS ${tableName} (id INTEGER PRIMARY KEY, value TEXT NOT NULL)`,
      );
      await env.DB.prepare(
        `INSERT INTO ${tableName} (id, value) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET value = excluded.value`,
      )
        .bind("hello from D1")
        .run();
      const row = await env.DB.prepare(`SELECT value FROM ${tableName} WHERE id = 1`).first<{
        value: string;
      }>();
      return json({ value: row?.value ?? null });
    }

    if (url.pathname === "/demo/kv") {
      const key = kvKey(env, "demo");
      await env.KV.put(key, "hello from KV", { expirationTtl: KV_TTL });
      return json({ value: await env.KV.get(key) });
    }

    if (url.pathname === "/demo/r2") {
      const key = r2Key(env, "demo.txt");
      await env.BUCKET.put(key, "hello from R2");
      const object = await env.BUCKET.get(key);
      return json({ value: object ? await object.text() : null });
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
