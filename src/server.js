import { once } from "node:events";
import { createApp } from "./app.js";
import { ConfigurationError, loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { logEvent } from "./diagnostics.js";
import { cleanupCsvDrafts } from "./import-drafts.js";
import { createMailer } from "./mail.js";

let db;
let ready = false;
let startup = "configuration";
try {
  const config = loadConfig();
  startup = "database";
  db = openDatabase(config.databasePath);
  cleanupCsvDrafts(db);
  startup = "application";
  const app = await createApp({
    config,
    db,
    mail: createMailer(config),
    isReady: () => ready,
  });
  startup = "listen";
  const server = app.listen(config.port, config.host);
  await once(server, "listening");
  ready = true;
  logEvent(console, "info", "server_ready", { port: config.port });

  const maintenance = setInterval(() => {
    try {
      cleanupCsvDrafts(db);
    } catch {
      logEvent(console, "error", "csv_draft_cleanup_failed");
    }
  }, 5 * 60_000);
  maintenance.unref();

  function shutdown() {
    if (!ready) return;
    ready = false;
    clearInterval(maintenance);
    const deadline = setTimeout(() => {
      logEvent(console, "error", "shutdown_timeout");
      server.closeAllConnections();
      process.exit(1);
    }, 10_000);
    deadline.unref();
    server.close((error) => {
      clearTimeout(deadline);
      try {
        db.close();
        if (error) throw error;
      } catch {
        process.exitCode = 1;
        logEvent(console, "error", "shutdown_failed");
      }
    });
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, shutdown);
} catch (error) {
  db?.close();
  logEvent(console, "error", "startup_failed", {
    stage: startup,
    ...(error instanceof ConfigurationError ? { reason: error.message } : {}),
  });
  process.exitCode = 1;
}
