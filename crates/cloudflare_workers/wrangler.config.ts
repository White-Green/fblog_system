import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig(({ mode }) => {
  const types = { generate: false };
  if (mode === "test") {
    return {
      types,
      assetsDirectory: "../../test_config/test_data/cloudflare_workers",
      build: { command: "worker-build --no-default-features --features test" },
    };
  }
  return {
    types,
    assetsDirectory: process.env.FBLOG_ASSETS_DIR ?? "../../dist",
    build: process.env.FBLOG_WORKER_ENTRYPOINT ? undefined : {
      command: `node ../../deploy_scripts/cloudflare/build-worker.mts ${mode === "preview" ? "preview" : "production"}`,
    },
  };
});
