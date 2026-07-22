import { createServer } from "node:http";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function toWebRequest(request, url, body) {
  const init = { method: request.method, headers: request.headers };
  if (body.length > 0 && request.method !== "GET" && request.method !== "HEAD") {
    init.body = body;
  }
  return new Request(url, init);
}

async function send(response, target) {
  target.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) target.end(Buffer.from(await response.arrayBuffer()));
  else target.end();
}

function tableNameFrom(sql, expression) {
  const match = sql.match(expression);
  return match?.[1] ?? null;
}

function createD1Database(tables) {
  async function run(sql, params) {
    const createTable = tableNameFrom(
      sql,
      /^\s*CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z0-9_]+)/i,
    );
    if (createTable) {
      if (!tables.has(createTable)) tables.set(createTable, new Map());
      return { success: true };
    }

    const insertTable = tableNameFrom(sql, /^\s*INSERT\s+INTO\s+([a-zA-Z0-9_]+)/i);
    if (insertTable) {
      const table = tables.get(insertTable);
      if (!table) throw new Error(`local D1 table does not exist: ${insertTable}`);
      table.set(1, params[0]);
      return { success: true, meta: { changes: 1 } };
    }
    throw new Error(`local D1 does not support this statement: ${sql}`);
  }

  async function first(sql) {
    const selectTable = tableNameFrom(sql, /\sFROM\s+([a-zA-Z0-9_]+)/i);
    if (selectTable && /^\s*SELECT\s+value/i.test(sql)) {
      const value = tables.get(selectTable)?.get(1);
      return value === undefined ? null : { value };
    }
    throw new Error(`local D1 does not support this query: ${sql}`);
  }

  return {
    async exec(sql) {
      await run(sql, []);
      return { count: 1, duration: 0 };
    },
    prepare(sql) {
      return {
        bind(...params) {
          return {
            run: () => run(sql, params),
            first: () => first(sql),
            all: async () => ({ results: [] }),
          };
        },
        run: () => run(sql, []),
        first: () => first(sql),
        all: async () => ({ results: [] }),
      };
    },
  };
}

function createKvNamespace(values) {
  return {
    async put(key, value, options = {}) {
      const expiresAt = options.expirationTtl
        ? Date.now() + Number(options.expirationTtl) * 1000
        : null;
      values.set(key, { value: String(value), expiresAt });
    },
    async get(key) {
      const entry = values.get(key);
      if (!entry) return null;
      if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
        values.delete(key);
        return null;
      }
      return entry.value;
    },
    async delete(key) {
      values.delete(key);
    },
    async list({ prefix = "" } = {}) {
      return {
        keys: [...values.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

function createR2Bucket(values) {
  return {
    async put(key, value) {
      const bytes =
        typeof value === "string"
          ? Buffer.from(value)
          : Buffer.from(await new Response(value).arrayBuffer());
      values.set(key, bytes);
      return { key };
    },
    async get(key) {
      const bytes = values.get(key);
      if (!bytes) return null;
      return {
        key,
        text: async () => bytes.toString("utf8"),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
    },
    async list({ prefix = "" } = {}) {
      return {
        objects: [...values.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
        truncated: false,
      };
    },
  };
}

function cloudflareResult(results = []) {
  return jsonResponse({ success: true, errors: [], messages: [], result: [{ success: true, results }] });
}

function publicState(state) {
  return {
    workers: [...state.workers.entries()].map(([script_name, worker]) => ({
      script_name,
      enabled: worker.enabled,
      app_id: worker.env.APP_ID,
    })),
    registry_apps: [...state.registry.values()],
    d1_tables: [...state.tables.keys()].sort(),
    kv_keys: [...state.kv.keys()].sort(),
    r2_keys: [...state.r2.keys()].sort(),
  };
}

async function importWorker(code, scriptName) {
  const source = `${code}\n//# sourceURL=local-cloudflare/${scriptName}/worker.js`;
  const url = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  return import(url);
}

async function handleD1Api(body, state) {
  let query;
  try {
    query = JSON.parse(body.toString("utf8"));
  } catch {
    return jsonResponse({ success: false, errors: [{ message: "invalid JSON" }] }, 400);
  }

  if (/SELECT\s+[\s\S]*active_count[\s\S]*already_active/i.test(query.sql)) {
    const active = [...state.registry.values()].filter((app) => app.status === "active");
    return cloudflareResult([
      {
        active_count: active.length,
        already_active: active.some((app) => app.app_id === query.params?.[0]) ? 1 : 0,
      },
    ]);
  }

  if (/INSERT\s+INTO\s+registry_apps/i.test(query.sql)) {
    const [appId, scriptName, name, url, createdAt, expiresAt] = query.params ?? [];
    state.registry.set(appId, {
      app_id: appId,
      script_name: scriptName,
      name,
      url,
      created_at: createdAt,
      expires_at: expiresAt,
      status: "active",
    });
    return cloudflareResult([]);
  }

  return jsonResponse(
    { success: false, errors: [{ message: `unsupported local D1 query: ${query.sql}` }] },
    400,
  );
}

async function handleWorkerUpload(request, url, body, scriptName, state) {
  const formRequest = await toWebRequest(request, url, body);
  const form = await formRequest.formData();
  const metadataPart = form.get("metadata");
  const codePart = form.get("worker.js");
  if (!metadataPart || !codePart || typeof metadataPart === "string" || typeof codePart === "string") {
    return jsonResponse({ success: false, errors: [{ message: "invalid Worker multipart upload" }] }, 400);
  }
  const metadata = JSON.parse(await metadataPart.text());
  const code = await codePart.text();
  const workerModule = await importWorker(code, scriptName);
  if (typeof workerModule.default?.fetch !== "function") {
    return jsonResponse({ success: false, errors: [{ message: "Worker has no default fetch handler" }] }, 400);
  }

  const env = {};
  for (const binding of metadata.bindings ?? []) {
    if (binding.type === "plain_text") env[binding.name] = binding.text;
    if (binding.type === "d1") env[binding.name] = state.DB;
    if (binding.type === "kv_namespace") env[binding.name] = state.KV;
    if (binding.type === "r2_bucket") env[binding.name] = state.BUCKET;
  }
  state.workers.set(scriptName, { code, metadata, module: workerModule, env, enabled: false });
  return jsonResponse({ success: true, errors: [], messages: [], result: { id: scriptName } });
}

async function handleWorkerRequest(request, url, body, scriptName, state, origin) {
  const worker = state.workers.get(scriptName);
  if (!worker?.enabled) return new Response("Worker not found", { status: 404 });

  const prefix = `/${scriptName}`;
  const workerUrl = new URL(url);
  workerUrl.pathname = workerUrl.pathname.slice(prefix.length) || "/";
  const workerRequest = await toWebRequest(request, workerUrl, body);
  const waitUntilPromises = [];
  const context = {
    waitUntil(promise) {
      waitUntilPromises.push(Promise.resolve(promise));
    },
    passThroughOnException() {},
  };
  const response = await worker.module.default.fetch(workerRequest, worker.env, context);
  await Promise.all(waitUntilPromises);
  if (!(response instanceof Response)) {
    throw new Error(`${scriptName} did not return a Response`);
  }
  return response;
}

export async function startLocalCloudflare({ host = "127.0.0.1", port = 8787 } = {}) {
  const state = {
    workers: new Map(),
    registry: new Map(),
    tables: new Map(),
    kv: new Map(),
    r2: new Map(),
  };
  state.DB = createD1Database(state.tables);
  state.KV = createKvNamespace(state.kv);
  state.BUCKET = createR2Bucket(state.r2);

  let origin;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      const body = await requestBody(request);
      let result;

      if (request.method === "GET" && url.pathname === "/__local/state") {
        result = jsonResponse(publicState(state));
      } else if (
        request.method === "POST" &&
        /^\/client\/v4\/accounts\/[^/]+\/d1\/database\/[^/]+\/query$/.test(url.pathname)
      ) {
        result = await handleD1Api(body, state);
      } else {
        const scriptMatch = url.pathname.match(
          /^\/client\/v4\/accounts\/[^/]+\/workers\/scripts\/([^/]+)(\/subdomain)?$/,
        );
        if (request.method === "PUT" && scriptMatch && !scriptMatch[2]) {
          result = await handleWorkerUpload(
            request,
            url,
            body,
            decodeURIComponent(scriptMatch[1]),
            state,
          );
        } else if (request.method === "POST" && scriptMatch?.[2] === "/subdomain") {
          const worker = state.workers.get(decodeURIComponent(scriptMatch[1]));
          if (!worker) result = new Response("Worker not found", { status: 404 });
          else {
            const settings = JSON.parse(body.toString("utf8"));
            worker.enabled = settings.enabled === true;
            result = jsonResponse({ success: true, errors: [], messages: [], result: null });
          }
        } else {
          const localWorkerMatch = url.pathname.match(/^\/(genapp-[a-z0-9]{10,16})(?:\/|$)/);
          if (localWorkerMatch) {
            result = await handleWorkerRequest(
              request,
              url,
              body,
              localWorkerMatch[1],
              state,
              origin,
            );
          } else {
            result = new Response("not found", { status: 404 });
          }
        }
      }
      await send(result, response);
    } catch (error) {
      await send(jsonResponse({ error: error.message }, 500), response);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  origin = `http://${host}:${address.port}`;

  return {
    origin,
    state,
    snapshot: () => publicState(state),
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
