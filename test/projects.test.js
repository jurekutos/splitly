import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import request from "supertest";
import { hashPassword } from "../src/accounts.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { groupService } from "../src/groups.js";
import { ledgerService } from "../src/ledger.js";
import { projectService } from "../src/projects.js";
import { statisticsService } from "../src/statistics.js";

const root = "/app/groups/1";
const date = "2025-10-05";
const password = "phase-five-password";

function hidden(page, name) {
  const value = new RegExp('name="' + name + '" value="([^"]+)"').exec(
    page.text,
  )?.[1];
  assert.ok(value, name + " is rendered");
  return value;
}

async function fixture(t) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const hash = await hashPassword(password);
  const user = db.prepare(
    "INSERT INTO users (name,email,password_hash,email_verified_at,created_at,updated_at) VALUES (?,?,?,1,1,1)",
  );
  for (const name of ["Ana", "Vid", "Other"])
    user.run(name, name.toLowerCase() + "@example.test", hash);
  db.exec(`INSERT INTO groups (name,currency,created_by,created_at,updated_at) VALUES ('Shared','EUR',1,1,1);
    INSERT INTO group_memberships (group_id,user_id,role,joined_at) VALUES (1,1,'admin',1),(1,2,'member',1);`);
  const app = await createApp({
    config: loadConfig({ NODE_ENV: "test" }),
    db,
    mail: () => {},
  });
  async function signIn(name) {
    const agent = request.agent(app);
    await post(agent, "/login", "/login", {
      email: name.toLowerCase() + "@example.test",
      password,
    });
    return agent;
  }
  const ana = await signIn("Ana");
  const vid = await signIn("Vid");
  const other = await signIn("Other");
  return { db, ana, vid, other };
}

async function post(agent, target, from, data = {}, status = 303) {
  const page = await agent.get(from).expect(200);
  return agent
    .post(target)
    .type("form")
    .send({ _csrf: hidden(page, "_csrf"), ...data })
    .expect(status);
}

function expenseFields(fields = {}) {
  return {
    title: "Shared groceries",
    amount: "100",
    date,
    payer: "1",
    category: "groceries",
    method: "equal",
    description: "",
    participants: ["1", "2"],
    ...fields,
  };
}

const projectRoot = root + "/projects";

function seedOldExpenses(db) {
  db.exec(`
    INSERT INTO expenses (group_id,title,amount_minor,currency,date,payer_membership_id,
      category_code,description,split_method,created_by,updated_by,created_at,updated_at)
      VALUES (1,'Existing expense',20000,'EUR','2025-10-05',1,'groceries','','equal',1,1,1,1);
    INSERT INTO expense_allocations VALUES (1,1,2,20000,NULL);
    INSERT INTO settlements (group_id,currency,sender_membership_id,recipient_membership_id,
      amount_minor,date,note,created_by,updated_by,created_at,updated_at,submission_key)
      VALUES (1,'EUR',2,1,5000,'2025-10-06','',1,1,1,1,'00000000-0000-4000-8000-000000000001');
  `);
}

function net(db, pool = null) {
  return ledgerService(db, groupService(db), {}).allTime(1, 0, pool).get(1);
}

test("migration preserves existing expenses, allocations and settlements and rejects cross-group references", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "splitly-projects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "before.sqlite");
  const old = new DatabaseSync(path);
  try {
    old.exec(
      "PRAGMA foreign_keys=ON; CREATE TABLE schema_migrations (name TEXT PRIMARY KEY) STRICT",
    );
    const migrations = new URL("../src/migrations/", import.meta.url);
    for (const file of readdirSync(migrations)
      .filter((file) => /^00[1-5]_/.test(file))
      .sort()) {
      old.exec(readFileSync(new URL(file, migrations), "utf8"));
      old.prepare("INSERT INTO schema_migrations VALUES (?)").run(file);
    }
    old.exec(`
      INSERT INTO users (name,email,password_hash,email_verified_at,created_at,updated_at)
        VALUES ('Ana','ana@example.test','unused',1,1,1),('Vid','vid@example.test','unused',1,1,1);
      INSERT INTO groups (name,currency,created_by,created_at,updated_at)
        VALUES ('First','EUR',1,1,1),('Second','EUR',1,1,1);
      INSERT INTO group_memberships (group_id,user_id,role,joined_at)
        VALUES (1,1,'admin',1),(1,2,'member',1),(2,1,'admin',1);
    `);
    seedOldExpenses(old);
  } finally {
    old.close();
  }
  const db = openDatabase(path);
  try {
    assert.equal(net(db), 15000n);
    assert.equal(
      db.prepare("SELECT project_id FROM expenses").get().project_id,
      null,
    );
    assert.equal(
      db.prepare("SELECT project_id FROM settlements").get().project_id,
      null,
    );
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    db.exec(
      "INSERT INTO projects (group_id,name,created_by,created_at,updated_at) VALUES (2,'Foreign',1,1,1)",
    );
    assert.throws(() => db.exec("UPDATE expenses SET project_id=1 WHERE id=1"));
    assert.throws(() =>
      db.exec("INSERT INTO project_members VALUES (2,1,2,1)"),
    );
    assert.throws(() =>
      db.exec("UPDATE settlements SET project_id=1 WHERE id=1"),
    );
  } finally {
    db.close();
  }
  const reopened = openDatabase(path);
  try {
    assert.equal(net(reopened), 15000n);
  } finally {
    reopened.close();
  }
});

test("project pages, settings, expenses and both settlement pools work through authenticated routes", async (t) => {
  const { db, ana, vid, other } = await fixture(t);
  await post(ana, projectRoot, projectRoot + "/new", { name: "October Trip" });
  const trip = projectRoot + "/1";
  assert.deepEqual(
    db
      .prepare("SELECT membership_id FROM project_members")
      .all()
      .map((row) => row.membership_id),
    [1, 2],
  );
  await other.get(trip).expect(404);
  await post(
    vid,
    trip + "/settings",
    trip + "/settings",
    { name: "Forbidden" },
    403,
  );
  await post(
    ana,
    projectRoot,
    projectRoot + "/new",
    { name: "Invalid", members: [1, 3] },
    422,
  );
  const dashboard = await ana.get(root).expect(200);
  assert.match(dashboard.text, /October Trip/);
  for (const suffix of ["", "/expenses", "/settlements", "/settings"])
    await ana.get(trip + suffix).expect(200);
  const mainForm = await ana.get(root + "/expenses/new").expect(200);
  const tripForm = await ana.get(root + "/expenses/new?project=1").expect(200);
  assert.match(mainForm.text, /<option value="" selected>/);
  assert.match(tripForm.text, /<option value="1"[^>]*selected/);
  const dayRange = "?period=custom&from=2025-10-01&to=2025-10-31";
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new",
    expenseFields({ amount: "200", participants: ["2"] }),
  );
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new?project=1",
    expenseFields({
      title: "Project lodging",
      project: "1",
      amount: "150",
      payer: "2",
      participants: ["1"],
    }),
  );
  assert.equal(net(db), 5000n);
  const settings = trip + "/settings";
  const fields = {
    name: "October Trip updated",
    description: "Lodging and food",
    spending: "1",
    settlements: "0",
    members: [1, 2],
  };
  await post(ana, settings, settings, fields);
  assert.equal(net(db), 20000n);
  assert.equal(net(db, 1), -15000n);

  async function pay(prefix, from, to, amount, status = 303) {
    const url = prefix + "/settlements/new?from=" + from + "&to=" + to;
    const page = await ana.get(url).expect(200);
    return post(
      ana,
      prefix + "/settlements",
      url,
      {
        from,
        to,
        amount,
        date,
        submissionKey: hidden(page, "submissionKey"),
        project: "999",
      },
      status,
    );
  }
  await pay(root, 2, 1, "50");
  assert.equal(net(db), 15000n);
  assert.equal(net(db, 1), -15000n);
  await pay(trip, 1, 2, "50");
  assert.equal(net(db, 1), -10000n);
  assert.equal(net(db), 15000n);
  await pay(trip, 1, 2, "100");
  assert.equal(net(db, 1) ?? 0n, 0n);
  await ana.get(root + "/settlements/3").expect(404);
  await ana.get(trip + "/settlements/1").expect(404);
  assert.deepEqual(
    db
      .prepare("SELECT project_id FROM settlements ORDER BY id")
      .all()
      .map((row) => row.project_id),
    [null, 1, 1],
  );
  const reverse = trip + "/settlements/3/reverse";
  await post(ana, reverse, reverse, { confirm: "yes", version: 1 });
  assert.equal(net(db, 1), -10000n);
  await post(ana, settings, settings, { ...fields, settlements: "1" }, 422);
  await post(ana, settings, settings, { ...fields, members: [1] }, 422);
  await post(
    ana,
    root + "/expenses/2/edit",
    root + "/expenses/2/edit",
    expenseFields({ project: "", version: 1 }),
    422,
  );
  await post(ana, trip + "/archive", settings, { confirm: "yes" });
  assert.equal(net(db, 1), -10000n);
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new",
    expenseFields({ project: "1" }),
    422,
  );
  await post(ana, trip + "/restore", settings, { confirm: "yes" });
  assert.match(
    (await ana.get(trip + "/expenses" + dayRange).expect(200)).text,
    /Project lodging/,
  );
});
test("spending flags, project visibility, main historical payments and exports respect their scopes", async (t) => {
  const { db, ana, vid, other } = await fixture(t);
  const newProject = projectRoot + "/new";
  const options = [
    ["Shared included", "1", "1", "10"],
    ["Shared excluded", "0", "1", "20"],
    ["Independent included", "1", "0", "30"],
    ["Independent excluded", "0", "0", "40"],
  ];
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new",
    expenseFields({ amount: "90", participants: ["2"] }),
  );
  for (const [
    index,
    [name, spending, settlements, amount],
  ] of options.entries()) {
    const project = String(index + 1);
    await post(ana, projectRoot, newProject, {
      name,
      spending,
      settlements,
      members: [1, 2],
    });
    await post(
      ana,
      root + "/expenses",
      root + "/expenses/new?project=" + project,
      expenseFields({
        title: name + " expense",
        project,
        amount,
        participants: ["2"],
      }),
    );
  }
  assert.equal(net(db), 12000n);
  assert.equal(net(db, 3), 3000n);
  assert.equal(net(db, 4), 4000n);
  const range = "preset=custom&from=2025-10-01&to=2025-10-31";
  const groups = groupService(db);
  const ledger = ledgerService(db, groups, { list: () => ({ items: [] }) });
  const projects = projectService(db, groups);
  const statistics = statisticsService(
    db,
    groups,
    ledger,
    ["groceries"],
    projects,
  );
  const group = groups.requireGroup(1, 1);
  const query = Object.fromEntries(new URLSearchParams(range));
  assert.equal(ledger.dashboard(1, query, 1).total, 13000n);
  for (const [project, expected] of [
    ["default", 13000n],
    ["regular", 9000n],
    ["all", 19000n],
    ["2", 2000n],
    ["4", 4000n],
  ]) {
    assert.equal(
      statistics.report(group, { ...query, project }, "overview").total,
      expected,
    );
  }
  const stats = root + "/statistics?" + range + "&project=4&tab=settlements";
  await ana
    .get(stats)
    .expect(200)
    .expect(/Independent excluded/);
  await ana
    .get(root + "/statistics?" + range + "&project=4&tab=trends")
    .expect(200);
  await ana.get(projectRoot + "/1/settlements/new").expect(404);

  const mainPay = root + "/settlements/new?from=2&to=1";
  const payForm = await ana.get(mainPay).expect(200);
  await post(ana, root + "/settlements", mainPay, {
    from: "2",
    to: "1",
    amount: "10",
    date,
    submissionKey: hidden(payForm, "submissionKey"),
  });
  const settings = projectRoot + "/2/settings";
  await post(
    ana,
    settings,
    settings,
    {
      name: "Shared excluded",
      spending: "0",
      settlements: "0",
      members: [1, 2],
    },
    422,
  );
  assert.equal(net(db), 11000n);
  assert.equal(net(db, 4), 4000n);

  db.exec(
    "INSERT INTO group_memberships (group_id,user_id,role,joined_at) VALUES (1,3,'member',1)",
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM project_members WHERE membership_id=3",
      )
      .get().n,
    0,
  );
  const inaccessible = projectRoot + "/4";
  for (const suffix of [
    "",
    "/expenses",
    "/expenses/deleted",
    "/settlements",
    "/settings",
  ])
    await other.get(inaccessible + suffix).expect(404);
  for (const suffix of ["", "/edit", "/history", "/receipts/a"])
    await other.get(root + "/expenses/5" + suffix).expect(404);
  await other.get(root + "/statistics?" + range + "&project=4").expect(404);
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new?project=4",
    expenseFields({ project: "4", payer: "3" }),
    422,
  );
  await post(
    vid,
    root + "/expenses",
    root + "/expenses/new?project=4",
    expenseFields({ project: "4", participants: ["3"] }),
    422,
  );

  const download =
    root + "/statistics/export?from=2025-10-01&to=2025-10-31&format=";
  for (const [format, delimiter] of [
    ["csv", ","],
    ["csv-excel", ";"],
  ]) {
    const csv = await ana.get(download + format).expect(200);
    assert.match(csv.text, /"project_id".*"project_name"/);
    const expenseRows = csv.text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('"expense"' + delimiter));
    assert.equal(expenseRows.length, 5);
    for (const [name] of options)
      assert.ok(
        expenseRows.some((row) =>
          row.includes(delimiter + '"' + name + '"' + delimiter),
        ),
      );
    assert.doesNotMatch(
      (await other.get(download + format).expect(200)).text,
      /Independent excluded/,
    );
  }
  await ana
    .get(download + "xlsx")
    .expect(200)
    .expect("Content-Type", /spreadsheetml/);
});
