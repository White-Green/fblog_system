import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig(({ mode }) => ({
  assetsDirectory: process.env.FBLOG_ASSETS_DIR ?? "../../dist",
  types: { generate: false },
  build: {
    command: mode === "preview"
      ? "worker-build --release --no-default-features --features preview"
      : "worker-build --release",
  },
}));
