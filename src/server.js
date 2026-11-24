import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { createMailer } from "./mail.js";

const config = loadConfig();
const db = openDatabase(config.databasePath);
const app = await createApp({ config, db, mail: createMailer(config) });
const server = app.listen(config.port, config.host, () =>
  console.log("Splitly available at " + config.origin),
);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => db.close()));
}
