# Cloudflare Workers へのデプロイ

リポジトリのルートで実行します。引数を省略すると、準備から公開後の通知まで順に実行します。

```sh
pnpm run deploy
PREVIEW_NAME=pr-123 pnpm run deploy
pnpm run deploy --dry-run
```

## 準備と公開を分ける

```sh
pnpm run deploy prepare   # Wasm のビルド、リソースの準備
pnpm run deploy release   # サイト生成、記事差分、公開、通知
```

`prepare` は記事データや公開鍵が届く前に実行できます。`release` は準備済みの Wasm を使うため、Rust ツールチェーンは不要です。記事だけを更新する場合は `release` を再実行できます。Worker のコードや D1 マイグレーションを変更した場合は `prepare` から実行してください。

| グループ | 個別コマンド | 処理と必要な成果物 |
| --- | --- | --- |
| `prepare` | `pnpm run deploy build-worker` | 本番用またはプレビュー用の Wasm と JS をビルド |
| | `pnpm run deploy resources` | 不足する D1、R2、Queue を作成し、D1 マイグレーションを適用 |
| `release` | `pnpm run deploy build-site` | 記事、ユーザー、ビルド済み HTML、公開鍵から Astro の静的ファイルを生成 |
| | `pnpm run deploy diff` | 生成済みサイトと R2 の前回スナップショットを比較し、`events.jsonl` と次回のスナップショットを保存 |
| | `pnpm run deploy publish` | 生成済みの Wasm とサイトを `cf build` でまとめて公開 |
| | `pnpm run deploy enqueue` | 公開済みの差分を 50 件ずつ送信し、全件受理後に R2 を更新 |

個別コマンドは指定順に実行できます。例えば公開前にイベント一覧を確認する場合は次のように実行します。

```sh
pnpm run deploy build-site diff
# 表示された events.jsonl を確認する
pnpm run deploy publish enqueue
```

`publish` 単独でも公開できます。通知する場合は同じサイトに対して `diff`、`publish`、`enqueue` の順に実行してください。送信や R2 への保存が失敗したら、同じ成果物で `pnpm run deploy enqueue` を再実行すると、受理済みとして記録されたバッチをスキップします。`build-site` や `diff` をやり直すと送信位置もリセットされます。差分計算後に R2 の内容が変わった場合は、古い差分の送信を中止します。

## 実行環境

Node.js 26 とプロジェクト指定の pnpm を使います。Node の依存パッケージは必要に応じてロックファイルからインストールします。`build-worker` には Rust の `wasm32-unknown-unknown` ターゲットと `Cargo.toml` 指定の `worker-build`、`diff` には `jq` が必要です。

| 環境変数 | 用途 |
| --- | --- |
| `PROJECT_NAME` | Worker 名とリソース名の接頭辞。`resources`、`diff`、`publish`、`enqueue` で使用 |
| `SITE_URL` | 本番サイトの URL またはホスト名。`build-site`、`publish` で使用 |
| `PUBLIC_KEY_PATH` | `build-site` で使う ActivityPub 公開鍵の PEM ファイル |
| `ARTICLE_DATA_PATH`、`USER_DATA_PATH` | 記事とユーザーの入力ディレクトリ。既定値は `contents/articles`、`contents/users` |
| `BUILD_DATA_PATH` | ビルド済みサイトの入力ディレクトリ。既定値は `public` |
| `DEPLOY_DIR` | ステップ間で共有する成果物の保存先。既定値はリポジトリ直下の `.fblog-deploy` |
| `PREVIEW_NAME` | プレビューのエイリアス。省略すると本番用 |
| `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` | CI で Cloudflare にアクセスする際の認証情報 |

プレビューでは全ステップに同じ `PREVIEW_NAME` を指定します。`resources` と `enqueue` はスキップし、`publish` はエイリアス付きのバージョンを作成します。`--dry-run` では `resources`、`diff`、`enqueue` をスキップして、Cloudflare の認証情報なしで公開設定を検証できます。

## GitHub Actions

`phase` にグループ名または個別コマンド名を 1 つ指定します。既定値は `all` です。`deploy_dir` で成果物の保存先を指定でき、出力の `deploy_dir` には絶対パスが入ります。`diff` は `events_jsonl`、プレビューの `publish` は `preview_url` も出力します。

同じジョブで分ける場合は各ステップに同じ `deploy_dir` を指定します。別のジョブに渡す場合は、そのディレクトリの内容を artifact として保存し、後続ジョブの `deploy_dir` に展開します。本番と各プレビューの成果物は別々のサブディレクトリに保存されます。並行するリリースごとに専用の保存先を使い、同じ本番サイトへの公開と通知は直列に実行してください。
