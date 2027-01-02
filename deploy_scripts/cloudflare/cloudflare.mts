import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";

// Resource commands must work before the site URL and Worker config are available.
const root = resolve(import.meta.dirname, "../..");
export const workerDir = join(root, "crates/cloudflare_workers");
const cf = join(workerDir, "node_modules/.bin/cf");
const snapshotKey = "article_snapshot_zst";

function runCf(args: string[], cwd = root, env = process.env) {
  execFileSync(cf, args, { cwd, env, stdio: "inherit" });
}

function cfJson<T>(...args: string[]): T {
  return JSON.parse(execFileSync(cf, args, {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  }));
}

// Only an explicit missing bucket (10006) or object (10007) means "first deploy".
function r2Exists(args: string[], stdout: number | "ignore", missing: RegExp) {
  const result = spawnSync(cf, ["r2", ...args], {
    cwd: root, encoding: "utf8", stdio: ["ignore", stdout, "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (result.stderr.includes("404 Not Found") && missing.test(result.stderr)) return false;
  throw new Error(`Cannot read R2: ${result.stderr}`);
}

export function previousSnapshot(project: string, workDir: string): string {
  const path = join(workDir, "previous.zst");
  const file = openSync(path, "w");
  try {
    const args = ["objects", "get", snapshotKey, "--bucket-name", `${project}-blog-bucket`];
    if (!r2Exists(args, file, /\[(10006|10007)\]/)) return "";
  } finally {
    closeSync(file);
  }
  return zstdDecompressSync(readFileSync(path)).toString();
}

export function saveSnapshot(project: string, file: string) {
  runCf(["r2", "objects", "put", snapshotKey, "--bucket-name", `${project}-blog-bucket`, "--file", file]);
}

function queueId(name: string): string | undefined {
  type Queue = { queue_name: string; queue_id: string };
  for (let page = 1; ; page++) {
    const queues = cfJson<Queue[]>("queues", "list", "--per-page", "100", "--page", String(page));
    const match = queues.find(queue => queue.queue_name === name);
    if (match) return match.queue_id;
    if (queues.length < 100) return undefined;
  }
}

export function prepareResources(project: string) {
  type Database = { name: string; uuid: string };
  const name = `${project}-blog-db`;
  const existing = cfJson<Database[]>("d1", "list", "--name", name).find(db => db.name === name);
  const db = existing ?? cfJson<Database>("d1", "create", "--name", name);
  const bucket = `${project}-blog-bucket`;
  if (!r2Exists(["buckets", "get", bucket], "ignore", /\[10006\]/)) {
    runCf(["r2", "buckets", "create", "--name", bucket]);
  }
  const queue = `${project}-job-queue`;
  if (!queueId(queue)) runCf(["queues", "create", "--queue-name", queue]);
  runCf(["d1", "migrations", "apply", db.uuid, "--dir", join(workerDir, "migrations")]);
}

export function sendEvents(project: string, events: unknown[], sent: number, checkpoint: (sent: number) => void) {
  if (sent === events.length) return;
  const id = queueId(`${project}-job-queue`);
  if (!id) throw new Error("Queue not found. Run the resources phase first.");
  for (let i = sent; i < events.length; i += 50) {
    const messages = events.slice(i, i + 50).map(body => ({ body, content_type: "json" }));
    runCf(["queues", "messages", "bulk-push", "--queue-id", id, "--messages", JSON.stringify(messages)]);
    checkpoint(i + messages.length);
  }
}

export function publish(workDir: string, buildEnv: NodeJS.ProcessEnv, dryRun: boolean) {
  const preview = process.env.PREVIEW_NAME;
  const mode = preview ? "preview" : "production";
  runCf(["build", "--mode", mode], workerDir, buildEnv);
  const upload = preview ? ["workers", "versions", "create", "--preview-alias", preview] : ["deploy"];
  upload.push("--mode", mode, "--prebuilt");
  if (dryRun) {
    runCf([...upload, "--dry-run"], workerDir, buildEnv);
    return;
  }
  if (!preview) {
    runCf(upload, workerDir);
    return;
  }

  const report = join(workDir, "version.ndjson");
  runCf(upload, workerDir, { ...process.env, WRANGLER_OUTPUT_FILE_PATH: report });
  const version = readFileSync(report, "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).find(entry => entry.type === "version-upload");
  const url = version?.preview_alias_url;
  if (typeof url !== "string" || !url.startsWith("https://") || /[\r\n]/.test(url)) {
    throw new Error("cf did not return a preview alias URL");
  }
  console.log(`Preview: ${url}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `preview_url=${url}\n`);
}
