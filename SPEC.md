# 仕様書: 使い捨て Cloudflare Workers アプリ生成・デプロイ基盤

- バージョン: 0.0.1
- 最終更新: 2026-07-15
- ステータス: Draft

## 1. 概要

CLI コマンド `gen-cf-app` を 1 回実行するごとに、新しいアプリのコードを生成し、CI (GitHub Actions) 経由で Cloudflare Workers にデプロイする基盤を構築する。

- アプリ発行のエントリポイントは 2 つある: ① 開発者による `gen-cf-app` の直接実行、② **Web ポータル**(§12)の「アプリ発行」ボタン。②は内部で GitHub Actions を `workflow_dispatch` 起動し、CI 上で①と同じフローを実行する。
- デプロイされた各アプリ(以下「生成アプリ」)は、デプロイから **24 時間後に、保存したデータも含めて自動破棄** される。
- DB 等のストレージ(D1 / KV / R2)はコスト削減のため **全生成アプリで共有** し、アプリごとの名前空間規約でデータを分離する。
- ポータルは **認証機能を持たない**。代わりに IP 単位および全体での 1 日あたり発行回数制限(§12.5)で保護する。
- Cloudflare **Workers Paid プラン** ($5/月〜) のアカウントで動作することを前提とする。

### 1.1 スコープ外

- 生成アプリ内のビジネスロジックの内容(本仕様は「生成〜デプロイ〜破棄」のライフサイクル基盤のみを定める)
- カスタムドメインの割り当て(URL は `*.workers.dev` のみ)
- Durable Objects / Queues / Hyperdrive の利用(生成アプリでは **使用禁止**。共有・破棄の仕組みが複雑化するため)
- ユーザー認証・課金機能(ポータルは認証を持たず、IP ベースのレート制限(§12.5)と Origin 検証(§12.6)のみで保護する)

## 2. 用語

| 用語 | 定義 |
|---|---|
| 生成アプリ | `gen-cf-app` により生成され、CI でデプロイされる 1 つの Cloudflare Worker |
| `app_id` | 生成アプリの一意識別子。形式は §5.1 で定義 |
| 共有リソース | 全生成アプリが共有する D1 / KV / R2(§6) |
| レジストリ | 生成アプリの管理台帳。共有 D1 内の `registry_apps` テーブル(§9) |
| Reaper | 期限切れアプリと関連データを削除する常駐 Worker(§10) |
| ポータル | 生成アプリの発行 UI を提供するシステム Worker `gensys-portal`(§12) |
| `request_id` | ポータル経由の発行リクエストの一意識別子(UUID v4)。`registry_requests` のキー |
| IP キー | レート制限用に正規化したクライアント IP(§12.5) |
| システム Worker | Reaper・ポータルなど基盤側の Worker。生成アプリとは命名で区別する |

## 3. 全体アーキテクチャ

下図は開発者が CLI を直接実行する場合のフロー。Web ポータル経由の場合は §12.2 のシーケンスが前段に付き、CLI 実行とデプロイが CI 上で行われる点だけが異なる(生成〜デプロイ〜破棄の仕組みは共通)。

```mermaid
sequenceDiagram
    actor Dev as 開発者
    participant CLI as gen-cf-app (CLI)
    participant Repo as GitHub リポジトリ
    participant CI as GitHub Actions
    participant CF as Cloudflare API
    participant D1 as 共有 D1 (registry_apps)
    participant Reaper as Reaper Worker (cron)

    Dev->>CLI: gen-cf-app 実行
    CLI->>CLI: app_id 採番・コード生成 (apps/<app_id>/)
    CLI->>Repo: git commit & push (main)
    Repo->>CI: push トリガー (paths: apps/**)
    CI->>CI: ビルド (esbuild)
    CI->>CF: Worker Upload API (共有リソースをバインド)
    CI->>CF: workers.dev サブドメイン有効化
    CI->>D1: registry_apps に INSERT (expires_at = now + 24h)
    CI-->>Dev: デプロイ URL を出力

    loop 15 分ごと (cron)
        Reaper->>D1: 期限切れアプリを SELECT
        Reaper->>CF: Worker スクリプト DELETE
        Reaper->>D1: app_<app_id>_% テーブルを DROP
        Reaper->>Reaper: KV / R2 をプレフィックス削除 (binding 経由)
        Reaper->>D1: registry_apps.status = 'deleted'
    end
```

## 4. リポジトリ構成

GitHub 上の単一リポジトリ(monorepo)で管理する。

```
.
├── SPEC.md                      # 本仕様書
├── package.json                 # ルート。workspaces: ["system/*"]、利用する CLI バージョンを固定
├── infra.json                   # 共有リソースの ID(setup で生成、コミットする)
├── cli/                         # npm 公開パッケージ gen-cf-app のソース (§5)
│   ├── package.json             # public、bin: { "gen-cf-app": "bin/gen-cf-app.mjs" }
│   ├── bin/gen-cf-app.mjs
│   └── templates/
│       └── default/             # 既定テンプレート (§7)
│           ├── src/index.ts
│           └── app.json.tmpl
├── apps/                        # 生成アプリの置き場。1 アプリ = 1 ディレクトリ
│   └── <app_id>/
│       ├── app.json             # アプリメタデータ (§5.4)
│       └── src/index.ts         # エントリポイント(固定パス)
├── system/
│   ├── reaper/                  # Reaper Worker (§10)
│   │   ├── package.json
│   │   └── src/index.ts
│   └── portal/                  # Web ポータル Worker (§12)
│       ├── package.json
│       └── src/index.ts         # UI の HTML もこの中にインラインで持つ
├── scripts/
│   ├── setup.mjs                # 共有リソース初期構築 (§11)
│   ├── deploy-app.mjs           # 生成アプリのデプロイ (§8.3)
│   ├── deploy-reaper.mjs        # Reaper のデプロイ (§10.5)
│   ├── deploy-portal.mjs        # ポータルのデプロイ (§12.7)
│   ├── update-request.mjs       # registry_requests の状態更新 (§12.8)
│   ├── local-cloudflare.mjs     # ローカル発行用の最小 Cloudflare API 互換サーバー (§8.5)
│   ├── local-demo.mjs           # 複数 Worker のローカル発行デモ (§8.5)
│   └── publish-cli.mjs          # ローカル端末からの CLI npm 公開 (§5.6)
└── .github/workflows/
    ├── deploy-app.yml           # 生成アプリ用 CI (§8)
    ├── generate-app.yml         # ポータル発行用 CI (§12.8)
    └── deploy-system.yml        # Reaper / ポータル用 CI (§10.5)
```

- 言語/ランタイム: Node.js **v22 以上**、TypeScript 5 系。
- バンドラ: **esbuild**(`--bundle --format=esm --platform=browser --conditions=workerd`)。
- Cloudflare 操作は **wrangler を使わず、すべて Cloudflare REST API (v4) を直接呼ぶ**(デプロイ挙動を完全に固定するため)。例外として `scripts/setup.mjs` 内の D1/KV/R2 作成も API で行う。

## 5. CLI 仕様: `gen-cf-app`

### 5.0 npm パッケージと実行方法

- CLI は npm の公開パッケージ **`gen-cf-app`** として配布する。`cli/package.json` は `private` にせず、`publishConfig.access = "public"`、`bin.gen-cf-app = "bin/gen-cf-app.mjs"` を設定する。
- `bin/` と `templates/` を npm パッケージへ同梱する。テンプレートは対象リポジトリ内ではなく、インストールされたパッケージ自身の `templates/<name>/` から読み込む。
- ルートの npm workspaces には `cli` を含めない。これにより CI で同名のローカル workspace バイナリが優先されることを防ぐ。
- 利用するパッケージはルート `package.json` の `config.genCfAppPackage` に **完全バージョン付き**(例: `gen-cf-app@0.0.1`)で固定する。
- 開発者が直接実行する場合も、次のように公開npmパッケージを明示する:

```sh
npx --yes gen-cf-app@0.0.1 [options]
```

### 5.1 `app_id` の形式

```
app_id := 実行時刻の UNIX 秒を 36 進表記した文字列 + ランダム 4 文字 [a-z0-9]
例: swl2k9x3ab7c
```

- 正規表現: `^[a-z0-9]{10,16}$`
- ハイフン・アンダースコアを含めない(Worker スクリプト名、SQL テーブル名、KV/R2 プレフィックスにそのまま使うため)。
- ランダム部は `crypto.randomInt` を用いる。

### 5.2 コマンドインターフェース

```
gen-cf-app [options]

Options:
  --template <name>   使用テンプレート名。既定: "default"
                      npm パッケージ内 templates/<name>/ が存在しない場合はエラー終了
  --name <string>     表示名(任意)。app.json の name に格納。既定: app_id と同値
                      許容形式: ^[a-zA-Z0-9 _-]{0,40}$。違反時はエラー終了(exit 6)
  --no-push           生成・コミットのみ行い push しない(デバッグ用)
  --dry-run           ファイル生成のみ。git 操作を行わない
  --json              §5.3 手順 8 の出力の代わりに
                      {"app_id": "...", "url": "..."} を 1 行の JSON で出力する
                      (CI から呼び出す際に使用)
```

### 5.3 処理フロー(正常系)

1. カレントディレクトリがリポジトリルートであることを確認する(`package.json` の `name` フィールドで判定)。違えばエラー終了(exit 2)。
2. `git status --porcelain` が空でなければエラー終了(exit 3)。※生成物以外の変更を巻き込まないため。
3. `app_id` を採番する。
4. `cli/templates/<template>/` を `apps/<app_id>/` にコピーし、全ファイル内のプレースホルダを置換する:
   - `__APP_ID__` → app_id
   - `__APP_NAME__` → `--name` の値
   - `__CREATED_AT__` → 生成時刻(ISO 8601 UTC、例 `2026-07-15T07:00:00Z`)
5. `app.json.tmpl` を置換後 `app.json` にリネームする。
6. `git add apps/<app_id> && git commit -m "gen-cf-app: add <app_id>"` を実行する。
7. `git push origin main` を実行する。失敗した場合は `git pull --rebase origin main` してから再 push を最大 3 回試みる(CI 上での並行実行対策)。
8. 標準出力に以下を 1 行ずつ出力して exit 0:

```
app_id: <app_id>
url:    https://genapp-<app_id>.<workers.dev サブドメイン>.workers.dev
note:   デプロイ完了は GitHub Actions の deploy-app ワークフローを確認してください
```

### 5.4 `app.json` スキーマ

```json
{
  "app_id": "swl2k9x3ab7c",
  "name": "my-demo",
  "template": "default",
  "created_at": "2026-07-15T07:00:00Z",
  "ttl_hours": 24
}
```

- `ttl_hours` は **常に 24 固定**。将来の拡張用フィールドであり、v1 では他の値を許可しない(CI 側でバリデーションし、24 以外なら失敗させる)。

### 5.5 終了コード

| code | 意味 |
|---|---|
| 0 | 正常終了 |
| 2 | リポジトリルート以外で実行 |
| 3 | 作業ツリーが dirty |
| 4 | テンプレートが存在しない |
| 5 | git push 失敗 |
| 6 | `--name` の形式違反 |

### 5.6 npm への公開

- CLI は GitHub Actions から公開せず、npm にログイン済みのローカル端末で `npm run publish:cli` を明示的に実行した場合だけ公開する。
- 公開前に `cli/package.json` の `version` と、ルートの `config.genCfAppPackage` が一致することを検証し、静的検査、全テスト、`npm publish --dry-run`、`npm whoami` を順に実行する。確認だけ行う場合は `npm run publish:cli:dry-run` を使う。
- 実際の公開は `npm publish ./cli --access public --registry https://registry.npmjs.org/` で行う。公開物の `repository` は `cli/package.json` に固定して持たせる。
- npm の認証情報は `npm login` でローカルの npm 設定に保存し、リポジトリや GitHub Secrets には保存しない。

## 6. 共有リソース仕様

すべて `scripts/setup.mjs` で一度だけ作成し、ID を `infra.json` にコミットする。

| 種別 | 名前 | 生成アプリでのバインド名 | 用途 |
|---|---|---|---|
| D1 | `genapp-shared-d1` | `DB` | リレーショナルデータ + レジストリ |
| KV | `genapp-shared-kv` | `KV` | キーバリューデータ |
| R2 | `genapp-shared-r2` | `BUCKET` | オブジェクトストレージ |

### 6.1 `infra.json` スキーマ

```json
{
  "account_id": "<CLOUDFLARE_ACCOUNT_ID>",
  "workers_dev_subdomain": "<example-subdomain>",
  "d1_database_id": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "kv_namespace_id": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "r2_bucket_name": "genapp-shared-r2",
  "compatibility_date": "2026-07-01",
  "github_owner": "<GitHub オーナー名>",
  "github_repo": "<リポジトリ名>"
}
```

- `account_id` は秘匿情報ではないためコミットしてよい。API トークンは **絶対にコミットしない**(§8.2)。

### 6.2 データ名前空間規約(生成アプリが従う MUST 規約)

生成アプリには環境変数 `APP_ID` がバインドされる(§8.4)。データアクセスは以下に従う。

| リソース | 規約 |
|---|---|
| D1 テーブル | テーブル名は `app_<APP_ID>_` プレフィックス必須。例: `app_swl2k9x3ab7c_todos`。`CREATE TABLE IF NOT EXISTS` で自アプリが作成する。他アプリ・`registry_` プレフィックスのテーブルへのアクセス禁止 |
| KV キー | キーは `<APP_ID>:` プレフィックス必須。例: `swl2k9x3ab7c:session:abc`。書き込み時は `expirationTtl: 90000`(25 時間)を必ず指定する(削除漏れ時の保険) |
| R2 オブジェクト | キーは `<APP_ID>/` プレフィックス必須。例: `swl2k9x3ab7c/uploads/1.png` |

- この規約はテンプレートコード内のヘルパー関数として提供し、テンプレート利用者が直接プレフィックスを書かなくて済むようにする(§7.2)。
- 規約違反(他アプリのデータへのアクセス)を技術的に強制する仕組みは v1 では持たない。生成アプリは信頼できるコードのみとする。

## 7. 生成アプリ(テンプレート)仕様

### 7.1 必須構成

- エントリポイント: `apps/<app_id>/src/index.ts`(固定。CI はこのパスのみをビルドする)
- ES Modules 形式の Worker(`export default { fetch }`)。Service Worker 形式は禁止。
- 依存パッケージ: v1 の default テンプレートは **依存ゼロ**(標準 Web API のみ)。依存が必要なテンプレートは `apps/<app_id>/package.json` を置き、CI が `npm install` する(§8.3 手順 2)。

### 7.2 default テンプレートの内容

`cli/templates/default/src/index.ts`(要旨):

```ts
export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  BUCKET: R2Bucket;
  APP_ID: string;
}

// 名前空間ヘルパー(全テンプレートに同梱すること)
export const table = (env: Env, name: string) => `app_${env.APP_ID}_${name}`;
export const kvKey = (env: Env, key: string) => `${env.APP_ID}:${key}`;
export const r2Key = (env: Env, key: string) => `${env.APP_ID}/${key}`;
const KV_TTL = 90000; // 25h。KV 書き込み時に必ず expirationTtl として渡す

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    // 動作確認用: GET / でアプリ情報、GET /health で 200 を返す
    // D1/KV/R2 への読み書きデモを 1 つずつ含める(実装者への規約の実例として)
  },
} satisfies ExportedHandler<Env>;
```

- default テンプレートは `GET /` で `{"app_id": "...", "name": "...", "created_at": "...", "expires_at": "..."}` を JSON で返し、`GET /health` で `200 ok` を返すこと。
- `expires_at` は `created_at + 24h` を計算して返す(レジストリ参照は不要)。

## 8. CI デプロイ仕様(GitHub Actions)

### 8.1 ワークフロー `deploy-app.yml`

```yaml
name: deploy-app
on:
  push:
    branches: [main]
    paths: ["apps/**"]
concurrency:
  group: deploy-app          # 直列実行。レジストリ書き込みの競合を避ける
  cancel-in-progress: false
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 2 }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - name: Detect changed apps
        id: detect
        run: |
          CHANGED=$(git diff --name-only HEAD^ HEAD -- apps/ \
            | cut -d/ -f2 | sort -u)
          echo "apps=$(echo $CHANGED | tr '\n' ' ')" >> "$GITHUB_OUTPUT"
      - name: Deploy
        run: |
          for APP_ID in ${{ steps.detect.outputs.apps }}; do
            node scripts/deploy-app.mjs "$APP_ID"
          done
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

- 変更検知は「直前コミットとの diff で `apps/` 直下のディレクトリ名を抽出」で行う。1 push に複数アプリが含まれる場合は順次デプロイする。
- `apps/<app_id>/` が **削除** された場合、CI は何もしない(削除は Reaper の責務。§10)。`deploy-app.mjs` はディレクトリが存在しない `app_id` をスキップして正常終了する。

### 8.2 GitHub Secrets

| Secret 名 | 内容 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | §11.2 で作成する Cloudflare API トークン |
| `GH_DISPATCH_TOKEN` | §11.2.1 で作成する GitHub トークン(ポータルの workflow_dispatch 用。`deploy-system.yml` のみが参照) |

`account_id` などの非秘匿値は `infra.json` から読む。

### 8.3 `scripts/deploy-app.mjs` の処理内容

引数: `app_id`(1 つ)。環境変数: `CLOUDFLARE_API_TOKEN`。`infra.json` を読み込んで動作する。

1. `apps/<app_id>/app.json` を読み、スキーマ検証する(`ttl_hours === 24` を含む)。不正なら exit 1。
2. `apps/<app_id>/package.json` が存在すれば `npm install --prefix apps/<app_id>` を実行する。
3. esbuild で `apps/<app_id>/src/index.ts` → 単一 ESM バンドル `worker.js` を生成する(出力はメモリまたは一時ディレクトリ。リポジトリにはコミットしない)。
4. **Worker Upload API** を呼ぶ:

```
PUT https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts/genapp-{app_id}
Authorization: Bearer {CLOUDFLARE_API_TOKEN}
Content-Type: multipart/form-data
```

   multipart パート:
   - `metadata`(application/json): §8.4 の JSON
   - `worker.js`(application/javascript+module): バンドル本体

5. **workers.dev サブドメインの有効化**:

```
POST .../workers/scripts/genapp-{app_id}/subdomain
Body: {"enabled": true, "previews_enabled": false}
```

6. **レジストリ登録**(D1 REST API):

```
POST https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{d1_database_id}/query
Body: {
  "sql": "INSERT INTO registry_apps (app_id, script_name, name, url, created_at, expires_at, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active') ON CONFLICT(app_id) DO UPDATE SET expires_at = excluded.expires_at, status = 'active'",
  "params": [...]
}
```

   - `created_at` は **デプロイ時刻**(この API 呼び出し時点の UTC)。`expires_at = created_at + 24 時間`。
   - 同一 `app_id` の再デプロイ(コード修正の push)では `ON CONFLICT` により **TTL が再デプロイ時刻から 24 時間に延長** される。これは仕様である。
7. デプロイ URL `https://genapp-{app_id}.{workers_dev_subdomain}.workers.dev` を標準出力に出す。
8. 手順 4〜6 のいずれかが失敗した場合は exit 1 とし、CI を失敗させる。手順 6 まで到達せず Worker だけ残った場合も、§10.4 の孤児掃除で 24 時間後に回収される。

### 8.4 Worker Upload metadata(固定値)

```json
{
  "main_module": "worker.js",
  "compatibility_date": "<infra.json の compatibility_date>",
  "bindings": [
    { "type": "d1",           "name": "DB",     "id": "<d1_database_id>" },
    { "type": "kv_namespace", "name": "KV",     "namespace_id": "<kv_namespace_id>" },
    { "type": "r2_bucket",    "name": "BUCKET", "bucket_name": "<r2_bucket_name>" },
    { "type": "plain_text",   "name": "APP_ID", "text": "<app_id>" }
  ]
}
```

- Worker スクリプト名は **`genapp-<app_id>`** 固定。この `genapp-` プレフィックスが「破棄対象の生成アプリ」の識別子となる。システム Worker は `gensys-` プレフィックスを用い(例: `gensys-reaper`)、**Reaper は `genapp-` 以外を絶対に削除しない**。

### 8.5 複数発行のローカル動作確認

Cloudflare アカウントを使わずに複数発行を確認する開発用コマンドを提供する。

```sh
npm run local:demo -- --count 3
```

- 一時 Git リポジトリを作成し、リポジトリ内の CLI を `--no-push` で指定回数実行する。
- 各生成アプリは本番と同じ `scripts/deploy-app.mjs` で順次発行する。API の向き先だけを
  localhost の最小 Cloudflare API 互換サーバーに差し替える。
- ローカルサーバーは Worker Upload、workers.dev 有効化、デプロイ上限照会、
  `registry_apps` 登録、および default テンプレートが使う D1/KV/R2 API を提供する。
- 発行後、各 Worker の `/`、`/health`、`/demo/d1`、`/demo/kv`、`/demo/r2` を検証し、
  複数アプリの URL と共有リソース上の名前空間が独立していることを確認する。
- `--once` 指定時は検証後に終了する。未指定時は localhost 上の Worker を維持し、
  `Ctrl+C` で終了して一時リポジトリを削除する。
- これは発行経路と default テンプレートを対象にした開発用の最小互換実装であり、
  Cloudflare Workers ランタイム全体、GitHub Actions、ポータル、Reaper は模倣しない。

## 9. レジストリ仕様

共有 D1 内に以下のテーブルを持つ(`scripts/setup.mjs` が作成)。

```sql
CREATE TABLE IF NOT EXISTS registry_apps (
  app_id      TEXT PRIMARY KEY,
  script_name TEXT NOT NULL,          -- "genapp-" || app_id
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,
  created_at  TEXT NOT NULL,          -- ISO 8601 UTC
  expires_at  TEXT NOT NULL,          -- ISO 8601 UTC
  status      TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'deleted'
  deleted_at  TEXT                    -- 削除完了時刻
);
CREATE INDEX IF NOT EXISTS idx_registry_apps_expiry
  ON registry_apps (status, expires_at);
```

- `registry_` プレフィックスのテーブルは基盤専用。生成アプリからのアクセスは禁止(§6.2)。
- 行は削除せず `status = 'deleted'` で残す(監査ログを兼ねる)。90 日より古い `deleted` 行は Reaper が物理削除する(§10.3 手順 6)。

### 9.1 ポータル用テーブル

ポータル(§12)のために、同じ共有 D1 に以下の 2 テーブルを追加で持つ(いずれも `scripts/setup.mjs` が作成)。

```sql
-- ポータル発行リクエストの台帳
CREATE TABLE IF NOT EXISTS registry_requests (
  request_id TEXT PRIMARY KEY,             -- UUID v4
  status     TEXT NOT NULL DEFAULT 'pending',
                                           -- 'pending' | 'generating' | 'deployed' | 'failed'
  name       TEXT,
  template   TEXT NOT NULL,
  app_id     TEXT,                         -- deployed 時に設定
  url        TEXT,                         -- deployed 時に設定
  error      TEXT,                         -- failed 時に設定 (dispatch_failed | ci_failed | timeout)
  ip_key     TEXT NOT NULL,                -- §12.5 の IP キー
  created_at TEXT NOT NULL,                -- ISO 8601 UTC
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_registry_requests_status
  ON registry_requests (status, created_at);

-- レート制限カウンタ
CREATE TABLE IF NOT EXISTS registry_rate_limits (
  scope    TEXT NOT NULL,                  -- 'ip' | 'global'
  key      TEXT NOT NULL,                  -- IP キー、または global の場合 '*'
  date_utc TEXT NOT NULL,                  -- 'YYYY-MM-DD' (UTC)
  count    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, key, date_utc)
);
```

## 10. Reaper(24 時間破棄)仕様

### 10.1 概要

- スクリプト名 `gensys-reaper` の Worker。**cron トリガー `*/15 * * * *`(15 分ごと)** で起動する。
- したがって実効的な最大生存時間は約 24 時間 15 分(+リトライ遅延)。「24 時間ちょうど」の厳密性は要求しない。

### 10.2 バインディング

| 名前 | 種別 | 用途 |
|---|---|---|
| `DB` | D1 | レジストリ読み書き・アプリテーブル DROP |
| `KV` | KV | プレフィックス削除 |
| `BUCKET` | R2 | プレフィックス削除 |
| `CF_API_TOKEN` | secret_text | Worker スクリプト削除 API 用(§10.5 でデプロイ時に設定) |
| `ACCOUNT_ID` | plain_text | 同上 |

### 10.3 削除フロー(`scheduled` ハンドラ)

1. `SELECT app_id, script_name FROM registry_apps WHERE status = 'active' AND expires_at <= ?now ORDER BY expires_at LIMIT 20` を実行する(1 回の起動で最大 20 アプリ。積み残しは次回 cron で処理)。
2. 各アプリについて **以下の順序で** 削除する(順序に意味がある: 先に Worker を消して新規書き込みを止める):
   1. **Worker スクリプト削除**: `DELETE .../workers/scripts/{script_name}?force=true`。HTTP 404 は成功とみなす(冪等性)。
   2. **D1 テーブル削除**: `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'app_' || ?app_id || '\_%' ESCAPE '\'` で列挙し、各テーブルを `DROP TABLE IF EXISTS` する。
   3. **KV 削除**: `KV.list({ prefix: app_id + ":" })` をカーソルでページングし、全キーを `KV.delete()` する。
   4. **R2 削除**: `BUCKET.list({ prefix: app_id + "/" })` をページングし、`BUCKET.delete(keys)`(最大 1000 件ずつ)する。
   5. **レジストリ更新**: `UPDATE registry_apps SET status = 'deleted', deleted_at = ?now WHERE app_id = ?`。
3. 手順 2 の途中で失敗した場合、そのアプリの `status` は `active` のまま残し、**次回 cron で頭から再実行** する(全手順が冪等であること)。エラーは `console.error` に出力する(Workers Logs で確認可能)。
4. 20 アプリ処理後、または `event` の CPU 制限に近づく前に終了する。サブリクエスト上限(Paid: 1000/実行)を考慮し、1 アプリあたりの削除サブリクエストが上限に迫る場合は途中で打ち切って次回に委ねる。
5. **孤児掃除**(§10.4)を実行する。
6. `DELETE FROM registry_apps WHERE status = 'deleted' AND deleted_at < ?(now - 90days)` を実行する。
7. **滞留リクエストの失敗化**: `UPDATE registry_requests SET status = 'failed', error = 'timeout', updated_at = ?now WHERE status IN ('pending', 'generating') AND created_at < ?(now - 15min)` を実行する(workflow_dispatch 後に CI が完了報告できなかったケースの回収)。
8. **ポータル系テーブルの掃除**: `DELETE FROM registry_requests WHERE created_at < ?(now - 90days)` および `DELETE FROM registry_rate_limits WHERE date_utc < ?(UTC 今日 - 7 日)` を実行する。

### 10.4 孤児掃除(レジストリ未登録 Worker の回収)

デプロイが手順 8.3-6(レジストリ登録)前に失敗すると、レジストリに載らない Worker が残り得る。これを回収する:

1. `GET .../workers/scripts`(List Workers API)で全スクリプトを列挙する。
2. 名前が `genapp-` で始まり、かつ API レスポンスの `created_on` が 24 時間より前で、かつ `registry_apps` に `status='active'` の行が無いものを削除対象とする。
3. 対象の Worker スクリプトを削除し、§10.3 手順 2-ii〜iv と同様にデータも削除する(`app_id` はスクリプト名から `genapp-` を除去して得る)。
4. `genapp-` で始まらないスクリプト(`gensys-reaper` 含む)は **いかなる場合も削除しない**。

### 10.5 Reaper のデプロイ

- ワークフロー `deploy-system.yml`(`on.push.paths: ["system/**", "scripts/**", "infra.json"]`)が `scripts/deploy-reaper.mjs` と `scripts/deploy-portal.mjs`(§12.7)を順に実行する。
- `deploy-reaper.mjs` の処理:
  1. esbuild で `system/reaper/src/index.ts` をバンドル。
  2. Worker Upload API で `gensys-reaper` としてアップロード(metadata に §10.2 の DB/KV/BUCKET/ACCOUNT_ID バインディングを含める)。
  3. シークレット設定: `PUT .../workers/scripts/gensys-reaper/secrets`、Body `{"name": "CF_API_TOKEN", "text": "<token>", "type": "secret_text"}`。値は GitHub Secret の `CLOUDFLARE_API_TOKEN` を流用する。
  4. cron 設定: `PUT .../workers/scripts/gensys-reaper/schedules`、Body `[{"cron": "*/15 * * * *"}]`。
  5. workers.dev サブドメインは **有効化しない**(HTTP エンドポイント不要)。

## 11. 初期セットアップ手順(一度だけ実行)

### 11.1 前提

- Cloudflare アカウントが **Workers Paid プラン** であること(D1/R2 は従量課金が有効であること)。
- アカウントの workers.dev サブドメインが設定済みであること(未設定なら Cloudflare ダッシュボードで設定し、その値を `infra.json` に記載する)。
- GitHub リポジトリが作成済みで、`main` が既定ブランチであること。

### 11.2 API トークンの作成

Cloudflare ダッシュボードで、以下の **アカウントスコープ権限のみ** を持つカスタムトークンを作成する:

| 権限 | レベル |
|---|---|
| Workers Scripts | Edit |
| Workers KV Storage | Edit |
| D1 | Edit |
| Workers R2 Storage | Edit |

作成したトークンを GitHub リポジトリの Secret `CLOUDFLARE_API_TOKEN` に登録する。ローカルで `scripts/setup.mjs` を実行する際は環境変数 `CLOUDFLARE_API_TOKEN` として渡す。

### 11.2.1 GitHub トークンの作成(ポータル用)

ポータル(§12)が `workflow_dispatch` を呼ぶための GitHub トークンを作成する:

- 種別: **Fine-grained personal access token**
- 対象: 本リポジトリのみ
- 権限: **Actions: Read and write** のみ(Contents 等は不要)
- 有効期限: 組織ポリシーに従う。失効時は再発行して Secret を更新し、`deploy-system.yml` を再実行する

作成したトークンを GitHub リポジトリの Secret **`GH_DISPATCH_TOKEN`** に登録する(§12.7 でポータル Worker のシークレットとして設定される)。

### 11.2.2 npm へのローカルログイン(CLI 公開用)

CLI を公開するローカル端末で `npm login --registry=https://registry.npmjs.org/` を実行し、`gen-cf-app` を公開できる npm アカウントでログインする。認証情報はローカルの npm 設定だけで管理し、GitHub Secret は作成しない。CLI のバージョンを更新するときは、`cli/package.json` とルート `package.json` の `config.genCfAppPackage` を同時に更新し、`npm run publish:cli:dry-run` で内容を確認してから `npm run publish:cli` を実行する。

### 11.3 `scripts/setup.mjs` の処理(冪等であること)

1. D1 データベース `genapp-shared-d1` を作成(既存なら ID を取得)。
2. §9 の DDL を実行。
3. KV ネームスペース `genapp-shared-kv` を作成(既存なら ID を取得)。
4. R2 バケット `genapp-shared-r2` を作成(既存ならスキップ)。
5. 取得した ID 群で `infra.json` を書き出す(`workers_dev_subdomain` は Subdomain API `GET .../workers/subdomain` から取得)。
6. 完了後、`infra.json` をコミットするよう標準出力で指示する。

### 11.4 セットアップ完了の確認

1. `infra.json` をコミット・push し、`deploy-system.yml` が成功して `gensys-reaper` と `gensys-portal` がデプロイされることを確認する。
2. `npx --yes gen-cf-app@<固定バージョン>` を 1 回実行し、出力された URL の `/health` が 200 を返すことを確認する。
3. ブラウザで `https://gensys-portal.<subdomain>.workers.dev` を開き、「アプリ発行」ボタンから発行したアプリの URL が UI に表示され、`/health` が 200 を返すことを確認する。

## 12. Web ポータル仕様(発行 UI・レート制限)

### 12.1 概要

- スクリプト名 **`gensys-portal`** のシステム Worker。ブラウザ向け UI(§12.3)と発行 API(§12.4)を提供する。
- URL: `https://gensys-portal.<workers_dev_subdomain>.workers.dev`(workers.dev サブドメインを有効化する)。
- 認証機能は持たない。保護はレート制限(§12.5)と Origin 検証(§12.6)のみとする。
- ポータル自身は Worker のデプロイを行わない。GitHub Actions の `generate-app.yml`(§12.8)を `workflow_dispatch` で起動し、**コード生成・コミット・デプロイはすべて CI 上で実行する**(「CI でデプロイする」という基盤要件を維持するため)。

### 12.2 シーケンス

```mermaid
sequenceDiagram
    actor User as 利用者(ブラウザ)
    participant Portal as gensys-portal
    participant D1 as 共有 D1
    participant GH as GitHub API
    participant CI as generate-app.yml
    participant CF as Cloudflare API

    User->>Portal: POST /api/apps
    Portal->>D1: レート制限カウンタ加算・判定 (§12.5)
    alt 上限超過
        Portal-->>User: 429 rate_limited
    else OK
        Portal->>D1: registry_requests INSERT (status=pending)
        Portal->>GH: workflow_dispatch (request_id, name, template)
        Portal-->>User: 202 {request_id}
    end
    GH->>CI: generate-app.yml 起動
    CI->>D1: status = generating
    CI->>CI: gen-cf-app --json(生成 + commit + push)
    CI->>CF: scripts/deploy-app.mjs (§8.3)
    CI->>D1: status = deployed, app_id / url 記録
    loop 3 秒間隔(最大 10 分)
        User->>Portal: GET /api/requests/{request_id}
        Portal->>D1: SELECT
        Portal-->>User: {status, url, ...}
    end
```

### 12.3 UI 仕様

単一の HTML ページを Worker 内のテンプレートリテラルとして保持し、`GET /` で返す。**外部 CDN・外部フォント・外部アセットの参照は禁止**(CSS/JS はすべてインライン)。構成要素と挙動:

1. **アプリ名入力欄**(任意入力): 最大 40 文字、パターン `^[a-zA-Z0-9 _-]*$`。クライアント側でも `pattern` 属性で検証する。
2. **テンプレート選択**: v1 は `default` 固定のため、選択不可の表示のみでよい。
3. **「アプリ発行」ボタン**: クリックで `POST /api/apps` を呼ぶ。応答を受けるまでボタンを disabled にする。
4. **残り発行回数表示**: ページ読込時と発行操作後に `GET /api/quota` を呼び、「本日の残り発行回数: {remaining} / {limit}(UTC 日次リセット)」と表示する。remaining が 0 のとき発行ボタンを disabled にする。
5. **ステータス表示領域**: 202 受領後、`GET /api/requests/{request_id}` を **3 秒間隔** でポーリングし更新する。
   - `pending` / `generating`: 「アプリを作成しています…」
   - `deployed`: アプリ URL をリンクとして表示し、「このアプリと保存データは 24 時間後に自動削除されます」と注記する。ポーリングを停止する。
   - `failed`: 「作成に失敗しました({error})」。ポーリングを停止する。
   - 202 から 10 分経過しても `deployed` / `failed` にならない場合、ポーリングを停止し失敗扱いで表示する。
6. **429 受信時**: 「本日の発行上限に達しました。UTC の日付が変わってから再度お試しください」と表示する。

### 12.4 API 仕様

エラー応答は統一形式 `{"error": "<エラーコード>", "message": "<人間可読メッセージ>"}` とする。

#### POST /api/apps

リクエストボディ(JSON、すべて任意):

```json
{ "name": "my demo", "template": "default" }
```

処理は **必ず以下の順序** で行う:

1. **Origin 検証**(§12.6)。不一致は `403 origin_mismatch`。
2. **入力バリデーション**: `name` は `^[a-zA-Z0-9 _-]{0,40}$`、`template` は省略または `"default"` のみ。違反は `400 invalid_input`。
3. **レート制限**(§12.5)。超過は `429 rate_limited`。レスポンスヘッダ `Retry-After` に UTC 日付切替までの秒数を設定する。
4. `request_id` を UUID v4 で採番し、`registry_requests` に `status = 'pending'` で INSERT する。
5. **workflow_dispatch 呼び出し**(§12.8)。HTTP 204 以外が返った場合は該当行を `status = 'failed', error = 'dispatch_failed'` に更新し、`502 dispatch_failed` を返す。
6. `202 Accepted` で `{"request_id": "<uuid>"}` を返す。

#### GET /api/requests/{request_id}

- 該当行があれば `{"request_id", "status", "app_id", "url", "error", "created_at"}` を 200 で返す。なければ `404 not_found`。
- `status` は `pending | generating | deployed | failed` の 4 値のみ。滞留した `pending` / `generating` は Reaper が 15 分で `failed`(`timeout`)に更新する(§10.3 手順 7)ため、ポータル側では状態を書き換えない。

#### GET /api/quota

- 呼び出し元の IP キーの当日カウントを **加算せずに** SELECT し、`{"limit": 10, "used": 2, "remaining": 8}` を返す(`remaining` は `max(0, limit - used)`)。

### 12.5 レート制限仕様

- 対象は `POST /api/apps` のみ(GET 系エンドポイントには適用しない)。
- クライアント IP は **`CF-Connecting-IP` ヘッダ** から取得する(Cloudflare エッジが付与するため利用者による偽装は不可)。
- **IP キーの導出**:
  - IPv4: アドレス文字列をそのまま使う。例 `203.0.113.7`
  - IPv6: 先頭 64 ビットに正規化した `/64` 表記を使う。例 `2001:db8:12:34::/64`(一般に 1 回線へ /64 が割り当てられるため、アドレス変更による制限回避を防ぐ)
- **上限値**: ポータル Worker の plain_text バインディングで注入する(§12.7)。値の変更は再デプロイで行う。
  - `RATE_LIMIT_PER_IP_PER_DAY = 10`(既定)
  - `RATE_LIMIT_GLOBAL_PER_DAY = 50`(既定。全 IP 合計。コスト暴走に対する最終防衛線)
- 「1 日」は **UTC 日付**(`YYYY-MM-DD`)単位とする。UTC 0:00 に自然リセットされる(カウンタ行の日付キーが変わるだけで、リセット処理は不要)。
- カウンタは共有 D1 の `registry_rate_limits`(§9.1)で管理し、加算と取得は次の 1 文で原子的に行う:

```sql
INSERT INTO registry_rate_limits (scope, key, date_utc, count)
VALUES (?scope, ?key, ?date, 1)
ON CONFLICT (scope, key, date_utc) DO UPDATE SET count = count + 1
RETURNING count;
```

- **判定手順**(この順序であること):
  1. `scope = 'ip', key = <IP キー>` で上記 SQL を実行し、返った `count` が `RATE_LIMIT_PER_IP_PER_DAY` を超えていれば `429`(このときグローバルカウンタには触れない。上限超過 IP の連打でグローバル枠が浪費されるのを防ぐため)。
  2. `scope = 'global', key = '*'` で同 SQL を実行し、返った `count` が `RATE_LIMIT_GLOBAL_PER_DAY` を超えていれば `429`。このとき IP カウンタを `UPDATE ... SET count = count - 1` で戻す(best effort。失敗しても無視)。
- 429 後の再試行が IP カウンタをさらに加算するのは仕様とする(判定結果は変わらず、翌日のリセットにも影響しないため実害はない)。
- 手順 5(workflow_dispatch)が失敗した場合もカウンタは払い戻さない(v1 の仕様)。

### 12.6 Origin 検証

- `POST /api/apps` は、`Origin` ヘッダが存在し、かつその値が `https://<リクエストの Host ヘッダ値>` と完全一致することを必須とする(外部サイトからのフォーム送信・埋め込みに対する簡易 CSRF 対策)。
- curl 等で Origin を偽装した直接呼び出しは可能であり、これは許容する(最終防衛はレート制限)。

### 12.7 ポータルのデプロイ(`scripts/deploy-portal.mjs`)

`deploy-system.yml`(§10.5)から実行される。処理内容:

1. esbuild で `system/portal/src/index.ts` を単一 ESM バンドルにする。
2. Worker Upload API で `gensys-portal` としてアップロードする。metadata の bindings:

```json
[
  { "type": "d1",         "name": "DB",                          "id": "<d1_database_id>" },
  { "type": "plain_text", "name": "RATE_LIMIT_PER_IP_PER_DAY",   "text": "10" },
  { "type": "plain_text", "name": "RATE_LIMIT_GLOBAL_PER_DAY",   "text": "50" },
  { "type": "plain_text", "name": "GITHUB_OWNER",                "text": "<infra.json の github_owner>" },
  { "type": "plain_text", "name": "GITHUB_REPO",                 "text": "<infra.json の github_repo>" }
]
```

3. シークレット設定: `PUT .../workers/scripts/gensys-portal/secrets`、Body `{"name": "GITHUB_DISPATCH_TOKEN", "text": "<GitHub Secret GH_DISPATCH_TOKEN の値>", "type": "secret_text"}`。
4. workers.dev サブドメインを有効化する(`{"enabled": true, "previews_enabled": false}`)。

### 12.8 ワークフロー `generate-app.yml`

```yaml
name: generate-app
on:
  workflow_dispatch:
    inputs:
      request_id: { required: true,  type: string }
      name:       { required: false, type: string }
      template:   { required: false, type: string, default: "default" }
permissions:
  contents: write            # gen-cf-app が main へ push するため
concurrency:
  group: deploy-app          # deploy-app.yml と同一グループ。push とデプロイをリポジトリ全体で直列化
  cancel-in-progress: false
jobs:
  generate-and-deploy:
    runs-on: ubuntu-latest
    env:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      APP_NAME: ${{ inputs.name }}          # シェルインジェクション防止のため env 経由で渡す
      APP_TEMPLATE: ${{ inputs.template }}
      REQUEST_ID: ${{ inputs.request_id }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: node scripts/update-request.mjs "$REQUEST_ID" generating
      - name: Generate & push
        id: gen
        run: |
          git config user.name "genapp-bot"
          git config user.email "genapp-bot@users.noreply.github.com"
          CLI_PACKAGE=$(node -p "require('./package.json').config.genCfAppPackage")
          RESULT=$(npm exec --yes --package="$CLI_PACKAGE" -- gen-cf-app --name "$APP_NAME" --template "$APP_TEMPLATE" --json)
          echo "app_id=$(echo "$RESULT" | jq -r .app_id)" >> "$GITHUB_OUTPUT"
      - run: node scripts/deploy-app.mjs "${{ steps.gen.outputs.app_id }}"
      - run: node scripts/update-request.mjs "$REQUEST_ID" deployed "${{ steps.gen.outputs.app_id }}"
      - if: failure()
        run: node scripts/update-request.mjs "$REQUEST_ID" failed
```

- **GitHub の仕様上の重要点**: `GITHUB_TOKEN` による push は他のワークフローをトリガーしない。したがって本ワークフロー内の push で `deploy-app.yml` は起動せず、二重デプロイは発生しない。デプロイは本ワークフロー内の `deploy-app.mjs` 実行が担う。開発者が手元から push する CLI 直接実行パス(§8)は従来どおり `deploy-app.yml` が処理する。
- CLI はルート `package.json` の `config.genCfAppPackage` に固定した公開npmパッケージを `npm exec --package` で取得して実行する。リポジトリ内の `cli/bin` を直接実行してはならない。
- `scripts/update-request.mjs <request_id> <status> [app_id]` の仕様: D1 REST API(§8.3 手順 6 と同じエンドポイント)で `registry_requests` を UPDATE する。
  - `generating`: `status` と `updated_at` のみ更新
  - `deployed`: `app_id`、`url`(`https://genapp-<app_id>.<workers_dev_subdomain>.workers.dev`)も書き込む
  - `failed`: `error = 'ci_failed'` を書き込む(既に `failed` の行は上書きしない)
  - 対象行が存在しない場合は警告を出して exit 0(ワークフローを失敗させない)
- `name` はポータル側(§12.4)で検証済みだが、`gen-cf-app` 側でも再検証する(exit 6。多層防御)。

## 13. 制約・非機能要件

| 項目 | 内容 |
|---|---|
| プラン | Workers Paid 前提。Free プランでの動作は保証しない |
| 同時存在アプリ数 | 最大 **400**(アカウント上限 500 スクリプトからシステム分と余裕を確保)。CI は デプロイ前に `registry_apps` の `active` 件数を確認し、400 以上なら exit 1 で失敗させる |
| デプロイ頻度 | `deploy-app` ワークフローは concurrency で直列化。1 アプリのデプロイは 2 分以内を目安とする |
| データ完全性 | 破棄は best-effort。KV の `expirationTtl` を第二の防衛線とする。機微データ(個人情報・秘密鍵等)を生成アプリで扱うことは禁止 |
| ポータル保護 | 認証なし。IP レート制限(既定 10 回/日/IP)+ 全体上限(既定 50 回/日)+ Origin 検証のみ。上限値の変更はバインディング値の変更と再デプロイで行う |
| ポータル可用性 | ポータル停止は新規発行のみに影響し、稼働中の生成アプリと Reaper には影響しない |
| 可観測性 | Reaper のログは Cloudflare Workers Logs で確認する。削除の監査証跡は `registry_apps` の `deleted` 行(90 日保持) |
| セキュリティ | API トークンは GitHub Secrets と Reaper の Worker Secret のみに存在させる。`infra.json` に秘匿情報を含めない |
| タイムゾーン | すべての時刻は **UTC / ISO 8601** で扱う |

## 14. 受け入れ基準(Acceptance Criteria)

1. 公開npmパッケージの `gen-cf-app` を 1 回実行すると、5 分以内に `https://genapp-<app_id>.<subdomain>.workers.dev/health` が 200 を返す。
2. 同コマンドを N 回実行すると、N 個の独立した URL を持つ Worker ができる。
3. 生成アプリ A が書いた D1 テーブル・KV キー・R2 オブジェクトは、規約プレフィックスにより生成アプリ B のものと衝突しない。
4. デプロイから 24 時間 30 分後までに、当該 Worker の URL が 404/530 系(スクリプト不在)を返し、`app_<app_id>_%` テーブル・`<app_id>:` KV キー・`<app_id>/` R2 オブジェクトが 0 件になり、`registry_apps.status` が `deleted` になっている。
5. Reaper の実行が途中失敗しても、次回以降の cron 実行で最終的に手順 4 の状態に収束する。
6. Reaper が `genapp-` プレフィックス以外の Worker を削除することはない(コードレビューで確認)。
7. レジストリ登録前に CI が失敗して残った Worker も、48 時間以内に孤児掃除で削除される。
8. ポータルの「アプリ発行」ボタンをクリックすると、5 分以内に UI 上にアプリ URL が表示され、その `/health` が 200 を返す。
9. 同一 IP から同一 UTC 日内の 11 回目(既定上限 10 の超過)の `POST /api/apps` は 429 を返し、Worker は作成されず、GitHub のワークフローも起動されない。
10. UTC 日付が変わると、前日に上限へ達した IP から再び発行できる。
11. 全 IP 合計の発行数が同一 UTC 日内に 50(既定のグローバル上限)へ達すると、以降の全ての発行リクエストが 429 になる。
12. `Origin` ヘッダが無い、またはポータル自身のオリジンと異なる `POST /api/apps` は 403 を返す。
13. workflow_dispatch 後に CI が失敗した場合、UI のポーリング表示が「作成に失敗しました」に遷移する(遅くとも Reaper のタイムアウト処理から 15 分以内)。
