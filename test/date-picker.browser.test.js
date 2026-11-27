import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { hashPassword } from "../src/accounts.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";

const chrome = [
  process.env.CHROME_BIN,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => path && existsSync(path));

async function until(check, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(40);
  }
  assert.fail("Timed out waiting for " + description);
}

test(
  "expense calendars bind and submit dates in all locales and filter one or both boundaries",
  {
    skip: !chrome && "Set CHROME_BIN to a Chrome or Chromium executable",
    timeout: 60000,
  },
  async (context) => {
    const db = openDatabase(":memory:");
    context.after(() => db.close());
    const password = "isolated-browser-test";
    const addUser = db.prepare(
      "INSERT INTO users (name,email,password_hash,email_verified_at,created_at,updated_at) VALUES (?,?,?,1,1,1)",
    );
    const hash = await hashPassword(password);
    addUser.run("Jure", "jure@example.test", hash);
    addUser.run("Hana", "hana@example.test", hash);
    db.exec(
      "INSERT INTO groups (name,currency,created_by,created_at,updated_at) VALUES ('Review Group','EUR',1,1,1); " +
        "INSERT INTO group_memberships (group_id,user_id,role,joined_at) VALUES (1,1,'admin',1),(1,2,'member',1);",
    );
    const addExpense = db.prepare(
      "INSERT INTO expenses (group_id,title,amount_minor,currency,date,payer_membership_id,category_code,description,split_method,created_by,updated_by,created_at,updated_at) " +
        "VALUES (1,?,2000,'EUR',?,1,?,'','equal',1,1,1,1)",
    );
    const allocate = db.prepare(
      "INSERT INTO expense_allocations VALUES (1,?,1,1000,NULL),(1,?,2,1000,NULL)",
    );
    for (const [title, date, category] of [
      ["Market Oct", "2026-10-05", "groceries"],
      ["Restaurant Oct", "2026-10-12", "dining"],
      ["Market Nov", "2026-11-03", "groceries"],
      ["Restaurant Nov", "2026-11-18", "dining"],
    ]) {
      const { lastInsertRowid: id } = addExpense.run(title, date, category);
      allocate.run(id, id);
    }
    const app = await createApp({
      config: loadConfig({ NODE_ENV: "test" }),
      db,
      mail: () => {},
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    context.after(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });

    const profile = mkdtempSync(join(tmpdir(), "splitly-browser-"));
    const browser = spawn(
      chrome,
      [
        "--headless",
        "--disable-gpu",
        "--no-first-run",
        "--disable-background-networking",
        "--remote-debugging-port=0",
        "--user-data-dir=" + profile,
        "about:blank",
      ],
      { windowsHide: true, stdio: "ignore" },
    );
    context.after(async () => {
      if (
        browser.exitCode === null &&
        browser.signalCode === null &&
        browser.pid
      ) {
        const exited = once(browser, "exit");
        browser.kill();
        await exited;
      }
      rmSync(profile, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    });
    const target = await until(async () => {
      try {
        const port = readFileSync(join(profile, "DevToolsActivePort"), "utf8")
          .split("\n")[0]
          .trim();
        const response = await fetch("http://127.0.0.1:" + port + "/json/list");
        return (await response.json())[0]?.webSocketDebuggerUrl;
      } catch {
        return null;
      }
    }, "Chrome DevTools");
    const socket = new WebSocket(target);
    await once(socket, "open");
    context.after(() => socket.close());

    let sequence = 0;
    const pending = new Map();
    const requests = [];
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(data);
      if (
        message.method === "Network.requestWillBeSent" &&
        message.params.type === "Document"
      ) {
        requests.push(message.params.request.url);
      }
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    });
    async function call(method, params = {}) {
      const id = ++sequence;
      const reply = new Promise((resolve) => pending.set(id, resolve));
      socket.send(JSON.stringify({ id, method, params }));
      const { result, error } = await reply;
      assert.ok(!error, error?.message);
      return result;
    }
    async function evaluate(expression) {
      const result = await call("Runtime.evaluate", {
        expression,
        returnByValue: true,
      });
      assert.ok(
        !result.exceptionDetails,
        result.exceptionDetails?.exception?.description,
      );
      return result.result.value;
    }
    const wait = (expression) =>
      until(() => evaluate("Boolean(" + expression + ")"), expression);
    const origin = "http://127.0.0.1:" + server.address().port;
    const root = "/app/groups/1/expenses";
    const quote = JSON.stringify;
    const find = (selector) =>
      "document.querySelector(" + quote(selector) + ")";
    async function navigate(path) {
      await call("Page.navigate", { url: origin + path });
      await wait(
        "document.readyState === 'complete' && location.pathname + location.search === " +
          quote(path),
      );
    }
    async function click(selector) {
      await wait(find(selector));
      if (
        !selector.includes("[data-day=") &&
        !selector.startsWith("[aria-controls=")
      ) {
        await evaluate(find(selector) + ".click()");
        return;
      }
      const [x, y] = await evaluate(
        "(()=>{const e=" +
          find(selector) +
          ";e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()",
      );
      await call("Input.dispatchMouseEvent", {
        type: "mousePressed",
        button: "left",
        clickCount: 1,
        x,
        y,
      });
      await call("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        button: "left",
        clickCount: 1,
        x,
        y,
      });
    }
    async function select(selector, value) {
      await evaluate(
        "(()=>{const e=" +
          find(selector) +
          ";e.value=" +
          quote(value) +
          ";e.dispatchEvent(new Event('change',{bubbles:true}))})()",
      );
    }
    async function type(selector, value, blur = true) {
      await evaluate(
        "(()=>{const e=" + find(selector) + ";e.focus();e.select()})()",
      );
      if (value) {
        await call("Input.insertText", { text: value });
      } else {
        await call("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
        });
        await call("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
        });
      }
      if (blur) await evaluate(find(selector) + ".blur()");
    }
    const open = (id) => click("[aria-controls='" + id + "-calendar']");
    async function pick(id, date) {
      await open(id);
      const popup = "#" + id + "-calendar";
      await wait(find(popup) + ".matches(':popover-open')");
      const [year, month] = date.split("-");
      await select(popup + " [data-calendar-year]", year);
      await select(popup + " [data-calendar-month]", String(Number(month) - 1));
      await click(popup + " [data-day='" + date + "']");
    }
    const visible = (id) => evaluate(find("#" + id + "-manual") + ".value");
    const selected = (id) =>
      evaluate(
        find("#" + id + "-calendar [aria-selected=true] [data-day]") +
          "?.dataset.day",
      );
    const rows = () =>
      evaluate(
        "Array.from(document.querySelectorAll('.data-table tbody .data-title'),e=>e.textContent.trim())",
      );

    async function filtered(action, expected, titles) {
      const before = requests.length;
      await action();
      const expectedQuery = Object.entries(expected)
        .map(([key, value]) =>
          value == null
            ? "!params.has(" + quote(key) + ")"
            : "params.get(" + quote(key) + ")===" + quote(value),
        )
        .join("&&");
      await wait(
        "(()=>{const params=new URLSearchParams(location.search);return document.readyState==='complete'&&" +
          expectedQuery +
          "})()",
      );
      assert.deepEqual(await rows(), titles);
      const sent = requests
        .slice(before)
        .map((url) => new URL(url))
        .filter((url) => url.pathname === root);
      assert.equal(sent.length, 1, "Expected exactly one expense-list request");
      for (const [key, value] of Object.entries(expected))
        assert.equal(sent[0].searchParams.get(key), value);
    }

    await call("Network.enable");
    await call("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await call("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await navigate("/login");
    await evaluate(
      "(()=>{const f=document.querySelector('form[action=\"/login\"]');f.elements.email.value='jure@example.test';f.elements.password.value=" +
        quote(password) +
        ";f.requestSubmit()})()",
    );
    await wait(
      "location.pathname==='/app/groups/1' && document.readyState==='complete'",
    );
    await navigate(root);

    const from = "expense-filter-from";
    const to = "expense-filter-to";
    await filtered(
      () => select("[data-expense-filter] [name=period]", "custom"),
      { period: "custom", from: null, to: null },
      ["Restaurant Nov", "Market Nov", "Restaurant Oct", "Market Oct"],
    );
    await filtered(
      () => pick(from, "2026-10-12"),
      { period: "custom", from: "2026-10-12", to: null },
      ["Restaurant Nov", "Market Nov", "Restaurant Oct"],
    );
    assert.equal(await visible(from), "12. 10. 2026");
    await filtered(
      () => pick(to, "2026-11-03"),
      { from: "2026-10-12", to: "2026-11-03" },
      ["Market Nov", "Restaurant Oct"],
    );
    assert.equal(await visible(to), "03. 11. 2026");
    await pick(to, "2026-10-05");
    assert.equal(
      await evaluate(find("#" + to + "-manual") + ".validity.valid"),
      false,
    );
    assert.deepEqual(await rows(), ["Market Nov", "Restaurant Oct"]);
    await filtered(
      () => type("#" + to + "-manual", ""),
      { from: "2026-10-12", to: null },
      ["Restaurant Nov", "Market Nov", "Restaurant Oct"],
    );
    await filtered(
      () => type("#" + from + "-manual", ""),
      { period: "custom", from: null, to: null },
      ["Restaurant Nov", "Market Nov", "Restaurant Oct", "Market Oct"],
    );
    await filtered(
      () => pick(to, "2026-10-12"),
      { from: null, to: "2026-10-12" },
      ["Restaurant Oct", "Market Oct"],
    );
    await navigate(
      root +
        "?period=custom&q=Market&category=groceries&payer=1&participant=2&sort=oldest",
    );
    await filtered(
      () => pick(from, "2026-11-03"),
      {
        period: "custom",
        from: "2026-11-03",
        q: "Market",
        category: "groceries",
        payer: "1",
        participant: "2",
        sort: "oldest",
      },
      ["Market Nov"],
    );
    await call("Page.reload");
    await wait(
      find("#" + from + "-manual") +
        "?.value === '03. 11. 2026' && document.readyState==='complete'",
    );
    assert.deepEqual(await rows(), ["Market Nov"]);

    const expenseDate = "expense-date";
    for (const [locale, oct, nov, manualText] of [
      ["sl", "12. 10. 2026", "18. 11. 2026", "3. 11. 2026"],
      ["en", "12/10/2026", "18/11/2026", "03/11/2026"],
      ["de", "12.10.2026", "18.11.2026", "03.11.2026"],
    ]) {
      if ((await evaluate("document.documentElement.lang")) !== locale) {
        await click(".app-topbar .language-picker summary");
        await click(".app-topbar [name=locale][value=" + locale + "]");
        await wait(
          "document.documentElement.lang===" +
            quote(locale) +
            " && document.readyState==='complete'",
        );
      }
      await navigate(root + "?period=custom");
      await filtered(
        () => pick(to, "2026-10-12"),
        { period: "custom", to: "2026-10-12" },
        ["Restaurant Oct", "Market Oct"],
      );
      assert.equal(await visible(to), oct);
      await click(".app-page-heading [data-panel=modal]");
      await wait(find("#expense-date-manual"));
      await pick(expenseDate, "2026-11-18");
      assert.equal(await visible(expenseDate), nov);
      assert.equal(
        await evaluate(
          "new FormData(document.querySelector('[data-expense-form]')).get('date')",
        ),
        "2026-11-18",
      );
      await open(expenseDate);
      assert.equal(await selected(expenseDate), "2026-11-18");
      await click("#expense-date-calendar [data-close-calendar]");
      await type("#expense-date-manual", manualText);
      await open(expenseDate);
      assert.equal(await selected(expenseDate), "2026-11-03");
      await click("#expense-date-calendar [data-close-calendar]");
      await type("[data-expense-form] [name=title]", "Browser " + locale);
      await type("[data-expense-form] [name=amount]", "12.00");
      await click(".expense-form-actions button");
      await wait(find("[data-panel-body] time[datetime='2026-11-03']"));
      assert.equal(
        db
          .prepare("SELECT date FROM expenses WHERE title=?")
          .get("Browser " + locale).date,
        "2026-11-03",
      );

      await navigate(root + "?q=Browser+" + locale);
      await click(".data-table .data-title");
      await click("[data-panel-body] a.button.primary");
      await wait(find("#expense-date-manual"));
      assert.equal(
        await visible(expenseDate),
        locale === "sl" ? "03. 11. 2026" : manualText,
      );
      await pick(expenseDate, "2026-11-18");
      assert.equal(await visible(expenseDate), nov, locale + " edit selection");
      await click(".expense-form-actions button");

      await wait(find("[data-panel-body] time[datetime='2026-11-18']"));
      assert.equal(
        db
          .prepare("SELECT date FROM expenses WHERE title=?")
          .get("Browser " + locale).date,
        "2026-11-18",
      );
    }
  },
);
