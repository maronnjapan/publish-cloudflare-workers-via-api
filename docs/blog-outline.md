# 技術ブログ記事 企画・詳細目次

対象記事: [`blog-article.md`](./blog-article.md)

## 企画

| 項目 | 内容 |
|---|---|
| 記事タイプ | 実装解説型(仕様解説 + 実装チュートリアル。ローカルで検証できる実装一式を素材に構成と処理を説明する) |
| 想定読者 | Vercel のプレビューデプロイのような「検証用アプリをボタンで発行して、自動で消える」体験を知っていて、**自前で作る場合に何が必要かの具体例を知らない人**。Cloudflare Workers と GitHub Actions の基礎知識(Worker を 1 つデプロイしたことがある、CI を書いたことがある程度)は前提とする |
| 読後の状態 | 生成・デプロイ・破棄の3ライフサイクル、初期セットアップ、状態管理、失敗時の挙動、セキュリティ上の境界を理解し、自分の環境向けに構築・変更できる |
| 一次情報 | 本リポジトリのローカルデモとテストで確認できる実装。特に (1) wrangler を使わず Worker Upload API を直接呼ぶデプロイコード、(2) 認証なしポータルのD1レート制限、(3) Reaperの冪等削除・孤児検出・処理予算 |

## タイトル案(3 案)

1. **検索最適型**: 「Cloudflare Workers REST APIで作る、24時間で自動削除する検証アプリ発行基盤(wrangler不使用)」
   - 狙い: `Cloudflare Workers REST API` `wrangler 使わない` `Worker Upload API` などの検索語を含め、APIによるデプロイを調べている読者へ届ける
2. **差分明示型(採用)**: 「Vercelのような『ボタンで検証アプリ発行』を自前で作る ― Cloudflare Workers + GitHub Actions実装例」
   - 狙い: Vercelのプレビュー環境に近い利用体験と、実装例であることを明示する
3. **問い型**: 「プレビュー環境の『自動で消える』は誰がどう消しているのか ― 使い捨て Workers 基盤の作り方」
   - 狙い: 破棄側の設計(本記事で最も密度が高い部分)へ興味を誘導する

## 詳細目次(各節の記載内容)

### 1. はじめに
- 想定読者・読後の状態・この記事で扱わないこと(§11 参照)を冒頭で宣言
- 前提バージョン表: Node.js 22 / TypeScript 5 / esbuild 0.25 / Workers Paid / compatibility_date 2026-07-01
- 成果物リポジトリの提示と、記事とコードの対応関係
- 目的別の読み方: ローカル確認 / 実環境構築 / 既存コードのデプロイ / Web発行 / 自動削除 / セキュリティ
- 「既存の信頼できるコード」と「ブラウザから受け取る未検証のコード」を区別

### 2. 何を作るか: 「発行ボタン」を 3 つのライフサイクルに分解する
- Vercel 的な体験(ボタン → URL 発行 → 放置で消滅)を「生成」「デプロイ」「破棄」に分解
- 全体シーケンス図(CLI 経由/ポータル経由の 2 経路)
- コンポーネント対応表(CLI・2 つの CI ワークフロー・ポータル・Reaper・共有リソース・レジストリ)
- ローカルデモの最短手順と検証対象・対象外
- 実環境のセットアップ手順(トークン、Secrets、`setup.mjs`、`infra.json`、システムWorker)
- 共有D1/KV/R2と3つの台帳(`registry_apps` / `registry_requests` / `registry_rate_limits`)
- 執筆時点では固定先のnpmパッケージが未公開であり、ポータル利用前に公開が必要

### 3. 主要な5つの設計判断
1. **wranglerを使わずREST APIを直接呼ぶ** — アップロード内容、バインディング、API呼び出しをデプロイスクリプトに明示する
2. **デプロイ処理をGitHub Actionsへ集約** — Gitが発行履歴を持ち、同じconcurrencyグループで同時デプロイを防ぐ。現在は複数pending保持の設定がない点も明示
3. **ストレージは共有1セット + 名前空間規約** — 規約は権限境界ではないため、運営者が確認したコードだけを動かす
4. **削除経路を多層化** — 台帳駆動の削除 + 孤児検出 + KV expirationTtl。障害時は削除が遅れる前提を明示
5. **認証なしで発行回数を制限** — IP上限 + 全体上限 + Origin検証。利用者の識別や権限管理は行わない

### 4. 生成: CLI `gen-cf-app`
- `app_id` 採番の設計(UNIX 秒の 36 進 + ランダム 4 文字。**ハイフンを入れない理由** = Worker 名・SQL テーブル名・KV/R2 プレフィックスに同じ文字列を使い回す)
- テンプレート展開とプレースホルダ置換(`__APP_ID__` 等)の実コード
- 安全側に倒す前提チェック(リポジトリルート判定・dirty ツリー拒否・終了コード表)
- `git push` のrebaseリトライと、再試行後も失敗し得る条件
- CLIのオプション一覧(`--json` はポータル用CIが生成結果を受け取るために使う)
- CLIをnpm公開しバージョン固定で実行する理由(CIの `npm exec --package`、workspacesからcliを外す理由)
- ローカル公開フロー(`npm run publish:cli` がバージョン一致・検査・テスト・dry-run・npmログインを確認して公開)
- npm未公開時にローカルパッケージを確認するコマンド

### 5. デプロイ: Cloudflare REST APIを直接呼ぶ
- `apps/<app_id>/` の入力契約と、既存の信頼できるWorkerコードを1回だけ載せる手順
- 繰り返し使うコードを承認済みテンプレートとして配布する手順
- ポータルはdefaultテンプレートだけを許可し、未検証のソースコードは受け取らない境界
- esbuild バンドル設定(`--format=esm --platform=browser --conditions=workerd`)
- **Worker Upload API** のmultipart構造(metadata JSON + worker.js)の実コード
- バインディング設計(D1/KV/R2 + `APP_ID` を plain_text で注入)
- workers.dev サブドメイン有効化 API
- レジストリ INSERT(`ON CONFLICT` で再デプロイ時に TTL 延長される仕様の明示)
- 同時 400 アプリ上限チェック(アカウント 500 スクリプト上限からの逆算)
- `deploy-app.yml`: `git diff HEAD^ HEAD` が最後の1コミットだけを見る制約
- concurrencyは同時実行を防ぐが、全pending runを保持するには `queue: max` が必要

### 6. データ分離: 共有D1/KV/R2と名前空間規約
- 規約表(D1: `app_<id>_` / KV: `<id>:` + expirationTtl 25h / R2: `<id>/`)
- 規約をヘルパー関数としてテンプレートに同梱する(利用者にプレフィックスを書かせない)
- default テンプレートの `/demo/d1|kv|r2` エンドポイント = 規約の実行可能なドキュメント(ほかに `/` と `/health`)
- ヘルパーはアクセス制御や引数検証をしない。D1テーブル名の末尾は固定値または検証済みの値に限定

### 7. 自動削除: Reaperの実装
- cron 15分、通常は24時間〜24時間15分後に削除開始。失敗や滞留時はさらに遅れる
- 1回につき期限の古いものから最大20アプリを処理
- 削除順序の意味(Worker を最初に消して新規書き込みを止める → データ削除 → 台帳更新)
- **全手順を冪等にする**(DELETE の 404 を成功扱い、`DROP TABLE IF EXISTS`、失敗したら次回 cron で頭から)
- Workers Paidの既定サブリクエスト上限は10,000。`RunBudget` の900は実装独自の保守的な予算
- `genapp-` プレフィックスの検証(このプレフィックスを生成アプリ専用に予約)
- 孤児検出: 台帳登録前にCIが停止して残ったWorkerを回収。削除前に再試行用の台帳行をINSERTする
- 台帳を消さず `status='deleted'` で 90 日残す(監査ログ兼リカバリ)

### 8. ポータル: 認証なしのWeb UIと発行API
- 4つのエンドポイントと入出力
- 発行シーケンス(202 + request_id → 3 秒ポーリング → deployed/failed)
- ポータルは**デプロイしない**: `workflow_dispatch` を呼ぶだけ。`GITHUB_TOKEN` のpushが他ワークフローを起動しないGitHub仕様により二重デプロイを避ける
- dispatch失敗は即時 `failed`(`dispatch_failed`)+ 502。CIの状態書き込みは `update-request.mjs`(D1 REST API、CI失敗時は `ci_failed`)
- レート制限の実装: D1 の `INSERT ... ON CONFLICT ... RETURNING` 1 文による原子的カウンタ、IP → グローバルの判定順序(枠の浪費防止)、グローバル超過時の払い戻し
- IPと全体の2カウンタ全体はトランザクションではなく、quota表示はIP残数だけ
- IPv6 を /64 に正規化する理由(1 回線 = /64 前提でのアドレス変更回避対策)と実装
- IPv4射影アドレスは現在 `::/64` に集約されるため、該当形式が届く構成では修正が必要。`CF-Connecting-IP` 欠落時は `unknown` キーに集約
- レート制限の上限値はplain_textバインディング(変更 = `deploy-portal.mjs` 編集 + 再デプロイ、不正値は既定値10/50へフォールバック)
- Origin検証・CSP・直接API呼び出しは許容するという対象範囲
- リクエスト状態(pending → generating → deployed/failed)
- UIは10分でローカルtimeout、Reaperは15分後にD1をfailedへ更新する別経路

### 9. 発行経路をローカルで確認する: 最小Cloudflare API互換サーバー
- `npm run local:demo` の仕組み(一時 Git リポジトリ + 本物の `deploy-app.mjs` の向き先だけ差し替え)
- 本番用デプロイコードのAPI URLだけを互換サーバーへ差し替える構成
- 互換サーバーが模倣する範囲と対象外(アップロードコードをworkerdで実行しない、Actions・ポータル・Reaperは対象外)

### 10. 実装上・運用上の注意点
- `workflow_dispatch` の inputs はシェルインジェクション経路になる(env 経由で渡す)
- concurrencyのpending置換、`queue: max`、`git diff HEAD^ HEAD` の制約
- CLI公開がポータル経路の前提
- D1 `RETURNING` / `ON CONFLICT` の活用と注意
- レート制限値の変更 = バインディング変更 + 再デプロイ(設定 DB を持たない)
- KV `expirationTtl` を削除漏れの保険にする

### 11. 対応範囲外にしたもの
- カスタムドメイン、任意フレームワークのビルドパイプライン、認証・課金、Durable Objects / Queues
- それぞれ「なぜ切ったか」を 1 行で(共有・破棄モデルが壊れる、複雑化に見合わない)

### 12. まとめ
- 3 ライフサイクル + 5 つの意思決定の再掲(1 段落)
- 再構築する読者への最短経路(README のセットアップ手順へ誘導)

### 参考資料
- Cloudflare API ドキュメント(Worker Upload / D1 / KV / R2)、GitHub Actions ドキュメント(workflow_dispatch / GITHUB_TOKEN)、リポジトリ内 SPEC.md

## 公開前チェック(tech-article-writing スキル準拠)

- [x] 検証環境・バージョンの明記(§1 に前提バージョン表)
- [x] 実装コードの抜粋はリポジトリと一致。`queue: max` は現状との差分が分かる形で推奨設定として掲載
- [x] 引用仕様のリンク(Cloudflare / GitHub 公式ドキュメント、SPEC.md の該当節番号)
- [x] 公式ドキュメントの現行値を確認(2026-07-15: Workers limits / pricing、GitHub token trigger / concurrency)
- [ ] 記事中の【公開時にリポジトリ URL を挿入】と `SPEC.md` 等の相対参照を、公開リポジトリの絶対 URL に置換
- [ ] CLIを公開し、記事中の「npm未公開」の注記を外して実行確認
- [ ] 参考資料の外部URLを公開直前に再確認
- [ ] 過去記事との相互リンク(公開媒体確定後に追加)
