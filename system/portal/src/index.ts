interface Env {
  DB: D1Database;
  RATE_LIMIT_PER_IP_PER_DAY: string;
  RATE_LIMIT_GLOBAL_PER_DAY: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_DISPATCH_TOKEN: string;
}

interface RequestRow {
  request_id: string;
  status: "pending" | "generating" | "deployed" | "failed";
  app_id: string | null;
  url: string | null;
  error: string | null;
  created_at: string;
}

const NAME_PATTERN = /^[a-zA-Z0-9 _-]{0,40}$/;

const HTML = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>使い捨て Cloudflare Workers アプリ</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
    body { margin: 0; padding: 2rem 1rem; background: #f5f7fb; color: #172033; }
    main { width: min(36rem, 100%); margin: 0 auto; padding: 2rem; box-sizing: border-box; background: white; border: 1px solid #dfe4ec; border-radius: 1rem; box-shadow: 0 1rem 3rem #17203314; }
    h1 { margin-top: 0; font-size: 1.5rem; }
    label { display: block; margin: 1rem 0 .35rem; font-weight: 650; }
    input, button { box-sizing: border-box; width: 100%; min-height: 2.75rem; border-radius: .55rem; font: inherit; }
    input { border: 1px solid #aab4c4; padding: .6rem .75rem; background: white; color: #172033; }
    .template { padding: .7rem .75rem; border-radius: .55rem; background: #eef2f7; }
    button { margin-top: 1.25rem; border: 0; background: #175cd3; color: white; font-weight: 700; cursor: pointer; }
    button:disabled { opacity: .5; cursor: not-allowed; }
    #quota { margin-top: 1rem; color: #4b5870; }
    #status { min-height: 1.5rem; margin-top: 1.25rem; padding: .85rem; border-radius: .55rem; background: #f3f5f8; overflow-wrap: anywhere; }
    a { color: #175cd3; }
    @media (prefers-color-scheme: dark) {
      body { background: #101522; color: #edf2ff; }
      main { background: #1b2333; border-color: #344057; box-shadow: none; }
      input { background: #101522; color: #edf2ff; border-color: #647089; }
      .template, #status { background: #252f42; }
      #quota { color: #bac5d8; }
      a { color: #86b7ff; }
    }
  </style>
</head>
<body>
  <main>
    <h1>使い捨てアプリを発行</h1>
    <form id="form">
      <label for="name">アプリ名（任意）</label>
      <input id="name" name="name" maxlength="40" pattern="[a-zA-Z0-9 _-]*" autocomplete="off">
      <label>テンプレート</label>
      <div class="template">default</div>
      <button id="submit" type="submit">アプリ発行</button>
    </form>
    <div id="quota" aria-live="polite">本日の残り発行回数を確認しています…</div>
    <div id="status" aria-live="polite"></div>
  </main>
  <script>
    const form = document.querySelector('#form');
    const button = document.querySelector('#submit');
    const quota = document.querySelector('#quota');
    const statusBox = document.querySelector('#status');
    let quotaExhausted = false;

    function setBusy(busy) { button.disabled = busy || quotaExhausted; }
    function setStatus(text) { statusBox.replaceChildren(document.createTextNode(text)); }

    async function refreshQuota() {
      try {
        const response = await fetch('/api/quota');
        if (!response.ok) throw new Error('quota request failed');
        const data = await response.json();
        quotaExhausted = data.remaining === 0;
        quota.textContent = '本日の残り発行回数: ' + data.remaining + ' / ' + data.limit + ' (UTC 日次リセット)';
        setBusy(false);
      } catch {
        quota.textContent = '本日の残り発行回数を取得できませんでした';
      }
    }

    async function poll(requestId, startedAt) {
      if (Date.now() - startedAt >= 10 * 60 * 1000) {
        setStatus('作成に失敗しました(timeout)');
        return;
      }
      try {
        const response = await fetch('/api/requests/' + encodeURIComponent(requestId));
        if (!response.ok) throw new Error('status request failed');
        const data = await response.json();
        if (data.status === 'deployed') {
          statusBox.replaceChildren();
          const link = document.createElement('a');
          link.href = data.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = data.url;
          statusBox.append(link, document.createElement('br'), document.createTextNode('このアプリと保存データは 24 時間後に自動削除されます'));
          return;
        }
        if (data.status === 'failed') {
          setStatus('作成に失敗しました(' + (data.error || 'ci_failed') + ')');
          return;
        }
        setStatus('アプリを作成しています…');
      } catch {
        setStatus('状態を取得できませんでした。再試行しています…');
      }
      window.setTimeout(() => poll(requestId, startedAt), 3000);
    }

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      setBusy(true);
      setStatus('発行リクエストを送信しています…');
      try {
        const response = await fetch('/api/apps', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: document.querySelector('#name').value, template: 'default' })
        });
        const data = await response.json();
        if (response.status === 429) {
          quotaExhausted = true;
          setStatus('本日の発行上限に達しました。UTC の日付が変わってから再度お試しください');
          return;
        }
        if (!response.ok) throw new Error(data.message || data.error || 'request failed');
        setStatus('アプリを作成しています…');
        poll(data.request_id, Date.now());
      } catch (error) {
        setStatus('作成に失敗しました(' + error.message + ')');
      } finally {
        await refreshQuota();
        setBusy(false);
      }
    });

    refreshQuota();
  </script>
</body>
</html>`;

function json(value: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json; charset=utf-8");
  responseHeaders.set("cache-control", "no-store");
  return new Response(JSON.stringify(value), { status, headers: responseHeaders });
}

function errorResponse(code: string, message: string, status: number, headers?: HeadersInit): Response {
  return json({ error: code, message }, status, headers);
}

function parsePositiveLimit(value: string, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function expandIpv6(input: string): number[] | null {
  let address = input.toLowerCase().split("%", 1)[0];
  const ipv4Match = address.match(/(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (ipv4Match) {
    const octets = ipv4Match[1].split(".").map(Number);
    if (octets.some((part) => part < 0 || part > 255)) return null;
    address = `${address.slice(0, -ipv4Match[1].length)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  if (!/^[0-9a-f:]+$/.test(address) || address.includes(":::")) return null;
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  if ([...left, ...right].some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  return [...left, ...Array(Math.max(0, missing)).fill("0"), ...right].map((part) =>
    Number.parseInt(part, 16),
  );
}

function compressIpv6(parts: number[]): string {
  let bestStart = -1;
  let bestLength = 0;
  for (let index = 0; index < parts.length; ) {
    if (parts[index] !== 0) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < parts.length && parts[end] === 0) end += 1;
    if (end - index > bestLength && end - index >= 2) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end;
  }
  if (bestStart < 0) return parts.map((part) => part.toString(16)).join(":");
  const left = parts.slice(0, bestStart).map((part) => part.toString(16)).join(":");
  const right = parts
    .slice(bestStart + bestLength)
    .map((part) => part.toString(16))
    .join(":");
  return `${left}::${right}`;
}

function ipKey(value: string | null): string {
  if (!value) return "unknown";
  const trimmed = value.trim();
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(trimmed)) return trimmed;
  const expanded = expandIpv6(trimmed);
  if (!expanded) return trimmed.toLowerCase();
  return `${compressIpv6([...expanded.slice(0, 4), 0, 0, 0, 0])}/64`;
}

function utcDate(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function retryAfterUtcMidnight(now = new Date()): string {
  const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return String(Math.max(1, Math.ceil((tomorrow - now.getTime()) / 1000)));
}

async function incrementCounter(
  env: Env,
  scope: "ip" | "global",
  key: string,
  date: string,
): Promise<number> {
  const result = await env.DB.prepare(
    `INSERT INTO registry_rate_limits (scope, key, date_utc, count)
     VALUES (?1, ?2, ?3, 1)
     ON CONFLICT (scope, key, date_utc) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(scope, key, date)
    .first<{ count: number }>();
  if (!result) throw new Error("rate limit counter returned no value");
  return Number(result.count);
}

async function applyRateLimit(env: Env, key: string, date: string): Promise<boolean> {
  const ipLimit = parsePositiveLimit(env.RATE_LIMIT_PER_IP_PER_DAY, 10);
  const globalLimit = parsePositiveLimit(env.RATE_LIMIT_GLOBAL_PER_DAY, 50);
  const ipCount = await incrementCounter(env, "ip", key, date);
  if (ipCount > ipLimit) return false;

  const globalCount = await incrementCounter(env, "global", "*", date);
  if (globalCount <= globalLimit) return true;
  try {
    await env.DB.prepare(
      `UPDATE registry_rate_limits
       SET count = CASE WHEN count > 0 THEN count - 1 ELSE 0 END
       WHERE scope = 'ip' AND key = ?1 AND date_utc = ?2`,
    )
      .bind(key, date)
      .run();
  } catch (error) {
    console.error("failed to refund IP rate-limit counter", error);
  }
  return false;
}

async function handleQuota(request: Request, env: Env): Promise<Response> {
  const key = ipKey(request.headers.get("CF-Connecting-IP"));
  const date = utcDate();
  const row = await env.DB.prepare(
    `SELECT count FROM registry_rate_limits
     WHERE scope = 'ip' AND key = ?1 AND date_utc = ?2`,
  )
    .bind(key, date)
    .first<{ count: number }>();
  const limit = parsePositiveLimit(env.RATE_LIMIT_PER_IP_PER_DAY, 10);
  const used = Number(row?.count ?? 0);
  return json({ limit, used, remaining: Math.max(0, limit - used) });
}

async function handleRequestStatus(requestId: string, env: Env): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT request_id, status, app_id, url, error, created_at
     FROM registry_requests WHERE request_id = ?1`,
  )
    .bind(requestId)
    .first<RequestRow>();
  if (!row) return errorResponse("not_found", "request was not found", 404);
  return json(row);
}

async function dispatchWorkflow(env: Env, inputs: Record<string, string>): Promise<boolean> {
  const response = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}/actions/workflows/generate-app.yml/dispatches`,
    {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        "content-type": "application/json",
        "user-agent": "gensys-portal",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({ ref: "main", inputs }),
    },
  );
  return response.status === 204;
}

async function handleCreate(request: Request, env: Env): Promise<Response> {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  if (!host || !origin || origin !== `https://${host}`) {
    return errorResponse("origin_mismatch", "Origin does not match this portal", 403);
  }

  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return errorResponse("invalid_input", "request body must be valid JSON", 400);
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return errorResponse("invalid_input", "request body must be a JSON object", 400);
  }
  const body = input as Record<string, unknown>;
  const name = body.name === undefined ? "" : body.name;
  const template = body.template === undefined ? "default" : body.template;
  if (typeof name !== "string" || !NAME_PATTERN.test(name) || template !== "default") {
    return errorResponse("invalid_input", "name or template is invalid", 400);
  }

  const key = ipKey(request.headers.get("CF-Connecting-IP"));
  const date = utcDate();
  if (!(await applyRateLimit(env, key, date))) {
    return errorResponse("rate_limited", "daily application limit reached", 429, {
      "retry-after": retryAfterUtcMidnight(),
    });
  }

  const requestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO registry_requests
       (request_id, status, name, template, ip_key, created_at, updated_at)
     VALUES (?1, 'pending', ?2, ?3, ?4, ?5, ?5)`,
  )
    .bind(requestId, name || null, template, key, now)
    .run();

  let dispatched = false;
  try {
    dispatched = await dispatchWorkflow(env, {
      request_id: requestId,
      name,
      template,
    });
  } catch (error) {
    console.error("workflow dispatch failed", error);
  }
  if (!dispatched) {
    await env.DB.prepare(
      `UPDATE registry_requests
       SET status = 'failed', error = 'dispatch_failed', updated_at = ?2
       WHERE request_id = ?1`,
    )
      .bind(requestId, new Date().toISOString())
      .run();
    return errorResponse("dispatch_failed", "failed to start the generation workflow", 502);
  }
  return json({ request_id: requestId }, 202);
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/") {
    return new Response(HTML, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    });
  }
  if (request.method === "GET" && url.pathname === "/api/quota") {
    return handleQuota(request, env);
  }
  if (request.method === "GET" && url.pathname.startsWith("/api/requests/")) {
    const requestId = decodeURIComponent(url.pathname.slice("/api/requests/".length));
    return handleRequestStatus(requestId, env);
  }
  if (request.method === "POST" && url.pathname === "/api/apps") {
    return handleCreate(request, env);
  }
  return errorResponse("not_found", "route was not found", 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      console.error("portal request failed", error);
      return errorResponse("internal_error", "an internal error occurred", 500);
    }
  },
} satisfies ExportedHandler<Env>;

export { applyRateLimit, ipKey, retryAfterUtcMidnight, route };
