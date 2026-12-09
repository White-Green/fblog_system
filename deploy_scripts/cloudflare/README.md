# Cloudflare Workers へのデプロイ

リポジトリのルートで実行します。GitHub Action も同じコマンドを使います。

```sh
pnpm run deploy                       # 本番
PREVIEW_NAME=pr-123 pnpm run deploy   # プレビュー
pnpm run deploy --dry-run             # ビルドと公開設定の検証
```

Node.js 26、プロジェクト指定の pnpm、Rust の `wasm32-unknown-unknown` ターゲット、`Cargo.toml` 指定の `worker-build`、`jq` が必要です。Node の依存パッケージはコマンドがロックファイルからインストールします。

| 環境変数 | 用途 |
| --- | --- |
| `PROJECT_NAME` | Worker 名とリソース名の接頭辞 |
| `SITE_URL` | 本番サイトの URL またはホスト名 |
| `PUBLIC_KEY_PATH` | ActivityPub に使う公開鍵の PEM ファイル |
| `ARTICLE_DATA_PATH`、`USER_DATA_PATH` | 記事とユーザーの入力ディレクトリ。既定値は `contents/articles`、`contents/users` |
| `BUILD_DATA_PATH` | ビルド済みサイトの入力ディレクトリ。既定値は `public` |
| `PREVIEW_NAME` | プレビュー URL のエイリアス。省略すると本番にデプロイ |
| `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` | CI で使う Cloudflare のアカウントと認証情報 |

プレビューでは URL と記事差分の `events.jsonl` のパスを表示します。本番では D1 マイグレーション、Worker 公開、記事差分のキュー送信を順に実行し、送信が完了すると R2 のスナップショットを更新します。`--dry-run` はプレビューにも指定でき、Cloudflare の認証情報は不要です。
