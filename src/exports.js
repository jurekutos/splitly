import writeExcelFile from "write-excel-file/node";
import { InputError } from "./audit.js";
import { projectVisible } from "./projects.js";
import { transaction } from "./db.js";
import { decimalString, precision } from "./money.js";

const rowLimit = 20_000;
const textByteLimit = 16 * 1024 * 1024;
export const workbookType =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const files = [
  {
    sheet: "Expenses",
    kind: "expense",
    columns: [
      "expense_id",
      "date",
      "title",
      "description",
      "category_code",
      "payer_membership_id",
      "payer",
      "amount",
      "currency",
      "project_id",
      "project_name",
    ],
    sql: `SELECT e.id, e.date, e.title, e.description, e.category_code, m.id AS payer_membership_id, u.name AS payer,
      e.amount_minor, e.currency, e.project_id, p.name AS project_name
      FROM expenses e JOIN group_memberships m ON m.group_id = e.group_id AND m.id = e.payer_membership_id
      JOIN users u ON u.id = m.user_id
      LEFT JOIN projects p ON p.id=e.project_id
      WHERE e.group_id = ? AND e.date BETWEEN coalesce(?, e.date) AND coalesce(?, e.date) AND e.deleted_at IS NULL AND ${projectVisible("e", "?")} ORDER BY e.date, e.id`,
    row: (r) => [
      r.id,
      r.date,
      r.title,
      r.description,
      r.category_code,
      r.payer_membership_id,
      r.payer,
      { minor: r.amount_minor },
      r.currency,
      r.project_id,
      r.project_name,
    ],
  },
  {
    sheet: "Allocations",
    kind: "allocation",
    columns: [
      "expense_id",
      "date",
      "participant_membership_id",
      "participant",
      "amount",
      "currency",
      "allocation_percent",
      "project_id",
      "project_name",
    ],
    sql: `SELECT e.id, e.date, a.membership_id, u.name AS participant, a.amount_minor, a.percent_bps, e.currency, e.project_id, p.name AS project_name
      FROM expenses e JOIN expense_allocations a ON a.group_id = e.group_id AND a.expense_id = e.id
      JOIN group_memberships m ON m.group_id = a.group_id AND m.id = a.membership_id
      JOIN users u ON u.id = m.user_id
      LEFT JOIN projects p ON p.id=e.project_id
      WHERE e.group_id = ? AND e.date BETWEEN coalesce(?, e.date) AND coalesce(?, e.date) AND e.deleted_at IS NULL AND ${projectVisible("e", "?")} ORDER BY e.date, e.id, a.membership_id`,
    row: (r) => [
      r.id,
      r.date,
      r.membership_id,
      r.participant,
      { minor: r.amount_minor },
      r.currency,
      r.percent_bps === null ? null : { bps: r.percent_bps },
      r.project_id,
      r.project_name,
    ],
  },
  {
    sheet: "Settlements",
    kind: "settlement",
    columns: [
      "settlement_id",
      "date",
      "sender_membership_id",
      "sender",
      "recipient_membership_id",
      "recipient",
      "amount",
      "currency",
      "status",
      "reversed_at_utc",
      "recorded_by",
      "note",
      "project_id",
      "project_name",
    ],
    sql: `SELECT s.id, s.date, s.sender_membership_id, a.name AS sender, s.recipient_membership_id, b.name AS recipient,
      s.amount_minor, s.currency, s.reversed_at, recorder.name AS recorded_by, s.note, s.project_id, p.name AS project_name
      FROM settlements s JOIN group_memberships sender ON sender.group_id = s.group_id AND sender.id = s.sender_membership_id
      JOIN users a ON a.id = sender.user_id
      JOIN group_memberships recipient ON recipient.group_id = s.group_id AND recipient.id = s.recipient_membership_id
      JOIN users b ON b.id = recipient.user_id JOIN users recorder ON recorder.id = s.created_by
      LEFT JOIN projects p ON p.id=s.project_id
      WHERE s.group_id = ? AND s.date BETWEEN coalesce(?, s.date) AND coalesce(?, s.date) AND ${projectVisible("s", "?")} ORDER BY s.date, s.id`,
    row: (r) => [
      r.id,
      r.date,
      r.sender_membership_id,
      r.sender,
      r.recipient_membership_id,
      r.recipient,
      { minor: r.amount_minor },
      r.currency,
      r.reversed_at === null ? "active" : "reversed",
      r.reversed_at === null ? "" : new Date(r.reversed_at).toISOString(),
      r.recorded_by,
      r.note,
      r.project_id,
      r.project_name,
    ],
  },
  {
    sheet: "Debt transfers",
    kind: "subgroup_debt_transfer",
    columns: [
      "date",
      "project_id",
      "project_name",
      "transfer_id",
      "destination_group_id",
      "transfer_membership_id",
      "signed_amount",
      "currency",
      "recorded_by",
    ],
    sql: `SELECT t.id,t.date,t.group_id,t.project_id,p.name AS project_name,g.currency,
      e.membership_id,CAST(e.signed_amount_minor AS TEXT) AS amount,u.name AS recorded_by
      FROM subgroup_transfers t JOIN subgroup_transfer_entries e ON e.transfer_id=t.id
      JOIN projects p ON p.id=t.project_id JOIN groups g ON g.id=t.group_id JOIN users u ON u.id=t.created_by
      WHERE t.group_id=? AND t.date BETWEEN coalesce(?,t.date) AND coalesce(?,t.date)
        AND ${projectVisible("t", "?")} ORDER BY t.date,t.id,e.membership_id`,
    row: (r) => [
      r.date,
      r.project_id,
      r.project_name,
      r.id,
      r.group_id,
      r.membership_id,
      { minor: BigInt(r.amount) },
      r.currency,
      r.recorded_by,
    ],
  },
  ...["expense", "settlement"].map((kind) => ({
    sheet: kind === "expense" ? "Imported expenses" : "Imported settlements",
    kind: "imported_" + kind,
    columns: [
      "import_record_id",
      "import_batch_id",
      "date",
      "description",
      "category_code",
      "source_category",
      "amount",
      "currency",
      "payer",
      "recipient",
      "source_file",
      "source_row",
      "accounting_status",
      "import_status",
      "voided_at_utc",
      "project_id",
      "project_name",
    ],
    sql: `SELECT r.*,p.name AS project_name,v.voided_at,b.filename
      FROM csv_import_records r JOIN csv_import_batches b ON b.group_id=r.group_id AND b.id=r.batch_id
      LEFT JOIN projects p ON p.group_id=r.group_id AND p.id=r.project_id
      LEFT JOIN csv_import_voids v ON v.batch_id=r.batch_id
      WHERE r.group_id=? AND r.date BETWEEN coalesce(?,r.date) AND coalesce(?,r.date)
      AND r.kind='${kind}' AND ${projectVisible("r", "?")} ORDER BY r.date,r.id`,
    row: (r) => [
      r.id,
      r.batch_id,
      r.date,
      r.title,
      r.category_code,
      r.source_category,
      { minor: r.amount_minor },
      r.currency,
      r.payer_name,
      r.recipient_name,
      r.source_file,
      r.source_row,
      r.accounting_status,
      r.voided_at === null ? "completed" : "voided",
      r.voided_at === null ? null : new Date(r.voided_at).toISOString(),
      r.project_id,
      r.project_name,
    ],
  })),
  {
    sheet: "Imported member nets",
    kind: "imported_member_net",
    columns: [
      "import_record_id",
      "import_batch_id",
      "date",
      "participant_membership_id",
      "participant",
      "source_member",
      "signed_amount",
      "imported_share",
      "currency",
      "accounting_status",
      "import_status",
      "project_id",
    ],
    sql: `SELECT r.id,r.batch_id,r.date,r.currency,r.accounting_status,r.project_id,
      e.membership_id,e.display_name,e.source_name,e.signed_amount_minor,e.share_minor,v.voided_at
      FROM csv_import_records r JOIN csv_import_entries e ON e.group_id=r.group_id AND e.record_id=r.id
      LEFT JOIN csv_import_voids v ON v.batch_id=r.batch_id
      WHERE r.group_id=? AND r.date BETWEEN coalesce(?,r.date) AND coalesce(?,r.date)
      AND ${projectVisible("r", "?")} ORDER BY r.date,r.id,e.source_name`,
    row: (r) => [
      r.id,
      r.batch_id,
      r.date,
      r.membership_id,
      r.display_name,
      r.source_name,
      { minor: r.signed_amount_minor },
      r.share_minor === null ? null : { minor: r.share_minor },
      r.currency,
      r.accounting_status,
      r.voided_at === null ? "completed" : "voided",
      r.project_id,
    ],
  },
];

export function exportService(db, groups) {
  const queries = files.map((file) => ({
    ...file,
    statement: db.prepare(file.sql),
  }));
  return (userId, id, { from, to }) =>
    transaction(
      db,
      () => {
        const group = groups.requireGroup(userId, id);
        let count = 0;
        let bytes = 0;
        const sheets = queries.map(
          ({ sheet, kind, columns, statement, row }) => {
            const rows = [];
            for (const record of statement.iterate(
              group.id,
              from,
              to,
              group.membership_id,
            )) {
              count++;
              const cells = row(record);
              for (const cell of cells)
                if (typeof cell === "string") bytes += Buffer.byteLength(cell);
              if (count > rowLimit || bytes > textByteLimit)
                throw new InputError("exportTooLarge");
              rows.push(cells);
            }
            return { sheet, kind, columns, rows };
          },
        );
        return { sheets, currency: group.currency };
      },
      { readOnly: true },
    );
}

function csvCell(value, places, decimal) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  if (typeof value === "object") {
    const number =
      value.minor === undefined
        ? decimalString(value.bps, 2)
        : decimalString(value.minor, places);
    return number.replace(".", decimal);
  }
  // Spreadsheet importers may ignore leading whitespace and format controls before a formula.
  const potentiallyFormula =
    /^[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠−]/u.test(value) ||
    /^[\t\r\n]/.test(value);
  const safe = potentiallyFormula ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function asCsv({ currency, sheets }, { excel = false } = {}) {
  const delimiter = excel ? ";" : ",";
  const decimal = excel ? "," : ".";
  const places = precision(currency);
  const headers = [...new Set(sheets.flatMap(({ columns }) => columns))];
  const lines = [
    ["record_type", ...headers]
      .map((cell) => csvCell(cell, places, decimal))
      .join(delimiter),
  ];
  for (const { kind, columns, rows } of sheets) {
    const indices = headers.map((header) => columns.indexOf(header));
    for (const row of rows)
      lines.push(
        [kind, ...indices.map((index) => row[index])]
          .map((cell) => csvCell(cell, places, decimal))
          .join(delimiter),
      );
  }
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

export async function asWorkbook({ currency, sheets }) {
  const places = precision(currency);
  const amountFormat =
    "#,##0" + (places ? "." + "0".repeat(places) : "") + ' "' + currency + '"';
  function workbookCell(value) {
    if (typeof value === "string") {
      return {
        type: String,
        value: value.replace(
          /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu,
          "\uFFFD",
        ),
      };
    }
    if (typeof value === "number" || value === null) return value;
    if (value.minor === undefined)
      return { type: Number, value: value.bps / 10_000, format: "0.00%" };
    if (
      typeof value.minor === "bigint" &&
      (value.minor > 999999999999999n || value.minor < -999999999999999n)
    )
      return { type: String, value: decimalString(value.minor, places) };
    return {
      type: Number,
      value: Number(decimalString(value.minor, places)),
      format: amountFormat,
    };
  }
  return writeExcelFile(
    sheets.map(({ sheet, columns, rows }) => ({
      sheet,
      stickyRowsCount: 1,
      data: [
        columns.map((value) => ({ type: String, value, fontWeight: "bold" })),
        ...rows.map((row) => row.map(workbookCell)),
      ],
    })),
  ).toBuffer();
}
