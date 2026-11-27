import assert from "node:assert/strict";
import { test } from "node:test";
import request from "supertest";
import { hashPassword } from "../src/accounts.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";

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

test("settlement filters, partial and full payments, edits and reversals keep the expense ledger intact", async (t) => {
  const { db, ana, vid, other } = await fixture(t);
  const created = await post(
    ana,
    root + "/expenses",
    root + "/expenses/new",
    expenseFields(),
  );
  assert.equal(created.headers.location, root + "/expenses/1");
  const formUrl = root + "/settlements/new?from=2&to=1";
  const form = await vid.get(formUrl).expect(200);
  assert.match(form.text, /name="amount" value="50\.00"/);
  const submissionKey = hidden(form, "submissionKey");
  const fields = {
    from: "2",
    to: "1",
    amount: "20",
    date,
    note: "October partial",
    submissionKey,
  };
  await post(vid, root + "/settlements", formUrl, fields);
  await post(vid, root + "/settlements", formUrl, fields);
  assert.equal(db.prepare("SELECT count(*) AS n FROM settlements").get().n, 1);
  const detail = root + "/settlements/1";
  await other.get(detail).expect(404);
  const partial = await ana.get(root + "/settlements").expect(200);
  assert.match(partial.text, /30,00\s*€/);
  await post(ana, detail + "/edit", detail + "/edit", {
    ...fields,
    amount: "25",
    version: "1",
  });
  assert.match((await ana.get(root + "/settlements")).text, /25,00\s*€/);
  await post(ana, detail + "/reverse", detail + "/reverse", {
    version: "2",
    confirm: "yes",
  });
  assert.match((await ana.get(root + "/settlements")).text, /50,00\s*€/);
  assert.match(
    (await ana.get(root + "/settlements?status=reversed&q=partial&member=2"))
      .text,
    /data-status="reversed"/,
  );
  assert.match(
    (await ana.get(detail + "/history").expect(200)).text,
    /October partial/,
  );
  const fullForm = await ana.get(formUrl).expect(200);
  await post(ana, root + "/settlements", formUrl, {
    ...fields,
    amount: "50",
    submissionKey: hidden(fullForm, "submissionKey"),
  });
  assert.doesNotMatch(
    (await ana.get(root + "/settlements")).text,
    /\/settlements\/new\?from=/,
  );
  assert.equal(
    db.prepare("SELECT amount_minor FROM expenses WHERE id=1").get()
      .amount_minor,
    10000,
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT action FROM audit_events WHERE entity_kind='settlement' ORDER BY id",
      )
      .all()
      .map(({ action }) => action),
    ["create", "update", "reverse", "create"],
  );
});

test("expense sorting, independent statistics filters and all export formats use existing group scope", async (t) => {
  const { db, ana, vid, other } = await fixture(t);
  const newExpense = root + "/expenses/new";
  await post(
    ana,
    root + "/expenses",
    newExpense,
    expenseFields({
      title: "=1+1",
      method: "exact",
      share_1: "30",
      share_2: "70",
    }),
  );
  await post(
    vid,
    root + "/expenses",
    newExpense,
    expenseFields({
      title: "Excluded Ana",
      amount: "50",
      payer: "2",
      method: "percent",
      participants: ["2"],
      share_2: "100",
    }),
  );
  const list = await ana.get(root + "/expenses?sort=largest").expect(200);
  assert.ok(list.text.indexOf("=1+1") < list.text.indexOf("Excluded Ana"));
  assert.match(list.text, /30,00\s*€/);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM expense_allocations WHERE expense_id=2",
      )
      .get().n,
    1,
  );
  const range = "preset=custom&from=2025-10-01&to=2025-10-31";
  const payer = await ana
    .get(root + "/statistics?" + range + "&payer=2")
    .expect(200);
  assert.match(payer.text, /Excluded Ana/);
  assert.doesNotMatch(payer.text, /=1\+1/);
  const participant = await ana
    .get(
      root +
        "/statistics?" +
        range +
        "&participant=1&comparison=previousPeriod&tab=trends",
    )
    .expect(200);
  assert.match(participant.text, /100,00\s*€/);
  assert.doesNotMatch(participant.text, /150,00\s*€/);
  for (const tab of ["overview", "categories", "people", "settlements"])
    await ana.get(root + "/statistics?" + range + "&tab=" + tab).expect(200);
  await ana
    .get("/app/settings?section=exportData")
    .expect(200)
    .expect(/action="\/app\/settings\/export"/);
  const download =
    root + "/statistics/export?from=2025-10-01&to=2025-10-31&format=";
  await other.get(download + "xlsx").expect(404);
  const standard = await ana.get(download + "csv").expect(200);
  const excel = await ana.get(download + "csv-excel").expect(200);
  assert.match(standard.text, /^\uFEFF"record_type","expense_id"/);
  assert.match(excel.text, /^\uFEFF"record_type";"expense_id"/);
  assert.match(excel.text, /"'=1\+1"/);
  assert.match(excel.text, /;100,00;/);
  const settingsExport = "/app/settings/export?group=1&format=csv-excel";
  const sameRange = await ana
    .get(settingsExport + "&period=custom&from=2025-10-01&to=2025-10-31")
    .redirects(1)
    .expect(200);
  assert.equal(sameRange.text, excel.text);
  await other.get(settingsExport + "&period=all").expect(404);
  await ana
    .get(settingsExport + "&period=custom&from=2025-11-01&to=2025-10-31")
    .expect(422);
  const all = await ana
    .get(settingsExport + "&period=all")
    .redirects(1)
    .expect(200)
    .expect("Content-Disposition", /splitly-group-1-all\.csv/);
  assert.equal(all.text, excel.text);
  const workbook = await ana
    .get(download + "xlsx")
    .buffer(true)
    .parse((res, callback) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => callback(null, Buffer.concat(chunks)));
      res.on("error", callback);
    })
    .expect(200)
    .expect("Content-Type", /spreadsheetml/);
  assert.equal(workbook.body.subarray(0, 4).toString("hex"), "504b0304");
});

test("statistics comparisons, member drill-down and independent balances share authoritative records", async (t) => {
  const { db, ana, vid, other } = await fixture(t);
  const expense = root + "/expenses";
  const newExpense = expense + "/new";
  for (const fields of [
    {
      title: "Paid by Ana",
      date: "2025-12-29",
      amount: "100",
      method: "exact",
      share_1: "30",
      share_2: "70",
    },
    {
      title: "Vid only",
      date: "2026-01-02",
      amount: "50",
      payer: "2",
      participants: ["2"],
    },
    {
      title: "Ana involved",
      date: "2026-01-05",
      amount: "120",
      payer: "2",
      method: "exact",
      share_1: "20",
      share_2: "100",
    },
    {
      title: "New housing",
      date: "2026-01-06",
      category: "housing",
      amount: "40",
      participants: ["2"],
    },
  ])
    await post(ana, expense, newExpense, expenseFields(fields));

  const range = "preset=custom&from=2026-01-01&to=2026-01-31";
  const yearly = await ana
    .get(root + "/statistics?preset=year&year=2026&tab=categories")
    .expect(200);
  assert.match(yearly.text, /100,00/);
  const categories = await ana
    .get(root + "/statistics?" + range + "&tab=categories")
    .expect(200);
  assert.match(categories.text, /170,00/);
  assert.match(categories.text, /100,00/);
  assert.match(categories.text, /70,00/);
  assert.doesNotMatch(categories.text, /Infinity|NaN/);

  const combined = await ana
    .get(
      expense +
        "?period=custom&from=2026-01-01&to=2026-01-31&category=groceries&member=1&payer=2&participant=1",
    )
    .expect(200);
  assert.match(combined.text, /Ana involved/);
  assert.doesNotMatch(combined.text, /Vid only|New housing|Paid by Ana/);
  await ana.get(expense + "?member=3").expect(422);
  await other.get(expense + "?member=1").expect(404);

  const overview = await ana
    .get(root + "/statistics?" + range + "&member=1")
    .expect(200);
  assert.match(overview.text, /120,00/);
  assert.match(overview.text, /member=1/);
  assert.doesNotMatch(overview.text, /Vid only/);
  const members = await ana
    .get(root + "/statistics?" + range + "&tab=people")
    .expect(200);
  assert.match(members.text, /20,00/);
  assert.match(members.text, /170,00/);
  assert.match(members.text, /190,00/);

  const formUrl = root + "/settlements/new?from=2&to=1";
  const form = await vid.get(formUrl).expect(200);
  await post(vid, root + "/settlements", formUrl, {
    from: "2",
    to: "1",
    date: "2026-01-06",
    amount: "10",
    note: "Partial",
    submissionKey: hidden(form, "submissionKey"),
  });
  const actual = await ana
    .get(root + "/statistics?" + range + "&tab=settlements")
    .expect(200);
  const filtered = await ana
    .get(
      root +
        "/statistics?" +
        range +
        "&tab=settlements&category=dining&payer=1&participant=2&member=1",
    )
    .expect(200);
  const balances = (html) =>
    html
      .match(
        /<div class="analytics-grid">([\s\S]*?)<section class="panel analytics-panel" id="payment-history">/,
      )?.[1]
      ?.trim();
  assert.ok(balances(actual.text));
  assert.equal(balances(filtered.text), balances(actual.text));
  assert.match(actual.text, /80,00/);
  assert.match(filtered.text, /data-status="active"/);
  await post(
    ana,
    root + "/settlements/1/reverse",
    root + "/settlements/1/reverse",
    { version: "1", confirm: "yes" },
  );
  const reversed = await ana
    .get(root + "/statistics?" + range + "&tab=settlements")
    .expect(200);
  assert.match(reversed.text, /90,00/);
  assert.match(reversed.text, /data-status="reversed"/);
  const trends = await ana
    .get(root + "/statistics?" + range + "&tab=trends")
    .expect(200);
  assert.match(trends.text, /210,00/);
  assert.match(trends.text, /100,00/);
  assert.match(trends.text, /90,00/);
  const sharesBefore = db
    .prepare(
      "SELECT expense_id, membership_id, amount_minor FROM expense_allocations ORDER BY expense_id, membership_id",
    )
    .all();
  await post(
    vid,
    "/app/settings/delete",
    "/app/settings?section=accountManagement",
    {
      confirmation: "vid@example.test",
      currentPassword: password,
    },
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT expense_id, membership_id, amount_minor FROM expense_allocations ORDER BY expense_id, membership_id",
      )
      .all(),
    sharesBefore,
  );
  const afterDeletion = await ana
    .get(root + "/statistics?" + range + "&tab=settlements")
    .expect(200);
  assert.match(afterDeletion.text, /90,00/);
});
