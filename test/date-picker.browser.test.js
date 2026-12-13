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
  "calendar, expense and statistics workflows work in Chrome",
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
    await context.test(
      "statistics filters, drill-down and balance views work in Chrome",
      async () => {
        const statistics = "/app/groups/1/statistics";
        const range = "preset=custom&from=2026-10-01&to=2026-11-30";
        const filter = "[data-statistics-filters]";
        const ready = (params) =>
          wait(
            "document.readyState==='complete'&&" +
              params
                .map(
                  ([key, value]) =>
                    "new URLSearchParams(location.search).get(" +
                    quote(key) +
                    ")===" +
                    quote(value),
                )
                .join("&&"),
          );
        const chartData = () =>
          evaluate(
            "JSON.parse(document.querySelector('[data-money-chart]').dataset.moneyChart)",
          );
        await navigate(statistics);
        await select(filter + " [name=preset]", "last12Months");
        await ready([["preset", "last12Months"]]);
        await select(filter + " [name=preset]", "custom");
        const before = requests.length;
        await pick("statistics-from", "2026-10-01");
        assert.equal(requests.length, before);
        await pick("statistics-to", "2026-11-30");
        await ready([
          ["preset", "custom"],
          ["from", "2026-10-01"],
          ["to", "2026-11-30"],
        ]);
        assert.equal(await visible("statistics-from"), "01. 10. 2026");
        assert.equal(await visible("statistics-to"), "30. 11. 2026");
        assert.deepEqual(
          await evaluate(
            "Array.from(document.querySelectorAll('.statistics-kpis .kpi > strong'),e=>e.textContent).slice(0,3).map(s=>s.replace(/\\s/g,''))",
          ),
          ["80,00€", "40,00€", "4"],
        );
        assert.equal(
          (await chartData()).series[0].values.reduce(
            (sum, v) => sum + Number(v),
            0,
          ),
          80,
        );
        await select(filter + " [name=member]", "2");
        await ready([["member", "2"]]);
        await select(filter + " [name=payer]", "1");
        await ready([
          ["member", "2"],
          ["payer", "1"],
        ]);
        await select(filter + " [name=participant]", "2");
        await ready([
          ["member", "2"],
          ["payer", "1"],
          ["participant", "2"],
        ]);
        await click(".tabs a[href*='tab=categories']");
        await ready([
          ["tab", "categories"],
          ["member", "2"],
          ["payer", "1"],
          ["participant", "2"],
        ]);
        await click(".analytics-category-head a[href*='category=groceries']");
        await wait(
          "location.pathname===" +
            quote(root) +
            " && new URLSearchParams(location.search).get('category')==='groceries' && document.readyState==='complete'",
        );
        assert.deepEqual(await rows(), ["Market Nov", "Market Oct"]);
        await navigate(statistics + "?" + range + "&tab=people");
        assert.equal((await chartData()).series.length, 2);
        const personLinks = await evaluate(
          "Array.from(document.querySelectorAll('.report-table td a'),a=>a.href)",
        );
        assert.ok(personLinks.some((url) => url.includes("payer=1")));
        assert.ok(personLinks.some((url) => url.includes("participant=2")));

        await navigate(statistics + "?" + range + "&tab=trends");
        await wait(
          "window.Chart && !!Chart.getChart(document.querySelector('[data-money-chart] canvas'))",
        );
        assert.equal((await chartData()).type, "bar");
        assert.equal(
          await evaluate(
            "document.querySelectorAll('.analytics-comparison').length",
          ),
          2,
        );
        const [x, y] = await evaluate(
          "(()=>{const e=document.querySelector('[data-money-chart] canvas');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();const c=Chart.getChart(e);const i=c.data.datasets[0].data.findIndex(v=>v>0);const p=c.getDatasetMeta(0).data[i].getCenterPoint();return [r.left+p.x,r.top+p.y]})()",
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
        await wait(
          "location.pathname===" +
            quote(root) +
            " && new URLSearchParams(location.search).get('from')==='2026-10-01' && document.readyState==='complete'",
        );
        assert.deepEqual(await rows(), ["Market Oct"]);

        db.exec(
          "INSERT INTO settlements (group_id,currency,sender_membership_id,recipient_membership_id,amount_minor,date,note,created_by,updated_by,created_at,updated_at,submission_key) VALUES (1,'EUR',2,1,500,'2026-11-18','Browser payment',1,1,1,1,'00000000-0000-4000-8000-000000000001')",
        );
        await navigate(
          statistics + "?" + range + "&tab=settlements&category=dining",
        );
        assert.equal(
          await evaluate(
            "document.querySelector('.analytics-delta').textContent.replace(/\\s/g,'')",
          ),
          "35,00€",
        );
        assert.equal(
          await evaluate(
            "document.querySelector('#payment-history time').textContent",
          ),
          "18. 11. 2026",
        );
        await click("#payment-history a[data-panel=drawer]");
        await wait(find("[data-panel-body] #settlement-history"));
        assert.equal(
          await evaluate(
            "document.querySelector('[data-remote-panel]').dataset.variant",
          ),
          "drawer",
        );
        await click("[data-panel-close]");

        await navigate(statistics + "?" + range + "&member=1&tab=categories");
        await click(".filter-caption a");
        await ready([
          ["tab", "categories"],
          ["member", null],
        ]);
        for (const [locale, heading] of [
          ["en", "Top categories"],
          ["de", "Größte Kategorien"],
          ["sl", "Največje kategorije"],
        ]) {
          await click(".app-topbar .language-picker summary");
          await click(".app-topbar [name=locale][value=" + locale + "]");
          await wait(
            "document.documentElement.lang===" +
              quote(locale) +
              "&&document.readyState==='complete'",
          );
          await navigate(statistics + "?" + range);
          assert.ok(
            await evaluate(
              "document.querySelector('.analytics-grid').textContent.includes(" +
                quote(heading) +
                ")",
            ),
          );
        }

        await call("Emulation.setDeviceMetricsOverride", {
          width: 390,
          height: 800,
          deviceScaleFactor: 1,
          mobile: true,
        });
        await call("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: "dark" }],
        });
        await evaluate("localStorage.setItem('splitly-theme-mode','system')");
        for (const tab of [
          "overview",
          "categories",
          "people",
          "trends",
          "settlements",
        ]) {
          await navigate(statistics + "?" + range + "&tab=" + tab);
          assert.equal(
            await evaluate("document.documentElement.dataset.theme"),
            "dark",
          );
          assert.ok(
            await evaluate("document.documentElement.scrollWidth<=innerWidth"),
            tab + " fits mobile viewport",
          );
        }
        await wait(find("#payment-history a[data-panel=drawer]"));
        await click("#payment-history a[data-panel=drawer]");
        await wait(find("[data-panel-body] #settlement-history"));
        assert.equal(
          await evaluate(
            "Math.round(document.querySelector('[data-remote-panel]').getBoundingClientRect().width)",
          ),
          390,
        );
        await evaluate("localStorage.removeItem('splitly-theme-mode')");
        await call("Emulation.setDeviceMetricsOverride", {
          width: 1440,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await call("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-reduced-motion", value: "reduce" }],
        });
      },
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
    await context.test(
      "project navigation, contextual panels and lifecycle work on desktop and mobile",
      async () => {
        const group = "/app/groups/1";
        const list = group + "/projects";
        const trip = list + "/1";
        await navigate(list + "/new");
        assert.equal(
          await evaluate(
            "document.querySelectorAll('input[name=members]:checked').length",
          ),
          2,
        );
        await evaluate(
          "document.querySelector('input[name=name]').value='Browser trip';document.querySelector('select[name=settlements]').value='0'",
        );
        await click('form[action="' + list + '"] button.primary');
        await wait("location.pathname === " + quote(trip));
        assert.equal(
          await evaluate(
            "document.querySelectorAll(" +
              quote('.tabs a[href^="' + trip + '"]') +
              ").length",
          ),
          4,
        );
        await click('header a[data-panel="modal"]');
        await wait(find("[data-panel-body] select[name=project]"));
        assert.equal(
          await evaluate(
            find("[data-panel-body] select[name=project]") + ".value",
          ),
          "1",
        );
        await click("[data-panel-close]");
        await navigate(root);
        await click("header a.desktop-add");
        await wait(find("[data-panel-body] select[name=project]"));
        assert.equal(
          await evaluate(
            find("[data-panel-body] select[name=project]") + ".value",
          ),
          "",
        );
        await click("[data-panel-close]");
        await navigate(trip + "/settlements");
        await click(
          'a[data-panel="modal"][href="' + trip + '/settlements/new"]',
        );
        await wait(find("[data-panel-body] form[data-settlement-form]"));
        await click("[data-panel-close]");
        await navigate(trip + "/settings");
        const archive = 'form[action="' + trip + '/archive"]';
        await click("[data-project-confirm-open]");
        await wait(find("[data-project-confirm-dialog][open]"));
        await click("[data-project-confirm-cancel]");
        await wait(
          "!document.querySelector('[data-project-confirm-dialog][open]')",
        );
        await wait(
          "document.activeElement.matches('[data-project-confirm-open]')",
        );
        await click("[data-project-confirm-open]");
        await click(archive + " button[name=confirm]");
        const restore = 'form[action="' + trip + '/restore"]';
        await wait(find(restore));
        await navigate(list + "?status=archived");
        await wait(find('.project-card a[href^="' + trip + '"]'));
        await navigate(trip + "/settings");
        await click("[data-project-confirm-open]");
        await click(restore + " button[name=confirm]");
        await wait(find(archive));
        await navigate(trip);
        assert.equal(
          await evaluate(find('select[name="preset"]') + ".value"),
          "all",
        );
        const projectExpense = addExpense.run(
          "Subgroup lodging",
          "2026-10-05",
          "groceries",
        ).lastInsertRowid;
        allocate.run(projectExpense, projectExpense);
        db.prepare("UPDATE expenses SET project_id=1 WHERE id=?").run(
          projectExpense,
        );
        await navigate(trip + "/settlements");
        await click('a[data-panel="modal"][href*="/settlements/new?"]');
        await wait(find("[data-panel-body] form[data-settlement-form]"));
        await type("[data-panel-body] [name=amount]", "5");
        await click(
          "[data-panel-body] form[data-settlement-form] button.primary",
        );
        await wait("!document.querySelector('[data-remote-panel][open]')");
        const closeLink = 'a[href="' + trip + '/close"]';
        await click(closeLink);
        await wait(find("button[name=mode][value=transfer]"));
        assert.equal(
          db
            .prepare("SELECT amount_minor FROM settlements WHERE project_id=1")
            .get().amount_minor,
          500,
        );
        await call("Emulation.setDeviceMetricsOverride", {
          width: 360,
          height: 820,
          deviceScaleFactor: 1,
          mobile: true,
        });
        for (const width of [360, 430, 768, 1280, 1440]) {
          await call("Emulation.setDeviceMetricsOverride", {
            width,
            height: 820,
            deviceScaleFactor: 1,
            mobile: width < 768,
          });
          await navigate(list);
          assert.ok(
            await evaluate(
              "document.documentElement.scrollWidth <= innerWidth",
            ),
            width + "px project list",
          );
          await navigate(trip + "/settings");
          assert.ok(
            await evaluate(
              "document.documentElement.scrollWidth <= innerWidth",
            ),
            width + "px project settings",
          );
          await navigate(trip + "/close");
          assert.ok(
            await evaluate(
              "document.documentElement.scrollWidth <= innerWidth",
            ),
            width + "px closing preview",
          );
        }
        await call("Emulation.setDeviceMetricsOverride", {
          width: 360,
          height: 820,
          deviceScaleFactor: 1,
          mobile: true,
        });
        for (const [locale, label] of [
          ["sl", "Podskupine"],
          ["en", "Subgroups"],
          ["de", "Untergruppen"],
        ]) {
          await click(".app-topbar .language-picker summary");
          await click(".app-topbar [name=locale][value=" + locale + "]");
          await wait("document.documentElement.lang === " + quote(locale));
          const menuLink = find('.mobile-more a[href="' + list + '"]');
          assert.equal(await evaluate(menuLink + ".textContent.trim()"), label);
          const confirmation = await evaluate(
            find("button[name=mode]") + ".textContent.trim()",
          );
          assert.ok(
            confirmation.length > 10 && confirmation !== "projectTransferClose",
          );
        }
        for (const theme of ["light", "dark"]) {
          await evaluate("localStorage.setItem('splitly-theme-mode','system')");
          await call("Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-color-scheme", value: theme }],
          });
          await navigate(trip + "/close");
          assert.equal(
            await evaluate("document.documentElement.dataset.theme"),
            theme,
          );
          assert.ok(
            await evaluate(
              "document.documentElement.scrollWidth <= innerWidth",
            ),
          );
          await click(".mobile-more summary");
          assert.ok(
            await evaluate(
              find('.mobile-more[open] a[href="' + list + '"]') +
                ".getBoundingClientRect().width > 0",
            ),
          );
        }
        await evaluate(find("button[name=mode]") + ".focus()");
        assert.ok(
          await evaluate("document.activeElement.matches('button[name=mode]')"),
        );
        await click("button[name=mode]");
        await wait("location.pathname === " + quote(trip));
        await wait(find(".project-lifecycle"));
        assert.equal(
          db.prepare("SELECT close_mode FROM projects WHERE id=1").get()
            .close_mode,
          "transfer",
        );
        await navigate(trip + "/settlements");
        await wait(
          find('a[href^="' + trip + '/settlements/"][data-panel="drawer"]'),
        );
        assert.equal(
          await evaluate(
            "Boolean(" +
              find('header a[href="' + trip + '/settlements/new"]') +
              ")",
          ),
          false,
        );
      },
    );
  },
);
