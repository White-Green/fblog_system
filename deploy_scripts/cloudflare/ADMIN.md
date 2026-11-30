# Read-only administration

The admin UI reads existing D1 tables and R2 objects directly. There are no new database migrations, admin tables, indexes, backfills, queue jobs, or writes on receipt for this feature. Existing ActivityPub ingestion and delivery are unchanged.

## Deployment

Deploy the Worker and static assets together using the usual deployment procedure. The Astro build produces /raw__/admin/catalog.json with public article/author metadata. Only the pre-existing schema (migrations 0001 through 0003) is required. No additional migration or data import is required for this admin UI. D1 is still required by the blog's existing features.

All /admin routes, including API, CSS and JavaScript, remain behind the existing Cloudflare Access middleware. GET is the only application operation. Responses use private/no-store; received HTML is rendered as text without loading remote images or scripts. Editing, moderation, follow changes and delivery retries are not exposed.

## Reading existing data

- Start by selecting an article (or entering its exact slug, including an old article no longer in the catalog), then choose Comments or Reactions. There is no cross-article newest-first feed or reaction-type aggregate/filter.
- Comments: list comments/{slug}/ in R2 key order, scan at most 20 objects per request and follow R2's cursor. Validate the exact slug using the stored activity ID because nested article slugs and URL IDs both contain slashes. A page can contain fewer than 20 matching comments, or no matches while still having a next page. Duplicate object keys naturally appear once. No global count or newest-first ordering is claimed.
- Missing or malformed comment records are skipped with an explicit per-page warning. Records positively identified as another article are excluded. Backend read failures return an error instead of being represented as an empty list.
- Reactions: page the existing reaction_actors table by actor_id for the exact slug, then read reactions/{slug}/{reaction_id} in R2. The stored ID and author must match the current D1 pointer. Undo is effective when that pointer is removed; old R2 objects are never treated as current reactions. Count and pointer rows are read in one D1 batch, and the original public reaction counter is not used. Missing/mismatched bodies keep the account and ID but show unavailable content and unknown time. Empty reaction text means a plain Like.
- Followers: read and deduplicate existing followers by account URL, retaining distinct followed authors. Search is literal; the domain filter uses URL authority including a port. The existing author/search/domain filters and 20-account keyset pages remain available. Follow times and remote profile metadata are not invented.
- Cursors are bound to their kind/view and filters. R2 pages and D1-to-R2 reads are live reads, not an immutable cross-storage snapshot. New receipts, Undo and unfollow can affect later requests. Refresh starts at the beginning; previously viewed pages can remain in the browser's temporary page cache until refreshed. Follower cursors retain a rowid ceiling, but this is not a snapshot guarantee because SQLite may reuse rowids.
- Received-processing timestamps come from the stored proceed_at field (not first receipt history or the R2 upload timestamp). Comment publication time is shown separately. Displayed dates use the browser timezone.

## Validation

Run Rust core/Worker library tests, node --test tests/admin_sql.test.mjs, node --check crates/core/templates/admin.js, clippy, rustfmt and the Wasm build. SQL tests use only the original migrations 0001–0003. Worker binding tests seed legacy-format R2 data directly and verify bounded scans, nested slugs, malformed records, active/undone reactions, missing bodies and follower pagination. Test-mode Workers deliberately expose test endpoints without Access and must not be used in production.
