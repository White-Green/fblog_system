import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const reactions = read("crates/cloudflare_workers/src/admin_data/reaction_from.sql");
const followers = read("crates/cloudflare_workers/src/admin_data/follower_from.sql");
function database() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0001_initialize", "0002_create_index", "0003_missing_table"])
    db.exec(read("crates/cloudflare_workers/migrations/" + file + ".sql"));
  return db;
}
const bind = (values) => Object.fromEntries(values.map((value, index) => ["?" + (index + 1), value]));
test("existing schema exposes only the current reaction ID, including Undo", () => {
  const db = database();
  const put = db.prepare("INSERT OR REPLACE INTO reaction_actors VALUES (?, ?, ?)");
  put.run("nested/post", "actor-a", "old");
  put.run("nested/post", "actor-a", "current");
  put.run("nested/post/child", "actor-b", "other-article");
  const rows = db.prepare("SELECT actor_id, reaction_id " + reactions).all(bind(["nested/post"]));
  assert.deepEqual(
    rows.map((row) => row.reaction_id),
    ["current"],
  );
  db.prepare("DELETE FROM reaction_actors WHERE slug = ? AND actor_id = ?").run("nested/post", "actor-a");
  assert.equal(db.prepare("SELECT COUNT(*) AS n " + reactions).get(bind(["nested/post"])).n, 0);
  db.close();
});
test("reaction pagination is stable across an Undo before the cursor", () => {
  const db = database();
  const put = db.prepare("INSERT INTO reaction_actors VALUES (?, ?, ?)");
  for (let i = 0; i < 25; i++) put.run("post", "actor-" + String(i).padStart(2, "0"), "id-" + i);
  const sql = "SELECT actor_id, reaction_id " + reactions + " AND actor_id > ?2 ORDER BY actor_id LIMIT ?3";
  const first = db.prepare(sql).all(bind(["post", "", 20]));
  db.prepare("DELETE FROM reaction_actors WHERE actor_id = ?").run(first[0].actor_id);
  const second = db.prepare(sql).all(bind(["post", first.at(-1).actor_id, 20]));
  assert.equal(first.length, 20);
  assert.equal(second.length, 5);
  assert.equal(new Set([...first, ...second].map((row) => row.reaction_id)).size, 25);
  assert.equal(db.prepare(sql).all(bind(["' OR 1=1 --", "", 20])).length, 0);
  db.close();
});
test("invalid legacy pointers do not create phantom reaction rows", () => {
  const db = database();
  db.exec("INSERT INTO reaction_actors VALUES ('post', '', 'id'), ('post', 'actor', NULL)");
  assert.equal(db.prepare("SELECT COUNT(*) AS n " + reactions).get(bind(["post"])).n, 0);
  db.close();
});
test("followers are deduplicated across authors and searched literally", () => {
  const db = database();
  const put = db.prepare("INSERT INTO followers VALUES (?, ?, ?, ?)");
  put.run("alice", "https://social.test/u/a", "shared-inbox", "1");
  put.run("bob", "https://social.test/u/a", "shared-inbox", "2");
  put.run("alice", "https://social.test/u/a", "shared-inbox", "3");
  put.run("alice", "https://other.test/u/b", "shared-inbox", "4");
  const all = bind([100, "", "", ""]);
  assert.equal(db.prepare("SELECT COUNT(DISTINCT actor) AS n " + followers).get(all).n, 2);
  const rows = db
    .prepare(
      "SELECT actor, json_group_array(DISTINCT username) AS authors " + followers + " GROUP BY actor ORDER BY actor",
    )
    .all(all);
  assert.deepEqual(JSON.parse(rows[1].authors).sort(), ["alice", "bob"]);
  assert.equal(
    db.prepare("SELECT COUNT(DISTINCT actor) AS n " + followers).get(bind([100, "bob", "", "social.test"])).n,
    1,
  );
  assert.equal(db.prepare("SELECT COUNT(DISTINCT actor) AS n " + followers).get(bind([100, "", "%", ""])).n, 0);
  db.close();
});
test("follower keyset pages avoid duplicates after unfollow", () => {
  const db = database();
  for (let i = 0; i < 25; i++)
    db.prepare("INSERT INTO followers VALUES (?,?,?,?)").run(
      "alice",
      "https://social.test/u/" + String(i).padStart(2, "0"),
      "inbox",
      String(i),
    );
  const ceiling = db.prepare("SELECT MAX(rowid) AS n FROM followers").get().n;
  const sql = "SELECT actor " + followers + " AND actor > ?5 GROUP BY actor ORDER BY actor LIMIT ?6";
  const first = db.prepare(sql).all(bind([ceiling, "", "", "", "", 20]));
  db.prepare("DELETE FROM followers WHERE follower_id = ?").run(first[0].actor);
  const second = db.prepare(sql).all(bind([ceiling, "", "", "", first.at(-1).actor, 20]));
  assert.equal(second.length, 5);
  assert.equal(new Set([...first, ...second].map((row) => row.actor)).size, 25);
  db.close();
});
