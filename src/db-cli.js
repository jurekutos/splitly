import { loadConfig, ConfigurationError } from "./config.js";
import { DatabaseOperationError } from "./db-lock.js";
import {
  backupDatabase,
  checkDatabase,
  migrateDatabase,
  restoreDatabase,
} from "./db-operations.js";

try {
  const config = loadConfig();
  const [action, file, confirm, extra] = process.argv.slice(2);
  if (action === "backup" && file === undefined)
    console.log("Verified backup: " + (await backupDatabase(config)));
  else if (action === "check" && file === undefined) {
    const result = checkDatabase(config);
    console.log(
      result.applied.length +
        " applied migrations, " +
        result.pending.length +
        " pending. Integrity checks passed.",
    );
    if (result.pending.length) process.exitCode = 1;
  } else if (action === "migrate" && file === undefined) {
    const result = await migrateDatabase(config);
    console.log(
      result.applied.length + " migrations applied. Integrity checks passed.",
    );
    if (result.backup)
      console.log("Verified pre-migration backup: " + result.backup);
  } else if (
    action === "restore" &&
    file &&
    confirm?.startsWith("--confirm=") &&
    !extra
  ) {
    const result = await restoreDatabase(
      config,
      file,
      confirm.slice("--confirm=".length),
    );
    console.log(
      "Database restored and verified (" + result.migrations + " migrations).",
    );
    if (result.rollback)
      console.log("Previous database preserved: " + result.rollback);
  } else
    throw new DatabaseOperationError(
      "Usage: check | backup | migrate | restore <file> --confirm=<environment>",
    );
} catch (error) {
  console.error(
    error instanceof DatabaseOperationError ||
      error instanceof ConfigurationError
      ? error.message
      : "Database operation failed (" +
          (error.code || "unexpected error") +
          ").",
  );
  process.exitCode = 1;
}
