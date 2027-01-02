import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

async function fixture(t: TestContext, api: RequestListener) {
  const caller = mkdtempSync(join(tmpdir(), "fblog-release-"));
  t.after(() => rmSync(caller, { recursive: true, force: true }));
  const root = join(caller, "fblog_system");
  cpSync(import.meta.dirname, join(root, "deploy_scripts/cloudflare"), { recursive: true });
  cpSync(join(import.meta.dirname, "../../package.json"), join(root, "package.json"));
  symlinkSync(join(import.meta.dirname, "../../node_modules"), join(root, "node_modules"), "dir");
  const worker = join(root, "crates/cloudflare_workers");
  const source = join(import.meta.dirname, "../../crates/cloudflare_workers");
  const bin = join(worker, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  cpSync(join(source, "package.json"), join(worker, "package.json"));
  symlinkSync(join(source, "node_modules/cf"), join(worker, "node_modules/cf"), "dir");
  writeFileSync(join(bin, "cf"), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "build") process.exit(0);
if (args[0] === "deploy") process.exit(process.env.FAIL_UPLOAD ? 1 : 0);
if (args.slice(0, 4).join(" ") === "d1 migrations apply db-id") process.exit(0);
throw new Error("Unexpected cf command: " + args.join(" "));
`, { mode: 0o755 });

  // Exercise the installed SDK, including binary responses, pagination and API errors.
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer test-token");
    res.setHeader("content-type", "application/json");
    api(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseURL = `http://127.0.0.1:${address.port}`;

  function run(phase: string, overrides: NodeJS.ProcessEnv = {}) {
    return promisify(execFile)("./fblog_system/deploy_scripts/cloudflare/deploy.mts", [phase], {
      cwd: caller, env: {
        PATH: process.env.PATH, PROJECT_NAME: "blog", SITE_URL: "blog.test", DEPLOY_DIR: "artifacts",
        CLOUDFLARE_BASE_URL: baseURL, CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_API_TOKEN: "test-token",
        ...overrides,
      },
    });
  }

  return { run, output: join(caller, "artifacts/production") };
}

test("resources creates missing resources once and only runs migrations through cf", async t => {
  const db = { name: "blog-blog-db", uuid: "db-id" };
  const bucket = { name: "blog-blog-bucket" };
  const queue = { queue_name: "blog-job-queue", queue_id: "queue-id" };
  const created = new Map<string, unknown>();
  const { run } = await fixture(t, async (req, res) => {
    const path = req.url!.split("?")[0];
    if (req.method === "POST") {
      assert.ok(!created.has(path), `Duplicate creation at ${path}`);
      created.set(path, JSON.parse((await buffer(req)).toString()));
      const result = path.endsWith("/database") ? db : path.endsWith("/queues") ? queue : bucket;
      return res.end(JSON.stringify({ result }));
    }
    if (path === "/accounts/account/r2/buckets/blog-blog-bucket") {
      if (!created.has("/accounts/account/r2/buckets")) return res.writeHead(404).end('{"errors":[{"code":10006}]}');
      return res.end(JSON.stringify({ result: bucket }));
    }
    const item = path === "/accounts/account/d1/database" ? db : queue;
    res.end(JSON.stringify({ result: created.has(path) ? [item] : [] }));
  });

  await run("resources");
  await run("resources");
  assert.deepEqual(Object.fromEntries(created), {
    "/accounts/account/d1/database": { name: db.name },
    "/accounts/account/r2/buckets": bucket,
    "/accounts/account/queues": { queue_name: queue.queue_name },
  });
});

test("split releases only enqueue a published diff and resume from the last accepted batch", async t => {
  const batches: number[] = [];
  let saved: Buffer | undefined;
  let missingCode = 10000;
  let failSave = true;
  const { run, output } = await fixture(t, async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/accounts/account/r2/buckets/blog-blog-bucket/objects/article_snapshot_zst") {
      if (req.method === "PUT") {
        if (failSave) return res.writeHead(403).end('{"errors":[{"code":10000}]}');
        saved = await buffer(req);
        return res.end('{"result":{}}');
      }
      if (!saved) return res.writeHead(404).end(JSON.stringify({ errors: [{ code: missingCode }] }));
      return res.writeHead(200, { "content-type": "application/octet-stream" }).end(saved);
    }
    if (url.pathname === "/accounts/account/queues") {
      if (url.searchParams.get("page") === "2") {
        return res.end('{"result":[{"queue_name":"blog-job-queue","queue_id":"queue-id"}]}');
      }
      return res.end('{"result":[{"queue_name":"other"}]}');
    }
    if (url.pathname === "/accounts/account/queues/queue-id/messages/batch") {
      const { messages } = JSON.parse((await buffer(req)).toString());
      assert.equal(messages[0].content_type, "json");
      assert.equal(messages[0].body.event_type, "DeliveryNewArticleToAll");
      batches.push(messages.length);
      if (batches.length === 2) return res.writeHead(503).end('{"errors":[{"code":1}]}');
      return res.end('{"result":{}}');
    }
    res.writeHead(400).end();
  });
  const articles = join(output, "site/dist/raw__/articles/ap");
  mkdirSync(articles, { recursive: true });
  mkdirSync(join(output, "build/worker"), { recursive: true });
  writeFileSync(join(output, "build/worker/shim.mjs"), "");
  writeFileSync(join(output, "site/url"), "https://blog.test");
  for (let i = 0; i < 51; i++) {
    writeFileSync(join(articles, `${i}.json`), '{"attributedTo":"https://blog.test/users/alice"}');
  }

  await assert.rejects(run("diff"), /10000/);
  missingCode = 10007;
  await run("diff");
  await assert.rejects(run("publish", { FAIL_UPLOAD: "1" }));
  await assert.rejects(run("enqueue"), /Run publish successfully/);
  await run("publish");
  await assert.rejects(run("enqueue", { PROJECT_NAME: "another" }), /different Cloudflare account or project/);
  await assert.rejects(run("enqueue"), /503/);
  assert.deepEqual(batches, [50, 1]);
  await assert.rejects(run("enqueue"), /403/);
  failSave = false;
  await run("enqueue");
  assert.deepEqual(batches, [50, 1, 1]);
  assert.deepEqual(saved, readFileSync(join(output, "site/next.zst")));
  await assert.rejects(run("enqueue"), /Run diff and publish/);
  await run("diff");
  assert.equal(readFileSync(join(output, "site/events.jsonl"), "utf8"), "");
});

test("a corrupt event after the first batch stops enqueue before any Cloudflare requests", async t => {
  const { run, output } = await fixture(t, () => assert.fail("Unexpected Cloudflare request"));
  const site = join(output, "site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "delivery.json"), JSON.stringify({
    project: "blog", account: "account", base: "a".repeat(64), published: true, sent: 0,
  }));
  const valid = '{"event_type":"DeliveryNewArticleToAll","slug":"post"}\n';
  writeFileSync(join(site, "events.jsonl"), valid.repeat(50) + '{"event_type":"DeliveryDeleteArticleToAll","slug":"old"}\n');
  await assert.rejects(run("enqueue"), /events.jsonl line 51 at author/);
});
