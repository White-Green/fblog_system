import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { diff, parseSnapshot, serializeSnapshot, snapshot } from "./snapshot.mts";

const root = resolve(import.meta.dirname, "../..");
const workerDir = join(root, "crates/cloudflare_workers");
const cf = join(workerDir, "node_modules/.bin/cf");
const snapshotKey = "article_snapshot_zst";
const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function inputDirectory(name: string, fallback: string): string {
  const path = resolve(process.env[name] || join(root, fallback));
  if (!statSync(path).isDirectory()) throw new Error(`${name} must be a directory: ${path}`);
  return path;
}

function runCf(args: string[], env = process.env) {
  execFileSync(cf, args, { cwd: workerDir, env, stdio: "inherit" });
}

function cfJson<T>(...args: string[]): T {
  return JSON.parse(execFileSync(cf, args, {
    cwd: workerDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  }));
}

function previousSnapshot(bucket: string, workDir: string) {
  const path = join(workDir, "previous.zst");
  const file = openSync(path, "w");
  try {
    const result = spawnSync(cf, ["r2", "objects", "get", snapshotKey, "--bucket-name", bucket], {
      cwd: workerDir, encoding: "utf8", stdio: ["ignore", file, "pipe"],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      // A missing bucket (10006) or object (10007) is expected on the first deploy.
      if (result.stderr.includes("404 Not Found") && /\[(10006|10007)\]/.test(result.stderr)) {
        return parseSnapshot("");
      }
      throw new Error(`Cannot read the previous snapshot: ${result.stderr}`);
    }
  } finally {
    closeSync(file);
  }
  return parseSnapshot(zstdDecompressSync(readFileSync(path)).toString());
}

function migrateDatabase(name: string) {
  type Database = { name: string; uuid: string };
  const existing = cfJson<Database[]>("d1", "list", "--name", name).find(db => db.name === name);
  const db = existing ?? cfJson<Database>("d1", "create", "--name", name);
  runCf(["d1", "migrations", "apply", db.uuid]);
}

function queueId(name: string): string {
  type Queue = { queue_name: string; queue_id: string };
  for (let page = 1; ; page++) {
    const queues = cfJson<Queue[]>("queues", "list", "--per-page", "100", "--page", String(page));
    const match = queues.find(queue => queue.queue_name === name);
    if (match) return match.queue_id;
    if (queues.length < 100) throw new Error(`Queue not found: ${name}`);
  }
}

function deploy(workDir: string) {
  const project = required("PROJECT_NAME");
  const site = required("SITE_URL");
  const publicKey = resolve(required("PUBLIC_KEY_PATH"));
  if (!statSync(publicKey).isFile()) throw new Error(`Expected a public key file: ${publicKey}`);
  const articles = inputDirectory("ARTICLE_DATA_PATH", "contents/articles");
  const users = inputDirectory("USER_DATA_PATH", "contents/users");
  const publicDir = inputDirectory("BUILD_DATA_PATH", "public");
  const preview = process.env.PREVIEW_NAME;
  const mode = preview ? "preview" : "production";
  const assetsDir = join(workDir, "dist");
  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SITE_URL: `https://${new URL(/^https?:\/\//.test(site) ? site : `https://${site}`).hostname}`,
    PUBLIC_KEY_FILE: publicKey,
    FBLOG_ARTICLES_URL: pathToFileURL(articles).href,
    FBLOG_USERS_URL: pathToFileURL(users).href,
    FBLOG_ASSETS_DIR: assetsDir,
  };
  for (const key of ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CF_ACCOUNT_ID", "GITHUB_OUTPUT"]) {
    delete buildEnv[key];
  }
  const buildOptions = { cwd: root, env: buildEnv, stdio: "inherit" } as const;
  execFileSync("pnpm", ["install", "--frozen-lockfile", "--yes"], buildOptions);
  execFileSync(process.execPath, [join(import.meta.dirname, "build-site.mts"), workDir, publicDir, mode], buildOptions);
  runCf(["build", "--mode", mode], buildEnv);

  const upload = preview ? ["workers", "versions", "create", "--preview-alias", preview] : ["deploy"];
  upload.push("--mode", mode, "--prebuilt");
  if (values["dry-run"]) {
    runCf([...upload, "--dry-run"], buildEnv);
    return;
  }

  const bucket = `${project}-blog-bucket`;
  const articleDir = join(assetsDir, "raw__/articles/ap");
  mkdirSync(articleDir, { recursive: true });
  const current = snapshot(articleDir);
  const events = diff(previousSnapshot(bucket, workDir), current);
  const eventsFile = join(root, "events.jsonl");
  writeFileSync(eventsFile, events.map(event => JSON.stringify(event) + "\n").join(""));
  console.log(`${events.length} article event(s): ${eventsFile}`);

  if (preview) {
    const report = join(workDir, "version.ndjson");
    runCf(upload, { ...process.env, WRANGLER_OUTPUT_FILE_PATH: report });
    const version = readFileSync(report, "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).find(entry => entry.type === "version-upload");
    const url = version?.preview_alias_url;
    if (typeof url !== "string" || !url.startsWith("https://") || /[\r\n]/.test(url)) {
      throw new Error("cf did not return a preview alias URL");
    }
    console.log(`Preview: ${url}`);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `preview_url=${url}\nevents_jsonl=${eventsFile}\n`);
    }
    return;
  }

  migrateDatabase(`${project}-blog-db`);
  runCf(upload);
  if (events.length) {
    const id = queueId(`${project}-job-queue`);
    for (let i = 0; i < events.length; i += 50) {
      const messages = events.slice(i, i + 50).map(body => ({ body, content_type: "json" }));
      runCf(["queues", "messages", "bulk-push", "--queue-id", id, "--messages", JSON.stringify(messages)]);
    }
  }
  // Only advance the snapshot once every event batch has been accepted.
  const file = join(workDir, "next.zst");
  writeFileSync(file, zstdCompressSync(serializeSnapshot(current), {
    params: { [constants.ZSTD_c_compressionLevel]: 19 },
  }));
  runCf(["r2", "objects", "put", snapshotKey, "--bucket-name", bucket, "--file", file]);
}

const workDir = mkdtempSync(join(tmpdir(), "fblog-deploy-"));
try {
  deploy(workDir);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
