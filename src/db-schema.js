import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { DatabaseOperationError } from "./db-lock.js";

export const migrationDirectory = new URL("./migrations/", import.meta.url);

export function schemaState(db, directory = migrationDirectory) {
  const files = readdirSync(directory)
    .filter((name) => /^\d+_.+\.sql$/.test(name))
    .sort();
  if (!files.length)
    throw new DatabaseOperationError("Release has no migration files");
  const applied = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'",
    )
    .get()
    ? db
        .prepare("SELECT name FROM schema_migrations ORDER BY name")
        .all()
        .map((row) => row.name)
    : [];
  if (applied.some((name, index) => name !== files[index]))
    throw new DatabaseOperationError(
      "Database migrations are incompatible with this release. Refusing startup or rollback.",
    );
  return { applied, pending: files.slice(applied.length) };
}

export function databaseIdentity(db, environment, { initialize = false } = {}) {
  const identityTable = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='splitly_installation'",
    )
    .get();
  const identity =
    identityTable &&
    db
      .prepare(
        "SELECT environment, instance FROM splitly_installation WHERE id=1",
      )
      .get();
  if (identityTable || !["development", "test"].includes(environment)) {
    if (
      identity?.environment === environment &&
      /^[0-9a-f-]{36}$/.test(identity.instance)
    )
      return identity;
    if (
      identityTable ||
      !initialize ||
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1",
        )
        .get()
    )
      throw new DatabaseOperationError(
        "Database belongs to another environment or is an unmarked existing database.",
      );
    db.exec(`CREATE TABLE splitly_installation (
      id INTEGER PRIMARY KEY CHECK (id=1), environment TEXT NOT NULL, instance TEXT NOT NULL
    ) STRICT`);
    const instance = randomUUID();
    db.prepare("INSERT INTO splitly_installation VALUES (1,?,?)").run(
      environment,
      instance,
    );
    return { environment, instance };
  }
  return { environment, instance: null };
}

export function verifyDatabase(db) {
  if (
    db
      .prepare("PRAGMA integrity_check")
      .all()
      .some((row) => row.integrity_check !== "ok") ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw new DatabaseOperationError(
      "SQLite integrity or foreign key verification failed",
    );
}
