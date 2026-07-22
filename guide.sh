#!/usr/bin/env bash
#
# gen-cf-app platform Cloudflare / GitHub Actions 半自動セットアップガイド
# ------------------------------------------------------------------
#   ./guide.sh          未完了のステップを順番に案内
#   ./guide.sh status   進捗と保存済み設定を表示（秘密値は保存・表示しない）
#   ./guide.sh reset    進捗をリセット
#   ./guide.sh help     ヘルプ
#
# ブラウザでしか行えない準備は、開く画面・選ぶ項目・入力値を丁寧に案内する。
# ローカルや GitHub CLI で実行できる処理は、内容を表示して確認を取ってから実行する。
# 完了済みステップは .setup-guide-state に記録し、中断後も続きから再開できる。

set -uo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

STATE_FILE=".setup-guide-state"
CONFIG_FILE=".setup-guide-config"
MIN_NODE_MAJOR=22
SYSTEM_WORKFLOW="deploy-system.yml"

if [ -t 1 ]; then
  C_RESET="\033[0m"; C_BOLD="\033[1m"; C_DIM="\033[2m"
  C_RED="\033[31m"; C_GREEN="\033[32m"; C_YELLOW="\033[33m"
  C_BLUE="\033[34m"; C_CYAN="\033[36m"
else
  C_RESET=""; C_BOLD=""; C_DIM=""; C_RED=""; C_GREEN=""
  C_YELLOW=""; C_BLUE=""; C_CYAN=""
fi

step() { printf "\n${C_BOLD}${C_BLUE}=== %s ===${C_RESET}\n" "$*"; }
info() { printf "${C_CYAN}ℹ %s${C_RESET}\n" "$*"; }
ok()   { printf "${C_GREEN}✔ %s${C_RESET}\n" "$*"; }
warn() { printf "${C_YELLOW}⚠ %s${C_RESET}\n" "$*"; }
err()  { printf "${C_RED}✗ %s${C_RESET}\n" "$*" >&2; }
hint() { printf "${C_DIM}  %s${C_RESET}\n" "$*"; }

confirm() {
  local prompt="${1:-続行しますか？}" answer
  printf "${C_BOLD}%s (y/N): ${C_RESET}" "$prompt"
  read -r answer || return 1
  [ "$answer" != "${answer#[Yy]}" ]
}

prompt_value() {
  local prompt="$1" default="${2:-}" answer
  if [ -n "$default" ]; then
    printf "${C_BOLD}%s [%s]: ${C_RESET}" "$prompt" "$default" >&2
  else
    printf "${C_BOLD}%s: ${C_RESET}" "$prompt" >&2
  fi
  read -r answer || return 1
  printf '%s' "${answer:-$default}"
}

prompt_secret() {
  local name="$1" label="$2" current="${!1:-}" value
  if [ -n "$current" ]; then
    ok "$name は現在の環境に設定済みです。"
    return 0
  fi
  printf "${C_BOLD}%s（入力は表示されません）: ${C_RESET}" "$label"
  IFS= read -rs value || return 1
  printf '\n'
  if [ -z "$value" ]; then
    err "$name が空です。"
    return 1
  fi
  printf -v "$name" '%s' "$value"
  export "$name"
}

run_inline() {
  local description="$1"
  shift
  info "実行コマンド: $*"
  if ! confirm "「$description」をこの場で実行しますか？"; then
    warn "スキップしました。別ターミナルで実行後、ガイドを再開してください。"
    return 1
  fi
  "$@"
  local rc=$?
  if [ "$rc" -eq 0 ]; then
    ok "$description が完了しました。"
  else
    err "$description に失敗しました（exit=$rc）。"
  fi
  return "$rc"
}

mark_done() { grep -qxF "$1" "$STATE_FILE" 2>/dev/null || printf '%s\n' "$1" >> "$STATE_FILE"; }
is_done() { grep -qxF "$1" "$STATE_FILE" 2>/dev/null; }
status_of() {
  if is_done "$1"; then
    printf "${C_GREEN}[完了]${C_RESET}"
  else
    printf "${C_DIM}[未完]${C_RESET}"
  fi
}

save_config() {
  local key="$1" value="$2" temporary="${CONFIG_FILE}.tmp"
  case "$value" in *$'\n'*|*$'\r'*) err "設定値に改行は使用できません。"; return 1;; esac
  touch "$CONFIG_FILE" && chmod 600 "$CONFIG_FILE"
  grep -v "^${key}=" "$CONFIG_FILE" > "$temporary" 2>/dev/null || true
  printf '%s=%s\n' "$key" "$value" >> "$temporary"
  mv "$temporary" "$CONFIG_FILE" && chmod 600 "$CONFIG_FILE"
}

load_config() {
  [ -f "$CONFIG_FILE" ] || return 0
  grep "^${1}=" "$CONFIG_FILE" 2>/dev/null | tail -n1 | cut -d= -f2-
}

ensure_repo_root() {
  [ -f package.json ] && [ -f scripts/setup.mjs ] && [ -f .github/workflows/deploy-system.yml ]
}

detect_github_repository() {
  local repository="" remote=""
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    repository="$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || true)"
  fi
  if [ -z "$repository" ] && command -v git >/dev/null 2>&1; then
    remote="$(git config --get remote.origin.url 2>/dev/null || true)"
    if [ -n "$remote" ]; then
      repository="$(node -e '
        const value = process.argv[1];
        const match = value.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/);
        if (match) process.stdout.write(`${match[1]}/${match[2]}`);
      ' "$remote" 2>/dev/null || true)"
    fi
  fi
  printf '%s' "$repository"
}

ensure_saved_config() {
  local account repository
  account="$(load_config CLOUDFLARE_ACCOUNT_ID)"
  repository="$(load_config GITHUB_REPOSITORY)"
  [ -n "$account" ] || { err "CLOUDFLARE_ACCOUNT_ID が未設定です。Step 1 を完了してください。"; return 1; }
  [ -n "$repository" ] || { err "GITHUB_REPOSITORY が未設定です。Step 1 を完了してください。"; return 1; }
  export CLOUDFLARE_ACCOUNT_ID="$account" GITHUB_REPOSITORY="$repository"
}

ensure_cloudflare_token() {
  prompt_secret CLOUDFLARE_API_TOKEN "Cloudflare API Token" || return 1
}

ensure_dispatch_token() {
  prompt_secret GH_DISPATCH_TOKEN "GitHub workflow_dispatch 用 Fine-grained PAT" || return 1
}

verify_cloudflare_token() {
  node -e '
    const token = process.env.CLOUDFLARE_API_TOKEN;
    const account = encodeURIComponent(process.env.CLOUDFLARE_ACCOUNT_ID);
    async function request(url, label) {
      const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload?.success !== true) {
        const detail = payload?.errors?.map((item) => item.message ?? item.code).join("; ") ?? `HTTP ${response.status}`;
        throw new Error(`${label} を確認できません: ${detail}`);
      }
      return payload;
    }
    const verified = await request("https://api.cloudflare.com/client/v4/user/tokens/verify", "Token の状態");
    if (verified?.result?.status !== "active") throw new Error("Cloudflare API Token が active ではありません");
    const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
    for (const [path, label] of [
      ["/workers/subdomain", "Workers Scripts 権限 / workers.dev サブドメイン"],
      ["/d1/database?per_page=1", "D1 権限"],
      ["/storage/kv/namespaces?per_page=1", "Workers KV Storage 権限"],
      ["/r2/buckets?per_page=1", "Workers R2 Storage 権限"],
    ]) await request(`${base}${path}`, label);
    console.log("Token の有効性と、対象アカウントの Workers / D1 / KV / R2 読み取り権限を確認しました。");
  '
}

set_repo_secret() {
  local name="$1" value="$2" repository="$3"
  printf '%s' "$value" | gh secret set "$name" --repo "$repository"
}

repo_secret_exists() {
  local name="$1" repository="$2"
  gh secret list --repo "$repository" --json name --jq '.[].name' 2>/dev/null | grep -qxF "$name"
}

step0_prerequisites() {
  step "Step 0: ローカル環境とリポジトリの確認"
  cat <<'EOF'
このステップでは、セットアップを安全に進められるローカル環境か確認します。
Cloudflare のリソースや GitHub の設定はまだ変更しません。

必要なもの:
  - Git                     infra.json のコミットとアプリ発行に使用
  - Node.js 22 以上 / npm   検証・ビルド・Cloudflare REST API 呼び出しに使用
  - GitHub CLI (gh)         Secrets 登録・Workflow 実行・ログ確認に使用

インストール先:
  Node.js   : https://nodejs.org/
  GitHub CLI: https://cli.github.com/

先に GitHub CLI を対象リポジトリへアクセスできるアカウントで認証してください。
  gh auth login
  gh auth status

この基盤は main ブランチを前提に、生成アプリを commit / push します。GitHub 上に
対象リポジトリを作り、このコード一式と .github/workflows/ を main へ push した状態で
ガイドを実行してください。
EOF
  local failed=0 node_major branch
  ensure_repo_root || { err "guide.sh があるリポジトリのルートで実行してください。"; return 1; }
  for command_name in git node npm gh; do
    if command -v "$command_name" >/dev/null 2>&1; then
      ok "$command_name を確認"
    else
      err "$command_name が見つかりません。"
      failed=1
    fi
  done
  if command -v node >/dev/null 2>&1; then
    node_major="$(node -p 'process.versions.node.split(".")[0]')"
    [ "$node_major" -ge "$MIN_NODE_MAJOR" ] || { err "Node.js 22 以上が必要です（現在: $(node --version)）。"; failed=1; }
  fi
  if command -v git >/dev/null 2>&1; then
    if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      branch="$(git branch --show-current)"
      if [ "$branch" = "main" ]; then ok "現在のブランチは main"; else err "main ブランチへ切り替えてください（現在: ${branch:-detached HEAD}）。"; failed=1; fi
      git remote get-url origin >/dev/null 2>&1 || { err "Git remote origin がありません。"; failed=1; }
    else
      err "このディレクトリは Git リポジトリではありません。"
      failed=1
    fi
  fi
  if command -v gh >/dev/null 2>&1; then
    if gh auth status >/dev/null 2>&1; then ok "GitHub CLI は認証済み"; else err "GitHub CLI が未認証です。gh auth login を実行してください。"; failed=1; fi
  fi
  [ "$failed" -eq 0 ] || return 1
  mark_done step0
  ok "ローカル前提チェックが完了しました。"
}

step1_accounts() {
  step "Step 1: Cloudflare アカウントと GitHub リポジトリの選択"
  cat <<'EOF'
このステップでは、リソースを作る Cloudflare アカウントと、Actions を動かす
GitHub リポジトリを確定します。入力する値は秘密情報ではありません。

1) Cloudflare の Workers Paid プランを有効にする
   https://dash.cloudflare.com/
   今回使用するアカウントを選び、Workers & Pages のプランを確認します。この基盤は
   Workers Paid プランを前提にしており、同じアカウント内に D1 / KV / R2 / Workers を
   作成します。別アカウントの Account ID を混ぜないでください。

2) Account ID をコピーする
   Account home または Workers & Pages の Account details に表示される 32 文字の
   Account ID をコピーします。アカウント名や Zone ID ではありません。
   参考: https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/

3) workers.dev サブドメインを確認する
   Workers & Pages の Overview で「Your subdomain」を確認します。未設定なら、画面の
   案内に従って一度設定してください。生成される URL は
   https://genapp-<app_id>.<このサブドメイン>.workers.dev になります。
   参考: https://developers.cloudflare.com/workers/configuration/routing/workers-dev/

4) GitHub リポジトリを確認する
   main が既定ブランチで、このコードと 4 個の Workflow が push 済みであることを
   確認します。Actions の実行と Repository secrets の変更権限が必要です。
   入力形式は owner/repository です（例: octocat/gen-cf-app-platform）。

入力値は .setup-guide-config に mode 600 で保存します。このファイルは .gitignore の
対象です。API Token や PAT はここには保存しません。
EOF
  local account repository default_repository
  default_repository="$(load_config GITHUB_REPOSITORY)"
  [ -n "$default_repository" ] || default_repository="$(detect_github_repository)"
  account="$(prompt_value "Cloudflare Account ID" "$(load_config CLOUDFLARE_ACCOUNT_ID)")" || return 1
  repository="$(prompt_value "GitHub repository (owner/repository)" "$default_repository")" || return 1
  if [[ ! "$account" =~ ^[0-9a-fA-F]{32}$ ]]; then
    err "Account ID は Cloudflare に表示された 32 文字の値を入力してください。"
    return 1
  fi
  if [[ ! "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    err "GitHub repository は owner/repository 形式で入力してください。"
    return 1
  fi
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    gh repo view "$repository" --json nameWithOwner -q .nameWithOwner >/dev/null 2>&1 || {
      err "GitHub CLI から $repository を確認できません。名前とアクセス権を確認してください。"
      return 1
    }
  fi
  save_config CLOUDFLARE_ACCOUNT_ID "${account,,}" || return 1
  save_config GITHUB_REPOSITORY "$repository" || return 1
  export CLOUDFLARE_ACCOUNT_ID="${account,,}" GITHUB_REPOSITORY="$repository"
  if ! confirm "Paid プラン、workers.dev サブドメイン、main 上の Workflow を確認できましたか？"; then
    return 1
  fi
  mark_done step1
  ok "セットアップ対象を保存しました。"
}

step2_tokens_and_secrets() {
  step "Step 2: API Token / PAT の作成と GitHub Secrets 登録"
  cat <<'EOF'
このステップでは、用途が異なる 2 種類の秘密値を準備します。

  A. Cloudflare API Token
     共有リソースの作成、Worker のデプロイ、24 時間後の削除に使用
  B. GitHub Fine-grained personal access token (PAT)
     公開ポータルから generate-app Workflow を開始するためだけに使用

Cloudflare の Global API Key、GitHub のパスワード、権限の広い classic PAT は不要です。
秘密値は作成直後しか表示されないことがあるため、パスワードマネージャーなど
リポジトリ外の安全な場所にも保管してください。

1) Cloudflare API Token を作成する
   https://dash.cloudflare.com/profile/api-tokens
   「Create Token」→「Create Custom Token」を選び、次の Account permissions を
   Edit（画面によっては Write）で追加します。

     - Workers Scripts
     - Workers KV Storage
     - D1
     - Workers R2 Storage

   Account Resources は「Include」→「Specific account」で Step 1 のアカウントだけに
   限定します。Zone permissions は不要です。この Token は Reaper Worker 内にも
   Secret として登録され、期限切れ Worker の削除に使われます。TTL を設定する場合は、
   期限前に Token を更新して deploy-system を再実行する運用が必要です。
   参考: https://developers.cloudflare.com/fundamentals/api/get-started/create-token/

2) ポータル専用 GitHub PAT を作成する
   https://github.com/settings/personal-access-tokens/new
   Fine-grained token を選び、次のように最小権限で作成します。

     - Resource owner       : Step 1 のリポジトリ所有者
     - Repository access   : Only select repositories → 対象リポジトリだけ
     - Repository permissions → Actions: Read and write

   組織所有のリポジトリでは、組織管理者の承認が必要な場合があります。この PAT は
   Workflow 内で GitHub へアクセスするための GITHUB_TOKEN とは別物です。

3) Repository secrets へ登録する
   GitHub CLI を使い、対象リポジトリに次の 2 値を登録します。

     CLOUDFLARE_API_TOKEN  → 1) の Token
     GH_DISPATCH_TOKEN     → 2) の PAT

入力は端末に表示せず、.setup-guide-config にも保存しません。GitHub では暗号化された
Repository secret として保存され、後から値そのものを読み出すことはできません。
EOF
  ensure_saved_config || return 1
  command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 || {
    err "認証済みの GitHub CLI が必要です。gh auth login 後に再実行してください。"
    return 1
  }
  gh repo view "$GITHUB_REPOSITORY" --json nameWithOwner -q .nameWithOwner >/dev/null 2>&1 || {
    err "$GITHUB_REPOSITORY へアクセスできません。"
    return 1
  }
  ensure_cloudflare_token || return 1
  info "Cloudflare API Token の有効性を確認します（Token の値は表示しません）。"
  verify_cloudflare_token || return 1
  ensure_dispatch_token || return 1
  if ! confirm "$GITHUB_REPOSITORY の Repository secrets 2 件を作成・更新しますか？"; then
    return 1
  fi
  set_repo_secret CLOUDFLARE_API_TOKEN "$CLOUDFLARE_API_TOKEN" "$GITHUB_REPOSITORY" || return 1
  set_repo_secret GH_DISPATCH_TOKEN "$GH_DISPATCH_TOKEN" "$GITHUB_REPOSITORY" || return 1
  ok "CLOUDFLARE_API_TOKEN / GH_DISPATCH_TOKEN を登録しました。"

  cat <<'EOF'

CLI パッケージを npm へ公開する場合だけ、NPM_TOKEN も Repository secret に必要です。
通常の基盤セットアップや、すでに公開済みの CLI を使うだけなら不要です。
EOF
  if confirm "このリポジトリから gen-cf-app CLI を npm へ公開しますか？"; then
    prompt_secret NPM_TOKEN "npm automation / granular access token" || return 1
    set_repo_secret NPM_TOKEN "$NPM_TOKEN" "$GITHUB_REPOSITORY" || return 1
    ok "NPM_TOKEN も登録しました。"
  else
    info "NPM_TOKEN は省略しました。必要になった時点で登録できます。"
  fi
  mark_done step2
}

step3_local_validation() {
  step "Step 3: 依存関係・型・テスト・ローカル発行フローの検証"
  cat <<'EOF'
Cloudflare にリソースを作る前に、手元のコードが正常か確認します。このステップは
Cloudflare や GitHub の設定を変更せず、ローカルの node_modules だけを更新します。

実行する内容:
  1. npm ci
     package-lock.json どおりに依存関係を入れ直します。
  2. npm run check
     TypeScript の型と、CLI / デプロイスクリプト / guide.sh の構文を確認します。
  3. npm test
     CLI、ポータル、Reaper、npm パッケージ、ローカル Cloudflare 互換環境を検証します。

npm test 内のローカルデモは一時ディレクトリとローカル HTTP サーバーを使います。
実 Cloudflare アカウントへの API 呼び出しや課金対象リソースの作成は行いません。
EOF
  run_inline "依存関係のインストール" npm ci || return 1
  run_inline "型とスクリプト構文の検査" npm run check || return 1
  run_inline "全自動テスト" npm test || return 1
  mark_done step3
  ok "ローカル検証がすべて成功しました。"
}

validate_infra() {
  node -e '
    const fs = require("node:fs");
    const infra = JSON.parse(fs.readFileSync("infra.json", "utf8"));
    const required = ["account_id", "workers_dev_subdomain", "d1_database_id", "kv_namespace_id", "r2_bucket_name", "compatibility_date", "github_owner", "github_repo"];
    for (const key of required) {
      if (typeof infra[key] !== "string" || !infra[key]) throw new Error(`infra.json の ${key} が不正です`);
    }
    if (infra.account_id !== process.env.CLOUDFLARE_ACCOUNT_ID) throw new Error("infra.json の Account ID が入力値と一致しません");
    if (`${infra.github_owner}/${infra.github_repo}` !== process.env.GITHUB_REPOSITORY) throw new Error("infra.json の GitHub repository が入力値と一致しません");
    console.log(`workers.dev subdomain: ${infra.workers_dev_subdomain}`);
  '
}

step4_shared_resources() {
  step "Step 4: Cloudflare 共有リソースの初期構築"
  cat <<'EOF'
このステップから Cloudflare アカウントを実際に変更します。scripts/setup.mjs が
Cloudflare REST API を直接呼び、次の共有リソースを作成または再利用します。

  - D1 database : genapp-shared-d1
    registry_apps / registry_requests / registry_rate_limits のテーブルも作成
  - KV namespace: genapp-shared-kv
  - R2 bucket   : genapp-shared-r2

さらに workers.dev サブドメインを API で取得し、リソース ID と GitHub リポジトリを
infra.json に書き出します。この処理は冪等です。同じアカウントで再実行した場合は、
同名リソースを検索して再利用し、D1 スキーマだけを安全に再適用します。

infra.json には Account ID やリソース ID などデプロイに必要な非秘密情報だけが入り、
次の Step で Git にコミットします。API Token は書き込まれません。

注意:
  - 実行前に Step 1 の Account ID が意図した課金アカウントか再確認してください。
  - 同名の既存リソースがある場合、この基盤の共有先として再利用されます。
  - setup.mjs は既存リソースを削除しません。
EOF
  ensure_saved_config || return 1
  ensure_cloudflare_token || return 1
  warn "Cloudflare Account $CLOUDFLARE_ACCOUNT_ID に D1 / KV / R2 を作成または更新します。"
  run_inline "Cloudflare 共有リソースのセットアップ" node scripts/setup.mjs || return 1
  validate_infra || { err "生成された infra.json の検証に失敗しました。"; return 1; }
  ok "infra.json を生成し、対象アカウントとリポジトリの一致を確認しました。"
  mark_done step4
}

find_system_run() {
  local repository="$1" commit="$2"
  gh run list --repo "$repository" --workflow "$SYSTEM_WORKFLOW" --branch main \
    --commit "$commit" --limit 1 --json databaseId --jq '.[0].databaseId' 2>/dev/null || true
}

wait_for_system_run_to_appear() {
  local repository="$1" commit="$2" run_id="" attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    run_id="$(find_system_run "$repository" "$commit")"
    [ -n "$run_id" ] && { printf '%s' "$run_id"; return 0; }
    sleep 3
  done
  return 1
}

step5_deploy_system() {
  step "Step 5: infra.json の反映とシステム Worker のデプロイ"
  cat <<'EOF'
infra.json を main へ push し、GitHub Actions の deploy-system Workflow で次を
Cloudflare へデプロイします。

  gensys-reaper
    - 15 分ごとの cron で期限切れアプリと名前空間データを削除
    - CLOUDFLARE_API_TOKEN を Worker Secret「CF_API_TOKEN」として保持

  gensys-portal
    - アプリ発行 UI と API を workers.dev で公開
    - GH_DISPATCH_TOKEN を Worker Secret として保持し、generate-app Workflow を起動
    - 1 IP 1 日 10 回、全体 1 日 50 回の発行上限を D1 で管理

ガイドが commit するのは infra.json だけです。他の変更がすでにステージされている
場合は、誤って同じ commit に含めないため停止します。guide.sh など今回追加したコードは、
この Step より前に別途 main へ push 済みである必要があります。

push 後は対象 commit の Workflow run を探し、完了までログを監視します。Workflow が
自動起動しない場合は、確認後に workflow_dispatch で手動起動します。
EOF
  ensure_saved_config || return 1
  [ -f infra.json ] || { err "infra.json がありません。Step 4 を完了してください。"; return 1; }
  command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 || { err "認証済み gh が必要です。"; return 1; }
  for secret_name in CLOUDFLARE_API_TOKEN GH_DISPATCH_TOKEN; do
    repo_secret_exists "$secret_name" "$GITHUB_REPOSITORY" || {
      err "Repository secret $secret_name を確認できません。Step 2 を再実行してください。"
      return 1
    }
  done
  [ "$(git branch --show-current)" = "main" ] || { err "main ブランチで実行してください。"; return 1; }
  local staged_other infra_status commit run_id
  staged_other="$(git diff --cached --name-only | grep -vxF 'infra.json' || true)"
  if [ -n "$staged_other" ]; then
    err "infra.json 以外のステージ済み変更があります。先に別 commit として整理してください。"
    printf '%s\n' "$staged_other" >&2
    return 1
  fi
  infra_status="$(git status --porcelain -- infra.json)"
  if [ -n "$infra_status" ]; then
    run_inline "infra.json のステージ" git add -- infra.json || return 1
    info "コミットされる差分:"
    git diff --cached --stat -- infra.json
    run_inline "infra.json のコミット" git commit -m "chore: add Cloudflare infrastructure config" -- infra.json || return 1
  else
    ok "infra.json はすでにコミット済みです。"
  fi
  run_inline "main ブランチを GitHub へ push" git push origin main || return 1
  commit="$(git rev-parse HEAD)"
  info "Actions: https://github.com/$GITHUB_REPOSITORY/actions/workflows/$SYSTEM_WORKFLOW"
  run_id="$(wait_for_system_run_to_appear "$GITHUB_REPOSITORY" "$commit" || true)"
  if [ -z "$run_id" ]; then
    warn "この commit で自動起動した deploy-system run が見つかりませんでした。"
    run_inline "deploy-system Workflow の手動実行" gh workflow run "$SYSTEM_WORKFLOW" --repo "$GITHUB_REPOSITORY" --ref main || return 1
    run_id="$(wait_for_system_run_to_appear "$GITHUB_REPOSITORY" "$commit" || true)"
  fi
  [ -n "$run_id" ] || { err "Workflow run を取得できませんでした。Actions 画面を確認してください。"; return 1; }
  info "Workflow run: https://github.com/$GITHUB_REPOSITORY/actions/runs/$run_id"
  gh run watch "$run_id" --repo "$GITHUB_REPOSITORY" --exit-status || return 1
  ok "Reaper とポータルのデプロイが成功しました。"
  mark_done step5
}

verify_cloudflare_setup() {
  node --input-type=module -e '
    import { accountUrl, apiRequest, d1Query, getD1Rows, readInfra } from "./scripts/lib.mjs";
    const infra = await readInfra();
    const token = process.env.CLOUDFLARE_API_TOKEN;
    for (const name of ["gensys-reaper", "gensys-portal"]) {
      await apiRequest(
        accountUrl(infra, `/workers/scripts/${encodeURIComponent(name)}/settings`),
        token,
      );
    }
    const { result: schedulesResult } = await apiRequest(
      accountUrl(infra, "/workers/scripts/gensys-reaper/schedules"),
      token,
    );
    const schedules = Array.isArray(schedulesResult) ? schedulesResult : schedulesResult?.schedules ?? [];
    if (!schedules.some((item) => item.cron === "*/15 * * * *")) {
      throw new Error("gensys-reaper の 15 分 cron が見つかりません");
    }
    const schema = await d1Query(
      infra,
      token,
      "SELECT name FROM sqlite_master WHERE type = ?1 AND name LIKE ?2 ORDER BY name",
      ["table", "registry_%"],
    );
    const tables = new Set(getD1Rows(schema).map((row) => row.name));
    for (const name of ["registry_apps", "registry_requests", "registry_rate_limits"]) {
      if (!tables.has(name)) throw new Error(`D1 table ${name} が見つかりません`);
    }
    console.log("Cloudflare Workers / cron / D1 schema を確認しました。");
  '
}

verify_portal() {
  local portal_url="$1"
  PORTAL_URL="$portal_url" node -e '
    const base = process.env.PORTAL_URL;
    const page = await fetch(`${base}/`);
    if (!page.ok || !(await page.text()).includes("使い捨てアプリを発行")) {
      throw new Error(`ポータルの表示確認に失敗しました（HTTP ${page.status}）`);
    }
    const quota = await fetch(`${base}/api/quota`);
    const payload = await quota.json().catch(() => null);
    if (!quota.ok || !Number.isInteger(payload?.remaining)) {
      throw new Error(`ポータルの D1 接続確認に失敗しました（HTTP ${quota.status}）`);
    }
    console.log(`ポータルは応答しています。本日のこの IP の残り発行回数: ${payload.remaining}/${payload.limit}`);
  '
}

step6_final_verification() {
  step "Step 6: Cloudflare 設定と実際のアプリ発行の最終確認"
  cat <<'EOF'
最後に、自動検証とブラウザでの End-to-End 確認を行います。

自動検証の内容:
  - gensys-reaper / gensys-portal が Cloudflare 上に存在する
  - Reaper に「*/15 * * * *」の cron が登録されている
  - D1 に 3 個の registry_* テーブルが存在する
  - ポータル HTML と /api/quota が正常に応答する

その後、ブラウザでポータルからテストアプリを 1 個発行します。この操作は当日の
IP 単位上限を 1 回消費し、Cloudflare 上に Worker とデモデータを作ります。テスト
アプリは通常の生成アプリと同じく約 24 時間後（Reaper の実行間隔を含め最大約
24 時間 15 分後）に自動削除されます。機微データは入力しないでください。
EOF
  ensure_saved_config || return 1
  ensure_cloudflare_token || return 1
  [ -f infra.json ] || { err "infra.json がありません。"; return 1; }
  run_inline "Cloudflare Workers / cron / D1 の検証" verify_cloudflare_setup || return 1
  local subdomain portal_url
  subdomain="$(node -p 'require("./infra.json").workers_dev_subdomain')" || return 1
  portal_url="https://gensys-portal.${subdomain}.workers.dev"
  run_inline "公開ポータルの疎通確認" verify_portal "$portal_url" || return 1
  info "ポータル: $portal_url"
  info "Actions : https://github.com/$GITHUB_REPOSITORY/actions"
  cat <<EOF

ブラウザで次を確認してください。
  1. $portal_url を開く
  2. 「アプリ発行」を 1 回クリックする
  3. generate-app Workflow が成功し、画面に genapp-... の URL が表示される
  4. 表示された URL を開き、/health が「ok」を返す
  5. /demo/d1、/demo/kv、/demo/r2 がそれぞれ値を返す

発行に失敗した場合は、Actions の generate-app run を開き、最初に失敗した Step を
確認してください。dispatch_failed の場合は GH_DISPATCH_TOKEN の対象リポジトリ・
Actions: Read and write・有効期限を見直し、Step 2 と Step 5 を再実行します。
EOF
  if ! confirm "ポータルからの発行と、生成アプリの D1 / KV / R2 動作を確認できましたか？"; then
    warn "ブラウザ確認後に ./guide.sh を再実行してください。"
    return 1
  fi
  mark_done step6
  ok "Cloudflare / GitHub Actions / 自動破棄基盤のセットアップが完了しました。"
}

STEPS=(step0 step1 step2 step3 step4 step5 step6)
STEP_LABELS=(
  "ローカル環境とリポジトリの確認"
  "Cloudflare / GitHub の対象選択"
  "API Token / PAT と Repository secrets"
  "依存関係・型・テストのローカル検証"
  "D1 / KV / R2 の初期構築"
  "infra.json の反映とシステム Worker デプロイ"
  "Cloudflare とアプリ発行の最終確認"
)
STEP_FUNCTIONS=(
  step0_prerequisites
  step1_accounts
  step2_tokens_and_secrets
  step3_local_validation
  step4_shared_resources
  step5_deploy_system
  step6_final_verification
)

print_overview() {
  printf "\n${C_BOLD}gen-cf-app platform セットアップガイド${C_RESET}\n"
  local index
  for index in "${!STEPS[@]}"; do
    printf "  %d. %-52s %s\n" "$index" "${STEP_LABELS[$index]}" "$(status_of "${STEPS[$index]}")"
  done
}

print_introduction() {
  cat <<'EOF'

このガイドは、ローカルの前提確認から Cloudflare の共有リソース構築、GitHub Actions、
Reaper / ポータル、実際の使い捨てアプリ発行までを 7 ステップで案内します。

操作方法:
  - 各確認で y を入力した場合だけ処理を続けます（Enter または n で停止）。
  - 停止・失敗後も、./guide.sh を再実行すれば未完了 Step から再開します。
  - Cloudflare / GitHub を変更するコマンドは実行前に内容を表示します。
  - 完了状況と非秘密設定だけを .setup-guide-* に保存します。
  - Cloudflare API Token / GitHub PAT / npm Token はファイルへ保存しません。再開時は
    非表示プロンプトへ再入力するか、同じ名前の環境変数として渡してください。

準備するアカウント:
  - Cloudflare（Workers Paid、D1 / KV / R2、workers.dev を同一アカウントで利用）
  - GitHub（対象リポジトリの Secrets / Actions / main への push 権限）
EOF
}

print_config() {
  if [ ! -f "$CONFIG_FILE" ]; then
    hint "保存済み設定はありません。"
    return
  fi
  info "保存済み設定（秘密値は含みません）:"
  sed 's/^/  /' "$CONFIG_FILE"
}

run_pending() {
  print_overview
  print_introduction
  local index step_name
  for index in "${!STEPS[@]}"; do
    step_name="${STEPS[$index]}"
    is_done "$step_name" && continue
    if ! confirm "「${STEP_LABELS[$index]}」を開始しますか？（n で終了）"; then
      info "進捗は保存済みです。./guide.sh で続きから再開できます。"
      return 0
    fi
    if ! "${STEP_FUNCTIONS[$index]}"; then
      warn "このステップは未完了です。問題を解消して ./guide.sh を再実行してください。"
      return 1
    fi
  done
  ok "すべてのステップが完了しました。"
}

print_help() {
  cat <<'EOF'
gen-cf-app platform Cloudflare / GitHub Actions 半自動セットアップガイド

使い方:
  ./guide.sh          未完了のステップを順番に案内
  ./guide.sh run      上と同じ
  ./guide.sh status   進捗と秘密でない設定値を表示
  ./guide.sh reset    完了ステップだけをリセット
  ./guide.sh help     このヘルプを表示

進捗ファイル:
  .setup-guide-state   完了した Step の名前
  .setup-guide-config  Account ID と GitHub repository（mode 600）

reset は完了状況だけを消し、入力済みの非秘密設定は再利用します。別アカウントで
完全にやり直す場合は、内容を確認した上で次の 2 ファイルも削除してください。
  rm -f .setup-guide-state .setup-guide-config

秘密値について:
  CLOUDFLARE_API_TOKEN / GH_DISPATCH_TOKEN / NPM_TOKEN はローカルファイルへ保存しません。
  ガイドの非表示プロンプトで入力するか、実行前に環境変数へ設定してください。
  必要な値は GitHub Repository secrets と Worker secrets に登録されます。

処理される Step:
  0. Git / Node.js / npm / gh / main ブランチの確認
  1. Cloudflare Account ID と GitHub repository の設定
  2. 最小権限 Token の案内、検証、GitHub Secrets 登録
  3. npm ci / npm run check / npm test
  4. 共有 D1 / KV / R2 と infra.json の作成
  5. infra.json の commit / push、Reaper / Portal の CI デプロイ
  6. Worker / cron / D1 / Portal と実際のアプリ発行の最終確認

詳細は ./guide.sh を引数なしで実行すると、各 Step の開始時に表示されます。
EOF
}

main() {
  case "${1:-}" in
    help|-h|--help)
      print_help
      ;;
    ""|run|status|reset)
      touch "$STATE_FILE" && chmod 600 "$STATE_FILE" || return 1
      case "${1:-}" in
        ""|run) run_pending ;;
        status) print_overview; print_config ;;
        reset)
          : > "$STATE_FILE"
          chmod 600 "$STATE_FILE"
          ok "進捗をリセットしました。入力済みの非秘密設定は保持しています。"
          ;;
      esac
      ;;
    *)
      err "不明な引数: $1"
      return 1
      ;;
  esac
}

main "$@"
