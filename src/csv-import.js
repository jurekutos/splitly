import { createHash } from "node:crypto";
import { InputError } from "./audit.js";
import { validDate } from "./expenses.js";
import { parseDecimal, precision, validCurrency } from "./money.js";

export const csvHash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const csvError = (key = "importCsvError") => new InputError(key);

function table(text, delimiter) {
  const rows = [];
  let row = [],
    field = "",
    quoted = false,
    ended = false;
  function cell() {
    row.push(field.trim());
    field = "";
    ended = false;
  }
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
        ended = true;
      } else field += char;
    } else if (char === delimiter) cell();
    else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      cell();
      if (row.some(Boolean)) rows.push(row);
      row = [];
    } else if (char === '"' && !field && !ended) quoted = true;
    else if (ended || char === '"') throw csvError();
    else field += char;
  }
  if (quoted) throw csvError();
  if (field || ended || row.length) {
    cell();
    if (row.some(Boolean)) rows.push(row);
  }
  return rows;
}

function readTable(text) {
  for (const delimiter of [",", ";"]) {
    try {
      const rows = table(text, delimiter);
      if (
        rows[0]?.some((value) => value.toLowerCase() === "date") &&
        rows[0].length >= 5
      )
        return rows;
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
    }
  }
  throw csvError();
}

export function parseImportCsv(text) {
  const [header, ...data] = readTable(text.replace(/^\uFEFF/, ""));
  const keys = header.map((value) => value.toLowerCase());
  const custom = keys.includes("record_type");
  const required = [
    "date",
    "description",
    "category",
    custom ? "amount" : "cost",
    "currency",
  ];
  if (
    new Set(keys).size !== keys.length ||
    required.some((key) => !keys.includes(key)) ||
    data.length > 3000
  )
    throw csvError();
  const reserved = new Set([
    ...required,
    "record_type",
    "payer",
    "recipient",
    "source_file",
    "source_row",
    "accounting_status",
  ]);
  const members = header.flatMap((name, i) => {
    if (reserved.has(keys[i])) return [];
    if (custom && !keys[i].endsWith("_net")) return [];
    return [{ name: custom ? name.slice(0, -4).trim() : name, i }];
  });
  const names = new Set(members.map(({ name }) => name));
  const categories = new Set();
  const rows = [];
  const fileKey = csvHash([header, data]);
  data.forEach((columns, index) => {
    const get = (key) => columns[keys.indexOf(key)] ?? "";
    if (!custom && !get("date") && /^total balance$/i.test(get("description")))
      return;
    if (columns.length !== header.length || !validDate(get("date")))
      throw csvError();
    const sourceCategory = get("category");
    const payment = /^payment$/i.test(sourceCategory);
    const kind = custom
      ? get("record_type").toLowerCase()
      : payment
        ? "settlement"
        : "expense";
    if (
      !["expense", "settlement"].includes(kind) ||
      (payment && kind !== "settlement")
    )
      throw csvError();
    const currency = get("currency").toUpperCase();
    const status = get("accounting_status").toLowerCase();
    if (status && !["historical", "active"].includes(status))
      throw csvError("importStatusError");
    if (!validCurrency(currency)) throw csvError();
    const places = precision(currency);
    const amount = parseDecimal(get(custom ? "amount" : "cost"), places);
    if (!amount) throw csvError();
    const net = members
      .filter(({ i }) => columns[i] !== "")
      .map(({ name, i }) => {
        const value = columns[i];
        const amount = parseDecimal(value.replace(/^[+-]/, ""), places);
        return { name, net: value.startsWith("-") ? -amount : amount };
      });
    const payer = get("payer"),
      recipient = get("recipient");
    if (
      net.reduce((sum, item) => sum + BigInt(item.net), 0n) !== 0n ||
      net.some((item) => Math.abs(item.net) > amount)
    )
      throw csvError();
    const positive = net.filter((item) => item.net > 0),
      negative = net.filter((item) => item.net < 0);
    if (
      positive.reduce((sum, item) => sum + BigInt(item.net), 0n) >
      BigInt(amount)
    )
      throw csvError();
    if (
      kind === "settlement" &&
      net.some((item) => item.net !== 0) &&
      (positive.length !== 1 ||
        negative.length !== 1 ||
        positive[0].net !== amount ||
        (payer && payer !== positive[0].name) ||
        (recipient && recipient !== negative[0].name))
    )
      throw csvError();
    const from = payer || positive[0]?.name || "",
      to = recipient || negative[0]?.name || "";
    if (kind === "settlement") {
      if (!from || !to || from === to) throw csvError();
      names.add(from);
      names.add(to);
      if (!net.some((item) => item.net !== 0)) {
        net.length = 0;
        net.push({ name: from, net: amount }, { name: to, net: -amount });
      }
    } else categories.add(sourceCategory);
    const sourceFile = get("source_file"),
      sourceRow = get("source_row");
    if (Boolean(sourceFile) !== Boolean(sourceRow)) throw csvError();
    const title = get("description");
    if (
      title.length > 2000 ||
      sourceCategory.length > 120 ||
      sourceFile.length > 255 ||
      sourceRow.length > 80
    )
      throw csvError();
    const day = get("date");
    rows.push({
      kind,
      currency,
      status,
      date: day,
      title,
      sourceCategory,
      amount,
      net,
      from: kind === "settlement" ? from : "",
      to: kind === "settlement" ? to : "",
      sourceFile,
      sourceRow,
      sourceKey: csvHash(
        sourceFile ? [sourceFile, sourceRow] : [fileKey, index],
      ),
      fingerprint: csvHash([
        kind,
        currency,
        day,
        title,
        sourceCategory,
        amount,
        net
          .filter((item) => item.net !== 0)
          .sort((a, b) => a.name.localeCompare(b.name)),
      ]),
    });
  });
  if (
    !rows.length ||
    names.size > 50 ||
    categories.size > 100 ||
    [...names].some((name) => !name || name.length > 80)
  )
    throw csvError();
  return { rows, members: [...names], categories: [...categories] };
}

export function reconstructEqual(row) {
  if (row.net.length !== 2) return null;
  const payer = row.net.find((item) => item.net > 0);
  if (!payer || Math.abs(2 * payer.net - row.amount) > 1) return null;
  return {
    payer: payer.name,
    shares: new Map(
      row.net.map((item) => [
        item.name,
        item.name === payer.name ? row.amount - payer.net : payer.net,
      ]),
    ),
  };
}
