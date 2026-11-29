# Read-only administration

`/admin` shows received comments/reactions and followers. All UI and API routes are inside the existing Cloudflare Access middleware. No management write endpoints, content editing, moderation, follow changes or delivery retries are exposed. Assets and API responses use `private, no-store`.

## Deployment and existing records

1. Apply D1 migrations through the usual `setup_resources.sh` deployment step (including `0004_admin_activity.sql`). Deploy the Worker and generated assets together. The Astro build produces `/raw__/admin/catalog.json` containing only public article/author metadata.
2. After deployment, enqueue the two lines in `deploy_scripts/cloudflare/admin_backfill.jsonl` through the existing queue helper:

   ```sh
   # Run from the repository root. Use the queue helper's existing
   # CF_ACCOUNT_ID / CF_API_TOKEN environment variables; do not put credentials in files.
   ./crates/cloudflare_workers/send_to_queue.sh "$PROJECT_NAME-job-queue" ./deploy_scripts/cloudflare/admin_backfill.jsonl
   ```

   This is an explicit operator maintenance operation, never triggered by a page view. It indexes existing R2 records in pages of 20 and enqueues continuations. Re-running is idempotent. Do not run overlapping backfills of the same kind. New receipts are indexed automatically; failed indexing is queued for retry.
3. Check `admin_index_state`: both `comment` and `reaction` should have `complete = 1` and `skipped = 0`. Until then, the UI labels its counts as covering only indexed records. If old objects cannot be decoded/read, the job finishes with incomplete coverage and a skipped count; inspect Worker logs, resolve the cause and rerun. A failed live index update also marks coverage incomplete; rerun a backfill after resolving the failure.

Backfill leaves original R2 objects and the existing public counters unchanged. It reads article ownership from deployed assets; records for articles no longer in those assets remain visible under all authors with their slug, but cannot reliably be assigned to a historical author. The read model retains the original index timestamp on repeat deliveries.

## Meaning of the data

- Comments are unique by `(kind, slug, id)`. HTML is rendered as plain text in the UI; no remote images or scripts are loaded.
- Reactions are visible only when `(slug, actor, id)` matches `reaction_actors`. The existing storage model retains one active reaction per article/account. R2 history alone is not treated as current state.
- Counts and reaction groups use the same selection as the list, not the increment-only public counters. R2 body failures retain row metadata and show an unavailable-body message.
- Followers are deduplicated by account URL, with distinct followed authors. Domain filtering uses the URL authority (including a port when present), not shared inbox addresses. Follow times and remote profile metadata are not recorded and are not invented.
- Lists use 20-row keyset pages. Activity cursors carry a maximum sequence plus timestamp/sequence position, excluding newly inserted historical records. Follower cursors carry a rowid ceiling and account position. Cursors are bound to the view and filters; changing filters starts at the beginning. Undo/unfollow changes remain effective between page requests; these are not immutable historical snapshots.
- `reaction` API filters contain a JSON-encoded string (e.g. `""` for plain Like), distinguishing an empty reaction from no filter.
- External deletion/edit synchronization and delivery-status history are outside this change.

## Validation

```sh
cargo test --locked -p fblog_system_core --lib
cargo test --locked -p fblog_system_frontend_cloudflare_workers --lib
cargo build --locked -p fblog_system_frontend_cloudflare_workers --target wasm32-unknown-unknown
node --test tests/admin_sql.test.mjs
node --check crates/core/templates/admin.js
```

The SQL tests run the actual migration/query files using Node's SQLite module (Node 24+). Existing Cloudflare integration tests also exercise the read model through the Worker bindings. Do not use test-mode Workers in production: they deliberately expose test endpoints without Access.
