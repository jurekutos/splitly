import { randomUUID } from "node:crypto";
import { InputError, positiveId, recordAudit } from "./audit.js";
import {
  csvError,
  csvHash,
  parseImportCsv,
  reconstructEqual,
} from "./csv-import.js";
import { storeCsvDraft } from "./import-drafts.js";
import { transaction } from "./db.js";
import { today } from "./expenses.js";
import { mainPool, projectVisible } from "./projects.js";

const mappings = {
  dining: /dining|restaurant|liquor|food and drink/,
  groceries: /grocer|supermarket/,
  internet: /internet/,
  phone: /phone/,
  utilities: /electric|utilities|heat|water/,
  housing: /rent|mortgage|home -|maintenance/,
  transport: /gas\/fuel|car|taxi|transport|bus\/train|parking/,
  travel: /hotel|plane|travel/,
  health: /medical|health/,
  pets: /pet/,
  sports: /sport|recreation/,
  leisure: /entertainment|movies|music/,
  household: /household|furniture|electronic|cleaning|clothing/,
  gifts: /gift/,
};
export function suggestCategory(value) {
  const lower = value.toLowerCase();
  return (
    Object.keys(mappings).find(
      (key) => key === lower || mappings[key].test(lower),
    ) ?? "other"
  );
}

export function importService(db, groups, projects, ledger) {
  const batchInsert = db.prepare(`INSERT INTO csv_import_batches
    (group_id,project_id,actor_id,filename,created_at,record_count,historical_count)
    VALUES (?,?,?,?,?,?,?)`);
  const itemInsert = db.prepare(`INSERT INTO csv_import_records
    (batch_id,group_id,project_id,source_key,fingerprint,source_file,source_row,kind,
      accounting_status,date,title,source_category,category_code,amount_minor,currency,
      payer_membership_id,payer_name,recipient_name,source_identity)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const entryInsert = db.prepare(
    "INSERT INTO csv_import_entries VALUES (?,?,?,?,?,?,?)",
  );
  const existing = db.prepare(
    "SELECT fingerprint FROM effective_csv_import_records WHERE group_id=? AND coalesce(source_identity,source_key)=?",
  );
  const similar = db.prepare(
    "SELECT 1 FROM effective_csv_import_records WHERE group_id=? AND fingerprint=? LIMIT 1",
  );
  const categories = db.prepare(
    "SELECT code FROM expense_categories ORDER BY rowid",
  );
  function destination(actor, groupId, projectId, write) {
    const group = groups.requireGroup(actor, groupId, write);
    const project = projectId
      ? projects.requireProject(group, projectId)
      : null;
    if (write && (project?.closed_at || project?.archived_at))
      throw csvError("importDestinationError");
    return { group, project };
  }
  function stage(actor, filename, content) {
    parseImportCsv(content);
    const id = randomUUID();
    transaction(db, () => storeCsvDraft(db, { id, actor, filename, content }));
    return id;
  }
  function draft(actor, id) {
    const row = db
      .prepare(
        "SELECT filename,content FROM csv_import_drafts WHERE id=? AND actor_id=? AND expires_at>?",
      )
      .get(typeof id === "string" ? id : "", actor, Date.now());
    if (!row) throw new InputError("importDraftError", 404);
    return { id, filename: row.filename, ...parseImportCsv(row.content) };
  }
  function options(actor, groupId, projectId) {
    const { group, project } = destination(actor, groupId, projectId, true);
    const allowed = project
      ? new Set(projects.memberIds(group.id, project.id))
      : null;
    return {
      group,
      project,
      people: groups
        .allMembers(group.id)
        .filter((person) => !allowed || allowed.has(person.id)),
      codes: categories.all().map((row) => row.code),
    };
  }
  function prepare(actor, groupId, projectId, data, body) {
    const { group, project, people, codes } = options(
      actor,
      groupId,
      projectId,
    );
    const defaultStatus = body.defaultStatus || "historical";
    if (!["active", "historical"].includes(defaultStatus))
      throw csvError("importStatusError");
    const names = new Map(people.map((person) => [person.id, person]));
    const targets = new Set();
    const members = new Map(
      data.members.map((name, i) => {
        const raw = body["member_" + i];
        const id = positiveId(raw);
        if (raw !== "external" && (!names.has(id) || targets.has(id)))
          throw csvError("importMappingError");
        if (id) targets.add(id);
        return [name, names.get(id) ?? null];
      }),
    );
    const categoryMap = new Map(
      data.categories.map((name, i) => {
        const code = body["category_" + i];
        if (!codes.includes(code)) throw csvError("importMappingError");
        return [name, code];
      }),
    );
    const keys = new Map(),
      fingerprints = new Set(),
      impact = new Map();
    const rows = [];
    let duplicates = 0,
      similarCount = 0,
      spending = 0n,
      payments = 0n,
      historical = 0,
      skippedCurrency = 0;
    for (const row of data.rows) {
      if (row.currency !== group.currency) {
        if (body.matchingCurrency !== "yes")
          throw csvError("importCurrencyError");
        skippedCurrency++;
        continue;
      }
      const prior =
        existing.get(group.id, row.sourceKey)?.fingerprint ??
        keys.get(row.sourceKey);
      if (prior) {
        if (prior !== row.fingerprint) throw csvError("importSourceConflict");
        duplicates++;
        continue;
      }
      keys.set(row.sourceKey, row.fingerprint);
      if (
        fingerprints.has(row.fingerprint) ||
        similar.get(group.id, row.fingerprint)
      )
        similarCount++;
      fingerprints.add(row.fingerprint);
      const status = row.status || defaultStatus;
      const equal = row.kind === "expense" ? reconstructEqual(row) : null;
      const entries = row.net.map((item) => {
        const person = members.get(item.name);
        return {
          ...item,
          id: person?.id ?? null,
          display: person?.name ?? item.name,
          share: equal?.shares.get(item.name) ?? null,
        };
      });
      if (status === "active") {
        if (
          !entries.length ||
          entries.some((entry) => !entry.id || names.get(entry.id).left_at)
        )
          throw csvError("importActiveMembersError");
        if (row.date > today()) throw csvError("importCsvError");
        for (const entry of entries)
          impact.set(
            entry.id,
            (impact.get(entry.id) ?? 0n) + BigInt(entry.net),
          );
      } else historical++;
      if (row.kind === "expense") spending += BigInt(row.amount);
      else payments += BigInt(row.amount);
      rows.push({
        ...row,
        status,
        entries,
        category: categoryMap.get(row.sourceCategory) ?? null,
        payer: row.from || equal?.payer || "",
      });
    }
    const describeChanges = (balance) =>
      [...impact]
        .filter(([, amount]) => amount !== 0n)
        .map(([id, amount]) => {
          const before = balance.get(id) ?? 0n;
          return {
            name: names.get(id).name,
            amount,
            before,
            after: before + amount,
          };
        });
    const changes = describeChanges(
      ledger.allTime(group.id, 0, project?.id ?? null),
    );
    const mainChanges =
      project?.include_in_group_settlements && changes.length
        ? describeChanges(ledger.allTime(group.id))
        : [];
    const dates = rows.map(({ date }) => date).sort();
    const token = csvHash([
      data.id,
      group.id,
      project?.id,
      defaultStatus,
      project?.include_in_group_settlements,
      [...members].map(([key, person]) => [key, person?.id]),
      [...categoryMap],
      rows.map((row) => [row.sourceKey, row.status]),
      similarCount,
      skippedCurrency,
      [...changes, ...mainChanges].map((row) => [
        row.name,
        String(row.before),
        String(row.amount),
      ]),
    ]);
    return {
      rows,
      group,
      project,
      members,
      duplicates,
      similarCount,
      skippedCurrency,
      spending,
      payments,
      historical,
      changes,
      mainChanges,
      token,
      firstDate: dates[0],
      lastDate: dates.at(-1),
      expenseCount: rows.filter((row) => row.kind === "expense").length,
    };
  }
  function apply(ctx, groupId, projectId, id, body) {
    return transaction(db, () => {
      const data = draft(ctx.actor, id);
      const preview = prepare(ctx.actor, groupId, projectId, data, body);
      if (
        preview.token !== body.previewToken ||
        (preview.similarCount && body.acceptSimilar !== "yes")
      )
        throw csvError("importPreviewError");
      if (!preview.rows.length) throw csvError("importNoNew");
      const batch = batchInsert.run(
        preview.group.id,
        preview.project?.id ?? null,
        ctx.actor,
        data.filename,
        Date.now(),
        preview.rows.length,
        preview.historical,
      ).lastInsertRowid;
      for (const row of preview.rows) {
        const payer = preview.members.get(row.payer);
        const recipient = preview.members.get(row.to);
        const id = itemInsert.run(
          batch,
          preview.group.id,
          preview.project?.id ?? null,
          csvHash([row.sourceKey, batch]),
          row.fingerprint,
          row.sourceFile || data.filename,
          row.sourceRow,
          row.kind,
          row.status,
          row.date,
          row.title,
          row.sourceCategory,
          row.category,
          row.amount,
          row.currency,
          payer?.id ?? null,
          row.payer ? (payer?.name ?? row.payer) : null,
          row.to ? (recipient?.name ?? row.to) : null,
          row.sourceKey,
        ).lastInsertRowid;
        for (const entry of row.entries)
          entryInsert.run(
            id,
            preview.group.id,
            entry.name,
            entry.display,
            entry.id,
            entry.net,
            entry.share,
          );
      }
      recordAudit(db, {
        ...ctx,
        groupId: preview.group.id,
        kind: "csv_import",
        id: batch,
        action: "create",
        after: {
          filename: data.filename,
          projectId: preview.project?.id ?? null,
          count: preview.rows.length,
          historical: preview.historical,
        },
      });
      db.prepare("DELETE FROM csv_import_drafts WHERE id=?").run(data.id);
      return batch;
    });
  }
  function batchDetails(group, batchId) {
    const row = db
      .prepare(
        `SELECT b.*,v.voided_at,p.name AS project_name,p.closed_at,p.include_in_group_settlements
      FROM csv_import_batches b LEFT JOIN csv_import_voids v ON v.batch_id=b.id
      LEFT JOIN projects p ON p.group_id=b.group_id AND p.id=b.project_id
      WHERE b.group_id=? AND b.id=?`,
      )
      .get(group.id, batchId);
    if (!row) throw new InputError("notFound", 404);
    if (row.project_id) projects.requireProject(group, row.project_id);
    return row;
  }

  const nativeDependency = db.prepare(`
    SELECT 1 FROM settlements s WHERE s.group_id=$group AND s.updated_at >= $created
      AND (CASE WHEN $pool IS NULL THEN ${mainPool("s")} ELSE s.project_id=$pool END) LIMIT 1
  `);
  const importedDependency = db.prepare(`
    SELECT 1 FROM effective_csv_import_records r WHERE r.group_id=$group AND r.batch_id>$batch
      AND r.kind='settlement' AND r.accounting_status='active'
      AND (CASE WHEN $pool IS NULL THEN ${mainPool("r")} ELSE r.project_id=$pool END) LIMIT 1
  `);
  const transferDependency = db.prepare(
    "SELECT 1 FROM subgroup_transfers WHERE group_id=? AND created_at>=? LIMIT 1",
  );
  function canVoid(batch) {
    if (batch.voided_at || batch.closed_at) return false;
    if (batch.record_count === batch.historical_count) return true;
    const pool =
      batch.include_in_group_settlements === 0 ? batch.project_id : null;
    return (
      !nativeDependency.get({
        group: batch.group_id,
        created: batch.created_at,
        pool,
      }) &&
      !importedDependency.get({
        group: batch.group_id,
        batch: batch.id,
        pool,
      }) &&
      !(
        pool === null &&
        transferDependency.get(batch.group_id, batch.created_at)
      )
    );
  }
  function voidBatch(ctx, groupId, batchId) {
    return transaction(db, () => {
      const group = groups.requireGroup(ctx.actor, groupId, true);
      const batch = batchDetails(group, batchId);
      if (!canVoid(batch)) throw new InputError("importVoidBlocked", 409);
      const now = Date.now();
      db.prepare("INSERT INTO csv_import_voids VALUES (?,?,?,?)").run(
        batch.id,
        group.id,
        ctx.actor,
        now,
      );
      recordAudit(db, {
        ...ctx,
        groupId: group.id,
        kind: "csv_import",
        id: batch.id,
        action: "void",
        before: { status: "completed" },
        after: { status: "voided", voidedAt: now },
      });
    });
  }

  function history(actor, groupId, projectId, query = {}) {
    const { group, project } = destination(actor, groupId, projectId, false);
    const page = Math.min(positiveId(query.page) ?? 1, 100000);
    const kind = ["expense", "settlement"].includes(query.kind)
      ? query.kind
      : null;
    const batch = positiveId(query.batch);
    const record = positiveId(query.record);
    const details = batch ? batchDetails(group, batch) : null;
    const rows = db
      .prepare(
        `SELECT r.*, b.filename, b.created_at, b.record_count, b.historical_count, v.voided_at,
      p.name AS project_name
      FROM csv_import_records r JOIN csv_import_batches b ON b.group_id=r.group_id AND b.id=r.batch_id
      LEFT JOIN csv_import_voids v ON v.batch_id=r.batch_id
      LEFT JOIN projects p ON p.group_id=r.group_id AND p.id=r.project_id
      WHERE r.group_id=$group AND (CASE WHEN $project IS NOT NULL THEN r.project_id=$project
        WHEN $kind='settlement' THEN ${mainPool("r")} ELSE 1 END)
      AND ${projectVisible("r", "$viewer")} AND ($kind IS NULL OR r.kind=$kind)
      AND ($record IS NULL OR r.id=$record) AND ($batch IS NULL OR r.batch_id=$batch) ORDER BY r.date DESC,r.id DESC LIMIT 51 OFFSET $offset`,
      )
      .all({
        group: group.id,
        project: project?.id ?? null,
        viewer: group.membership_id,
        kind,
        batch,
        record,
        offset: (page - 1) * 50,
      });
    const entries = db.prepare(
      "SELECT * FROM csv_import_entries WHERE record_id=? ORDER BY source_name",
    );
    if (record && !rows.length) throw new InputError("notFound", 404);
    return {
      group,
      project,
      page,
      kind,
      batch,
      details,
      canVoid: Boolean(details && group.role === "admin" && canVoid(details)),
      record,
      more: rows.length > 50,
      rows: rows
        .slice(0, 50)
        .map((row) => ({ ...row, entries: entries.all(row.id) })),
    };
  }
  return { stage, draft, options, prepare, apply, history, voidBatch };
}
