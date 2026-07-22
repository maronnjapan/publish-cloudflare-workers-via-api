# gen-cf-app platform

CLI コマンド 1 回、または Web ポータルのボタン 1 クリックで、使い捨ての Cloudflare Workers アプリを発行する基盤です。発行された各アプリは独立した `https://genapp-<app_id>.<subdomain>.workers.dev` URL を持ち、**デプロイから 24 時間後に保存データごと自動破棄**されます。

Vercel のプレビューデプロイのような「検証用アプリをポンと発行して、勝手に消える」仕組みを自前で構築する実例です。仕様の全体像は [`SPEC.md`](./SPEC.md)、設計思想の解説は [`docs/blog-article.md`](./docs/blog-article.md) を参照してください。

## 特徴

- **2 つの発行経路**: 開発者向け CLI(npm パッケージ [`gen-cf-app`](./cli/README.md))と、認証不要の Web ポータル(レート制限で保護)
- **デプロイはすべて GitHub Actions 経由**: ポータルも `workflow_dispatch` で CI を起動するだけ。Git リポジトリが発行台帳を兼ねる
- **wrangler 不使用**: Cloudflare 操作はすべて REST API (v4) を直接呼び、デプロイ挙動を完全に固定
- **24 時間自動破棄**: cron Worker(Reaper)が Worker スクリプト・D1 テーブル・KV キー・R2 オブジェクトを冪等に削除
- **共有ストレージ + 名前空間規約**: D1 / KV / R2 は全アプリで 1 セットを共有し、`app_id` プレフィックスでデータを分離

## 全体アーキテクチャ

```mermaid
flowchart LR
    Dev[開発者] -->|npx gen-cf-app| Repo[GitHub リポジトリ]
    User[利用者] -->|発行ボタン| Portal[gensys-portal Worker]
    Portal -->|workflow_dispatch| CI[GitHub Actions]
    Repo -->|"push (apps/**)"| CI
    CI -->|"REST API<br/>(Worker Upload)"| CF[Cloudflare Workers]
    CI -->|INSERT| Registry[(共有 D1<br/>registry_apps)]
    Reaper[gensys-reaper<br/>cron 15 分ごと] -->|期限切れを削除| CF
    Reaper --> Registry
```

| コンポーネント | 実体 | 役割 |
|---|---|---|
| `gen-cf-app` CLI | `cli/` (npm 公開パッケージ) | アプリコード生成・commit・push |
| `deploy-app.yml` | GitHub Actions | `apps/**` の push を検知してデプロイ |
| `generate-app.yml` | GitHub Actions | ポータル発行時に生成〜デプロイを CI 上で実行 |
| `gensys-portal` | `system/portal/` | 発行 UI・発行 API・レート制限 |
| `gensys-reaper` | `system/reaper/` | 24 時間経過アプリの破棄・孤児掃除 |
| 共有リソース | D1 / KV / R2 各 1 つ | 全生成アプリのデータ置き場 + 管理台帳 |

## 前提条件

- Cloudflare アカウント(**Workers Paid プラン**、$5/月〜。D1 / R2 が有効であること)
- アカウントの workers.dev サブドメインが設定済みであること
- GitHub リポジトリ(`main` が既定ブランチ)に、本リポジトリのコード一式が push 済みであること
- Node.js **v22 以上**

## セットアップ手順

対話型ガイドを使うと、必要な画面・権限・入力値の説明を読みながら、前提確認、
GitHub Secrets、共有リソース、システム Worker、最終疎通確認まで順番に設定できます。

```sh
./guide.sh
```

中断しても完了済みの Step は記録され、次回は続きから再開します。秘密値はローカル
ファイルへ保存しません。進捗確認は `./guide.sh status`、ヘルプは `./guide.sh help`、
完了状況だけのリセットは `./guide.sh reset` です。

以下はガイドを使わずに設定する場合の手順です。

### 1. Cloudflare API トークンを作成する

Cloudflare ダッシュボード → My Profile → API Tokens で、以下の**アカウントスコープ権限のみ**を持つカスタムトークンを作成します。

| 権限 | レベル |
|---|---|
| Workers Scripts | Edit |
| Workers KV Storage | Edit |
| D1 | Edit |
| Workers R2 Storage | Edit |

### 2. GitHub トークンを作成する(ポータル用)

ポータルが GitHub Actions を起動するためのトークンを作成します。

- 種別: **Fine-grained personal access token**
- 対象リポジトリ: 本リポジトリのみ
- 権限: **Actions: Read and write** のみ

### 3. GitHub Secrets を登録する

リポジトリの Settings → Secrets and variables → Actions に登録します。

| Secret 名 | 値 | 用途 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | 手順 1 のトークン | 全デプロイ処理 |
| `GH_DISPATCH_TOKEN` | 手順 2 のトークン | ポータルの workflow_dispatch |

### 4. 共有リソースを作成する

ローカルで一度だけ実行します(冪等なので再実行しても安全です)。

```sh
npm ci
CLOUDFLARE_API_TOKEN=<手順1のトークン> \
CLOUDFLARE_ACCOUNT_ID=<アカウントID> \
GITHUB_REPOSITORY=<owner>/<repo> \
node scripts/setup.mjs
```

D1 データベース `genapp-shared-d1`(スキーマ適用込み)、KV ネームスペース `genapp-shared-kv`、R2 バケット `genapp-shared-r2` を作成し、各 ID を `infra.json` に書き出します。`GITHUB_REPOSITORY` は省略すると `git remote origin` から自動検出されます。

> `infra.json` に秘匿情報は含まれません(`account_id` は秘匿情報ではありません)。API トークンは絶対にコミットしないでください。

### 5. `infra.json` をコミットしてシステム Worker をデプロイする

```sh
git add infra.json
git commit -m "chore: add infra.json"
git push origin main
```

push により `deploy-system.yml` が起動し、`gensys-reaper`(破棄用 cron Worker)と `gensys-portal`(発行ポータル)がデプロイされます。GitHub Actions の成功を確認してください。

### 6. 動作確認

**CLI から発行:**

```sh
npx --yes gen-cf-app@0.0.1
```

出力された URL の `/health` が 5 分以内に `200 ok` を返せば成功です(デプロイ状況は Actions の `deploy-app` ワークフローで確認できます)。

**ポータルから発行:**

`https://gensys-portal.<subdomain>.workers.dev` をブラウザで開き、「アプリ発行」ボタンをクリックします。数分でアプリ URL が UI に表示されます。

## 使い方

### CLI

リポジトリルート(作業ツリーがクリーンな状態)で実行します。

```sh
npx --yes gen-cf-app@0.0.1 [options]
```

| オプション | 説明 |
|---|---|
| `--template <name>` | 使用テンプレート。既定: `default` |
| `--name <string>` | 表示名(`^[a-zA-Z0-9 _-]{0,40}$`)。既定: `app_id` と同値 |
| `--no-push` | 生成・コミットのみで push しない(デバッグ用) |
| `--dry-run` | ファイル生成のみ。git 操作を行わない |
| `--json` | 結果を 1 行 JSON で出力(CI 用) |

### Web ポータル

- 1 IP あたり 1 日 10 回、全体で 1 日 50 回まで発行できます(UTC 日次リセット)。
- 上限値の変更は `scripts/deploy-portal.mjs` のバインディング値を編集して再デプロイします。

### 生成アプリのデータアクセス規約

生成アプリは共有 D1 / KV / R2 を使えますが、テンプレート同梱のヘルパー(`table()` / `kvKey()` / `r2Key()`)を通じて `app_id` プレフィックスを付与する必要があります。詳細は [SPEC.md §6.2](./SPEC.md) を参照してください。

## ローカルデモ(Cloudflare アカウント不要)

複数アプリの発行フローを、ローカルの Cloudflare API 互換サーバーに対して確認できます。

```sh
npm ci
npm run local:demo -- --count 3
```

一時 Git リポジトリに CLI で 3 アプリを生成し、**本番と同じ `scripts/deploy-app.mjs`** をローカルサーバーへ向けて実行した上で、以下を自動検証します。

- 各 Worker が独立した URL と `app_id` を持ち、`/health` が `200 ok` を返すこと
- Worker Upload・サブドメイン有効化・`registry_apps` 登録が行われること
- D1 テーブル / KV キー / R2 キーが `app_id` ごとに分離されること

`Ctrl+C` で終了すると一時リポジトリも削除されます。オプション: `--count <n>`(発行数)、`--port <n>`(ポート。`0` で自動選択)、`--once`(検証後すぐ終了)、`--json`。

> ローカル互換サーバーは発行経路と default テンプレートの確認用の最小実装です。GitHub Actions・ポータル・Reaper の動作確認は各テストまたは実環境で行います。

## 開発

```sh
npm run check   # 型チェック + 全スクリプトの構文チェック
npm test        # node --test(CLI / ポータル / Reaper / ローカルデモ / 静的監査)
```

## CLI のバージョン更新と npm 公開

CLI の公開は GitHub Actions では行わず、npm にログイン済みのローカル端末からだけ行います。

```sh
npm login --registry=https://registry.npmjs.org/
```

1. `cli/package.json` の `version` と、ルート `package.json` の `config.genCfAppPackage` を同時に更新する
2. `npm ci` を実行する
3. `npm run publish:cli:dry-run` で公開内容を確認する
4. `npm run publish:cli` で公開する

`publish:cli` はバージョンの一致確認、静的検査、全テスト、npm の dry-run、ログイン確認を順に行ってから公開します。二要素認証が有効なアカウントでは、npm の案内に従って OTP を入力してください。認証情報はローカルの npm 設定だけで管理し、リポジトリや GitHub Secrets には保存しません。

## 運用メモ

- **破棄の保証**: Reaper は 15 分ごとに動くため、実効的な最大生存時間は約 24 時間 15 分です。破棄は best-effort であり、機微データ(個人情報・秘密鍵等)を生成アプリで扱うことは禁止です。
- **同時存在アプリ数**: 最大 400(超過時はデプロイが失敗します)。
- **監査**: 削除済みアプリの記録は `registry_apps` に `status = 'deleted'` で 90 日残ります。Reaper のログは Cloudflare Workers Logs で確認できます。
- **Reaper の安全装置**: Worker の削除対象は `genapp-` プレフィックスのスクリプトのみです。`gensys-` などその他のスクリプトはいかなる場合も削除しません。

## ドキュメント

- [SPEC.md](./SPEC.md) — 仕様書(正)
- [docs/blog-outline.md](./docs/blog-outline.md) — 解説記事の企画・詳細目次
- [docs/blog-article.md](./docs/blog-article.md) — 解説記事本文(実装と設計思想の詳解)
- [cli/README.md](./cli/README.md) — CLI パッケージの README
