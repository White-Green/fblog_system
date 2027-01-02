# Cloudflare Workers へのデプロイ

リポジトリのルートで実行します。引数を省略すると、準備から公開後の通知まで順に実行します。

```sh
pnpm run deploy
PREVIEW_NAME=pr-123 pnpm run deploy
pnpm run deploy --dry-run
```

D1・R2・Queues の検索と作成、R2 の記事スナップショットの読み書き、Queue へのイベント送信には公式 TypeScript SDK `cloudflare` を使います。`cf` CLI は D1 マイグレーション、Worker のビルド、本番公開とプレビュー作成を担当します。`diff` と `enqueue` は単独で実行すると `cf` を起動しません。

## 親リポジトリから直接実行する

`fblog_system` をサブモジュールとして使う場合、親リポジトリの作業ディレクトリから `deploy.mts` を呼び出せます。次の例では `PROJECT_NAME` と `SITE_URL` を親側で設定し、Cloudflare の認証情報をデプロイ時にだけ渡します。

```sh
deploy=./fblog_system/deploy_scripts/cloudflare/deploy.mts
export DEPLOY_DIR="$HOME/.cache/$PROJECT_NAME/fblog-deploy"

CLOUDFLARE_ACCOUNT_ID="$cf_account_id" CLOUDFLARE_API_TOKEN="$cf_api_token" \
  "$deploy" prepare

# 親プロジェクトで記事、ユーザー、HTML を生成
ruby ./entry.rb

ARTICLE_DATA_PATH=dist/system/articles USER_DATA_PATH=dist/system/users \
BUILD_DATA_PATH=dist/public PUBLIC_KEY_PATH=publickey.pem \
CLOUDFLARE_ACCOUNT_ID="$cf_account_id" CLOUDFLARE_API_TOKEN="$cf_api_token" \
  "$deploy" release
```

明示した相対パスは呼び出し元の作業ディレクトリを基準に解決します。定期実行のたびに `git clean` する場合は、上の例のように `DEPLOY_DIR` をリポジトリの外に置くと前回の成果物を再利用できます。本番と各プレビューは別のサブディレクトリを使います。同じサイトへの公開と通知は直列に実行してください。

`prepare` は記事データや公開鍵が届く前に実行できます。`release` は準備済みの Wasm を使うため、Rust ツールチェーンは不要です。記事だけを更新する場合は `release` を再実行できます。Worker のコードや D1 マイグレーションを変更した場合は `prepare` から実行してください。

| グループ | 個別コマンド | 処理と必要な成果物 |
| --- | --- | --- |
| `prepare` | `"$deploy" build-worker` | 本番用またはプレビュー用の Wasm と JS をビルド |
| | `"$deploy" resources` | 不足する D1、R2、Queue を作成し、D1 マイグレーションを適用 |
| `release` | `"$deploy" build-site` | 記事、ユーザー、ビルド済み HTML、公開鍵から Astro の静的ファイルを生成 |
| | `"$deploy" diff` | 生成済みサイトと R2 の前回スナップショットを比較し、`events.jsonl` と次回のスナップショットを保存 |
| | `"$deploy" publish` | 生成済みの Wasm とサイトを `cf build` でまとめて公開 |
| | `"$deploy" enqueue` | 公開済みの差分を 50 件ずつ送信し、全件受理後に R2 を更新 |

個別コマンドは指定順に実行できます。必要な環境変数は各コマンドに渡してください。例えば公開前にイベント一覧を確認する場合は次のように実行します。

```sh
"$deploy" build-site diff
# 表示された events.jsonl を確認する
"$deploy" publish enqueue
```

`publish` 単独でも公開できます。通知する場合は同じサイトに対して `diff`、`publish`、`enqueue` の順に実行してください。差分計算後に R2 の内容が変わった場合は、古い差分の送信を中止します。

送信や R2 への保存が失敗したら、同じ成果物で `"$deploy" enqueue` を再実行すると、受理済みとして記録されたバッチをスキップします。Queue への送信では SDK の自動リトライを無効にしています。Queue が受理した後、進捗を記録する前に通信や処理が途切れた場合は、再実行時にそのバッチが重複する可能性があります。`build-site` や `diff` をやり直すと送信位置もリセットされます。

## 実行環境

Node.js 26 とプロジェクト指定の pnpm を使います。サブモジュール更新後に古い `cf`、`cloudflare`、`valibot` が残っていても、各コマンドで必要なパッケージのバージョンを確認し、ロックファイルからインストールします。`build-worker` には Rust の `wasm32-unknown-unknown` ターゲットと `Cargo.toml` 指定の `worker-build`、`diff` には `jq` が必要です。

記事の著者、R2 のスナップショット、`delivery.json`、`events.jsonl`、プレビュー URL は Valibot で検証します。`enqueue` は送信前に全行を検証するので、後半の行に不備があっても途中まで送信されることはありません。エラーには該当する行番号や項目名を表示します。

| 環境変数 | 用途 |
| --- | --- |
| `PROJECT_NAME` | Worker 名とリソース名の接頭辞。`resources`、`diff`、`publish`、`enqueue` で使用 |
| `SITE_URL` | 本番サイトの URL またはホスト名。`build-site`、`publish` で使用 |
| `PUBLIC_KEY_PATH` | `build-site` で使う ActivityPub 公開鍵の PEM ファイル |
| `ARTICLE_DATA_PATH`、`USER_DATA_PATH` | 記事とユーザーの入力ディレクトリ。既定値は `contents/articles`、`contents/users` |
| `BUILD_DATA_PATH` | ビルド済みサイトの入力ディレクトリ。既定値は `public` |
| `DEPLOY_DIR` | ステップ間で共有する成果物の保存先。既定値はリポジトリ直下の `.fblog-deploy` |
| `PREVIEW_NAME` | プレビューのエイリアス。省略すると本番用 |
| `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` | `resources`、`diff`、`enqueue` で SDK が使用。公開時には `cf` も使用 |

プレビューでは全ステップに同じ `PREVIEW_NAME` を指定します。`resources` と `enqueue` はスキップし、`publish` はエイリアス付きのバージョンを作成します。`--dry-run` では `resources`、`diff`、`enqueue` をスキップして、Cloudflare の認証情報なしで公開設定を検証できます。

## GitHub Actions

GitHub Action は `pnpm run deploy` で全工程を一括実行します。プレビューでは `preview_url` と `events_jsonl` を出力します。
