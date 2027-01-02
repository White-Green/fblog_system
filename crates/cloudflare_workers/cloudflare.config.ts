import { readFileSync } from "node:fs";
import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig(({ mode }) => {
  const test = mode === "test";
  const name = test ? "test" : process.env.PROJECT_NAME;
  if (!name) throw new Error("PROJECT_NAME is required");

  const worker = {
    name,
    entrypoint: (!test && process.env.FBLOG_WORKER_ENTRYPOINT) || "./build/worker/shim.mjs",
    compatibilityDate: "2025-06-07",
    workersDev: false,
    previewUrls: true,
    observability: { logs: { enabled: true } },
    env: { ASSETS: bindings.assets() },
  };
  if (mode === "preview") return { worker };

  const site = test ? "https://local.test" : process.env.SITE_URL;
  if (!site) throw new Error("SITE_URL is required");
  const { hostname } = new URL(/^https?:\/\//.test(site) ? site : `https://${site}`);
  const queue = `${name}-job-queue`;
  return {
    worker: {
      ...worker,
      // Preserve dashboard variables (including Access settings) and secrets on upload.
      unsafe: {
        metadata: { keep_bindings: ["plain_text", "json", "secret_text", "secret_key"] },
      },
      env: {
        ...worker.env,
        ...(test && {
          PRIVATE_KEY_PEM: bindings.text(readFileSync(new URL("../../test_config/private-key-for-test.pem", import.meta.url), "utf8")),
        }),
        URL: bindings.text(`https://${hostname}`),
        BLOG_DB: bindings.d1({
          name: `${name}-blog-db`,
          id: test ? process.env.FBLOG_TEST_DB_ID : undefined,
        }),
        R2_BUCKET: bindings.r2({ name: `${name}-blog-bucket` }),
        JOB_QUEUE: bindings.queue({ name: queue }),
      },
      triggers: [
        triggers.fetch({ pattern: `${hostname}/*` }),
        triggers.queue({ name: queue, maxBatchSize: 10, maxBatchTimeout: 30 }),
      ],
    },
  };
});
