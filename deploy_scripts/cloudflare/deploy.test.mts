import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("split releases only enqueue a published diff and resume from the last accepted batch", t => {
  const caller = mkdtempSync(join(tmpdir(), "fblog-release-"));
  t.after(() => rmSync(caller, { recursive: true, force: true }));
  const root = join(caller, "fblog_system");
  const scripts = join(root, "deploy_scripts/cloudflare");
  cpSync(import.meta.dirname, scripts, { recursive: true });
  const bin = join(root, "crates/cloudflare_workers/node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "cf"), `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const [group, action, verb, ...args] = process.argv.slice(2);
if (group === "r2" && verb === "get") {
  console.error("404 Not Found [10007]");
  process.exit(1);
}
if (group === "deploy" && process.env.FAIL_UPLOAD) process.exit(1);
if (group === "queues" && action === "list") {
  console.log('[{"queue_name":"blog-job-queue","queue_id":"1"}]');
}
if (verb === "bulk-push") {
  const batch = JSON.parse(args[args.indexOf("--messages") + 1]);
  if (batch.length === 1 && process.env.FAIL_LAST) process.exit(1);
  appendFileSync(process.env.LOG, batch.length + " ");
}
if (group === "r2" && verb === "put") appendFileSync(process.env.LOG, "saved");
`, { mode: 0o755 });

  const log = join(root, "sent");
  const output = join(caller, "artifacts/production");
  const articles = join(output, "site/dist/raw__/articles/ap");
  mkdirSync(articles, { recursive: true });
  mkdirSync(join(output, "build/worker"), { recursive: true });
  writeFileSync(join(output, "build/worker/shim.mjs"), "");
  writeFileSync(join(output, "site/url"), "https://blog.test");
  for (let i = 0; i < 51; i++) {
    writeFileSync(join(articles, `${i}.json`), '{"attributedTo":"https://blog.test/users/alice"}');
  }

  function run(phase: string, overrides: NodeJS.ProcessEnv = {}) {
    return spawnSync("./fblog_system/deploy_scripts/cloudflare/deploy.mts", [phase], {
      cwd: caller, encoding: "utf8",
      env: {
        PATH: process.env.PATH, LOG: log, PROJECT_NAME: "blog", SITE_URL: "blog.test",
        DEPLOY_DIR: "artifacts", ...overrides,
      },
    });
  }

  const changes = run("diff");
  assert.equal(changes.status, 0, changes.stderr);
  assert.notEqual(run("publish", { FAIL_UPLOAD: "1" }).status, 0);
  assert.match(run("enqueue").stderr, /Run publish successfully/);
  const published = run("publish");
  assert.equal(published.status, 0, published.stderr);
  assert.match(run("enqueue", { PROJECT_NAME: "another" }).stderr, /different Cloudflare account or project/);
  assert.notEqual(run("enqueue", { FAIL_LAST: "1" }).status, 0);
  assert.equal(readFileSync(log, "utf8"), "50 ");
  const retry = run("enqueue");
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(readFileSync(log, "utf8"), "50 1 saved");
  assert.match(run("enqueue").stderr, /Run diff and publish/);
});
