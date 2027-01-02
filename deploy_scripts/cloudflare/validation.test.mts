import assert from "node:assert/strict";
import test from "node:test";
import { parseSnapshot } from "./snapshot.mts";
import { parseAuthor, parseDelivery, parseEvents, parsePreviewUrl } from "./validation.mts";

test("only accepts valid delivery receipts and checkpoints", () => {
  const state = { project: "blog", account: "account", base: "a".repeat(64), published: false, sent: 0 };
  assert.deepEqual(parseDelivery(JSON.stringify(state)), state);
  for (const invalid of [{ published: "false" }, { sent: -1 }, { sent: 0.5 }, { base: "invalid" }]) {
    assert.throws(() => parseDelivery(JSON.stringify({ ...state, ...invalid })), /Invalid delivery.json/);
  }
  assert.throws(() => parseEvents("", 1), /sent exceeds/);
});

test("validates each queue event against its event type before sending", () => {
  const events = [
    { event_type: "DeliveryNewArticleToAll", slug: "nested/post" },
    { event_type: "DeliveryUpdateArticleToAll", slug: "post" },
    { event_type: "DeliveryDeleteArticleToAll", slug: "old", author: "alice" },
  ];
  const lines = events.map(event => JSON.stringify(event) + "\n").join("");
  assert.deepEqual(parseEvents(lines, 0), events);
  assert.throws(() => parseEvents(lines + '{"event_type":"Inbox"}', 0), /line 4 at event_type/);
  assert.throws(() => parseEvents('{"event_type":"DeliveryDeleteArticleToAll","slug":"post"}', 0), /at author/);
  assert.throws(() => parseEvents(lines + "{", 0), /line 4/);
});

test("rejects malformed article metadata and ambiguous R2 snapshots", () => {
  assert.throws(() => parseAuthor('{"attributedTo":null}', "post.json"), /post.json at attributedTo/);
  const row = `post\talice\t${"a".repeat(64)}\n`;
  assert.throws(() => parseSnapshot(row + "other\talice\tbad\n"), /snapshot line 2/);
  assert.throws(() => parseSnapshot(row + row), /Duplicate slug/);
});

test("extracts only an HTTPS preview URL on a single line for GitHub Actions", () => {
  const report = (url: string) => JSON.stringify({ type: "version-upload", preview_alias_url: url, version: 1 });
  const url = "https://preview.example.test/";
  assert.equal(parsePreviewUrl('{"type":"build"}\n' + report(url) + "\n"), url);
  for (const value of ["http://example.test", "https://", url + "\nother=1", url + "\r"]) {
    assert.throws(() => parsePreviewUrl(report(value)), /Invalid cf preview alias URL/);
  }
  assert.throws(() => parsePreviewUrl('{"type":"build"}'), /did not return/);
});
