// This process builds user-supplied site content without Cloudflare credentials.
import { cpSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { build } from "astro";

const [workDir, prebuiltSite, mode] = process.argv.slice(2);
let publicDir = prebuiltSite;
if (mode === "production") {
  publicDir = join(workDir, "public");
  cpSync(prebuiltSite, publicDir, { recursive: true, dereference: true });
  for (const kind of ["articles", "users"]) {
    const source = join(publicDir, kind);
    const html = join(publicDir, "raw__", kind, "html");
    mkdirSync(source, { recursive: true });
    mkdirSync(html, { recursive: true });
    for (const name of readdirSync(source)) {
      if (name !== "index.html") renameSync(join(source, name), join(html, name));
    }
    for (const file of readdirSync(html, { recursive: true, withFileTypes: true })) {
      if (file.isFile() && file.name === "index.html" && file.parentPath !== html) {
        renameSync(join(file.parentPath, file.name), file.parentPath + ".html");
      }
    }
  }
}

await build({
  publicDir,
  outDir: join(workDir, "dist"),
  cacheDir: join(workDir, "astro-cache"),
});
