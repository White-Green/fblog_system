#!/usr/bin/env bash
# Run from crates/cloudflare_workers, after cf build for the corresponding mode.
set -euo pipefail

root="$(cd ../.. && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
bucket="${PROJECT_NAME}-blog-bucket"
snapshot=article_snapshot_zst
events="$root/events.jsonl"

if cf r2 objects get "$snapshot" --bucket-name "$bucket" > "$tmp/old.zst" 2> "$tmp/r2-error"; then
  zstd -dc "$tmp/old.zst" > "$tmp/old"
elif grep -q '404 Not Found' "$tmp/r2-error" && grep -Eq '\[(10006|10007)\]' "$tmp/r2-error"; then
  # First deployment: the bucket or its snapshot does not exist yet.
  : > "$tmp/old"
else
  cat "$tmp/r2-error" >&2
  exit 1
fi
articles="$root/dist/raw__/articles/ap"
mkdir -p "$articles"
"$root/snapshot.sh" "$articles" > "$tmp/new"
"$root/snapshot_diff.sh" "$tmp/old" "$tmp/new" > "$events"
cat "$events"

if [[ -n "${PREVIEW_NAME:-}" ]]; then
  WRANGLER_OUTPUT_FILE_PATH="$tmp/version.ndjson" cf workers versions create \
    --mode preview --prebuilt --preview-alias "$PREVIEW_NAME"
  preview_url="$(jq -er 'select(.type == "version-upload") | .preview_alias_url | strings | select(length > 0)' "$tmp/version.ndjson")"
  printf 'preview_url=%s\nevents_jsonl=%s\n' "$preview_url" "$events" >> "$GITHUB_OUTPUT"
  exit 0
fi

# Apply schema changes before switching traffic, including on the first deployment.
database="${PROJECT_NAME}-blog-db"
database_id="$(cf d1 list --name "$database" | jq -r --arg db "$database" '.[] | select(.name == $db) | .uuid')"
if [[ -z "$database_id" ]]; then
  database_id="$(cf d1 create --name "$database" | jq -er '.uuid')"
fi
cf d1 migrations apply "$database_id"
cf deploy --mode production --prebuilt

if [[ -s "$events" ]]; then
  queue="${PROJECT_NAME}-job-queue"
  for ((page = 1; ; page++)); do
    queues="$(cf queues list --per-page 100 --page "$page")"
    queue_id="$(jq -r --arg q "$queue" '.[] | select(.queue_name == $q) | .queue_id' <<< "$queues")"
    [[ -z "$queue_id" ]] || break
    if [[ "$(jq length <<< "$queues")" -lt 100 ]]; then
      echo "Queue not found: $queue" >&2
      exit 1
    fi
  done
  while mapfile -t -n 50 batch && (( ${#batch[@]} )); do
    messages="$(printf '%s\n' "${batch[@]}" | jq -cs 'map({body: ., content_type: "json"})')"
    cf queues messages bulk-push --queue-id "$queue_id" --messages "$messages"
  done < "$events"
fi

# Advance the snapshot only after every batch has been accepted.
zstd -q -19 "$tmp/new" -o "$tmp/new.zst"
cf r2 objects put "$snapshot" --bucket-name "$bucket" --file "$tmp/new.zst"
