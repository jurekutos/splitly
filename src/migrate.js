import { loadConfig } from "./config.js";
import { migrateDatabase } from "./db-operations.js";

try {
  const result = await migrateDatabase(loadConfig());
  if (result.backup)
    console.log("Verified pre-migration backup: " + result.backup);
  console.log("Splitly database migrations applied and verified.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
