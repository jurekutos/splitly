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
import { exportService } from "../src/exports.js";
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
      .filter((file) => /^00[1-6]_/.test(file))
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
    old.exec(
      "INSERT INTO projects (group_id,name,created_by,created_at,updated_at,archived_at) VALUES (1,'Archived before migration',1,1,1,1)",
    );
  } finally {
    old.close();
  }
  const db = openDatabase(path);
  try {
    assert.equal(net(db), 15000n);
    assert.deepEqual(
      Object.values(
        db
          .prepare(
            "SELECT archived_at, closed_at, include_in_group_settlements FROM projects WHERE id=1",
          )
          .get(),
      ),
      [1, null, 1],
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM subgroup_transfers").get().n,
      0,
    );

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
    assert.throws(() => db.exec("UPDATE expenses SET project_id=2 WHERE id=1"));
    assert.throws(() =>
      db.exec("INSERT INTO project_members VALUES (2,2,2,1)"),
    );
    assert.throws(() =>
      db.exec("UPDATE settlements SET project_id=2 WHERE id=1"),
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
  await post(ana, projectRoot, projectRoot + "/new", {
    name: "October Trip",
    settlements: "1",
  });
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
  await ana.get(projectRoot + "/1/settlements/new").expect(200);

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

test("closing transfers only the remaining signed debt, is idempotent and locks subgroup history", async (t) => {
  const { db, ana, vid } = await fixture(t);
  await post(ana, projectRoot, projectRoot + "/new", { name: "Holiday" });
  const trip = projectRoot + "/1";
  assert.deepEqual(
    Object.values(
      db
        .prepare(
          "SELECT include_in_group_spending, include_in_group_settlements FROM projects",
        )
        .get(),
    ),
    [1, 0],
  );
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new?project=1",
    expenseFields({ title: "Holiday costs", amount: "250", project: "1" }),
  );
  const overview = await ana.get(trip).expect(200);
  assert.match(overview.text, /value="all" selected/);
  assert.match(overview.text, /Holiday costs/);
  assert.equal(net(db) ?? 0n, 0n);
  assert.equal(net(db, 1), 12500n);
  const closeUrl = trip + "/close";
  const old = await ana.get(closeUrl).expect(200);
  await vid.get(closeUrl).expect(403);
  const paymentUrl = trip + "/settlements/new?from=2&to=1";
  const payment = await ana.get(paymentUrl).expect(200);
  await post(ana, trip + "/settlements", paymentUrl, {
    from: 2,
    to: 1,
    amount: "50",
    date,
    submissionKey: hidden(payment, "submissionKey"),
  });
  assert.equal(net(db, 1), 7500n);
  const stale = await post(
    ana,
    closeUrl,
    closeUrl,
    { mode: "transfer", preview: hidden(old, "preview") },
    409,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM subgroup_transfers").get().n,
    0,
  );
  const fresh = hidden(stale, "preview");
  await post(ana, closeUrl, closeUrl, { mode: "settled", preview: fresh }, 422);
  const rawBefore = db.prepare("SELECT * FROM expenses").all();
  const paidBefore = db.prepare("SELECT * FROM settlements").all();
  const submit = {
    mode: "transfer",
    preview: fresh,
    amount: "9999",
    destination: "999",
  };
  db.exec(
    "CREATE TRIGGER reject_test_close BEFORE UPDATE OF closed_at ON projects BEGIN SELECT RAISE(ABORT,'test rollback'); END",
  );
  await post(ana, closeUrl, closeUrl, submit, 500);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM subgroup_transfers").get().n,
    0,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM subgroup_transfer_entries").get().n,
    0,
  );
  assert.equal(net(db, 1), 7500n);
  db.exec("DROP TRIGGER reject_test_close");
  await post(ana, closeUrl, closeUrl, submit);
  await ana
    .post(closeUrl)
    .type("form")
    .send({ _csrf: hidden(stale, "_csrf"), ...submit })
    .expect(303);
  assert.equal(net(db), 7500n);
  assert.equal(net(db, 1), 0n);
  assert.deepEqual(
    db
      .prepare(
        "SELECT signed_amount_minor FROM subgroup_transfer_entries ORDER BY membership_id",
      )
      .all()
      .map((row) => row.signed_amount_minor),
    [7500, -7500],
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM subgroup_transfers").get().n,
    1,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM audit_events WHERE entity_kind='project' AND action='close'",
      )
      .get().n,
    1,
  );
  assert.deepEqual(db.prepare("SELECT * FROM expenses").all(), rawBefore);
  assert.deepEqual(db.prepare("SELECT * FROM settlements").all(), paidBefore);
  await ana
    .get(root + "/expenses/1")
    .expect(200)
    .expect(/Holiday costs/);
  await ana.get(root + "/expenses/1/edit").expect(409);
  await ana.get(trip + "/settlements/1").expect(200);
  await ana.get(trip + "/settlements/1/edit").expect(409);
  await ana.get(trip + "/settlements/new").expect(409);
  await post(
    ana,
    trip + "/settlements/1/reverse",
    trip + "/settlements/1",
    { confirm: "yes", version: 1 },
    409,
  );
  await post(
    ana,
    trip + "/restore",
    trip + "/settings",
    { confirm: "yes" },
    409,
  );
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new",
    expenseFields({ project: "1" }),
    409,
  );
  await ana
    .get(projectRoot + "?status=closed")
    .expect(200)
    .expect(/Holiday/);
  const csv = await ana
    .get(root + "/statistics/export?period=all&format=csv")
    .expect(200);
  assert.equal(
    csv.text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('"subgroup_debt_transfer"')).length,
    2,
  );
  assert.equal(
    csv.text.split(/\r?\n/).filter((line) => line.startsWith('"expense"'))
      .length,
    1,
  );
  await ana
    .get(root + "/statistics/export?period=all&format=xlsx")
    .expect(200)
    .expect("Content-Type", /spreadsheetml/);
  await ana
    .get(root + "/settlements/new?from=2&to=1")
    .expect(200)
    .expect(/value="75\.00"/);
});

test("shared, zero and archived closures preserve exact vectors across at least three members", async (t) => {
  const { db, ana } = await fixture(t);
  db.exec(
    "INSERT INTO group_memberships (group_id,user_id,role,joined_at) VALUES (1,3,'member',1)",
  );
  for (const [name, settlements] of [
    ["Shared", "1"],
    ["Zero", "0"],
    ["Archived", "0"],
  ])
    await post(ana, projectRoot, projectRoot + "/new", { name, settlements });
  const add = root + "/expenses";
  await post(
    ana,
    add,
    add + "/new",
    expenseFields({ project: "1", amount: "200", participants: ["2"] }),
  );
  await post(
    ana,
    add,
    add + "/new",
    expenseFields({
      project: "3",
      amount: "150.01",
      payer: "2",
      participants: ["1", "3"],
    }),
  );
  await post(
    ana,
    add,
    add + "/new",
    expenseFields({ project: "2", amount: "40" }),
  );
  const payUrl = projectRoot + "/2/settlements/new?from=2&to=1";
  const payPage = await ana.get(payUrl).expect(200);
  await post(ana, projectRoot + "/2/settlements", payUrl, {
    from: 2,
    to: 1,
    amount: "20",
    date,
    submissionKey: hidden(payPage, "submissionKey"),
  });
  assert.equal(net(db), 20000n);
  for (const [id, mode] of [
    [1, "shared"],
    [2, "settled"],
    [3, "transfer"],
  ]) {
    const path = projectRoot + "/" + id;
    if (id === 3) {
      await post(ana, path + "/archive", path + "/settings", {
        confirm: "yes",
      });
      assert.equal(net(db), 20000n);
    }
    const page = await ana.get(path + "/close").expect(200);
    await post(ana, path + "/close", path + "/close", {
      mode,
      preview: hidden(page, "preview"),
    });
  }
  const ledger = ledgerService(db, groupService(db), {
    list: () => ({ items: [] }),
  });
  const main = ledger.allTime(1);
  assert.equal(main.get(1), 12499n);
  assert.equal(main.get(2), -4999n);
  assert.equal(main.get(3), -7500n);
  assert.equal(
    [...main.values()].reduce((a, b) => a + b, 0n),
    0n,
  );
  assert.equal(ledger.overview(1, 3).totalDebt, 0n);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM subgroup_transfers").get().n,
    1,
  );
  assert.equal(ledger.dashboard(1, { month: "2025-10" }, 1).total, 39001n);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

const importUrl = "/app/settings/import";
const splitwiseCsv =
  "\uFEFFDate,Description,Category,Cost,Currency,Ana,Vid\r\n" +
  '2025-10-05,"Ball, ""training""",Sports,10.01,EUR,5.01,-5.01\r\n' +
  "2025-10-06,Payment,Payment,1.00,EUR,-1.00,1.00\r\n" +
  ",Total balance,,0,EUR,4.01,-4.01\r\n";
const mixedCsv =
  "source_file;source_row;record_type;date;description;category;amount;currency;Ana_net;Vid_net;Guest_net;payer;recipient;accounting_status\n" +
  'trip;1;expense;2025-10-05;"Museum; entry";Entertainment - Other;14,00;EUR;7,00;-7,00;;;;active\n' +
  "trip;2;settlement;2025-10-06;Paid guest;Payment;3,00;EUR;3,00;;-3,00;Ana;Guest;historical\n" +
  "trip;3;expense;2025-10-07;Exact split;Sports;9,00;EUR;-2,00;2,00;;;;active\n";

async function uploadCsv(agent, csv) {
  const page = await agent.get(importUrl).expect(200);
  const result = await agent
    .post(importUrl + "/upload")
    .field("_csrf", hidden(page, "_csrf"))
    .attach("csv", Buffer.from(csv), "trip.csv")
    .expect(303);
  return new URL(
    result.headers.location,
    "http://example.test",
  ).searchParams.get("draft");
}

test("Splitwise CSV import defaults to historical and imports rounds and payments without changing balances", async (t) => {
  const { db, ana } = await fixture(t);
  const draft = await uploadCsv(ana, splitwiseCsv);
  const mapping = await post(
    ana,
    importUrl,
    importUrl,
    { draft, destination: "1", action: "map" },
    200,
  );
  assert.match(mapping.text, /name="category_0"/);
  assert.match(mapping.text, /value="sports" selected/);
  const fields = {
    draft,
    destination: "1",
    member_0: "1",
    member_1: "2",
    category_0: "sports",
  };
  const preview = await post(
    ana,
    importUrl,
    importUrl,
    { ...fields, action: "preview" },
    200,
  );
  assert.match(preview.text, /name="previewToken"/);
  const result = await post(ana, importUrl, importUrl, {
    ...fields,
    action: "confirm",
    previewToken: hidden(preview, "previewToken"),
  });
  assert.match(result.headers.location, /imports\/history/);
  await ana
    .get(result.headers.location)
    .expect(200)
    .expect(/Ball, &#34;training&#34;/);
  assert.equal(net(db) ?? 0n, 0n);
  assert.deepEqual(
    db
      .prepare(
        "SELECT kind,accounting_status,amount_minor FROM csv_import_records ORDER BY id",
      )
      .all()
      .map((row) => Object.values(row)),
    [
      ["expense", "historical", 1001],
      ["settlement", "historical", 100],
    ],
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT share_minor FROM csv_import_entries WHERE record_id=1 ORDER BY membership_id",
      )
      .all()
      .map((row) => row.share_minor),
    [500, 501],
  );
  await ana
    .get(root + "/expenses?category=sports")
    .expect(200)
    .expect(/Ball, &#34;training&#34;/);
  await ana
    .get(root + "/settlements?status=historical")
    .expect(200)
    .expect(/record=2/);
  const groups = groupService(db),
    ledger = ledgerService(db, groups, { list: () => ({ items: [] }) });
  const report = statisticsService(
    db,
    groups,
    ledger,
    ["sports"],
    projectService(db, groups),
  ).report(
    groups.requireGroup(1, 1),
    { preset: "custom", from: "2025-10-01", to: "2025-10-31" },
    "settlements",
  );
  assert.equal(report.total, 1001n);
  assert.equal(report.payments[0].accounting_status, "historical");
  const duplicate = await uploadCsv(ana, splitwiseCsv);
  const repeated = await post(
    ana,
    importUrl,
    importUrl,
    { ...fields, draft: duplicate, action: "preview" },
    200,
  );
  assert.doesNotMatch(repeated.text, /name="previewToken"/);
  assert.equal(
    db.prepare("SELECT count(*) n FROM csv_import_batches").get().n,
    1,
  );
});

test("custom import previews exact net changes, enforces subgroup permissions and rolls back a failed batch", async (t) => {
  const { db, ana, vid, other } = await fixture(t);
  await post(ana, projectRoot, projectRoot + "/new", {
    name: "CSV trip",
    members: [1, 2],
    settlements: "0",
  });
  const destination = "1/1",
    draft = await uploadCsv(ana, mixedCsv);
  const fields = {
    draft,
    destination,
    member_0: "1",
    member_1: "2",
    member_2: "external",
    category_0: "leisure",
    category_1: "sports",
  };
  const preview = await post(
    ana,
    importUrl,
    importUrl,
    { ...fields, action: "preview" },
    200,
  );
  const confirm = {
    ...fields,
    action: "confirm",
    previewToken: hidden(preview, "previewToken"),
  };
  const foreign = await uploadCsv(vid, mixedCsv);
  await post(
    vid,
    importUrl,
    importUrl,
    { ...fields, draft: foreign, action: "preview" },
    403,
  );
  const outsider = await uploadCsv(other, mixedCsv);
  await post(
    other,
    importUrl,
    importUrl,
    { ...fields, draft: outsider, action: "preview" },
    404,
  );
  await post(
    ana,
    importUrl,
    importUrl,
    { ...fields, member_1: "external", action: "preview" },
    422,
  );
  db.exec(
    "CREATE TRIGGER reject_test_csv BEFORE INSERT ON csv_import_entries WHEN NEW.source_name='Guest' BEGIN SELECT RAISE(ABORT,'rollback test'); END",
  );
  await post(ana, importUrl, importUrl, confirm, 500);
  assert.equal(
    db.prepare("SELECT count(*) n FROM csv_import_batches").get().n,
    0,
  );
  assert.equal(
    db.prepare("SELECT count(*) n FROM csv_import_records").get().n,
    0,
  );
  db.exec("DROP TRIGGER reject_test_csv");
  await post(ana, importUrl, importUrl, confirm);
  assert.equal(net(db) ?? 0n, 0n);
  assert.equal(net(db, 1), 500n);
  assert.equal(
    db
      .prepare(
        "SELECT membership_id FROM csv_import_entries WHERE source_name='Guest'",
      )
      .get().membership_id,
    null,
  );
  assert.equal(
    db
      .prepare(
        "SELECT payer_membership_id FROM csv_import_records WHERE title='Exact split'",
      )
      .get().payer_membership_id,
    null,
  );
  const close = projectRoot + "/1/close";
  const page = await ana.get(close).expect(200);
  await post(ana, close, close, {
    mode: "transfer",
    preview: hidden(page, "preview"),
  });
  assert.equal(net(db), 500n);
  assert.equal(net(db, 1), 0n);
  await ana
    .get(projectRoot + "/1/expenses")
    .expect(200)
    .expect(/Museum; entry/);
  await ana
    .get(projectRoot + "/1/settlements")
    .expect(200)
    .expect(/Guest/);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("CSV source validation rejects unbalanced rows and requires confirmation for similar purchases", async (t) => {
  const { db, ana } = await fixture(t);
  const draft = await uploadCsv(ana, splitwiseCsv);
  const fields = {
    draft,
    destination: "1",
    member_0: "1",
    member_1: "2",
    category_0: "sports",
    action: "preview",
  };
  const first = await post(ana, importUrl, importUrl, fields, 200);
  await post(ana, importUrl, importUrl, {
    ...fields,
    action: "confirm",
    previewToken: hidden(first, "previewToken"),
  });
  const modified = splitwiseCsv.replace(
    ",Total balance,,0,EUR,4.01,-4.01\r\n",
    "",
  );
  const similar = await uploadCsv(ana, modified);
  const second = await post(
    ana,
    importUrl,
    importUrl,
    { ...fields, draft: similar },
    200,
  );
  assert.match(second.text, /name="acceptSimilar"/);
  const confirm = {
    ...fields,
    draft: similar,
    action: "confirm",
    previewToken: hidden(second, "previewToken"),
  };
  await post(ana, importUrl, importUrl, confirm, 422);
  await post(ana, importUrl, importUrl, { ...confirm, acceptSimilar: "yes" });
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM csv_import_records WHERE kind='expense'")
      .get().n,
    2,
  );
  const token = hidden(await ana.get(importUrl).expect(200), "_csrf");
  for (const invalid of [
    splitwiseCsv.replace("-5.01", "-5.00"),
    mixedCsv.replace(";;;;active", ";;;;invalid"),
  ]) {
    await ana
      .post(importUrl + "/upload")
      .field("_csrf", token)
      .attach("csv", Buffer.from(invalid), "invalid.csv")
      .expect(422);
  }
  await ana
    .post(importUrl + "/upload")
    .attach("csv", Buffer.from(splitwiseCsv), "unauthorized.csv")
    .expect(403);
  assert.equal(net(db) ?? 0n, 0n);
});

test("mixed currency files require explicit opt-in to omit nonmatching rows", async (t) => {
  const { db, ana } = await fixture(t);
  const csv = mixedCsv.replace("3,00;EUR;3,00", "3,00;THB;3,00");
  const draft = await uploadCsv(ana, csv);
  const fields = {
    draft,
    destination: "1",
    member_0: "1",
    member_1: "2",
    member_2: "external",
    category_0: "leisure",
    category_1: "sports",
  };
  await post(ana, importUrl, importUrl, { ...fields, action: "preview" }, 422);
  const preview = await post(
    ana,
    importUrl,
    importUrl,
    { ...fields, matchingCurrency: "yes", action: "preview" },
    200,
  );
  assert.match(preview.text, /name="matchingCurrency" value="yes"/);
  await post(ana, importUrl, importUrl, {
    ...fields,
    matchingCurrency: "yes",
    action: "confirm",
    previewToken: hidden(preview, "previewToken"),
  });
  assert.equal(
    db.prepare("SELECT count(*) n FROM csv_import_records").get().n,
    2,
  );
  assert.equal(net(db), 500n);
});

async function importMixed(agent, destination = "1") {
  const draft = await uploadCsv(agent, mixedCsv);
  const fields = {
    draft,
    destination,
    member_0: "1",
    member_1: "2",
    member_2: "external",
    category_0: "leisure",
    category_1: "sports",
  };
  const preview = await post(
    agent,
    importUrl,
    importUrl,
    { ...fields, action: "preview" },
    200,
  );
  return post(agent, importUrl, importUrl, {
    ...fields,
    action: "confirm",
    previewToken: hidden(preview, "previewToken"),
  });
}

test("all exports include imported history and per-member nets, and corrections preserve provenance", async (t) => {
  const { db, ana, vid, other } = await fixture(t);
  const saved = await importMixed(ana);
  const history = saved.headers.location;
  const download = root + "/statistics/export?period=all&format=";
  await post(
    ana,
    root + "/manage",
    root + "/manage",
    { name: "Shared", currency: "USD" },
    422,
  );
  assert.equal(db.prepare("SELECT currency FROM groups").get().currency, "EUR");
  assert.equal(net(db), 500n);
  for (const [format, sep] of [
    ["csv", ","],
    ["csv-excel", ";"],
  ]) {
    const file = await ana.get(download + format).expect(200);
    const lines = file.text.split(/\r?\n/);
    const ofKind = (kind) =>
      lines.filter((line) => line.startsWith('"' + kind + '"' + sep));
    assert.equal(ofKind("imported_expense").length, 2);
    assert.equal(ofKind("imported_settlement").length, 1);
    assert.equal(ofKind("imported_member_net").length, 6);
    assert.match(ofKind("imported_settlement")[0], /"historical"/);
    assert.match(ofKind("imported_expense")[0], /"active"/);
    assert.match(file.text, /"source_file".*"source_row".*"accounting_status"/);
  }
  const exportRows = exportService(db, groupService(db))(1, 1, {
    from: null,
    to: null,
  });
  const imported = exportRows.sheets.find(
    (sheet) => sheet.kind === "imported_member_net",
  );
  assert.equal(imported.rows.length, 6);
  assert.equal(
    imported.rows[0][imported.columns.indexOf("source_member")],
    "Ana",
  );
  await ana
    .get(download + "xlsx")
    .expect(200)
    .expect("Content-Type", /spreadsheetml/);
  await other.get(download + "csv").expect(404);
  await post(
    vid,
    "/app/imports/void",
    history,
    { group: "1", batch: "1", confirm: "yes" },
    403,
  );
  const before = db
    .prepare("SELECT source_file,source_row,source_key FROM csv_import_records")
    .all();
  await post(ana, "/app/imports/void", history, {
    group: "1",
    batch: "1",
    confirm: "yes",
  });
  assert.equal(net(db) ?? 0n, 0n);
  assert.equal(
    db.prepare("SELECT count(*) n FROM spending_expenses").get().n,
    0,
  );
  assert.equal(
    db.prepare("SELECT count(*) n FROM reported_settlements").get().n,
    0,
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT source_file,source_row,source_key FROM csv_import_records",
      )
      .all(),
    before,
  );
  await post(
    ana,
    "/app/imports/void",
    history,
    { group: "1", batch: "1", confirm: "yes" },
    409,
  );
  assert.match((await ana.get(download + "csv").expect(200)).text, /"voided"/);

  const corrected = await importMixed(ana);
  assert.match(corrected.headers.location, /batch=2/);
  assert.equal(net(db), 500n);
  const paymentUrl = root + "/settlements/new?from=2&to=1";
  const payment = await ana.get(paymentUrl).expect(200);
  await post(ana, root + "/settlements", paymentUrl, {
    from: 2,
    to: 1,
    amount: "1.00",
    date,
    submissionKey: hidden(payment, "submissionKey"),
  });
  await post(
    ana,
    "/app/imports/void",
    corrected.headers.location,
    { group: "1", batch: "2", confirm: "yes" },
    409,
  );
  assert.equal(net(db), 400n);
  assert.equal(
    db.prepare("SELECT count(*) n FROM csv_import_voids").get().n,
    1,
  );
});

test("an earlier main-pool import cannot be voided after a debt transfer", async (t) => {
  const { db, ana } = await fixture(t);
  const main = await importMixed(ana);
  await post(ana, projectRoot, projectRoot + "/new", {
    name: "Transfer trip",
    members: [1, 2],
    settlements: "0",
  });
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new",
    expenseFields({ project: "1", amount: "4" }),
  );
  const close = projectRoot + "/1/close";
  const preview = await ana.get(close).expect(200);
  await post(ana, close, close, {
    mode: "transfer",
    preview: hidden(preview, "preview"),
  });
  await post(
    ana,
    "/app/imports/void",
    main.headers.location,
    { group: "1", batch: "1", confirm: "yes" },
    409,
  );
  assert.equal(net(db), 700n);
});

test("deletion deactivates every session, redacts the profile and preserves historical obligations", async (t) => {
  const { db, ana, vid } = await fixture(t);
  await post(
    ana,
    root + "/expenses",
    root + "/expenses/new",
    expenseFields({ amount: "46" }),
  );
  await uploadCsv(vid, splitwiseCsv);
  const before = db.prepare("SELECT * FROM expense_allocations").all();
  db.prepare("INSERT INTO sessions VALUES (?,?,?)").run(
    "old-session",
    JSON.stringify({ userId: 2 }),
    Date.now() + 10000,
  );
  db.prepare("INSERT INTO email_tokens VALUES (?,?,?,?,?)").run(
    "test-token",
    2,
    "reset",
    Date.now() + 10000,
    null,
  );
  await post(vid, "/app/settings/delete", "/app/settings", {
    confirmation: "vid@example.test",
    currentPassword: password,
  });
  const user = db.prepare("SELECT * FROM users WHERE id=2").get();
  assert.ok(user.deleted_at);
  assert.equal(user.name, "#2");
  assert.equal(user.password_hash, "");
  assert.equal(user.email_verified_at, null);
  assert.match(user.email, /@deleted\.invalid$/);
  assert.equal(
    db.prepare("SELECT count(*) n FROM email_tokens WHERE user_id=2").get().n,
    0,
  );
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM csv_import_drafts WHERE actor_id=2")
      .get().n,
    0,
  );
  assert.equal(
    db.prepare("SELECT data FROM sessions WHERE id='old-session'").get().data,
    null,
  );
  assert.deepEqual(
    db.prepare("SELECT * FROM expense_allocations").all(),
    before,
  );
  assert.equal(net(db), 2300n);
  await vid
    .get(root + "/expenses/1")
    .expect(303)
    .expect("Location", "/login");
});
