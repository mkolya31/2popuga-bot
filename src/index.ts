import { loadConfig } from "./config.js";
import { openDatabase } from "./database/sqlite.js";
import { startApplication } from "./runtime.js";

async function main() {
  const config = loadConfig();
  const starting = startApplication(config, openDatabase(config.databasePath));
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    void starting.then(app => app.shutdown()).catch(error => {
      console.error("Application shutdown failed", error);
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await starting;
  console.log(`HTTP server is listening on port ${config.port}`);
}

void main().catch((error: unknown) => {
  console.error("Application failed to start", error);
  process.exitCode = 1;
});
