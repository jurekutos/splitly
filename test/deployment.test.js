import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  readdirSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { lockDatabase } from "../src/db-lock.js";
import {
  backupDatabase,
  checkDatabase,
  migrateDatabase,
  restoreDatabase,
} from "../src/db-operations.js";
import { databaseIdentity, migrationDirectory } from "../src/db-schema.js";
import { createMailer } from "../src/mail.js";

function fixture(t, environment = "production") {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, "splitly-release-test-"));
  t.after(() => {
    const target = realpathSync(dir);
    assert.equal(dirname(target), parent);
    rmSync(target, { recursive: true, force: true });
  });
  const env = {
    NODE_ENV: "production",
    SPLITLY_ENV: environment,
    APP_URL: "https://splitly.example.test",
    SESSION_SECRET: (environment + "-test-secret-").repeat(3),
    SMTP_URL: "smtp://smtp.example.test:587",
    MAIL_FROM: "robot@example.test",
    STAGING_MAIL_ALLOWLIST: "tester@example.test",
    DATABASE_PATH: join(dir, "state", "splitly.sqlite"),
    BACKUP_DIRECTORY: join(dir, "backup"),
    BACKUP_KEEP: "2",
  };
  return { dir, env, config: loadConfig(env) };
}

function addAccount(db, n) {
  db.prepare(
    "INSERT INTO users(name,email,password_hash,created_at,updated_at) VALUES (?,?,?,?,?)",
  ).run("Fixture " + n, "fixture" + n + "@example.test", "unused", 1, 1);
}

function accounts(db) {
  return db.prepare("SELECT count(*) AS n FROM users").get().n;
}

function readSnapshot(file, query) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

test("isolated profiles reject public paths, unmarked local data and another environment's database", async (t) => {
  const { env, config } = fixture(t, "staging");
  const dev = join(dirname(config.databasePath), "dev.sqlite");
  assert.throws(
    () => loadConfig({ ...env, DATABASE_PATH: "./data/splitly.sqlite" }),
    /absolute/,
  );
  assert.throws(
    () =>
      loadConfig({ ...env, BACKUP_DIRECTORY: join(process.cwd(), "public") }),
    /outside/,
  );
  assert.throws(
    () => loadConfig({ ...env, STAGING_MAIL_ALLOWLIST: "" }),
    /ALLOWLIST/,
  );
  assert.throws(
    () => loadConfig({ ...env, NODE_ENV: "development" }),
    /NODE_ENV/,
  );
  const old = openDatabase(dev);
  addAccount(old, 1);
  old.close();
  assert.throws(
    () => openDatabase(dev, { environment: "staging" }),
    /unmarked/,
  );
  assert.equal(readSnapshot(dev, accounts), 1);
  const prod = openDatabase(config.databasePath, { environment: "production" });
  addAccount(prod, 2);
  prod.close();
  assert.throws(
    () =>
      openDatabase(config.databasePath, { environment: config.environment }),
    /another environment/,
  );
  assert.equal(readSnapshot(config.databasePath, accounts), 1);
  const staging = openDatabase(
    join(dirname(config.databasePath), "stage.sqlite"),
    { environment: "staging" },
  );
  try {
    assert.equal(accounts(staging), 0);
    const app = await createApp({
      config,
      db: staging,
      mail: createMailer(config),
    });
    await request(app)
      .get("/")
      .expect(200)
      .expect(/Testno okolje/);
    // A non-allowlisted recipient must return without attempting SMTP.
    await createMailer(config)({
      email: "outside@example.test",
      purpose: "verify",
      locale: "en",
      token: "test",
    });
  } finally {
    staging.close();
  }
});

test("production initializes an empty healthy WAL database and repeated startup preserves data", async (t) => {
  const { config } = fixture(t);
  let db = openDatabase(config.databasePath, {
    environment: config.environment,
    allowUpgrade: false,
  });
  try {
    for (const table of ["users", "groups", "expenses", "settlements"])
      assert.equal(db.prepare("SELECT count(*) AS n FROM " + table).get().n, 0);
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
    assert.equal(checkDatabase(config).pending.length, 0);
    assert.equal(
      checkDatabase(config).applied.length,
      readdirSync(new URL("../src/migrations/", import.meta.url)).filter(
        (file) => file.endsWith(".sql"),
      ).length,
    );
    const app = await createApp({ config, db, mail: () => {} });
    await request(app).get("/readyz").expect(200, { status: "ready" });
    addAccount(db, 1);
  } finally {
    db.close();
  }
  db = openDatabase(config.databasePath, {
    environment: config.environment,
    allowUpgrade: false,
  });
  try {
    assert.equal(accounts(db), 1);
  } finally {
    db.close();
  }
});

test("online backup excludes uncommitted WAL writes and retention preserves a verified copy", async (t) => {
  const { config } = fixture(t);
  const unlock = lockDatabase(config.databasePath);
  const db = openDatabase(config.databasePath, {
    environment: config.environment,
  });
  try {
    addAccount(db, 1);
    db.exec("BEGIN IMMEDIATE");
    addAccount(db, 2);
    const first = await backupDatabase(config);
    assert.equal(readSnapshot(first, accounts), 1);
    db.exec("COMMIT");
    const second = await backupDatabase(config);
    assert.equal(readSnapshot(second, accounts), 2);
    config.backupKeep = 1;
    const latest = await backupDatabase(config);
    assert.equal(readdirSync(config.backupDirectory).length, 1);
    assert.equal(
      readSnapshot(
        latest,
        (db) => db.prepare("PRAGMA integrity_check").get().integrity_check,
      ),
      "ok",
    );
    if (process.platform !== "win32")
      assert.equal(statSync(latest).mode & 0o777, 0o600);
  } finally {
    db.close();
    unlock();
  }
});

test("restore requires a stopped writer, preserves the replaced database, and starts with the restored state", async (t) => {
  const { config } = fixture(t);
  const unlock = lockDatabase(config.databasePath);
  const db = openDatabase(config.databasePath, {
    environment: config.environment,
  });
  let saved;
  try {
    addAccount(db, 1);
    saved = await backupDatabase(config);
    addAccount(db, 2);
    await assert.rejects(
      restoreDatabase(config, saved, "production"),
      /lock is held/,
    );
    assert.equal(accounts(db), 2);
  } finally {
    db.close();
    unlock();
  }
  await assert.rejects(restoreDatabase(config, saved, "staging"), /requires/);
  const { rollback } = await restoreDatabase(config, saved, "production");
  assert.equal(readSnapshot(rollback, accounts), 2);
  const restored = openDatabase(config.databasePath, {
    environment: config.environment,
    allowUpgrade: false,
  });
  try {
    assert.equal(accounts(restored), 1);
    const app = await createApp({ config, db: restored, mail: () => {} });
    await request(app).get("/readyz").expect(200, { status: "ready" });
  } finally {
    restored.close();
  }
});

test("corrupt and wrong-installation backups leave the active database intact and rollback rejects newer schema", async (t) => {
  const { config, dir } = fixture(t);
  const db = openDatabase(config.databasePath, {
    environment: config.environment,
  });
  addAccount(db, 1);
  db.close();
  const valid = await backupDatabase(config);
  const corrupt = join(dir, "broken.sqlite");
  writeFileSync(corrupt, "not a sqlite database");
  await assert.rejects(restoreDatabase(config, corrupt, "production"));
  const other = { ...config, databasePath: join(dir, "other.sqlite") };
  openDatabase(other.databasePath, { environment: "production" }).close();
  const wrong = await backupDatabase(other);
  await assert.rejects(
    restoreDatabase(config, wrong, "production"),
    /different Splitly installation/,
  );
  assert.equal(readSnapshot(config.databasePath, accounts), 1);

  const newer = new DatabaseSync(config.databasePath);
  newer
    .prepare("INSERT INTO schema_migrations VALUES (?)")
    .run("999_future.sql");
  newer.close();
  assert.throws(
    () =>
      openDatabase(config.databasePath, {
        environment: "production",
        allowUpgrade: false,
      }),
    /incompatible/,
  );
  const { rollback } = await restoreDatabase(config, valid, "production");
  assert.equal(
    readSnapshot(
      rollback,
      (db) =>
        db
          .prepare(
            "SELECT name FROM schema_migrations WHERE name='999_future.sql'",
          )
          .get().name,
    ),
    "999_future.sql",
  );
  assert.equal(readSnapshot(config.databasePath, accounts), 1);
  assert.equal(checkDatabase(config).pending.length, 0);
});

test("managed startup blocks a pending upgrade until an offline migration backs it up", async (t) => {
  const { config } = fixture(t);
  mkdirSync(dirname(config.databasePath), { recursive: true });
  const old = new DatabaseSync(config.databasePath);
  try {
    databaseIdentity(old, "production", { initialize: true });
    old.exec("CREATE TABLE schema_migrations(name TEXT PRIMARY KEY) STRICT");
    const files = readdirSync(migrationDirectory)
      .filter((file) => file.endsWith(".sql"))
      .sort();
    for (const file of files.slice(0, -1)) {
      old.exec(readFileSync(new URL(file, migrationDirectory), "utf8"));
      old.prepare("INSERT INTO schema_migrations VALUES (?)").run(file);
    }
    addAccount(old, 1);
  } finally {
    old.close();
  }
  assert.throws(
    () =>
      openDatabase(config.databasePath, {
        environment: "production",
        allowUpgrade: false,
      }),
    /Pending migrations/,
  );
  const result = await migrateDatabase(config);
  assert.ok(result.backup);
  assert.equal(readSnapshot(result.backup, accounts), 1);
  assert.equal(
    readSnapshot(
      result.backup,
      (db) => db.prepare("SELECT count(*) AS n FROM schema_migrations").get().n,
    ),
    result.applied.length - 1,
  );
  assert.equal(readSnapshot(config.databasePath, accounts), 1);
  assert.equal(checkDatabase(config).pending.length, 0);
});
