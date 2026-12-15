import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { openDatabase } from "./db.js";
import { databaseFile } from "./environment.js";
import { DatabaseOperationError, lockDatabase } from "./db-lock.js";
import { databaseIdentity, schemaState, verifyDatabase } from "./db-schema.js";

function inspect(db, environment) {
  const identity = databaseIdentity(db, environment);
  const schema = schemaState(db);
  if (!schema.applied.length)
    throw new DatabaseOperationError("No initialized Splitly schema");
  verifyDatabase(db);
  return { ...identity, ...schema };
}

function readonly(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
    throw new DatabaseOperationError(
      "Database or backup must be an existing regular file",
    );
  return new DatabaseSync(path, { readOnly: true, timeout: 5000 });
}

export function checkDatabase(config) {
  const db = readonly(config.databasePath);
  try {
    return inspect(db, config.environment);
  } finally {
    db.close();
  }
}

function fileSync(path) {
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function sidecars(path) {
  return ["-wal", "-shm", "-journal"].some((suffix) =>
    lstatSync(path + suffix, { throwIfNoEntry: false }),
  );
}

function temporaryPath(directory) {
  const path = join(directory, ".splitly-" + randomUUID() + ".partial");
  closeSync(openSync(path, "wx", 0o600));
  return path;
}

async function makeSnapshot(source, path, environment, compatible = true) {
  await backup(source, path, { rate: 128 });
  const copy = new DatabaseSync(path, { timeout: 5000 });
  try {
    if (
      copy.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete"
    )
      throw new DatabaseOperationError("Backup is not self-contained");
    if (compatible) inspect(copy, environment);
    else {
      databaseIdentity(copy, environment);
      verifyDatabase(copy);
    }
  } finally {
    copy.close();
  }
  if (sidecars(path))
    throw new DatabaseOperationError("Unexpected SQLite backup sidecars");
  fileSync(path);
}

function backupFolder(config) {
  if (!config.backupDirectory)
    throw new DatabaseOperationError("Set BACKUP_DIRECTORY");
  mkdirSync(config.backupDirectory, { recursive: true, mode: 0o700 });
  return config.backupDirectory;
}

async function publishBackup(
  config,
  source,
  identity,
  { rollback = false } = {},
) {
  const directory = backupFolder(config);
  const tag =
    identity.instance ||
    createHash("sha256").update(config.databasePath).digest("hex").slice(0, 24);
  const kind = rollback ? "rollback" : "backup";
  const prefix =
    "splitly-" + identity.environment + "-" + tag + "-" + kind + "-";
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  const name = prefix + stamp + "-" + randomUUID() + ".sqlite";
  const output = join(directory, name);
  const temporary = temporaryPath(directory);
  try {
    await makeSnapshot(source, temporary, config.environment, !rollback);
    linkSync(temporary, output);
  } finally {
    unlinkSync(temporary);
  }
  if (!rollback) {
    const older = readdirSync(directory)
      .filter(
        (file) =>
          file !== name &&
          file.startsWith(prefix) &&
          /^\d{8}T\d{9}Z-[\da-f-]{36}\.sqlite$/.test(
            file.slice(prefix.length),
          ) &&
          lstatSync(join(directory, file), { throwIfNoEntry: false })?.isFile(),
      )
      .sort()
      .reverse();
    for (const file of older.slice(config.backupKeep - 1))
      unlinkSync(join(directory, file));
  }
  return output;
}

export async function backupDatabase(config) {
  const unlock = lockDatabase(config.databasePath, "backup");
  try {
    const source = readonly(config.databasePath);
    try {
      const identity = databaseIdentity(source, config.environment);
      if (!schemaState(source).applied.length)
        throw new DatabaseOperationError("No initialized Splitly schema");
      return await publishBackup(config, source, identity);
    } finally {
      source.close();
    }
  } finally {
    unlock();
  }
}

export async function migrateDatabase(config) {
  const unlock = lockDatabase(config.databasePath);
  try {
    let saved = null;
    if (existsSync(config.databasePath) && checkDatabase(config).pending.length)
      saved = await backupDatabase(config);
    const db = openDatabase(config.databasePath, {
      environment: config.environment,
    });
    try {
      return { ...inspect(db, config.environment), backup: saved };
    } finally {
      db.close();
    }
  } finally {
    unlock();
  }
}

export async function restoreDatabase(config, file, confirmation) {
  if (
    !["production", "staging"].includes(config.environment) ||
    confirmation !== config.environment
  )
    throw new DatabaseOperationError(
      "Restore requires a staging or production profile and --confirm=<environment>.",
    );
  const sourcePath = databaseFile(resolve(file), config.environment);
  if (sourcePath === config.databasePath || sidecars(sourcePath))
    throw new DatabaseOperationError(
      "Restore requires a standalone backup file, separate from the active database.",
    );
  const unlock = lockDatabase(config.databasePath);
  try {
    const unlockBackup = lockDatabase(config.databasePath, "backup");
    try {
      const source = readonly(sourcePath);
      try {
        const identity = inspect(source, config.environment);
        const temporary = temporaryPath(dirname(config.databasePath));
        try {
          await makeSnapshot(source, temporary, config.environment);
          let rollback = null;
          if (existsSync(config.databasePath)) {
            const active = new DatabaseSync(config.databasePath, {
              timeout: 5000,
            });
            try {
              // An incompatible schema can be preserved as a rollback snapshot,
              // but the replacement must be compatible with this release.
              const current = databaseIdentity(active, config.environment);
              if (current.instance !== identity.instance)
                throw new DatabaseOperationError(
                  "Backup belongs to a different Splitly installation.",
                );
              const checkpoint = active
                .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
                .get();
              if (checkpoint.busy)
                throw new DatabaseOperationError(
                  "SQLite is in use. Stop all database writers before restoring.",
                );
              rollback = await publishBackup(config, active, current, {
                rollback: true,
              });
            } finally {
              active.close();
            }
          }
          if (sidecars(config.databasePath))
            throw new DatabaseOperationError(
              "SQLite sidecars are still present. Restore stopped without replacing the database.",
            );
          renameSync(temporary, config.databasePath);
          return { rollback, migrations: identity.applied.length };
        } finally {
          if (existsSync(temporary)) unlinkSync(temporary);
        }
      } finally {
        source.close();
      }
    } finally {
      unlockBackup();
    }
  } finally {
    unlock();
  }
}
