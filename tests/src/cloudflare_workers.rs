use reqwest::Client;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

pub struct CloudflareWorkers {
    client: Client,
    process: Child,
    port: u16,
}

impl CloudflareWorkers {
    pub fn new(client: Client) -> Self {
        let workspace_dir = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let cloudflare_workers_dir = workspace_dir.join("crates").join("cloudflare_workers");
        let port = 8788; // Use a different port than the in-memory server

        // cf requires a UUID even for local migrations. Use the same ID for the dev binding.
        let database_id = "00000000-0000-4000-8000-000000000001";
        let cf = || {
            let mut command = Command::new("pnpm");
            command
                .current_dir(&cloudflare_workers_dir)
                .args(["exec", "cf", "--mode", "test"])
                .env("FBLOG_TEST_DB_ID", database_id)
                .stdin(Stdio::null());
            command
        };
        let status = cf().args(["d1", "migrations", "apply", database_id, "--local"]).status().unwrap();
        assert!(status.success(), "cf d1 migrations apply exited with status {status}");

        let process = cf()
            .args(["dev", "--", "--port", &port.to_string(), "--local", "--inspector-port", "0"])
            .spawn()
            .unwrap();

        Self { client, process, port }
    }

    pub async fn server_started(&mut self) -> bool {
        if let Some(code) = self.process.try_wait().unwrap() {
            panic!("cf dev exited with status {code}");
        }
        if let Ok(Ok(response)) =
            tokio::time::timeout(Duration::from_secs(1), self.client.get(format!("http://localhost:{}/", self.port)).send()).await
        {
            return response.status().is_success();
        }
        false
    }

    pub async fn test_endpoint(&self) -> reqwest::Response {
        self.client.get(format!("http://localhost:{}/test", self.port)).send().await.unwrap()
    }
}

impl Drop for CloudflareWorkers {
    fn drop(&mut self) {
        self.process.kill().unwrap();
    }
}
