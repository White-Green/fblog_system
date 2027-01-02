import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const root = resolve(import.meta.dirname, "../..");
export const workerDir = join(root, "crates/cloudflare_workers");
export const cfPath = join(workerDir, "node_modules/.bin/cf");
const snapshotKey = "article_snapshot_zst";
const noSuchBucket = 10006;
const noSuchObject = 10007;

function runCf(args: string[], cwd = root, env = process.env) {
  execFileSync(cfPath, args, { cwd, env, stdio: "inherit" });
}

export async function connect(project: string, account_id: string) {
  if (!account_id) throw new Error("CLOUDFLARE_ACCOUNT_ID is required");
  const apiToken = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
  if (!apiToken) throw new Error("CLOUDFLARE_API_TOKEN is required");

  // Direct invocations can start before deploy.mts has installed dependencies.
  const { default: Cloudflare, NotFoundError } = await import("cloudflare");
  const client = new Cloudflare({ apiToken });
  const bucket = `${project}-blog-bucket`;
  const snapshotBucket = { account_id, bucket_name: bucket };
  const queue = `${project}-job-queue`;

  function missing(error: unknown, ...codes: number[]) {
    return error instanceof NotFoundError
      && error.errors.some(({ code }) => code !== undefined && codes.includes(code));
  }

  async function previousSnapshot() {
    try {
      const response = await client.r2.buckets.objects.get(snapshotKey, snapshotBucket);
      return zstdDecompressSync(await response.arrayBuffer()).toString();
    } catch (error) {
      if (missing(error, noSuchBucket, noSuchObject)) return "";
      throw error;
    }
  }

  async function saveSnapshot(file: string) {
    await client.r2.buckets.objects.upload(snapshotKey, readFileSync(file), snapshotBucket);
  }

  async function queueId() {
    for await (const item of client.queues.list({ account_id, page: 1, per_page: 100 })) {
      if (item.queue_name === queue) {
        if (!item.queue_id) throw new Error(`Missing queue ID for ${queue}`);
        return item.queue_id;
      }
    }
  }

  async function getOrCreateDatabase() {
    const name = `${project}-blog-db`;
    for await (const db of client.d1.database.list({ account_id, name })) {
      if (db.name === name) return db;
    }
    return client.d1.database.create({ account_id, name });
  }

  async function prepareResources() {
    const db = await getOrCreateDatabase();
    if (!db.uuid) throw new Error(`Missing database ID for ${project}-blog-db`);
    try {
      await client.r2.buckets.get(bucket, { account_id });
    } catch (error) {
      if (!missing(error, noSuchBucket)) throw error;
      await client.r2.buckets.create({ account_id, name: bucket });
    }
    if (!(await queueId())) {
      await client.queues.create({ account_id, queue_name: queue });
    }
    runCf(["d1", "migrations", "apply", db.uuid, "--dir", join(workerDir, "migrations")]);
  }

  async function sendEvents(events: unknown[], sent: number, checkpoint: (sent: number) => void) {
    if (sent === events.length) return;
    const id = await queueId();
    if (!id) throw new Error("Queue not found. Run the resources phase first.");
    for (let i = sent; i < events.length; i += 50) {
      const messages = events.slice(i, i + 50).map(body => ({ body, content_type: "json" as const }));
      // A lost response may mean the queue already accepted this batch.
      await client.queues.messages.bulkPush(id, { account_id, messages }, { maxRetries: 0 });
      checkpoint(i + messages.length);
    }
  }

  return { prepareResources, previousSnapshot, saveSnapshot, sendEvents };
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
