import { randomUUID } from "node:crypto";
import { InputError, positiveId, recordAudit } from "./audit.js";
import { transaction } from "./db.js";
import {
  decimalString,
  parseDecimal,
  precision,
  splitAmount,
} from "./money.js";
import { groupSpending, projectVisible } from "./projects.js";
import { maxReceipts } from "./receipts.js";

const methods = ["equal", "exact", "percent"];
const pageSize = 30;
const periods = ["all", "thisMonth", "previousMonth", "last12Months", "custom"];

function periodDates(period) {
  const [year, month] = today().split("-").map(Number);
  const start =
    period === "last12Months"
      ? month - 12
      : period === "previousMonth"
        ? month - 2
        : month - 1;
  const end = period === "previousMonth" ? month - 1 : month;
  const day = (monthIndex, dayOfMonth) =>
    new Date(Date.UTC(year, monthIndex, dayOfMonth)).toISOString().slice(0, 10);
  return [day(start, 1), day(end, 0)];
}
const region = "Europe/Ljubljana";
const dateFormatter = new Intl.DateTimeFormat("en", {
  timeZone: region,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function today() {
  const parts = Object.fromEntries(
    dateFormatter
      .formatToParts(new Date())
      .map(({ type, value }) => [type, value]),
  );
  return parts.year + "-" + parts.month + "-" + parts.day;
}

export function validDate(value) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value))
    return false;
  const d = new Date(value + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function selectedIds(value) {
  return (
    Array.isArray(value) ? value : value === undefined ? [] : [value]
  ).map(positiveId);
}

export function expenseService(db, groups, projects) {
  const get = db.prepare(`SELECT e.*, u.name AS payer_name FROM expenses e
    JOIN group_memberships m ON m.group_id = e.group_id AND m.id = e.payer_membership_id
    JOIN users u ON u.id = m.user_id WHERE e.group_id = ? AND e.id = ?`);
  const allocations =
    db.prepare(`SELECT a.membership_id, a.amount_minor, a.percent_bps, u.name
    FROM expense_allocations a JOIN group_memberships m ON m.group_id = a.group_id AND m.id = a.membership_id
    JOIN users u ON u.id = m.user_id WHERE a.group_id = ? AND a.expense_id = ? ORDER BY a.membership_id`);
  const receipts =
    db.prepare(`SELECT storage_key, original_filename, mime, size_bytes FROM expense_attachments
    WHERE group_id = ? AND expense_id = ? AND deleted_at IS NULL ORDER BY created_at, storage_key`);
  const categorySet = new Set(
    db
      .prepare("SELECT code FROM expense_categories ORDER BY rowid")
      .all()
      .map(({ code }) => code),
  );
  db.function("case_fold", { deterministic: true }, (value) =>
    value.toLowerCase(),
  );

  function find(groupId, id, includeDeleted = false) {
    const expense = get.get(groupId, positiveId(id));
    if (!expense || (expense.deleted_at && !includeDeleted))
      throw new InputError("notFound", 404);
    return {
      ...expense,
      allocations: allocations.all(groupId, expense.id),
      receipts: receipts.all(groupId, expense.id),
    };
  }

  function snapshot(expense) {
    return {
      projectId: expense.project_id,
      title: expense.title,
      amountMinor: expense.amount_minor,
      currency: expense.currency,
      date: expense.date,
      payerMembershipId: expense.payer_membership_id,
      category: expense.category_code,
      description: expense.description,
      splitMethod: expense.split_method,
      deletedAt: expense.deleted_at,
      allocations: expense.allocations.map(
        ({ membership_id, amount_minor, percent_bps }) => ({
          membershipId: membership_id,
          amountMinor: amount_minor,
          percentBps: percent_bps,
        }),
      ),
      receipts: expense.receipts.map(({ storage_key, mime, size_bytes }) => ({
        id: storage_key,
        mime,
        size: size_bytes,
      })),
    };
  }

  function audit(ctx, groupId, id, action, before, after) {
    recordAudit(db, {
      ...ctx,
      groupId,
      id,
      kind: "expense",
      action,
      before: before && snapshot(before),
      after: snapshot(after),
    });
  }

  function filters(groupId, query, membershipId) {
    const { from, to, category, payer, participant, member, month } = query;
    const period = query.period ?? (from || to || month ? "custom" : "all");
    const sort = query.sort || "newest";
    const search =
      typeof query.q === "string" ? query.q.trim().slice(0, 120) : "";
    const page = Math.min(positiveId(query.page) ?? 1, 1_000_000);
    if (
      !periods.includes(period) ||
      (from && !validDate(from)) ||
      (to && !validDate(to)) ||
      (from && to && from > to) ||
      (month && (typeof month !== "string" || !validDate(month + "-01"))) ||
      (category && !categorySet.has(category)) ||
      (payer && !positiveId(payer)) ||
      (participant && !positiveId(participant)) ||
      (member && !positiveId(member))
    )
      throw new InputError("filterError");
    const memberIds = new Set(groups.allMembers(groupId).map(({ id }) => id));
    if (
      (payer && !memberIds.has(positiveId(payer))) ||
      (participant && !memberIds.has(positiveId(participant))) ||
      (member && !memberIds.has(positiveId(member)))
    ) {
      throw new InputError("filterError");
    }
    const where = [
      "e.group_id = ?",
      "e.deleted_at IS NULL",
      projectVisible("e", "?"),
    ];
    const args = [groupId, membershipId];
    const project = query.project || "all";
    if (project === "default") where.push(groupSpending("e"));
    else if (project === "regular") where.push("e.project_id IS NULL");
    else if (project !== "all") {
      if (!positiveId(project)) throw new InputError("filterError");
      where.push("e.project_id = ?");
      args.push(positiveId(project));
    }
    if (search) {
      where.push(
        "(instr(case_fold(e.title), case_fold(?)) > 0 OR instr(case_fold(e.description), case_fold(?)) > 0)",
      );
      args.push(search, search);
    }
    if (period !== "all" && period !== "custom") {
      where.push("e.date BETWEEN ? AND ?");
      args.push(...periodDates(period));
    }
    if (month) {
      where.push("e.date BETWEEN ? AND ?");
      args.push(month + "-01", month + "-31");
    }
    if (from) {
      where.push("e.date >= ?");
      args.push(from);
    }
    if (to) {
      where.push("e.date <= ?");
      args.push(to);
    }
    if (category) {
      where.push("e.category_code = ?");
      args.push(category);
    }
    if (payer) {
      where.push("e.payer_membership_id = ?");
      args.push(positiveId(payer));
    }
    if (participant) {
      where.push(
        "EXISTS (SELECT 1 FROM spending_allocations a WHERE a.group_id = e.group_id AND a.expense_id = e.id AND a.membership_id = ?)",
      );
      args.push(positiveId(participant));
    }
    if (member) {
      where.push(
        "(e.payer_membership_id = ? OR EXISTS (SELECT 1 FROM spending_allocations a WHERE a.group_id=e.group_id AND a.expense_id=e.id AND a.membership_id=?))",
      );
      const id = positiveId(member);
      args.push(id, id);
    }
    return {
      where: where.join(" AND "),
      args,
      page,
      values: {
        period,
        project,
        from,
        to,
        category,
        payer,
        participant,
        member,
        month,
        q: search,
        sort,
      },
    };
  }

  function inputs(group, previous, body, projectId) {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const description =
      typeof body.description === "string" ? body.description.trim() : "";
    if (
      !title ||
      Array.from(title).length > 120 ||
      /\p{Cc}/u.test(title) ||
      Array.from(description).length > 2000 ||
      !validDate(body.date) ||
      !categorySet.has(body.category) ||
      !methods.includes(body.method)
    )
      throw new InputError();
    const total = parseDecimal(body.amount, precision(group.currency));
    const payer = positiveId(body.payer);
    const projectMembers = projectId
      ? projects.memberIds(group.id, projectId)
      : null;
    const memberIds = new Set(
      groups
        .activeMembers(group.id)
        .filter(({ id }) => !projectMembers || projectMembers.includes(id))
        .map(({ id }) => id),
    );
    if (!memberIds.has(payer) && payer !== previous?.payer_membership_id)
      throw new InputError("memberError");
    const permitted = new Set([
      ...memberIds,
      ...(previous?.allocations ?? []).map((row) => row.membership_id),
    ]);
    const participants = selectedIds(body.participants);
    if (
      participants.length > 200 ||
      participants.some((id) => !permitted.has(id))
    )
      throw new InputError("memberError");
    if (participants.length === 0) throw new InputError("splitError");
    const shares = splitAmount(
      total,
      participants.map((id) => ({
        membershipId: id,
        value: body["share_" + id],
      })),
      body.method,
      group.currency,
    );
    return { title, description, total, payer, shares };
  }

  return {
    categories: [...categorySet],
    methods,
    find,
    list(groupId, query, membershipId = null) {
      const { where, args, page, values } = filters(
        groupId,
        query,
        membershipId,
      );
      const ordering = new Map([
        ["newest", "e.date DESC, e.id DESC"],
        ["oldest", "e.date ASC, e.id ASC"],
        ["largest", "e.amount_minor DESC, e.date DESC, e.id DESC"],
        ["smallest", "e.amount_minor ASC, e.date DESC, e.id DESC"],
        ["title", "case_fold(e.title) ASC, e.id DESC"],
        ["titleDescending", "case_fold(e.title) DESC, e.id DESC"],
        ["payerAscending", "case_fold(u.name) ASC, e.id DESC"],
        ["payerDescending", "case_fold(u.name) DESC, e.id DESC"],
      ]);
      if (!ordering.has(values.sort)) throw new InputError("filterError");
      const rows = db
        .prepare(
          `SELECT e.id, e.title, e.date, e.amount_minor, e.currency, e.category_code, e.project_id, p.name AS project_name, coalesce(u.name,e.payer_name) AS payer_name,e.accounting_status,
            (SELECT a.amount_minor FROM spending_allocations a WHERE a.group_id=e.group_id AND a.expense_id=e.id AND a.membership_id=?) AS my_share
        FROM spending_expenses e LEFT JOIN group_memberships m ON m.group_id = e.group_id AND m.id = e.payer_membership_id
        LEFT JOIN users u ON u.id = m.user_id LEFT JOIN projects p ON p.id=e.project_id WHERE ${where} ORDER BY ${ordering.get(values.sort)} LIMIT ? OFFSET ?`,
        )
        .all(membershipId, ...args, pageSize + 1, pageSize * (page - 1));
      return {
        items: rows.slice(0, pageSize),
        values,
        page,
        hasMore: rows.length > pageSize,
      };
    },
    form(group, userId, previous, selectedProject = null) {
      const method =
        previous?.split_method ||
        db
          .prepare(
            "SELECT method FROM user_group_split_preferences WHERE group_id = ? AND user_id = ?",
          )
          .get(group.id, userId)?.method ||
        "equal";
      const lastCategory = previous
        ? null
        : db
            .prepare(
              `SELECT json_extract(after_json, '$.category') AS category FROM audit_events
         WHERE group_id = ? AND actor_id = ? AND entity_kind = 'expense'
           AND action = 'create' ORDER BY id DESC LIMIT 1`,
            )
            .get(group.id, userId)?.category;
      const memberList = groups.allMembers(group.id);
      const previousIds = new Set(
        previous?.allocations.map(({ membership_id }) => membership_id) ?? [],
      );
      return {
        expense: previous,
        projectId: selectedProject?.id ?? previous?.project_id ?? null,
        projects: projects
          .list(group)
          .filter(
            (project) =>
              !project.closed_at &&
              (!project.archived_at || project.id === previous?.project_id),
          ),
        defaultCategory: categorySet.has(lastCategory) ? lastCategory : "other",
        method,
        date: previous?.date || today(),
        amount: previous
          ? decimalString(previous.amount_minor, precision(group.currency))
          : "",
        payer: previous?.payer_membership_id ?? group.membership_id,
        payers: memberList.filter(
          (m) => !m.left_at || m.id === previous?.payer_membership_id,
        ),
        participants: memberList
          .filter((m) => !m.left_at || previousIds.has(m.id))
          .map((m) => {
            const row = previous?.allocations.find(
              (a) => a.membership_id === m.id,
            );
            return {
              ...m,
              selected: previous
                ? previousIds.has(m.id)
                : !selectedProject ||
                  projects
                    .memberIds(group.id, selectedProject.id)
                    .includes(m.id),
              share:
                row && method === "exact"
                  ? decimalString(row.amount_minor, precision(group.currency))
                  : row && method === "percent"
                    ? decimalString(row.percent_bps, 2)
                    : "",
            };
          }),
      };
    },
    save(ctx, groupId, id, body, files) {
      return transaction(db, () => {
        const group = groups.requireGroup(ctx.actor, groupId);
        const previous = id === null ? null : find(groupId, id);
        if (previous && positiveId(body.version) !== previous.version)
          throw new InputError("staleExpense", 409);
        if (
          previous?.project_id &&
          projects.requireProject(group, previous.project_id).closed_at
        )
          throw new InputError("projectClosedError", 409);
        const rawProject = body.project;
        const projectId =
          rawProject === undefined
            ? (previous?.project_id ?? null)
            : rawProject === ""
              ? null
              : positiveId(rawProject);
        if (rawProject && !projectId)
          throw new InputError("projectMembersError");
        if (projectId) {
          const target = projects.requireProject(group, projectId);
          if (target.closed_at) throw new InputError("projectClosedError", 409);
          if (target.archived_at && previous?.project_id !== projectId)
            throw new InputError("projectArchivedError");
        }
        if (
          previous?.project_id &&
          previous.project_id !== projectId &&
          projects.requireProject(group, previous.project_id).archived_at
        )
          throw new InputError("projectArchivedError");
        if (previous)
          projects.assertMove(groupId, previous.project_id, projectId);
        const { title, description, total, payer, shares } = inputs(
          group,
          previous?.project_id === projectId ? previous : null,
          body,
          projectId,
        );
        const removed = new Set(
          Array.isArray(body.removeReceipts)
            ? body.removeReceipts
            : body.removeReceipts
              ? [body.removeReceipts]
              : [],
        );
        const existing = previous?.receipts ?? [];
        if (
          [...removed].some(
            (key) => !existing.some((item) => item.storage_key === key),
          )
        )
          throw new InputError("receiptError");
        if (existing.length - removed.size + files.length > maxReceipts)
          throw new InputError("receiptError");
        const now = Date.now();
        let expenseId = id;
        if (previous) {
          db.prepare(
            `UPDATE expenses SET title = ?, amount_minor = ?, date = ?, payer_membership_id = ?, category_code = ?,
            description = ?, split_method = ?, project_id = ?, updated_by = ?, updated_at = ?, version = version + 1 WHERE group_id = ? AND id = ?`,
          ).run(
            title,
            total,
            body.date,
            payer,
            body.category,
            description,
            body.method,
            projectId,
            ctx.actor,
            now,
            groupId,
            id,
          );
          db.prepare(
            "DELETE FROM expense_allocations WHERE group_id = ? AND expense_id = ?",
          ).run(groupId, id);
        } else {
          expenseId = db
            .prepare(
              `INSERT INTO expenses (group_id, title, amount_minor, currency, date, payer_membership_id,
            category_code, description, split_method, project_id, created_by, updated_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              groupId,
              title,
              total,
              group.currency,
              body.date,
              payer,
              body.category,
              description,
              body.method,
              projectId,
              ctx.actor,
              ctx.actor,
              now,
              now,
            ).lastInsertRowid;
        }
        const insertShare = db.prepare(
          "INSERT INTO expense_allocations VALUES (?, ?, ?, ?, ?)",
        );
        for (const share of shares)
          insertShare.run(
            groupId,
            expenseId,
            share.membershipId,
            share.amountMinor,
            share.percentBps,
          );
        const remove = db.prepare(
          "UPDATE expense_attachments SET deleted_at = ? WHERE group_id = ? AND expense_id = ? AND storage_key = ?",
        );
        for (const key of removed) remove.run(now, groupId, expenseId, key);
        const insertReceipt = db.prepare(`INSERT INTO expense_attachments
          (storage_key, group_id, expense_id, original_filename, mime, size_bytes, content, uploader_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const file of files)
          insertReceipt.run(
            randomUUID(),
            groupId,
            expenseId,
            file.name,
            file.mime,
            file.content.length,
            file.content,
            ctx.actor,
            now,
          );
        db.prepare(
          `INSERT INTO user_group_split_preferences VALUES (?, ?, ?)
          ON CONFLICT(group_id, user_id) DO UPDATE SET method = excluded.method`,
        ).run(groupId, ctx.actor, body.method);
        audit(
          ctx,
          groupId,
          expenseId,
          previous ? "update" : "create",
          previous,
          find(groupId, expenseId),
        );
        return expenseId;
      });
    },
    remove(ctx, groupId, id, version) {
      transaction(db, () => {
        const group = groups.requireGroup(ctx.actor, groupId);
        const expense = find(groupId, id);
        if (
          expense.project_id &&
          projects.requireProject(group, expense.project_id).closed_at
        )
          throw new InputError("projectClosedError", 409);
        if (positiveId(version) !== expense.version)
          throw new InputError("staleExpense", 409);
        db.prepare(
          `UPDATE expenses SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?, version = version + 1
          WHERE group_id = ? AND id = ?`,
        ).run(Date.now(), ctx.actor, Date.now(), ctx.actor, groupId, id);
        audit(ctx, groupId, id, "delete", expense, find(groupId, id, true));
      });
    },
    history(groupId, id) {
      const expense = find(groupId, id, true);
      const history = db
        .prepare(
          `SELECT a.id, a.action, a.at, a.before_json, a.after_json, u.name AS actor_name
        FROM audit_events a JOIN users u ON u.id = a.actor_id WHERE a.group_id = ? AND a.entity_id = ? AND a.entity_kind = 'expense'
        ORDER BY a.id DESC`,
        )
        .all(groupId, id)
        .map((entry) => ({
          ...entry,
          before: JSON.parse(entry.before_json ?? "null"),
          after: JSON.parse(entry.after_json ?? "null"),
        }));
      return { expense, history };
    },
    deleted(groupId, membershipId, projectId = null) {
      return db
        .prepare(
          `SELECT id,title,date FROM expenses e WHERE e.group_id=? AND e.deleted_at IS NOT NULL AND (? IS NULL OR e.project_id=?) AND ${projectVisible("e", "?")} ORDER BY deleted_at DESC`,
        )
        .all(groupId, projectId, projectId, membershipId);
    },
    receipt(groupId, id, key) {
      return db
        .prepare(
          `SELECT a.content, a.mime, a.original_filename FROM expense_attachments a
        JOIN expenses e ON e.group_id = a.group_id AND e.id = a.expense_id
        WHERE a.group_id = ? AND a.expense_id = ? AND a.storage_key = ?
        AND a.deleted_at IS NULL AND e.deleted_at IS NULL`,
        )
        .get(groupId, id, key);
    },
  };
}
