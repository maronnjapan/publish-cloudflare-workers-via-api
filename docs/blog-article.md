# Vercelのような「ボタンで検証アプリ発行」を自前で作る ― Cloudflare Workers + GitHub Actions実装例

## 1. はじめに

この記事では、使い捨てのCloudflare WorkersアプリをCLIまたはWebポータルから発行する基盤を解説する。発行したアプリと保存データは、デプロイから24時間後を目安に自動削除する。Vercelのプレビュー環境に近い利用体験を、Cloudflare REST APIとGitHub Actionsで構成した実装例である。

掲載するコードはリポジトリ（【公開時にリポジトリ URL を挿入】）の実装から抜粋している。ローカルデモとテストで確認できる範囲、実環境で必要な設定、意図的に対応していない範囲を区別して説明する。全文を読むと、同等の基盤を構築・変更するために必要なコンポーネント、データ、処理順序、失敗時の挙動を把握できる。

**想定読者**: Vercel のプレビューデプロイのような仕組みを使ったことがあり、「自前でやるならどう作るのか」の具体例が欲しい人。Cloudflare Workers を 1 つデプロイしたことがあり、GitHub Actions のワークフローを書いたことがある程度の知識を前提にする。

**この記事でわかること**:

- 「発行ボタン」の裏側を **生成・デプロイ・破棄** の 3 ライフサイクルに分解した全体構成
- wranglerを使わず、multipart形式のWorker Upload APIでデプロイする方法
- 認証機能なしの発行ポータルを、D1 だけで実装したレート制限と Origin 検証で守る方法
- 途中失敗を前提にした自動削除(冪等な削除、孤立Workerの検出、サブリクエスト予算)

### 目的別の読み方

必要な箇所だけ読む場合は、次の順序を推奨する。

| 目的 | 読む箇所 |
|---|---|
| Cloudflareアカウントなしですぐ動かす | §2.1 → §9 |
| 実環境へ一式をセットアップする | §2.2 → §2.3 |
| 既存のWorkerコードをデプロイする | §5.1 → §5.2 → §5.3 |
| Webアプリから発行する仕組みだけ知る | §8.1 → §8.2 |
| データ分離と自動削除だけ知る | §6 → §7 |
| セキュリティ上の前提を確認する | §3.3 → §3.5 → §8.3〜§8.5 → §11 |

ここでいう「既存のコード」は、運営者が内容を確認できる、Workersランタイム互換のコードを指す。ブラウザから受け取った未検証のコードをそのまま実行する機能は持たない。両者の違いは§5.1と§11で説明する。

**前提バージョン**:

| 項目 | バージョン |
|---|---|
| Node.js | 22 以上 |
| TypeScript | 5.8 系 |
| esbuild | 0.25 系 |
| @cloudflare/workers-types | 4.20260702 |
| Cloudflare プラン | Workers Paid($5/月〜。D1 / KV / R2 を使用) |
| compatibility_date | 2026-07-01 |

以降、コード片の出典はリポジトリ内のパス(例: `scripts/deploy-app.mjs`)で示す。実装仕様はリポジトリの [`SPEC.md`](../SPEC.md) にある。記事中の「§数字」は、明示的に「SPEC」と書いた場合だけ `SPEC.md` の節番号を指し、それ以外はこの記事の節番号を指す。

## 2. 何を作るか: 「発行ボタン」を 3 つのライフサイクルに分解する

この基盤のライフサイクルは、次の3つに分かれる。

1. **生成** ― アプリのコードを機械的に作り、一意な ID を割り当てる
2. **デプロイ** ― そのコードをビルドして、一意な URL で公開する
3. **破棄** ― 一定時間後にアプリ本体と保存データの削除を試行し、失敗時は定期実行で再試行する

この基盤では、それぞれを次のコンポーネントが担当する。

| ライフサイクル | コンポーネント | 実体 |
|---|---|---|
| 生成 | CLI `gen-cf-app`(npm 公開パッケージ) | `cli/` |
| 生成(UI 経由) | ポータル Worker `gensys-portal` + CI `generate-app.yml` | `system/portal/`, `.github/workflows/` |
| デプロイ | CI `deploy-app.yml` + `scripts/deploy-app.mjs` | `.github/workflows/`, `scripts/` |
| 破棄 | Reaper Worker `gensys-reaper`(cron 15 分ごと) | `system/reaper/` |
| データ置き場 | 共有 D1 / KV / R2 各 1 つ + 管理台帳(D1 内 `registry_apps`) | Cloudflare 上 |

発行経路は 2 つある。開発者が手元で CLI を叩く経路と、ブラウザからポータルのボタンを押す経路だ。どちらも最終的には同じデプロイスクリプトに合流する。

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
    CI->>CF: Worker Upload API (共有リソースをバインド)
    CI->>D1: registry_apps に INSERT (expires_at = now + 24h)
    CI-->>Dev: デプロイ URL

    loop 15 分ごと (cron)
        Reaper->>D1: 期限切れアプリを SELECT
        Reaper->>CF: Worker スクリプト DELETE
        Reaper->>Reaper: D1 テーブル / KV / R2 を掃除
        Reaper->>D1: status = 'deleted'
    end
```

破棄では、途中失敗、削除対象の取りこぼし、Workersの実行上限を考慮する必要がある。そのため、§7では生成やデプロイより詳しく説明する。

### 2.1 Cloudflareアカウントなしで動作確認する

最短の確認方法はローカルデモである。

```sh
npm ci
npm run local:demo -- --count 3 --once
```

このコマンドは一時Gitリポジトリに3アプリを生成する。次に、本番と同じ `scripts/deploy-app.mjs` をローカルのCloudflare API互換サーバーへ向けて実行する。Workerのアップロード、URLの有効化、台帳登録、D1/KV/R2の名前空間分離までを検証して終了する。

ローカルデモが対象にしないものは、GitHub Actions、ポータル、Reaper、実際のWorkersランタイムである。これらはテストまたは実環境で別に確認する。詳細は§9を参照。

### 2.2 実環境へセットアップする

実環境では、次の順に準備する。各トークンの権限や画面操作は [`README.md`](../README.md) の「セットアップ手順」にも記載している。

1. Workers PaidプランのCloudflareアカウントで `workers.dev` サブドメインを設定する
2. Cloudflare APIトークンを作る。Workers Scripts / KV Storage / D1 / R2 StorageにEditを付ける
3. ポータル用のGitHub fine-grained personal access tokenを作る。対象リポジトリの Actions: Read and write のみを付与する
4. GitHub ActionsのSecretsへ `CLOUDFLARE_API_TOKEN` と `GH_DISPATCH_TOKEN` を登録する
5. 共有D1/KV/R2と台帳を作り、生成された `infra.json` をコミットする
6. `main` へのpushで起動する `deploy-system.yml` の完了後、CLIとポータルから1件ずつ発行する

共有リソースの作成コマンドは次のとおり。

```sh
npm ci
CLOUDFLARE_API_TOKEN=<Cloudflare APIトークン> \
CLOUDFLARE_ACCOUNT_ID=<アカウントID> \
GITHUB_REPOSITORY=<owner>/<repo> \
node scripts/setup.mjs

git add infra.json
git commit -m "chore: add infra.json"
git push origin main
```

`infra.json` にはアカウントID、共有リソースのID、`workers.dev` サブドメイン、互換日、GitHubリポジトリ名が入る。APIトークンは入らない。

> **公開前の注意**: 2026-07-15時点では、`gen-cf-app@0.0.1` はnpmレジストリに公開されていない。公開までは `npm exec --yes --package=./cli -- gen-cf-app` でローカルCLIを実行できる。一方、ポータルの `generate-app.yml` は公開パッケージを取得するため失敗する。ポータルを使う前に、CLIを自分の公開先へ公開する。その上で、`package.json` の `config.genCfAppPackage` にパッケージ名とバージョンを設定する。

### 2.3 セットアップで作られるリソースと台帳

`scripts/setup.mjs` は冪等に実行でき、次のリソースを作る。

| 種類 | 名前 | 用途 |
|---|---|---|
| D1 | `genapp-shared-d1` | 生成アプリのテーブルと、基盤の3つの台帳 |
| KV | `genapp-shared-kv` | 全生成アプリのKVデータ |
| R2 | `genapp-shared-r2` | 全生成アプリのオブジェクト |

D1内の基盤用テーブルは次の3つである。

| テーブル | 主な内容 | 更新するコンポーネント |
|---|---|---|
| `registry_apps` | `app_id`、Worker名、URL、有効期限、削除状態 | デプロイスクリプト、Reaper |
| `registry_requests` | ポータル発行要求の状態、URL、エラー | ポータル、CI、Reaper |
| `registry_rate_limits` | IP別・全体の日次発行回数 | ポータル、Reaper |

`infra.json` のpushで `deploy-system.yml` が起動する(トリガーは `infra.json` のほか、`system/**` と `scripts/**` の変更も含む)。このワークフローは `scripts/deploy-reaper.mjs` と `scripts/deploy-portal.mjs` を順に実行する。ReaperにはCloudflare APIトークンをWorker Secretとして設定し、15分間隔のcronを登録する。ポータルにはGitHubトークンをWorker Secretとして設定し、`workers.dev` URLを有効にする。

## 3. 主要な5つの設計判断

実装の詳細に入る前に、主要な設計判断を示す。

### 3.1 wranglerを使わずCloudflare REST APIを直接呼ぶ

Cloudflare公式CLIのwranglerを使えば、1コマンドでデプロイできる。この基盤では、Workerのアップロード、サブドメイン有効化、D1クエリをREST API(v4)で実行する(SPEC §4)。

目的は、アップロードするモジュール、バインディング、呼び出すAPIをデプロイスクリプトに明示することだ。CIの挙動をコードレビューでき、wranglerの設定解釈に依存する範囲を減らせる。

### 3.2 デプロイ処理をGitHub Actionsに集約する

Webポータル自身がWorker Upload APIを呼び、その場でデプロイする構成も可能である。この実装のポータルは、GitHub Actionsを `workflow_dispatch` で起動するだけにする。コード生成、commit、push、デプロイはCI上で行う(SPEC §12.1)。

これによって:

- **Git リポジトリが発行台帳を兼ねる**。発行されたアプリのコードは必ず `apps/<app_id>/` としてコミットされ、いつ誰が(どの経路で)発行したかが履歴に残る
- デプロイの実行環境が 1 つ(GitHub Actions)に集約され、CLI 経由でもポータル経由でも**同じスクリプトの同じ挙動**になる
- GitHub Actions の同じ `concurrency` グループで、2つのワークフローが同時にデプロイすることを防げる

ただし、現在のワークフローは同時実行を防ぐだけで、すべての待機実行を保持する設定ではない。短時間に3件以上が同じグループへ入ると、待機中の実行が後続で置き換わる可能性がある。§5.6で現在の挙動と対策を説明する。

### 3.3 ストレージは共有 1 セット + 名前空間規約

生成アプリごとにD1データベースを作る設計も可能だが、この基盤では **D1 / KV / R2を各1つだけ作り、全アプリで共有する**(SPEC §6)。共有方式では、アプリ発行ごとのリソース作成が不要になり、削除対象もプレフィックスで列挙できる。

分離は命名規約で行う。D1テーブルは `app_<app_id>_`、KVキーは `<app_id>:`、R2オブジェクトは `<app_id>/` で始める。この規約は権限境界ではない。すべてのWorkerに同じD1/KV/R2をバインドするため、他アプリのプレフィックスにも技術上はアクセスできる。したがって、実行対象を運営者が確認したテンプレートに限定する(SPEC §6.2)。未検証のユーザーコードを受け付ける場合は、アプリごとにリソースと認証情報を分離する設計が必要になる。

### 3.4 削除経路を多層化する

「24時間ちょうどの削除」は保証しない。削除漏れを減らし、失敗後に削除状態へ収束させるため、次の3経路を持つ。

1. **台帳駆動の削除**: `registry_apps.expires_at` を基準に、cron Workerが15分ごとに削除する
2. **孤立Workerの検出**: 台帳登録前にCIが停止して残ったWorkerを、Worker一覧APIから発見して削除する
3. **KVの `expirationTtl`**: KV書き込みに25時間のTTLを付ける。Reaperが動作しない場合も、KVデータはCloudflare側で期限切れになる

ReaperやCloudflare APIの障害中は削除が遅れる可能性がある。そのため、「機微データ(個人情報・秘密鍵等)を生成アプリで扱わない」という運用制約を仕様に明記している(SPEC §13)。

### 3.5 認証を作らない代わりに、レート制限で守る

ポータルにログイン機能はない。保護対象を発行回数と利用コストに限定し、次の3つを実装している(SPEC §12.5, §12.6)。

- IP あたり 1 日 10 回の発行上限
- 全 IP 合計で 1 日 50 回のグローバル上限(コスト暴走の最終防衛線)
- Origin ヘッダ検証(外部サイトからのフォーム送信対策)

curlでOriginを付けた直接呼び出しは可能であり、仕様上も許容する。Origin検証はブラウザを踏み台にした発行を防ぐためのもので、利用者の識別は行わない。利用者ごとの権限管理や監査が必要なら、認証・認可を追加する必要がある。

## 4. 生成: CLI `gen-cf-app`

### 4.1 `app_id` にハイフンを入れない

`app_id` は「実行時刻のUNIX秒を36進表記した値 + ランダム4文字」で採番する。実装は `cli/bin/gen-cf-app.mjs` にある。

```js
function makeAppId(now = Date.now()) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const timestamp = Math.floor(now / 1000).toString(36);
  let random = "";
  for (let i = 0; i < 4; i += 1) random += alphabet[randomInt(alphabet.length)];
  const appId = timestamp + random;
  if (!APP_ID_PATTERN.test(appId)) throw new Error("generated app_id is invalid");
  return appId;
}
```

形式は `^[a-z0-9]{10,16}$`。例: `swl2k9x3ab7c`。ハイフンとアンダースコアは含めない。この文字列は以降、

- Worker スクリプト名: `genapp-swl2k9x3ab7c`
- D1 テーブル名: `app_swl2k9x3ab7c_todos`
- KV キー: `swl2k9x3ab7c:session:abc`
- R2 キー: `swl2k9x3ab7c/uploads/1.png`

と、4種類の名前にそのまま埋め込まれる。`[a-z0-9]` に限定すると、SQL識別子とホスト名に利用でき、プレフィックス検索の区切り文字(`_` `:` `/`)とも衝突しない。なお、D1テーブル名の末尾に付ける文字列は別途、安全な固定値または検証済みの値に限定する必要がある。

### 4.2 生成は「テンプレートのコピー + 文字列置換」だけ

npmパッケージに同梱した `templates/default/` を `apps/<app_id>/` にコピーし、全ファイル中のプレースホルダを置換する。

- `__APP_ID__` → 採番した app_id
- `__APP_NAME__` → `--name` の値(省略時は app_id)
- `__CREATED_AT__` → 生成時刻(ISO 8601 UTC)

置換後、`app.json.tmpl` を `app.json` にリネームする。`ttl_hours` は24に固定し、デプロイスクリプトは24以外なら失敗する(SPEC §5.4)。フィールドとして保持しているため、将来TTLを可変にしても生成物の基本構造を維持できる。

### 4.3 CLIの前提チェックと終了コード

CLIは、リポジトリルート、Git作業ツリー、入力値、テンプレートを処理前に検査する。終了コードは次のとおり(SPEC §5.5)。

| 終了コード | 主な原因 |
|---:|---|
| 1 | 未知のオプション、引数不足、想定外の処理エラー |
| 2 | カレントディレクトリが対象リポジトリのルートではない |
| 3 | Git作業ツリーがクリーンでない、または状態を取得できない |
| 4 | 指定テンプレートが存在しない |
| 5 | rebaseを含む再試行後もpushに失敗した |
| 6 | `--name` が `^[a-zA-Z0-9 _-]{0,40}$` に一致しない |

CIは終了コードにより原因を分類できる。`--dry-run` と `--no-push` でも、リポジトリルートとクリーンな作業ツリーの検査は行う。

オプションは `--template` / `--name` / `--no-push` / `--dry-run` / `--json` の5つである。`--json` は `app_id` とURLを1行のJSONで出力するもので、ポータル用CI(§8.2)が生成結果を受け取るために使う。

### 4.4 pushの競合時はrebaseして再試行する

複数のCIジョブがほぼ同時に `main` へpushすると競合する。CLIはpush失敗時に `git pull --rebase origin main` を実行し、再pushを最大3回試みる。実装は `cli/bin/gen-cf-app.mjs` にある。

```js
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
```

通常の生成コミットは異なる `apps/<app_id>/` にだけファイルを追加するため、同時発行同士ではパス競合が起きにくい。ただし、rebaseはネットワーク障害や別の変更との競合でも失敗し得る。CLIは再試行後も失敗した場合にexit 5で終了する。

### 4.5 CLI は npm 公開してバージョン固定で使う

設計上、CLIはnpmパッケージとして公開し、利用側が完全バージョンを固定して実行する(SPEC §5.0)。

```sh
npx --yes gen-cf-app@0.0.1
```

ポータル用の `generate-app.yml` も公開パッケージを使う。固定バージョンは `config.genCfAppPackage` から読む。`npm exec --package` で取得し、リポジトリ内の `cli/bin` は直接実行しない。

ルートのnpm workspacesには `cli` を含めていない。含めると `npm exec` がレジストリ版ではなく同名のローカルworkspaceを解決し、公開版のバージョン固定を検証できなくなるためである。

公開はGitHub Actionsでは行わない。npmにログイン済みのローカル端末で `npm run publish:cli` を実行すると、`cli/package.json` の `version` と `config.genCfAppPackage` の一致を検査し、静的検査、全テスト、dry-run、ログイン確認を通過した後にnpmへpublishする。確認だけなら `npm run publish:cli:dry-run` を使う。

執筆時点では `gen-cf-app@0.0.1` が未公開なので、上の `npx` コマンドとポータル経由の発行は公開後に利用できる。ローカルの実装を直接確認するコマンドは次のとおり。

```sh
npm exec --yes --package=./cli -- gen-cf-app --help
```

## 5. デプロイ: Cloudflare REST APIを直接呼ぶ

デプロイの本体は `scripts/deploy-app.mjs` で、CI からもローカルデモ(§9)からも同じものが使われる。処理は「バリデーション → ビルド → アップロード → URL 有効化 → 台帳登録」の 5 段だ。

### 5.1 既存の信頼できるWorkerコードをデプロイする

`scripts/deploy-app.mjs` の入力は、次のディレクトリである。

```text
apps/<app_id>/
├── app.json
├── package.json        # 外部依存がある場合だけ
└── src/index.ts        # 固定のエントリポイント
```

`app.json` には次の値が必要である。

- ディレクトリ名と同じ `app_id`
- 入力規則を満たす `name`
- 空でない `template`
- UTCの `created_at`
- 固定値 `ttl_hours: 24`

`package.json` があれば、デプロイスクリプトはビルド前にそのディレクトリで `npm install` を実行する。依存バージョンを固定する場合はlockfileもコミットする。

既存コードを1回だけデプロイする場合は、CLIでIDとメタデータを作り、push前にソースを差し替える。

```sh
# 生成コミットは作るが、まだpushしない
npm exec --yes --package=./cli -- gen-cf-app --no-push --name "my demo"

# 出力されたapps/<app_id>/src/index.tsを編集し、必要ならpackage.jsonを追加する
git add apps/<app_id>
git commit -m "feat: implement <app_id>"
git push origin main
```

繰り返し利用するコードは `cli/templates/<template>/` としてCLIパッケージへ追加する。公開後、そのバージョンを `package.json` の `config.genCfAppPackage` に固定する。この方式では、ポータルは承認済みテンプレート名だけを受け取り、コード本体をリクエストに含めない。

現在のポータルは `template: "default"` だけを許可する。ブラウザから任意のソースコードを送る機能はない。デプロイスクリプトが付与するバインディングも `DB` / `KV` / `BUCKET` / `APP_ID` に固定する。Node.js API、静的アセット、別のバインディング、独自のビルドが必要なら、ビルド設定とmetadataを拡張する。

### 5.2 esbuild で単一 ESM バンドルにする

Workers にアップロードするのは 1 ファイルの ES Module だ。esbuild の設定はこれだけで足りる(`scripts/lib.mjs`)。

```js
const output = await build({
  entryPoints: [entryPoint],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  conditions: ["workerd"],
  target: "es2022",
  legalComments: "none",
});
```

`platform: "browser"` と `conditions: ["workerd"]` を指定する。WorkersランタイムはNode.jsではないため、依存パッケージの `exports` 解決ではworkerd向けエントリを優先する。`write: false` とし、バンドル結果はメモリ上でアップロード処理へ渡す。リポジトリにはソースだけを置き、ビルド成果物はCIで作る。

### 5.3 Worker Upload APIへmultipart PUTする

この実装のアップロード処理は次のとおり(`scripts/lib.mjs`)。

```js
export async function uploadWorker(infra, token, scriptName, code, bindings) {
  const metadata = {
    main_module: "worker.js",
    compatibility_date: infra.compatibility_date,
    bindings,
  };
  const body = new FormData();
  body.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "metadata.json",
  );
  body.append(
    "worker.js",
    new Blob([code], { type: "application/javascript+module" }),
    "worker.js",
  );
  await apiRequest(
    accountUrl(infra, `/workers/scripts/${encodeURIComponent(scriptName)}`),
    token,
    { method: "PUT", body },
  );
}
```

アップロード先は `PUT /accounts/{account_id}/workers/scripts/{script_name}` である。multipart/form-dataで次の2パートを送る。

- `metadata`(application/json): エントリポイント名、compatibility_date、バインディング定義
- `worker.js`(**application/javascript+module**): バンドル本体。この Content-Type が ES Module 形式であることの宣言になる

この実装では、単一のJSモジュールとmetadataを送るとWorkerがアップロードされる。複数モジュール、WebAssembly、静的アセットなどを扱う場合は、アップロードするパートとmetadataを追加する必要がある。

### 5.4 バインディングで共有リソースとIDを注入する

metadata の `bindings` に何を書くかが、生成アプリの実行環境を決める(`scripts/deploy-app.mjs`)。

```js
const bindings = [
  { type: "d1", name: "DB", id: infra.d1_database_id },
  { type: "kv_namespace", name: "KV", namespace_id: infra.kv_namespace_id },
  { type: "r2_bucket", name: "BUCKET", bucket_name: infra.r2_bucket_name },
  { type: "plain_text", name: "APP_ID", text: appId },
];
```

全アプリが同じD1/KV/R2を `DB` / `KV` / `BUCKET` という名前で受け取る。各Workerには、`APP_ID` というplain_textバインディングも渡す。アプリコードは、この値を§6の名前空間へ使用する。

### 5.5 workers.devサブドメインの有効化と台帳登録

アップロード直後の Worker には公開 URL がない。続けて次の API を呼び、workers.dev サブドメインを有効化する。

```
POST /accounts/{account_id}/workers/scripts/genapp-{app_id}/subdomain
Body: {"enabled": true, "previews_enabled": false}
```

これで `https://genapp-<app_id>.<subdomain>.workers.dev` が公開される。`previews_enabled: false` とし、1つの生成アプリに対して追加のプレビューURLは作らない。

最後に台帳へ登録する。ここが破棄(§7)の起点になる。

```sql
INSERT INTO registry_apps
  (app_id, script_name, name, url, created_at, expires_at, status)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active')
ON CONFLICT(app_id) DO UPDATE SET
  expires_at = excluded.expires_at,
  status = 'active',
  deleted_at = NULL
```

`expires_at` はデプロイ時刻の24時間後である。`ON CONFLICT` 句により、同じアプリを再デプロイすると、有効期限を再デプロイ時刻の24時間後へ更新する(SPEC §8.3)。

なお D1 へのアクセスも REST API(`POST /d1/database/{id}/query` に SQL とパラメータを送る)で行っている。CI から D1 に触るのに Worker を経由する必要はない。

### 5.6 CIの変更検知と同時実行制御

`deploy-app.yml` は、`main` へのpushのうち `apps/**` に触れたものだけで起動する。直前コミットとの差分からデプロイ対象を取得する。

```yaml
concurrency:
  group: deploy-app
  cancel-in-progress: false
# ...
      - name: Detect changed apps
        run: |
          CHANGED=$(git diff --name-only HEAD^ HEAD -- apps/ | cut -d/ -f2 | sort -u)
          echo "apps=$(echo "$CHANGED" | tr '\n' ' ')" >> "$GITHUB_OUTPUT"
```

ポータル用の `generate-app.yml` も同じ `group: deploy-app` を使う。この設定により、2つのワークフローが同時にpushやデプロイを実行することはない。

2026-07-15時点では、同じconcurrencyグループに保持されるpending runは既定で1件だけである。`cancel-in-progress: false` は実行中のrunをキャンセルしない。さらに新しいrunが入ると、既存のpending runは置き換えられる。最大100件のpending runを保持するには、両ワークフローへ `queue: max` を追加する。

```yaml
concurrency:
  group: deploy-app
  cancel-in-progress: false
  queue: max
```

現在のリポジトリには `queue: max` がないため、短時間に発行が集中すると一部のワークフローが開始前にキャンセルされる可能性がある。キャンセルされたポータル要求は、§8.6のタイムアウト経路へ進む。

変更検知にも前提がある。現在の `git diff HEAD^ HEAD` は最後の1コミットしか見ない。1生成=1コミットでpushする通常のCLI利用では問題ない。複数コミットをまとめてpushし、アプリ変更が最後のコミットにない場合は検出できない。複数コミットpushを許容するなら、`github.event.before` から `github.sha` までを比較する。

デプロイ前には台帳の `active` 件数を数え、既存アプリの再デプロイを除いて400件以上なら失敗させる。Workers Paidのアカウント上限500スクリプトに対し、システムWorkerと運用上の余裕を100件分確保する設定である。

## 6. データ分離: 共有 D1/KV/R2 と名前空間規約

### 6.1 リソースごとの名前空間規約

| リソース | 規約 | 例 |
|---|---|---|
| D1 テーブル | `app_<APP_ID>_` プレフィックス必須 | `app_swl2k9x3ab7c_todos` |
| KV キー | `<APP_ID>:` プレフィックス + `expirationTtl: 90000`(25h)必須 | `swl2k9x3ab7c:session:abc` |
| R2 オブジェクト | `<APP_ID>/` プレフィックス必須 | `swl2k9x3ab7c/uploads/1.png` |

KVの `expirationTtl` は、ReaperがKVキーを削除できない場合の追加対策である。アプリの有効期限24時間より1時間長い25時間に設定し、通常はReaperが先に削除する。D1とR2にはこのTTLが適用されないため、Reaperによる削除が必要である。

### 6.2 テンプレートにヘルパー関数を含める

テンプレートには名前空間を付けるヘルパー関数を含める(`cli/templates/default/src/index.ts`)。

```ts
export const table = (env: Env, name: string): string => `app_${env.APP_ID}_${name}`;
export const kvKey = (env: Env, key: string): string => `${env.APP_ID}:${key}`;
export const r2Key = (env: Env, key: string): string => `${env.APP_ID}/${key}`;
export const KV_TTL = 90_000;
```

`table(env, "todos")` のように呼べば、アプリIDのプレフィックスを付け忘れずに済む。defaultテンプレートの `/demo/d1`、`/demo/kv`、`/demo/r2` は、各リソースへの読み書き例と動作確認を兼ねる。このほかテンプレートは、メタデータJSONを返す `/` と、死活確認用の `/health` を持つ。

このヘルパーはアクセス制御を行わず、引数も検証しない。特にD1のテーブル名はSQL文へ直接埋め込むため、`table()` の第2引数には固定値または `^[a-z0-9_]+$` などで検証した値だけを渡す。未検証の入力をテーブル名に使ってはならない。

## 7. 自動削除: Reaperの実装

自動削除はWorker `gensys-reaper` が担当し、cron `*/15 * * * *` で起動する。HTTPエンドポイントは持たず、workers.devサブドメインも有効にしない。実装は `system/reaper/src/index.ts` にある。

正常時は、デプロイから24時間後に期限切れとなり、その後最初のcronで削除を開始する。開始時刻の目安はデプロイから24時間後〜24時間15分後である。Reaperは1回につき、期限の古いものから最大20アプリを処理する。失敗や滞留があれば次回以降へ持ち越すため、24時間15分は最大値ではない(SPEC §10.1)。

### 7.1 削除順序には意味がある

期限切れアプリ1件を、次の順序で削除する。

1. **Worker スクリプト削除**(`DELETE /workers/scripts/{name}?force=true`)
2. D1 テーブル削除(`app_<app_id>_%` を列挙して DROP)
3. KV キー削除(`<app_id>:` プレフィックスをページングして delete)
4. R2 オブジェクト削除(`<app_id>/` プレフィックスをページングして一括 delete)
5. 台帳更新(`status = 'deleted'`)

Workerを最初に削除し、新しいデータが書き込まれない状態にする。データから先に消すと、削除中にWorkerが再び書き込む可能性がある。台帳更新は最後に行う。途中で失敗した場合は `active` のまま残り、次回のcronが再試行する。

### 7.2 冪等な処理にして次回のcronで再試行する

途中で失敗したアプリは `active` のまま残し、次回のcronで最初から処理する。再実行を安全にするため、各手順を冪等にしている。

- Worker 削除: HTTP 404 を成功とみなす(前回すでに消えている)
- D1: `DROP TABLE IF EXISTS`
- KV / R2: プレフィックス列挙 → 削除なので、残っている分だけ消える
- 台帳更新: 同じ UPDATE を何度実行しても同じ結果

専用のリトライキューは持たない。Cloudflare APIとReaperが正常に戻れば、定期再実行で削除を続ける。処理件数と予算内で進められる限り、削除状態へ収束する設計である(SPEC §14 受け入れ基準5)。

### 7.3 Workers にはサブリクエスト上限がある: `RunBudget`

Workersには1回の呼び出しで実行できるサブリクエスト数の上限がある。2026-07-15時点のWorkers Paidでは既定10,000で、設定により引き上げられる。このReaperはプラットフォーム上限とは別に、1回のcronで使う予算を900へ制限する。D1/KV/R2操作とCloudflare APIへのfetchを予算管理クラス経由にする。

```ts
const SUBREQUEST_BUDGET = 900;

class RunBudget {
  used = 0;

  async call<T>(operation: () => Promise<T>): Promise<T> {
    if (this.used >= SUBREQUEST_BUDGET) throw new Error("subrequest budget reached; retry next cron");
    this.used += 1;
    return operation();
  }
}
```

900は、実装内で定めた保守的な打ち切り値であり、現在のWorkers Paid上限そのものではない。予算切れは例外となり、処理中のアプリを次回のcronで再試行する。台帳照会、一覧取得、状態更新も同じ予算を使うため、900件すべてをデータ削除には使えない。

### 7.4 削除関数で対象のWorker名を検証する

生成アプリのWorker名は `genapp-`、システムWorker名は `gensys-` で始める(SPEC §8.4)。削除関数の先頭では、対象名が `genapp-` で始まることを検査する。

```ts
async function deleteWorker(env: Env, scriptName: string, budget: RunBudget): Promise<void> {
  if (!scriptName.startsWith("genapp-")) {
    throw new Error(`refusing to delete non-generated Worker: ${scriptName}`);
  }
  // ...
}
```

呼び出し側の抽出条件だけに依存せず、削除を実行する関数でも拒否する。ただし、`genapp-` で始まるWorkerはすべて削除候補になり得るため、このプレフィックスは生成アプリ専用として予約する。

### 7.5 台帳登録前に残ったWorkerを検出する

デプロイ(§5)は「アップロード → サブドメイン有効化 → 台帳登録」の順で進む。台帳登録前にCIが失敗すると、台帳に記録されていないWorkerが残る。台帳だけを検索する§7.1の処理では検出できない。

そこで Reaper は毎回、Worker 一覧 API(List Workers)で全スクリプトを列挙し、

1. 名前が `genapp-` で始まり、
2. `created_on` が 24 時間より前で、
3. 台帳に `status='active'` の行が無い

ものを孤児と判定して回収する。削除を始める前に、台帳へ再試行用の行をINSERTする(`system/reaper/src/index.ts`)。

```ts
// Persist a recovery marker before deleting the Worker. If any later storage
// operation fails, the normal registered-app path retries it on the next cron.
await budget.call(() =>
  env.DB.prepare(
    `INSERT INTO registry_apps
       (app_id, script_name, name, url, created_at, expires_at, status)
     VALUES (?1, ?2, ?1, '', ?3, ?4, 'active')
     ON CONFLICT(app_id) DO UPDATE SET ...`,
  ).bind(appId, scriptName, createdAt, expiresAt).run(),
);
await deleteWorker(env, scriptName, budget);
await deleteAppData(env, appId, budget);
```

先に `active` 行を作ってから削除するため、途中で失敗しても、そのアプリは次回から通常の台帳駆動削除の対象になる。孤児専用の再試行処理は不要になる。

### 7.6 台帳は消さない: `status='deleted'` で 90 日残す

削除後も `registry_apps` の行を残し、`status = 'deleted'` と `deleted_at` を記録する。この行から、アプリを削除した時刻を確認できる。90日を超えた `deleted` 行はReaperが物理削除する。

Reaperは、ポータル系テーブルの保守も行う。15分以上滞留した発行リクエストを `failed` に更新し、90日を超えたリクエスト行と7日を超えたレート制限カウンタを削除する。定期保守を1つのcron Workerに集約している。

## 8. ポータル: 認証なしのWeb UIと発行API

ポータル `gensys-portal` は1つのWorkerで、インラインHTMLのUIとAPIを提供する。実装は `system/portal/src/index.ts` にある。外部CDN・外部フォントは使わない。Content Security Policy(CSP)と `X-Frame-Options: DENY` などのレスポンスヘッダを設定する。

| エンドポイント | 役割 | 主な応答 |
|---|---|---|
| `GET /` | 発行フォームを返す | HTML |
| `GET /api/quota` | 呼び出し元IPの当日利用数を返す | `{limit, used, remaining}` |
| `POST /api/apps` | 入力・Origin・上限を検証して発行を受け付ける | 202 + `{request_id}` |
| `GET /api/requests/{request_id}` | 発行状態を返す | `pending / generating / deployed / failed` |

### 8.1 発行フロー: 202 を返して、あとはポーリング

「アプリ発行」ボタンの裏側はこうなっている。

1. ブラウザが `POST /api/apps` を呼ぶ
2. ポータルはOrigin、入力値、発行上限を順に検証し、`registry_requests` に `status='pending'` で行を作る
3. `workflow_dispatch` APIで `generate-app.yml` を起動する。202 Acceptedと `request_id` を返す
4. ブラウザは `GET /api/requests/{request_id}` を3秒間隔でポーリングする
5. CIが進捗をD1に書き込む(`generating` → `deployed` + URL、失敗時は `failed`)
6. `deployed` になったらUIにアプリURLを表示して終了する

ポータルのリクエスト処理はデプロイ完了を待たない。状態はD1に保存し、CIが更新し、ポータルが読み取る。

手順3の `workflow_dispatch` 呼び出しに失敗した場合、ポータルはその場で行を `failed`(`error='dispatch_failed'`)へ更新し、502を返す。CI側の状態更新は `scripts/update-request.mjs` が担当し、§5.5と同じREST APIでD1へ書き込む。CIが失敗を書き込んだ場合のエラー値は `ci_failed` である。

### 8.2 GITHUB_TOKENによるpushでは二重デプロイしない

`generate-app.yml` はCI上でCLIを実行し、`main` にpushする。このpushが `deploy-app.yml` を起動すると、同じアプリを二重にデプロイすることになる。

GitHub Actionsでは、`GITHUB_TOKEN` で発生させたpushは、例外を除いて新しいワークフローrunを作らない。したがって、`generate-app.yml` 内のpushでは `deploy-app.yml` が起動しない。代わりに `generate-app.yml` 自身が `deploy-app.mjs` を呼ぶ。開発者が手元の認証情報でpushした場合は `deploy-app.yml` が起動する。

`workflow_dispatch` のinputsはユーザー入力を含む。`${{ inputs.name }}` をrunスクリプトへ直接埋め込まず、環境変数経由で渡す。

```yaml
    env:
      APP_NAME: ${{ inputs.name }}
    steps:
      - run: ... gen-cf-app --name "$APP_NAME" ...
```

`${{ }}` をrunスクリプトへ直接埋め込むと、式の評価後の文字列がシェル構文として解釈される。環境変数へ渡し、シェル側で `"$APP_NAME"` と引用すれば、入力値を1つの引数として扱える。

### 8.3 レート制限: D1 の UPSERT + RETURNING で原子的カウンタを作る

レート制限のカウンタは Redis でも Durable Objects でもなく、共有 D1 のテーブル 1 つだ。

```sql
CREATE TABLE IF NOT EXISTS registry_rate_limits (
  scope    TEXT NOT NULL,   -- 'ip' | 'global'
  key      TEXT NOT NULL,   -- IP キー、または global の場合 '*'
  date_utc TEXT NOT NULL,   -- 'YYYY-MM-DD' (UTC)
  count    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, key, date_utc)
);
```

加算と取得は 1 文で原子的に行う。

```sql
INSERT INTO registry_rate_limits (scope, key, date_utc, count)
VALUES (?1, ?2, ?3, 1)
ON CONFLICT (scope, key, date_utc) DO UPDATE SET count = count + 1
RETURNING count;
```

読み取りと更新を2クエリに分けると、並行リクエストで更新を失う可能性がある。UPSERT + `RETURNING` なら、1文で加算後の値を取得できる。主キーにUTC日付を含めるため、日付が変わると新しい行が使われ、明示的な日次リセットは不要である。

判定順序にも意図がある(`applyRateLimit`)。

1. まずIPカウンタを加算し、IP上限(10/日)超過なら429を返す。このときグローバルカウンタには触れない
2. 次にグローバルカウンタを加算し、超過なら IP カウンタを 1 戻して(best-effort)429

この順序により、IP上限を超えた要求で全体上限を消費しない。ただし、IPカウンタとグローバルカウンタの更新全体は1トランザクションではない。グローバル上限超過時のIPカウンタ差し戻しに失敗すると、そのIPの利用数だけが1多く残る。実装はこれを許容している。

`GET /api/quota` が返すのはIP上限の残数だけで、グローバル上限の残数は含まない。そのため、画面にIPの残数があっても、全体で50件に達していれば発行時に429となる。

上限値の10と50は、`scripts/deploy-portal.mjs` がplain_textバインディング(`RATE_LIMIT_PER_IP_PER_DAY` / `RATE_LIMIT_GLOBAL_PER_DAY`)として設定する。設定用のデータベースは持たないため、値の変更はこのスクリプトを編集して再デプロイする。値を正の整数として解釈できない場合、ポータルは既定値(10 / 50)にフォールバックする。

### 8.4 IPv6 は /64 に正規化する

通常のクライアント要求では、Cloudflareエッジが付与する `CF-Connecting-IP` ヘッダからIPアドレスを取得する。IPv6アドレスをそのままキーにすると、同じ利用者が下位ビットを変えて別のキーを作れる。

そこでIPv6は先頭64ビットに正規化した `/64` 表記(例: `2001:db8:12:34::/64`)をキーにする。`expandIpv6` / `compressIpv6` / `ipKey` が省略記法も処理し、下位64ビットをゼロにする。同じ `/64` を共有する利用者は同一キーになる。厳密な利用者単位の制限が必要なら、認証済みの識別子を使う。なお `CF-Connecting-IP` ヘッダが無い場合、キーは固定値 `unknown` になり、該当する要求同士で1つのカウンタを共有する。

現在の `ipKey` はIPv4射影アドレスもIPv6として処理する。そのため、`::ffff:203.0.113.7` のような値は `::/64` となり、別のIPv4射影アドレスと同じキーになる。通常のCloudflareエッジ経由ではIPv4クライアントの値はIPv4文字列になる。別のプロキシを重ね、IPv4射影形式が届く構成では、射影部分をIPv4として扱う修正が必要である。

### 8.5 Origin検証の対象範囲

`POST /api/apps` は、`Origin` ヘッダが存在し、かつ `https://<Host ヘッダ値>` と完全一致することを要求する。外部サイト上のフォームやJavaScriptから、利用者のブラウザを経由して発行されることを防ぐ。

curlなどで正しいOriginを付けた直接呼び出しは通過し、仕様上も許容する(SPEC §12.6)。この検証はクライアントを認証するものではない。直接呼び出しによる発行回数は、IP別・全体のレート制限で抑える。

### 8.6 滞留リクエストの状態をReaperが確定する

`workflow_dispatch` 後にCIが完了状態をD1へ書けないと、要求は `pending` または `generating` のまま残る。Reaperは作成から15分以上経過した行を `failed`(`error='timeout'`)へ更新する(§7.6)。

ブラウザ側はReaperより早く、202応答から10分でポーリングを停止し、画面上だけ `timeout` と表示する。したがって、滞留要求ではUIがReaperの `failed` 更新を受け取るわけではない。Reaperの役割は、D1上の状態を後から確定させることにある。CIが明示的に `failed` を書いた場合は、10分より前にUIへ反映される。

## 9. 発行経路をローカルで確認する: 最小Cloudflare API互換サーバー

Cloudflare アカウントなしで発行フローを検証できる開発コマンドがある。

```sh
npm ci
npm run local:demo -- --count 3 --once
```

`scripts/local-demo.mjs` は一時Gitリポジトリを作り、CLIを `--no-push` で3回実行する。その後、本番と同じ `scripts/deploy-app.mjs` を実行する。差し替えるのは環境変数だけである。

```js
const environment = {
  ...process.env,
  GENAPP_PLATFORM_ROOT: workspace,                    // 一時リポジトリを指す
  CLOUDFLARE_API_TOKEN: "local-demo-token",
  CLOUDFLARE_API_BASE_URL: `${origin}/client/v4`,     // ← API の向き先だけ localhost へ
  GENAPP_WORKER_BASE_URL: origin,
};
```

`origin` では、`scripts/local-cloudflare.mjs` が最小のCloudflare API互換サーバーを起動する。このサーバーはWorker Upload、サブドメイン有効化、台帳登録、D1/KV/R2のデモAPIを模倣する。発行後は各URLの `/health` と `/demo/*` を呼び、アプリIDごとの名前空間を検証する。

テスト専用のデプロイ処理は作らず、本番用スクリプトのAPI URLだけを差し替えている。このため、バンドル、multipart生成、API呼び出し、台帳登録の回帰をローカルで検出できる。

互換サーバーはアップロードされたWorkerコードをworkerdで実行しているわけではない。defaultテンプレートの応答を互換サーバー側で模倣する。また、GitHub Actions、ポータル、Reaperも対象外である。リポジトリ全体の静的検査とユニットテストは、次のコマンドで実行する。

```sh
npm run check
npm test
```

## 10. 実装上・運用上の注意点

前節までのうち、運用前に確認すべき点をまとめる。

- **CLIの公開がポータルの前提**: `generate-app.yml` は `package.json` で固定したnpmパッケージを取得する。現在指定している `gen-cf-app@0.0.1` は執筆時点で未公開である
- **`GITHUB_TOKEN` によるpush**: `deploy-app.yml` は起動しない。ポータル経路では `generate-app.yml` 自身がデプロイする(§8.2)
- **`workflow_dispatch` のinputs**: 環境変数経由でシェルへ渡す。runスクリプトへの直接埋め込みを避け、変数を引用する(§8.2)
- **concurrencyグループ**: 同時実行は防ぐが、全要求を保持しない。複数のpending runには `queue: max` を使う(§5.6)
- **`git diff HEAD^ HEAD` は最後のコミットだけを見る**: 複数コミットpushを許す場合はpush前後のSHAを比較する(§5.6)
- **D1の `INSERT ... ON CONFLICT ... RETURNING` を利用する**: 1つのカウンタの加算と取得を1文にする。ただしIP・全体の2カウンタ全体はトランザクションではない(§8.3)
- **レート制限の上限値はバインディングで持つ**: 設定用のDBはない。変更は `scripts/deploy-portal.mjs` を編集して再デプロイする(§8.3)
- **Workers KV bindingはキーを個別に削除する**: 現実装はprefixでlistし、1キーずつdeleteする。書き込み時の `expirationTtl` は削除失敗時の追加対策である
- **時刻はUTC / ISO 8601に統一する**(SPEC §13): 日次上限もUTC日付をキーにする

## 11. 対応範囲外にしたもの

最後に、意図的に作らなかったものを挙げる(SPEC §1.1)。「なぜ無いのか」も設計の一部だ。

| 作らなかったもの | 理由 |
|---|---|
| カスタムドメイン | `*.workers.dev` で検証用途には十分。DNS・証明書の自動化は複雑さに見合わない |
| 任意フレームワークのビルド | テンプレート方式(esbuild で 1 ファイル)に固定。Next.js 等のビルドパイプラインは別問題 |
| ユーザー認証・課金 | 守る対象がコストだけなのでレート制限で足りる(§3.5) |
| Durable Objects / Queues / Hyperdrive | 共有・破棄のモデルが壊れる。名前空間規約とプレフィックス削除で消せるリソースに限定 |
| 未検証のユーザーコードの実行 | 名前空間規約は権限境界ではないため、運営者が確認したコードだけを対象にする(§3.3、§5.1) |

この実装が扱うのは、Worker互換コードの生成、デプロイ、データ分離、自動削除である。任意フレームワークのビルド、ドメイン管理、利用者ごとの権限管理を含むサービスにする場合は、別の設計が必要になる。

## 12. まとめ

- 「ボタンで検証アプリ発行」は、生成・デプロイ・破棄の3ライフサイクルに分けられる
- デプロイ内容はREST API呼び出しとして明示し、実行場所をCIへ集約する
- ストレージは名前空間付きで共有し、削除経路を多層化する
- 削除処理は冪等にし、定期再実行、孤児検出、再試行用の台帳行、独自の処理予算、Worker名の検証を組み合わせる
- ポータルは発行完了を待たず、D1の状態をポーリングする。利用者の認証・認可は行わず、IP別・全体の発行上限とOrigin検証で発行回数を抑える
- 既存の信頼できるWorkerコードは `apps/<app_id>/src/index.ts` としてデプロイできる。未検証のコードをブラウザから受け取る用途には、共有リソース方式を使用しない

手元で挙動を確認する場合は§2.1、実環境へ構築する場合は§2.2、既存コードを載せる場合は§5.1から始める。

## 参考資料

- リポジトリ内 [`SPEC.md`](../SPEC.md)(本基盤の実装仕様)
- [Cloudflare API: Workers Script Upload](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/) ― multipart 形式の Worker アップロード
- [Cloudflare API: D1 Query Database](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/) ― REST 経由の D1 クエリ実行
- [Cloudflare Docs: Workers Limits](https://developers.cloudflare.com/workers/platform/limits/) ― サブリクエスト上限・スクリプト数上限
- [Cloudflare Docs: Pricing](https://developers.cloudflare.com/workers/platform/pricing/) ― Workers Paidの最低料金と各リソースの課金
- [Cloudflare Docs: CF-Connecting-IP](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip) ― クライアントIPヘッダの仕様
- [GitHub Docs: Create a workflow dispatch event](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event) ― ポータルが呼ぶ API
- [GitHub Docs: Triggering a workflow from a workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow) ― `GITHUB_TOKEN`によるイベントの扱い
- [GitHub Docs: Control workflow concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) ― concurrencyグループと待機キュー
