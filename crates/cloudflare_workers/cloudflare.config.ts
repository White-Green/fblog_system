import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig(({ mode }) => {
  const name = process.env.PROJECT_NAME;
  if (!name) throw new Error("PROJECT_NAME is required");

  const worker = {
    name,
    entrypoint: process.env.FBLOG_WORKER_ENTRYPOINT ?? "./build/worker/shim.mjs",
    compatibilityDate: "2025-06-07",
    workersDev: false,
    previewUrls: true,
    observability: { logs: { enabled: true } },
    env: { ASSETS: bindings.assets() },
  };
  if (mode === "preview") return { worker };

  const site = process.env.SITE_URL;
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
        URL: bindings.text(`https://${hostname}`),
        BLOG_DB: bindings.d1({ name: `${name}-blog-db` }),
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
