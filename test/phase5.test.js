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
    .expect(/statistics\/export/);
  const download =
    root + "/statistics/export?from=2025-10-01&to=2025-10-31&format=";
  await other.get(download + "xlsx").expect(404);
  const standard = await ana.get(download + "csv").expect(200);
  const excel = await ana.get(download + "csv-excel").expect(200);
  assert.match(standard.text, /^\uFEFF"record_type","expense_id"/);
  assert.match(excel.text, /^\uFEFF"record_type";"expense_id"/);
  assert.match(excel.text, /"'=1\+1"/);
  assert.match(excel.text, /;100,00;/);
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
