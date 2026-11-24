import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import session from "express-session";

export function transaction(db, work, { readOnly = false } = {}) {
  db.exec(readOnly ? "BEGIN DEFERRED" : "BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function openDatabase(path) {
  if (path !== ":memory:")
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    db.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY) STRICT",
    );
    const directory = new URL("./migrations/", import.meta.url);
    const files = readdirSync(directory)
      .filter((file) => file.endsWith(".sql"))
      .sort();
    transaction(db, () => {
      const applied = db.prepare(
        "SELECT 1 FROM schema_migrations WHERE name = ?",
      );
      const record = db.prepare(
        "INSERT INTO schema_migrations (name) VALUES (?)",
      );
      for (const file of files) {
        if (applied.get(file)) continue;
        db.exec(readFileSync(new URL(file, directory), "utf8"));
        record.run(file);
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class SQLiteSessions extends session.Store {
  constructor(db) {
    super();
    this.db = db;
  }

  run(callback, work) {
    let result;
    try {
      result = work();
    } catch (error) {
      queueMicrotask(() => callback(error));
      return;
    }
    queueMicrotask(() => callback(null, result));
  }

  get(id, callback) {
    this.run(callback, () => {
      const row = this.db
        .prepare(
          "SELECT data FROM sessions WHERE id = ? AND expires_at > ? AND data IS NOT NULL",
        )
        .get(id, Date.now());
      return row ? JSON.parse(row.data) : null;
    });
  }

  set(id, data, callback) {
    this.run(callback, () => {
      this.db
        .prepare("DELETE FROM sessions WHERE expires_at <= ?")
        .run(Date.now());
      this.db
        .prepare(
          `INSERT INTO sessions VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at
        WHERE sessions.data IS NOT NULL`,
        )
        .run(id, JSON.stringify(data), Date.parse(data.cookie.expires));
    });
  }

  touch(id, data, callback) {
    this.run(callback, () => {
      this.db
        .prepare(
          "UPDATE sessions SET expires_at = ? WHERE id = ? AND expires_at > ?",
        )
        .run(Date.parse(data.cookie.expires), id, Date.now());
    });
  }

  destroy(id, callback) {
    this.run(callback, () =>
      this.db
        .prepare(
          `INSERT INTO sessions (id, data, expires_at) VALUES (?, NULL, ?)
      ON CONFLICT(id) DO UPDATE SET data = NULL, expires_at = excluded.expires_at`,
        )
        .run(id, Date.now() + 12 * 60 * 60 * 1000),
    );
  }
}
