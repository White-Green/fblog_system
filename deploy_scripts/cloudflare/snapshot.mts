import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { type ArticleEvent, parseAuthor, parseSnapshotRow } from "./validation.mts";

type Article = { author: string; hash: string };
type Snapshot = Map<string, Article>;

export function snapshot(directory: string): Snapshot {
  const articles: Snapshot = new Map();
  for (const file of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    // Include jq's trailing newline and exact JSON encoding to match snapshots already in R2.
    const canonical = execFileSync("jq", ["-cS", "del(.updated)", path], { maxBuffer: 32 * 1024 * 1024 });
    const slug = relative(directory, path).replace(/\.json$/, "");
    articles.set(slug, {
      author: parseAuthor(canonical.toString(), path),
      hash: createHash("sha256").update(canonical).digest("hex"),
    });
  }
  return articles;
}

export function parseSnapshot(tsv: string): Snapshot {
  const articles: Snapshot = new Map();
  for (const [index, line] of tsv.split("\n").entries()) {
    if (!line) continue;
    const [slug, author, hash] = parseSnapshotRow(line, index + 1);
    if (articles.has(slug)) throw new Error(`Duplicate slug in R2 article snapshot line ${index + 1}`);
    articles.set(slug, { author, hash });
  }
  return articles;
}

export function serializeSnapshot(articles: Snapshot): string {
  return [...articles.keys()].sort().map(slug => {
    const { author, hash } = articles.get(slug)!;
    return `${slug}\t${author}\t${hash}\n`;
  }).join("");
}

export function diff(before: Snapshot, after: Snapshot) {
  const events: ArticleEvent[] = [];
  for (const slug of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const previous = before.get(slug);
    const current = after.get(slug);
    if (!previous) events.push({ event_type: "DeliveryNewArticleToAll", slug });
    else if (!current) events.push({ event_type: "DeliveryDeleteArticleToAll", slug, author: previous.author });
    else if (previous.hash !== current.hash) events.push({ event_type: "DeliveryUpdateArticleToAll", slug });
  }
  return events;
}
