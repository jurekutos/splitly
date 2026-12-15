import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { cleanupCsvDrafts } from "../src/import-drafts.js";
import { locales, translate } from "../src/i18n.js";

const originalPassword = "eight123";
const newPassword = "a different local password";

function csrf(response) {
  const match = response.text.match(/name="_csrf" value="([a-f0-9]{64})"/);
  assert.ok(match, "page contains a CSRF token");
  return match[1];
}

async function setup(t) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const mailbox = [];
  const config = loadConfig({ NODE_ENV: "test" });
  const app = await createApp({
    config,
    db,
    mail: (message) => mailbox.push(message),
  });
  return { db, mailbox, app, agent: request.agent(app) };
}

async function post(agent, path, formPage, fields = {}, status = 303) {
  const page = await agent.get(formPage).expect(200);
  return agent
    .post(path)
    .type("form")
    .send({ ...fields, _csrf: csrf(page) })
    .expect(status);
}

async function register(agent, email = "ana@example.test") {
  return post(agent, "/register", "/register", {
    name: "Ana <Splitly>",
    email,
    password: originalPassword,
  });
}

async function verify(agent, token) {
  return post(agent, "/verify", "/verify?token=" + token, {
    token,
    password: originalPassword,
  });
}

async function login(
  agent,
  email = "ana@example.test",
  password = originalPassword,
  status = 303,
) {
  return post(agent, "/login", "/login", { email, password }, status);
}

async function lastMessage(mailbox) {
  await setImmediate();
  const message = mailbox.at(-1);
  assert.ok(message);
  return message;
}

test("migrations enforce foreign keys and seed exactly the 15 localized category keys", async (t) => {
  const { db } = await setup(t);
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM schema_migrations").get().n,
    11,
  );
  const codes = db
    .prepare("SELECT code FROM expense_categories ORDER BY code")
    .all()
    .map(({ code }) => code);
  assert.deepEqual(codes, [
    "dining",
    "gifts",
    "groceries",
    "health",
    "household",
    "housing",
    "internet",
    "leisure",
    "other",
    "pets",
    "phone",
    "sports",
    "transport",
    "travel",
    "utilities",
  ]);
  for (const locale of locales)
    for (const code of codes) assert.notEqual(translate(locale)(code), code);
  assert.throws(
    () =>
      db
        .prepare(
          "INSERT INTO email_tokens VALUES ('hash', 99, 'reset', 1, NULL)",
        )
        .run(),
    /FOREIGN KEY/,
  );
});

test("public pages localize, anonymous routes are gated, and CSRF is required", async (t) => {
  const { agent } = await setup(t);
  const home = await agent
    .get("/")
    .expect(200)
    .expect("Referrer-Policy", "no-referrer");
  assert.match(home.text, /lang="sl" data-theme="dark"/);
  assert.match(home.text, /Skupni stroški/);
  assert.ok(home.headers["content-security-policy"]);
  for (const path of [
    "/app",
    "/app/settings",
    "/app/settings/avatar",
    "/app/groups",
    "/app/expenses",
    "/app/statistics",
    "/app/settlements",
  ]) {
    await agent.get(path).expect(303).expect("Location", "/login");
  }
  await agent
    .post("/register")
    .type("form")
    .send({ email: "ana@example.test" })
    .expect(403);
  await post(agent, "/preferences", "/", {
    locale: "en",
    returnTo: "//example.test",
  }).then((res) => {
    assert.equal(res.headers.location, "/");
  });
  const darkHome = await agent.get("/").expect(200);
  assert.match(darkHome.text, /lang="en" data-theme="dark"/);
  assert.match(darkHome.text, /name="theme" value="light"/);
  await post(agent, "/preferences", "/", { theme: "light", returnTo: "/" });
  assert.match((await agent.get("/")).text, /name="theme" value="dark"/);
  for (const path of [
    "/",
    "/about",
    "/contact",
    "/privacy",
    "/terms",
    "/login",
    "/forgot",
    "/resend",
  ]) {
    assert.match(
      (await agent.get(path).expect(200)).text,
      /lang="en" data-theme="light"/,
    );
  }
  assert.match((await agent.get("/privacy")).text, /Draft for review/);
});

test("signup normalizes email, verification is password-confirmed and single-use, login rotates session and persists preferences", async (t) => {
  const { agent, app, db, mailbox } = await setup(t);
  await register(agent, " ANA@EXAMPLE.TEST ");
  const message = await lastMessage(mailbox);
  assert.equal(message.locale, "sl");
  assert.equal(message.email, "ana@example.test");
  assert.equal(message.purpose, "verify");
  assert.match(
    db.prepare("SELECT password_hash FROM users").get().password_hash,
    /^\$argon2id\$/,
  );
  assert.notEqual(
    db.prepare("SELECT token_hash FROM email_tokens").get().token_hash,
    message.token,
  );
  assert.match(
    (await login(agent, undefined, undefined, 403)).text,
    /potrdi e-poštni naslov/,
  );
  const link = "/verify?token=" + message.token;
  await post(
    agent,
    "/verify",
    link,
    { token: message.token, password: "a wrong password" },
    400,
  );
  assert.equal(
    db.prepare("SELECT email_verified_at FROM users").get().email_verified_at,
    null,
  );
  await verify(agent, message.token);
  await agent.get(link).expect(400);
  const loginPage = await agent.get("/login").expect(200);
  const oldCsrf = csrf(loginPage);
  const signedIn = await agent
    .post("/login")
    .type("form")
    .send({ _csrf: oldCsrf, email: message.email, password: originalPassword })
    .expect(303);
  const secureAttributes = signedIn.headers["set-cookie"][0];
  assert.match(secureAttributes, /HttpOnly/);
  assert.match(secureAttributes, /SameSite=Lax/);
  const appPage = await agent.get("/app").expect(200);
  assert.notEqual(csrf(appPage), oldCsrf);
  assert.match(appPage.text, /Pripravljeni na prvo skupino/);
  assert.match((await agent.get("/app/settings")).text, /Ana &lt;Splitly&gt;/);
  await post(agent, "/preferences", "/app/settings", {
    locale: "de",
    returnTo: "/app/settings",
  });
  await post(agent, "/preferences", "/app/settings", {
    theme: "light",
    returnTo: "/app/settings",
  });
  await post(agent, "/logout", "/app");
  await agent.get("/app").expect(303).expect("Location", "/login");
  const fresh = request.agent(app);
  await login(fresh);
  assert.match(
    (await fresh.get("/app").expect(200)).text,
    /lang="de" data-theme="light"/,
  );
});

test("reset expires, is single-use, and invalidates other sessions", async (t) => {
  const { app, agent, db, mailbox } = await setup(t);
  await register(agent);
  await verify(agent, (await lastMessage(mailbox)).token);
  await login(agent);
  const other = request.agent(app);
  await login(other);
  await post(agent, "/forgot", "/forgot", { email: "ana@example.test" });
  const expired = await lastMessage(mailbox);
  db.prepare(
    "UPDATE email_tokens SET expires_at = 0 WHERE purpose = 'reset'",
  ).run();
  await agent.get("/reset?token=" + expired.token).expect(400);
  await post(agent, "/forgot", "/forgot", { email: "ana@example.test" });
  const { token } = await lastMessage(mailbox);
  const url = "/reset?token=" + token;
  await post(agent, "/reset", url, { password: "seven12", token }, 422);
  await post(agent, "/reset", url, { password: newPassword, token });
  await agent.get(url).expect(400);
  await other.get("/app").expect(303).expect("Location", "/login");
  await login(other, undefined, originalPassword, 401);
  await login(other, undefined, newPassword);
});

test("profile photo validation, password change, email reverification and deletion protect the account", async (t) => {
  const { agent, mailbox, db, app } = await setup(t);
  await register(agent);
  await verify(agent, (await lastMessage(mailbox)).token);
  await login(agent);
  const avatar = await sharp({
    create: { width: 16, height: 16, channels: 3, background: "#163254" },
  })
    .png()
    .toBuffer();
  const auth = csrf(await agent.get("/app/settings"));
  await agent
    .post("/app/settings/avatar")
    .attach("photo", avatar, "avatar.png")
    .expect(403);
  await agent
    .post("/app/settings/avatar")
    .field("_csrf", auth)
    .attach("photo", Buffer.from("not an image"), "avatar.png")
    .expect(422);
  await agent
    .post("/app/settings/avatar")
    .field("_csrf", auth)
    .attach("photo", avatar, "avatar.png")
    .expect(303);
  await agent
    .post("/app/settings/avatar")
    .field("_csrf", auth)
    .attach("photo", Buffer.alloc(2 * 1024 * 1024 + 1), "too-large.png")
    .expect(422);
  await agent
    .get("/app/settings/avatar")
    .expect(200)
    .expect("Content-Type", /image\/webp/);
  await request(app)
    .get("/app/settings/avatar")
    .expect(303)
    .expect("Location", "/login");
  await post(agent, "/app/settings/avatar/remove", "/app/settings");
  await agent.get("/app/settings/avatar").expect(404);
  await post(agent, "/app/settings/name", "/app/settings", {
    name: "  Updated name  ",
  });
  assert.equal(db.prepare("SELECT name FROM users").get().name, "Updated name");
  await post(
    agent,
    "/app/settings/password",
    "/app/settings",
    {
      currentPassword: originalPassword,
      password: "short",
    },
    422,
  );
  await post(
    agent,
    "/app/settings/email",
    "/app/settings",
    {
      currentPassword: "incorrect",
      email: "new@example.test",
    },
    422,
  );
  await post(agent, "/app/settings/password", "/app/settings", {
    currentPassword: originalPassword,
    password: newPassword,
  });
  await post(agent, "/app/settings/email", "/app/settings", {
    currentPassword: newPassword,
    email: "new@example.test",
  });
  await agent.get("/app").expect(303).expect("Location", "/login");
  await login(agent, "new@example.test", newPassword, 403);
  const { token } = await lastMessage(mailbox);
  await post(agent, "/verify", "/verify?token=" + token, {
    token,
    password: newPassword,
  });
  await login(agent, "new@example.test", newPassword);
  await post(
    agent,
    "/app/settings/delete",
    "/app/settings",
    { confirmation: "wrong@example.test", currentPassword: newPassword },
    422,
  );
  await post(agent, "/app/settings/delete", "/app/settings", {
    confirmation: "new@example.test",
    currentPassword: newPassword,
  });
  assert.ok(db.prepare("SELECT deleted_at FROM users").get().deleted_at);
  await login(agent, "new@example.test", newPassword, 401);
});

test("authentication attempts are rate limited", async (t) => {
  const { agent } = await setup(t);
  const token = csrf(await agent.get("/forgot"));
  for (let attempt = 0; attempt < 30; attempt++) {
    await agent
      .post("/forgot")
      .type("form")
      .send({ _csrf: token, email: "unknown@example.test" })
      .expect(303);
  }
  await agent
    .post("/forgot")
    .type("form")
    .send({ _csrf: token, email: "unknown@example.test" })
    .expect(429);
});

test("production config requires HTTPS, an explicit database, SMTP and a secret", () => {
  const env = {
    NODE_ENV: "production",
    APP_URL: "https://splitly.example.test",
    DATABASE_PATH: join(tmpdir(), "splitly-config-check", "db.sqlite"),
    SMTP_URL: "smtps://mail.example.test:465",
    MAIL_FROM: "account@example.test",
    SESSION_SECRET: "a".repeat(32),
  };
  assert.equal(loadConfig(env).production, true);
  assert.throws(
    () => loadConfig({ ...env, APP_URL: "http://splitly.example.test" }),
    /HTTPS/,
  );
  assert.throws(
    () => loadConfig({ ...env, SESSION_SECRET: "" }),
    /SESSION_SECRET/,
  );
  assert.throws(() => loadConfig({ ...env, SMTP_URL: "" }), /SMTP_URL/);
});

test("health and readiness are uncached and error logs correlate without including sensitive input", async (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  let ready = false;
  const logs = [];
  const app = await createApp({
    db,
    config: loadConfig({ NODE_ENV: "test" }),
    isReady: () => ready,
    logger: { error: (entry) => logs.push(JSON.parse(entry)) },
    mail: () => {
      throw new Error("private smtp credential");
    },
  });
  const agent = request.agent(app);
  await agent
    .get("/healthz")
    .expect(200, { status: "ok" })
    .expect("Cache-Control", "no-store");
  await agent.get("/readyz").expect(503, { status: "unavailable" });
  ready = true;
  await agent.get("/readyz").expect(200, { status: "ready" });
  const signup = await register(agent);
  await setImmediate();
  assert.deepEqual(logs[0], {
    level: "error",
    event: "mail_delivery_failed",
    requestId: signup.headers["x-request-id"],
  });
  db.exec(
    "CREATE TRIGGER reject_test_registration BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT,'omit private database payload'); END",
  );
  const failed = await post(
    agent,
    "/register",
    "/register",
    {
      name: "Other",
      email: "private@example.test",
      password: "private-password",
    },
    500,
  );
  assert.deepEqual(logs[1], {
    level: "error",
    event: "request_failed",
    requestId: failed.headers["x-request-id"],
    status: 500,
  });
  assert.doesNotMatch(
    JSON.stringify(logs),
    /credential|payload|example\.test|password|token|cookie/,
  );
});

test("expired CSV draft cleanup preserves nonexpired drafts and confirmed import history", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  db.exec(`INSERT INTO users(name,email,password_hash,created_at,updated_at) VALUES ('Test','a@example.test','unused',1,1);
    INSERT INTO groups(name,currency,created_by,created_at,updated_at) VALUES ('Test','EUR',1,1,1);
    INSERT INTO csv_import_batches(group_id,actor_id,filename,created_at,record_count,historical_count) VALUES (1,1,'confirmed.csv',1,1,1);
    INSERT INTO csv_import_drafts VALUES ('expired',1,'old.csv','old data',10),('valid',1,'new.csv','new data',30)`);
  assert.equal(cleanupCsvDrafts(db, 20), 1);
  assert.equal(
    db.prepare("SELECT id FROM csv_import_drafts").get().id,
    "valid",
  );
  assert.equal(
    db.prepare("SELECT count(*) n FROM csv_import_batches").get().n,
    1,
  );
});
