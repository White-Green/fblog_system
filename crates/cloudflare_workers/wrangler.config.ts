import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig(({ mode }) => ({
  assetsDirectory: process.env.FBLOG_ASSETS_DIR ?? "../../dist",
  types: { generate: false },
  build: process.env.FBLOG_WORKER_ENTRYPOINT ? undefined : {
    command: `node ../../deploy_scripts/cloudflare/build-worker.mts ${mode === "preview" ? "preview" : "production"}`,
  },
}));
