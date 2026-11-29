import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const from = read("crates/cloudflare_workers/src/admin_data/activity_from.sql");
const followers = read("crates/cloudflare_workers/src/admin_data/follower_from.sql");
const upsert = read("crates/cloudflare_workers/src/admin_data/upsert.sql");
function database() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0001_initialize", "0002_create_index", "0003_missing_table", "0004_admin_activity"]) {
    db.exec(read(`crates/cloudflare_workers/migrations/${file}.sql`));
  }
  return db;
}
function bind(_statement, values) {
  return Object.fromEntries(values.map((value, index) => [`?${index + 1}`, String(value)]));
}
function activity(db, id, { kind = "comment", slug = "2026/post", actor = "https://social.test/u/a", at = 100 } = {}) {
  db.prepare(upsert).run(
    bind(null, [kind, id, slug, actor, "author", at, "", kind === "reaction" ? "👍" : "", `comments/${slug}/${id}`]),
  );
}
test("duplicate delivery keeps one row and stable position", () => {
  const db = database();
  activity(db, "same");
  activity(db, "same", { at: 900 });
  const rows = db.prepare("SELECT * FROM admin_activity").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].received_at, 100);
  db.close();
});
test("only the exact active reaction ID is visible and counted", () => {
  const db = database();
  activity(db, "comment");
  activity(db, "old", { kind: "reaction" });
  activity(db, "current", { kind: "reaction" });
  db.prepare("INSERT INTO reaction_actors VALUES (?, ?, ?)").run("2026/post", "https://social.test/u/a", "current");
  const params = bind(null, [100, "", "", "", ""]);
  assert.deepEqual(
    db
      .prepare(`SELECT a.id ${from} ORDER BY a.id`)
      .all(params)
      .map((row) => row.id),
    ["comment", "current"],
  );
  assert.equal(db.prepare(`SELECT COUNT(*) AS total ${from}`).get(params).total, 2);
  db.exec("DELETE FROM reaction_actors");
  assert.equal(db.prepare(`SELECT COUNT(*) AS total ${from}`).get(params).total, 1);
  db.close();
});
test("cursor handles equal timestamps and excludes new historical imports", () => {
  const db = database();
  for (let i = 0; i < 25; i++) activity(db, `event-${i}`);
  const snapshot = db.prepare("SELECT MAX(seq) AS n FROM admin_activity").get().n;
  const sql = `SELECT a.* ${from} AND (a.received_at < ?6 OR (a.received_at = ?6 AND a.seq < ?7)) ORDER BY a.received_at DESC, a.seq DESC LIMIT 20`;
  const first = db.prepare(sql).all(bind(null, [snapshot, "", "", "", "", 1000, 1000]));
  activity(db, "new-backfill", { at: 1 });
  const last = first.at(-1);
  const second = db.prepare(sql).all(bind(null, [snapshot, "", "", "", "", last.received_at, last.seq]));
  assert.equal(first.length, 20);
  assert.equal(second.length, 5);
  assert.equal(new Set([...first, ...second].map((row) => row.id)).size, 25);
  assert.ok(!second.some((row) => row.id === "new-backfill"));
  db.close();
});
test("article and author filters are literal, including nested slugs", () => {
  const db = database();
  activity(db, "nested");
  activity(db, "other", { slug: "other" });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n ${from}`).get(bind(null, [100, "", "2026/post", "author", ""])).n, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n ${from}`).get(bind(null, [100, "", "' OR 1=1 --", "", ""])).n, 0);
  db.close();
});
test("plain Like can be selected independently of emoji reactions", () => {
  const db = database();
  activity(db, "plain", { kind: "reaction", actor: "https://social.test/u/plain" });
  activity(db, "emoji", { kind: "reaction" });
  db.exec("UPDATE admin_activity SET reaction = '' WHERE id = 'plain'");
  db.prepare("INSERT INTO reaction_actors VALUES (?, ?, ?)").run("2026/post", "https://social.test/u/plain", "plain");
  db.prepare("INSERT INTO reaction_actors VALUES (?, ?, ?)").run("2026/post", "https://social.test/u/a", "emoji");
  const rows = db.prepare(`SELECT a.id ${from}`).all(bind(null, [100, "reaction", "", "", JSON.stringify("")]));
  assert.deepEqual(rows.map((row) => row.id), ["plain"]);
  db.close();
});
test("followers are deduplicated across authors and searchable without SQL wildcards", () => {
  const db = database();
  const put = db.prepare("INSERT INTO followers VALUES (?, ?, ?, ?)");
  put.run("alice", "https://social.test/u/a", "shared-inbox", "1");
  put.run("bob", "https://social.test/u/a", "shared-inbox", "2");
  put.run("alice", "https://social.test/u/a", "shared-inbox", "3");
  put.run("alice", "https://other.test/u/b", "shared-inbox", "4");
  const all = bind(null, [100, "", "", ""]);
  assert.equal(db.prepare(`SELECT COUNT(DISTINCT actor) AS n ${followers}`).get(all).n, 2);
  const rows = db
    .prepare(`SELECT actor, json_group_array(DISTINCT username) AS authors ${followers} GROUP BY actor ORDER BY actor`)
    .all(all);
  assert.deepEqual(JSON.parse(rows[1].authors).sort(), ["alice", "bob"]);
  assert.equal(
    db.prepare(`SELECT COUNT(DISTINCT actor) AS n ${followers}`).get(bind(null, [100, "bob", "", "social.test"])).n,
    1,
  );
  assert.equal(db.prepare(`SELECT COUNT(DISTINCT actor) AS n ${followers}`).get(bind(null, [100, "", "%", ""])).n, 0);
  db.close();
});
