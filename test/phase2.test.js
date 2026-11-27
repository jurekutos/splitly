import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { formatMemberCount } from "../src/i18n.js";
import request from "supertest";
import sharp from "sharp";
import { hashPassword } from "../src/accounts.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { parseDecimal, splitAmount, precision } from "../src/money.js";
import { sanitizeReceipts } from "../src/receipts.js";

const password = "test-eight";
const tokenFrom = (response) => {
  const token = response.text.match(/name="_csrf" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(token, "expected page to contain a CSRF token");
  return token;
};

async function setup(t) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const messages = [];
  const app = await createApp({
    config: loadConfig({ NODE_ENV: "test" }),
    db,
    mail: (message) => messages.push(message),
  });
  const passwordHash = await hashPassword(password);
  const addUser =
    db.prepare(`INSERT INTO users (name, email, password_hash, email_verified_at, created_at, updated_at)
    VALUES (?, ?, ?, 1, 1, 1)`);
  return {
    db,
    messages,
    app,
    async user(name) {
      const email = name + "@example.test";
      const { lastInsertRowid: id } = addUser.run(name, email, passwordHash);
      const agent = request.agent(app);
      await post(agent, "/login", "/login", { email, password });
      return { agent, id, email };
    },
  };
}

async function post(agent, path, from, form = {}, expected = 303) {
  const view = await agent.get(from).expect(200);
  return agent
    .post(path)
    .type("form")
    .send({ ...form, _csrf: tokenFrom(view) })
    .expect(expected);
}

async function createGroup(agent, name = "Trodnevni izlet", currency = "EUR") {
  const response = await post(agent, "/app/groups", "/app/groups", {
    name,
    currency,
  });
  await agent.get(response.headers.location).expect(200);
  return response.headers.location;
}

async function shareInvite(agent, base) {
  const manage = base + "/manage";
  await post(agent, base + "/invites", manage, { kind: "link" });
  const response = await agent.get(manage).expect(200);
  const token = /\/invite\?token=([a-f0-9]{64})/.exec(response.text)?.[1];
  assert.ok(token);
  return token;
}

async function accept(agent, token, status = 303) {
  await agent
    .get("/invite?token=" + token)
    .expect(303)
    .expect("Location", "/invite");
  return post(agent, "/invite", "/invite", {}, status);
}

function members(db, base) {
  return db
    .prepare(
      "SELECT id, user_id, left_at, role FROM group_memberships WHERE group_id = ? ORDER BY id",
    )
    .all(Number(base.split("/").at(-1)));
}

test("money uses currency precision and deterministic equal, exact and largest-remainder splits", () => {
  const ids = [9, 3, 6];
  const equal = splitAmount(
    1000,
    ids.map((membershipId) => ({ membershipId })),
    "equal",
    "EUR",
  );
  assert.deepEqual(
    equal.map(({ membershipId, amountMinor }) => [membershipId, amountMinor]),
    [
      [3, 334],
      [6, 333],
      [9, 333],
    ],
  );
  const share = (values) =>
    ids.map((membershipId, i) => ({ membershipId, value: values[i] }));
  assert.deepEqual(
    splitAmount(1000, share(["3", "3,25", "3.75"]), "exact", "EUR").map(
      (row) => row.amountMinor,
    ),
    [325, 375, 300],
  );
  assert.deepEqual(
    splitAmount(1000, share(["33.34", "33.33", "33.33"]), "percent", "EUR").map(
      (row) => row.amountMinor,
    ),
    [333, 333, 334],
  );
  assert.equal(precision("JPY"), 0);
  assert.equal(precision("KWD"), 3);
  assert.equal(parseDecimal("1,011", precision("KWD")), 1011);
  assert.throws(() => parseDecimal("1.1", precision("JPY")), /splitError/);
  assert.throws(
    () => splitAmount(1000, share(["40", "40", "19.99"]), "percent", "EUR"),
    /splitError/,
  );
  assert.throws(
    () => splitAmount(1000, share(["1", "1", "1"]), "exact", "EUR"),
    /splitError/,
  );
});

function pdfReceipt(pageOptions = "") {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] " +
      pageOptions +
      " >>",
  ];
  let content = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = content.length;
    content += index + 1 + " 0 obj\n" + body + "\nendobj\n";
    return offset;
  });
  const tableOffset = content.length;
  content +=
    "xref\n0 4\n0000000000 65535 f \n" +
    offsets
      .map((offset) => String(offset).padStart(10, "0") + " 00000 n \n")
      .join("") +
    "trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n" +
    tableOffset +
    "\n%%EOF\n";
  return {
    originalname: "receipt.pdf",
    mimetype: "application/pdf",
    buffer: Buffer.from(content),
  };
}

test("receipt checks accept ordinary PDF records and reject invalid or interactive PDFs", async () => {
  const pdf = pdfReceipt();
  const [saved] = await sanitizeReceipts([pdf]);
  assert.equal(saved.mime, "application/pdf");
  assert.deepEqual(saved.content, pdf.buffer);
  await assert.rejects(
    sanitizeReceipts([pdfReceipt("/A << /S /Java#53cript >>")]),
    /receiptError/,
  );
  await assert.rejects(
    sanitizeReceipts([{ ...pdf, buffer: Buffer.from("%PDF-1.4\n%%EOF") }]),
    /receiptError/,
  );
});

test("invitation requires consent and a verified matching account, and survives signup", async (t) => {
  const { db, app, user, messages } = await setup(t);
  const owner = await user("ana");
  const outsider = await user("outsider");
  const base = await createGroup(owner.agent);
  await outsider.agent.get(base).expect(404);
  await post(owner.agent, base + "/invites", base + "/manage", {
    kind: "email",
    email: "new@example.test",
  });
  await setImmediate();
  const invite = messages.find(({ purpose }) => purpose === "invite");
  assert.ok(invite);
  assert.equal(invite.email, "new@example.test");
  await accept(outsider.agent, invite.token, 422);
  assert.equal(members(db, base).length, 1);
  const newcomer = request.agent(app);
  await newcomer
    .get("/invite?token=" + invite.token)
    .expect(303)
    .expect("Location", "/invite");
  const publicPage = await newcomer.get("/invite").expect(200);
  assert.ok(!publicPage.text.includes("Trodnevni izlet"));
  await post(newcomer, "/register", "/register", {
    name: "Nova",
    email: "new@example.test",
    password,
  });
  await post(
    newcomer,
    "/login",
    "/login",
    { email: "new@example.test", password },
    403,
  );
  assert.equal(members(db, base).length, 1);
  await setImmediate();
  const verification = messages.find(({ purpose }) => purpose === "verify");
  await post(newcomer, "/verify", "/verify?token=" + verification.token, {
    password,
    token: verification.token,
  });
  await post(newcomer, "/login", "/login", {
    email: "new@example.test",
    password,
  });
  await newcomer.get("/app").expect(303).expect("Location", "/invite");
  assert.equal(members(db, base).length, 1);
  await post(newcomer, "/invite", "/invite").then((r) =>
    assert.equal(r.headers.location, base),
  );
  assert.equal(members(db, base).length, 2);
  await outsider.agent.get(base).expect(404);
  await outsider.agent.get("/invite?token=" + invite.token).expect(404);
  const replay = await shareInvite(owner.agent, base);
  const openInvite = db
    .prepare("SELECT id FROM invitations WHERE accepted_at IS NULL")
    .get();
  await post(
    owner.agent,
    base + "/invites/" + openInvite.id + "/revoke",
    base + "/manage",
  );
  await outsider.agent.get("/invite?token=" + replay).expect(404);
  const expired = await shareInvite(owner.agent, base);
  db.prepare(
    "UPDATE invitations SET expires_at = 0 WHERE accepted_at IS NULL AND revoked_at IS NULL",
  ).run();
  await outsider.agent.get("/invite?token=" + expired).expect(404);
});

test("group switching persists and last administrator must transfer or delete the group", async (t) => {
  const { db, user } = await setup(t);
  const owner = await user("owner");
  const member = await user("member");
  const first = await createGroup(owner.agent, "Family ledger");
  const second = await createGroup(owner.agent, "Co-op ledger", "CHF");
  await owner.agent.get("/app").expect(303).expect("Location", second);
  await post(owner.agent, "/app/groups/switch", "/app/groups", {
    group: first.split("/").at(-1),
  });
  await post(owner.agent, "/logout", first);
  await post(owner.agent, "/login", "/login", { email: owner.email, password });
  await owner.agent.get("/app").expect(303).expect("Location", first);
  await post(
    owner.agent,
    first + "/leave",
    first + "/manage",
    { confirm: "yes" },
    422,
  );
  await post(
    owner.agent,
    "/app/settings/delete",
    "/app/settings",
    { confirmation: owner.email, currentPassword: password },
    422,
  );
  assert.equal(
    db.prepare("SELECT deleted_at FROM users WHERE id = ?").get(owner.id)
      .deleted_at,
    null,
  );
  await accept(member.agent, await shareInvite(owner.agent, first));
  const [ownerRecord, memberRecord] = members(db, first);
  const nonAdmin = await member.agent.get(first + "/manage").expect(200);
  assert.doesNotMatch(
    nonAdmin.text,
    /class="expense-more group-member-actions"/,
  );
  await member.agent
    .get(first + "/manage?tab=invitations")
    .expect(200)
    .expect(/skrbnik/i);
  await post(
    member.agent,
    first + "/members/" + ownerRecord.id + "/role",
    first + "/manage",
    { role: "member" },
    403,
  );
  await post(
    owner.agent,
    first + "/members/" + memberRecord.id + "/role",
    first + "/manage",
    { role: "admin" },
  );
  await post(owner.agent, first + "/leave", first + "/manage", {
    confirm: "yes",
  });
  assert.ok(members(db, first)[0].left_at);
  await owner.agent.get(first + "/expenses").expect(404);
  await owner.agent.get("/app").expect(303).expect("Location", second);
  await member.agent.get(first + "/delete").expect(404);
  await post(
    member.agent,
    first + "/delete",
    first + "/manage",
    { confirm: "wrong name" },
    422,
  );
  await post(member.agent, first + "/delete", first + "/manage", {
    confirm: "Family ledger",
  });
  await member.agent.get(first).expect(404);
  assert.ok(
    db
      .prepare("SELECT deleted_at FROM groups WHERE id = ?")
      .get(Number(first.split("/").at(-1))).deleted_at,
  );
  assert.equal(
    db
      .prepare("SELECT count(*) AS n FROM group_memberships WHERE group_id = ?")
      .get(Number(first.split("/").at(-1))).n,
    2,
  );
});

test("three-way expenses, scoped filters and receipts survive audited edits and soft deletion", async (t) => {
  const { db, user } = await setup(t);
  const owner = await user("ana");
  const editor = await user("bojan");
  const third = await user("cilka");
  const stranger = await user("other");
  const otherGroup = await createGroup(stranger.agent, "Other group");
  const foreignMember = members(db, otherGroup)[0].id;
  const group = await createGroup(owner.agent);
  await accept(editor.agent, await shareInvite(owner.agent, group));
  await accept(third.agent, await shareInvite(owner.agent, group));
  const [payer, second, last] = members(db, group).map(({ id }) => id);
  const expenses = group + "/expenses";
  const form = {
    title: "Čaj za tri",
    description: "Večerni nakup",
    amount: "10,00",
    date: "2026-11-02",
    payer,
    category: "groceries",
    method: "equal",
    participants: [payer, second, last],
  };
  await owner.agent.get(expenses).expect(200);
  await post(
    owner.agent,
    expenses,
    expenses + "/new",
    { ...form, payer: foreignMember },
    422,
  );
  await post(
    owner.agent,
    expenses,
    expenses + "/new",
    { ...form, participants: [payer, foreignMember] },
    422,
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM expenses").get().n, 0);
  const png = await sharp({
    create: { width: 16, height: 16, channels: 3, background: "#123456" },
  })
    .png()
    .toBuffer();
  const csrf = tokenFrom(await owner.agent.get(expenses + "/new"));
  const multipart = (agent, token, file) => {
    let upload = agent.post(expenses).field("_csrf", token);
    for (const [key, value] of Object.entries(form))
      upload = upload.field(
        key,
        Array.isArray(value) ? value.map(String) : String(value),
      );
    return upload.attach("receipts", file, "receipt.png");
  };
  await multipart(owner.agent, "0".repeat(64), png).expect(403);
  await multipart(owner.agent, csrf, Buffer.from("invalid data")).expect(422);
  const created = await multipart(owner.agent, csrf, png).expect(303);
  const detail = created.headers.location;
  const expenseId = Number(detail.split("/").at(-1));
  const detailPage = await editor.agent.get(detail).expect(200);
  assert.match(detailPage.text, /Čaj za tri/);
  const receiptKey = db
    .prepare("SELECT storage_key FROM expense_attachments")
    .get().storage_key;
  const receipt = detail + "/receipts/" + receiptKey;
  await editor.agent
    .get(receipt)
    .expect(200)
    .expect("Content-Type", /image\/webp/)
    .expect("Content-Disposition", /attachment/);
  await stranger.agent.get(receipt).expect(404);
  await owner.agent.get(otherGroup + "/expenses/" + expenseId).expect(404);
  await stranger.agent
    .get(otherGroup + "/expenses/" + expenseId + "/receipts/" + receiptKey)
    .expect(404);
  const amounts = () =>
    db
      .prepare(
        "SELECT amount_minor FROM expense_allocations ORDER BY membership_id",
      )
      .all()
      .map(({ amount_minor }) => amount_minor);
  assert.deepEqual(amounts(), [334, 333, 333]);
  await post(
    owner.agent,
    group + "/manage",
    group + "/manage",
    { name: "Trodnevni izlet", currency: "CHF" },
    422,
  );
  await post(editor.agent, detail + "/edit", detail + "/edit", {
    ...form,
    amount: "8",
    version: 1,
  });
  assert.deepEqual(amounts(), [267, 267, 266]);
  await post(
    owner.agent,
    detail + "/edit",
    detail + "/edit",
    { ...form, version: 1 },
    409,
  );
  await post(editor.agent, detail + "/edit", detail + "/edit", {
    ...form,
    method: "percent",
    version: 2,
    ["share_" + payer]: "33.33",
    ["share_" + second]: "33.33",
    ["share_" + last]: "33.34",
  });
  assert.deepEqual(amounts(), [333, 333, 334]);
  assert.match(
    (await editor.agent.get(expenses + "/new")).text,
    /value="percent" selected/,
  );
  await post(third.agent, group + "/leave", group + "/manage", {
    confirm: "yes",
  });
  await third.agent.get(receipt).expect(404);
  await post(owner.agent, expenses, expenses + "/new", form, 422);
  await post(editor.agent, detail + "/edit", detail + "/edit", {
    ...form,
    amount: "8",
    version: 3,
  });
  assert.deepEqual(amounts(), [267, 267, 266]);
  const filtered = await owner.agent
    .get(expenses)
    .query({
      q: "ČAJ",
      month: "2026-11",
      category: "groceries",
      payer,
      participant: last,
    })
    .expect(200);
  assert.match(filtered.text, /Čaj za tri/);
  const empty = await owner.agent
    .get(expenses)
    .query({ from: "2026-12-01" })
    .expect(200);
  assert.doesNotMatch(empty.text, /Čaj za tri/);
  await editor.agent.get(detail + "/delete").expect(200);
  await editor.agent.get(detail).expect(200);
  await post(editor.agent, detail + "/delete", detail + "/delete", {
    version: 4,
    confirm: "yes",
  });
  await owner.agent.get(detail).expect(404);
  await owner.agent.get(receipt).expect(404);
  await owner.agent.get(expenses + "/deleted").expect(200);
  await owner.agent.get(detail + "/history").expect(200);
  await third.agent.get(detail + "/history").expect(404);
  await accept(third.agent, await shareInvite(owner.agent, group));
  assert.equal(members(db, group).at(-1).id, last);
  await third.agent.get(detail + "/history").expect(200);
  const historicalShares = amounts();
  await post(
    owner.agent,
    group + "/members/" + second + "/remove",
    group + "/manage",
    { confirm: "yes" },
  );
  await editor.agent.get(group + "/manage").expect(404);
  assert.deepEqual(amounts(), historicalShares);
  await owner.agent.get(detail + "/history").expect(200);
  const audit = db
    .prepare(
      "SELECT action, actor_id, before_json, after_json, request_id FROM audit_events WHERE entity_kind = 'expense' ORDER BY id",
    )
    .all();
  assert.deepEqual(
    audit.map(({ action }) => action),
    ["create", "update", "update", "update", "delete"],
  );
  assert.equal(audit.at(-1).actor_id, editor.id);
  assert.equal(JSON.parse(audit[1].before_json).amountMinor, 1000);
  assert.ok(audit[0].request_id);
  assert.throws(
    () => db.prepare("DELETE FROM audit_events").run(),
    /append-only/,
  );
});

test("group member counts follow the active locale including Slovenian higher numbers", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 101, 102, 103, 104, 105].map((count) =>
      formatMemberCount("sl", count),
    ),
    [
      "1 član",
      "2 člana",
      "3 člani",
      "4 člani",
      "5 članov",
      "101 član",
      "102 člana",
      "103 člani",
      "104 člani",
      "105 članov",
    ],
  );
  assert.deepEqual(
    [1, 2].map((count) => formatMemberCount("en", count)),
    ["1 member", "2 members"],
  );
  assert.deepEqual(
    [1, 2].map((count) => formatMemberCount("de", count)),
    ["1 Mitglied", "2 Mitglieder"],
  );
});
