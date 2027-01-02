import { execFileSync } from "node:child_process";

const [mode, outDir] = process.argv.slice(2);
const args = ["--release"];
if (outDir) args.push("--out-dir", outDir);
if (mode === "preview") args.push("--no-default-features", "--features", "preview");
execFileSync("worker-build", args, { stdio: "inherit" });
