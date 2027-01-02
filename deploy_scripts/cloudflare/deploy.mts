#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { constants, zstdCompressSync } from "node:zlib";
import { cfPath, connect, publish, workerDir } from "./cloudflare.mts";
import type { Delivery } from "./validation.mts";

const prepare = ["build-worker", "resources"];
const release = ["build-site", "diff", "publish", "enqueue"];
const all = [...prepare, ...release];
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" } },
});
if (values.help) {
  console.log(`deploy.mts [all | prepare | release | <phase>...] [--dry-run]
  prepare: ${prepare.join(" ")}
  release: ${release.join(" ")}
  all (default): prepare + release

Set PROJECT_NAME and SITE_URL for the target, PREVIEW_NAME for a preview.
build-site reads ARTICLE_DATA_PATH, USER_DATA_PATH, BUILD_DATA_PATH and PUBLIC_KEY_PATH.
Relative input paths and DEPLOY_DIR are resolved from the caller's working directory.`);
  process.exit(0);
}
const preview = process.env.PREVIEW_NAME;
const mode = preview ? "preview" : "production";
const dryRun = values["dry-run"] ?? false;
const requested = positionals.length ? positionals : ["all"];
const phases = requested.flatMap(name => {
  if (name === "prepare") return prepare;
  if (name === "release") return release;
  if (name === "all") return all;
  if (!all.includes(name)) throw new Error(`Unknown phase: ${name}. See deploy.mts --help`);
  return [name];
}).filter(phase => {
  if (phase === "resources" || phase === "enqueue") return !preview && !dryRun;
  if (phase === "diff") return !dryRun;
  return true;
});
if (!phases.length) {
  console.log("No applicable phases for this preview or dry-run.");
  process.exit(0);
}

const root = resolve(import.meta.dirname, "../..");
const deployDir = resolve(process.env.DEPLOY_DIR || join(root, ".fblog-deploy"));
if (/[\r\n]/.test(deployDir)) throw new Error("Invalid DEPLOY_DIR");
const output = join(deployDir, preview ? `preview-${encodeURIComponent(preview)}` : mode);
mkdirSync(output, { recursive: true });
const workDir = mkdtempSync(join(output, "tmp-"));
const temporaryBuild = dryRun && phases.includes("publish");
const worker = join(temporaryBuild && phases.includes("build-worker") ? workDir : output, "build");
const entrypoint = join(worker, "worker/shim.mjs");
// A dry-run of a release must not replace a pending production delivery.
const site = join(temporaryBuild && phases.includes("build-site") ? workDir : output, "site");
const assets = join(site, "dist");
const eventsFile = join(site, "events.jsonl");
const nextSnapshot = join(site, "next.zst");
const stateFile = join(site, "delivery.json");

const buildEnv = { ...process.env };
for (const key of ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CF_ACCOUNT_ID", "GITHUB_OUTPUT"]) {
  delete buildEnv[key];
}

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

function siteUrl() {
  const url = required("SITE_URL");
  return `https://${new URL(/^https?:\/\//.test(url) ? url : `https://${url}`).hostname}`;
}

function buildWorker() {
  execFileSync(process.execPath, [join(import.meta.dirname, "build-worker.mts"), mode, worker],
    { cwd: workerDir, env: buildEnv, stdio: "inherit" });
}

function buildSite() {
  const publicKey = resolve(required("PUBLIC_KEY_PATH"));
  if (!statSync(publicKey).isFile()) throw new Error(`Expected a public key file: ${publicKey}`);
  const publicDir = inputDirectory("BUILD_DATA_PATH", "public");
  const env = {
    ...buildEnv,
    SITE_URL: siteUrl(),
    PUBLIC_KEY_FILE: publicKey,
    FBLOG_ARTICLES_URL: pathToFileURL(inputDirectory("ARTICLE_DATA_PATH", "contents/articles")).href,
    FBLOG_USERS_URL: pathToFileURL(inputDirectory("USER_DATA_PATH", "contents/users")).href,
  };
  execFileSync(process.execPath, [join(import.meta.dirname, "build-site.mts"), workDir, publicDir, mode],
    { cwd: root, env, stdio: "inherit" });
  // A new site invalidates the previous diff and publication receipt together.
  rmSync(site, { recursive: true, force: true });
  mkdirSync(site);
  renameSync(join(workDir, "dist"), assets);
  writeFileSync(join(site, "url"), env.SITE_URL);
}

const account = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || "";

function saveDelivery(state: Delivery) {
  const temporary = join(workDir, "delivery.json");
  writeFileSync(temporary, JSON.stringify(state));
  renameSync(temporary, stateFile);
}

async function readDelivery() {
  const { parseDelivery } = await import("./validation.mts");
  const state = parseDelivery(readFileSync(stateFile, "utf8"));
  if (state.project !== required("PROJECT_NAME") || state.account !== account) {
    throw new Error("The article diff belongs to a different Cloudflare account or project.");
  }
  return state;
}

function hash(tsv: string) {
  return createHash("sha256").update(tsv).digest("hex");
}

async function prepareResources() {
  const cloud = await connect(required("PROJECT_NAME"), account);
  await cloud.prepareResources();
}

async function calculateDiff() {
  if (!existsSync(assets)) throw new Error("Run build-site before diff.");
  const project = required("PROJECT_NAME");
  const articleDir = join(assets, "raw__/articles/ap");
  mkdirSync(articleDir, { recursive: true });
  const { diff, parseSnapshot, serializeSnapshot, snapshot } = await import("./snapshot.mts");
  const current = snapshot(articleDir);
  const cloud = await connect(project, account);
  const before = await cloud.previousSnapshot();
  const events = diff(parseSnapshot(before), current);
  rmSync(stateFile, { force: true });
  writeFileSync(eventsFile, events.map(event => JSON.stringify(event) + "\n").join(""));
  writeFileSync(nextSnapshot, zstdCompressSync(serializeSnapshot(current), {
    params: { [constants.ZSTD_c_compressionLevel]: 19 },
  }));
  saveDelivery({ project, account, base: hash(before), published: false, sent: 0 });
  console.log(`${events.length} article event(s): ${eventsFile}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `events_jsonl=${eventsFile}\n`);
}

async function publishSite() {
  required("PROJECT_NAME");
  if (!existsSync(entrypoint)) throw new Error("Run build-worker before publish.");
  if (!existsSync(assets)) throw new Error("Run build-site before publish.");
  if (readFileSync(join(site, "url"), "utf8") !== siteUrl()) {
    throw new Error("SITE_URL changed. Run build-site again.");
  }
  const delivery = !dryRun && existsSync(stateFile) ? await readDelivery() : undefined;
  await publish(workDir, { ...buildEnv, FBLOG_ASSETS_DIR: assets, FBLOG_WORKER_ENTRYPOINT: entrypoint }, dryRun);
  if (delivery && !preview) saveDelivery({ ...delivery, published: true });
}

async function enqueue() {
  if (!existsSync(stateFile)) throw new Error("Run diff and publish before enqueue.");
  const state = await readDelivery();
  if (!state.published) throw new Error("Run publish successfully before enqueue.");
  const { parseEvents } = await import("./validation.mts");
  const events = parseEvents(readFileSync(eventsFile, "utf8"), state.sent);
  const cloud = await connect(state.project, account);
  if (hash(await cloud.previousSnapshot()) !== state.base) {
    throw new Error("The R2 snapshot has changed since diff. Refusing to enqueue stale events.");
  }
  await cloud.sendEvents(events, state.sent, sent => saveDelivery({ ...state, sent }));
  await cloud.saveSnapshot(nextSnapshot);
  rmSync(stateFile);
}

const commands: Record<string, () => void | Promise<void>> = {
  "build-worker": buildWorker,
  resources: prepareResources,
  "build-site": buildSite,
  diff: calculateDiff,
  publish: publishSite,
  enqueue,
};

// A parent repository can update the submodule while keeping its old node_modules.
// Check the pinned versions using only Node built-ins, before loading any packages.
const require = createRequire(import.meta.url);
function installed(directory: string, name: string) {
  const manifest = join(directory, "node_modules", name, "package.json");
  return existsSync(manifest)
    && require(manifest).version === require(join(directory, "package.json")).devDependencies[name];
}

try {
  const needsCf = phases.includes("resources") || phases.includes("publish");
  const needsSdk = phases.some(phase => ["resources", "diff", "enqueue"].includes(phase));
  const needsValidation = phases.some(phase => ["diff", "publish", "enqueue"].includes(phase));
  if (
    phases.includes("build-site")
    || (needsCf && (!existsSync(cfPath) || !installed(workerDir, "cf")))
    || (needsSdk && !installed(root, "cloudflare"))
    || (needsValidation && !installed(root, "valibot"))
  ) {
    execFileSync("pnpm", ["install", "--frozen-lockfile", "--yes"], { cwd: root, env: buildEnv, stdio: "inherit" });
  }
  for (const phase of phases) {
    console.log(`[deploy] ${phase} (${mode})`);
    await commands[phase]();
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
