import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diff, parseSnapshot, serializeSnapshot, snapshot } from "./snapshot.mts";

test("redeploys can read the TSV and hashes already stored in R2", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "fblog-articles-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "nested"));
  const file = join(directory, "nested/post.json");
  const post = {
    tags: { "2": "two", "10": "ten" }, updated: "new", id: 1,
    attributedTo: "https://example.test/users/alice",
  };
  writeFileSync(file, JSON.stringify(post));

  // The previous shell scripts produced this line before the updated timestamp changed.
  const old = "nested/post\talice\ta9b96f8c9d1abdf2665c0cceeb9cf8f372b36756097a71c0ce7b5cf209728586\n";
  const before = parseSnapshot(old);
  const after = snapshot(directory);
  assert.equal(serializeSnapshot(after), old);
  assert.deepEqual(diff(before, after), []);
  assert.deepEqual(diff(new Map(), after), [{ event_type: "DeliveryNewArticleToAll", slug: "nested/post" }]);
  assert.deepEqual(diff(before, new Map()), [
    { event_type: "DeliveryDeleteArticleToAll", slug: "nested/post", author: "alice" },
  ]);
  writeFileSync(file, JSON.stringify({ ...post, id: 2 }));
  assert.deepEqual(diff(before, snapshot(directory)), [
    { event_type: "DeliveryUpdateArticleToAll", slug: "nested/post" },
  ]);
});
