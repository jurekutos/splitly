import { mkdirSync, rmdirSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

export class DatabaseOperationError extends Error {}

export function lockDatabase(path, purpose = "writer") {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".splitly-" + purpose + ".lock";
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST")
      throw new DatabaseOperationError(
        "Database " +
          purpose +
          " lock is held. Stop the service or finish the other operation first.",
      );
    throw error;
  }
  const owner = join(lock, "pid");
  try {
    writeFileSync(owner, String(process.pid), { mode: 0o600, flag: "wx" });
  } catch (error) {
    rmdirSync(lock);
    throw error;
  }
  return () => {
    unlinkSync(owner);
    rmdirSync(lock);
  };
}
