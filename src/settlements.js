import { randomUUID } from "node:crypto";
import { InputError, positiveId, recordAudit } from "./audit.js";
import { transaction } from "./db.js";
import { today, validDate } from "./expenses.js";
import { mainPool, projectVisible } from "./projects.js";
import { suggestedTransfers } from "./ledger.js";
import { decimalString, maxMinor, parseDecimal, precision } from "./money.js";

const pageSize = 30;
const validSubmission = (key) =>
  typeof key === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    key,
  );

function snapshot(payment) {
  return {
    projectId: payment.project_id,
    from: payment.sender_membership_id,
    to: payment.recipient_membership_id,
    amount: payment.amount_minor,
    currency: payment.currency,
    date: payment.date,
    note: payment.note,
    reversedAt: payment.reversed_at,
    reversedBy: payment.reversed_by,
  };
}

function availableAmount(balance, from, to) {
  const owing = -(balance.get(from) ?? 0n);
  const due = balance.get(to) ?? 0n;
  if (owing <= 0n || due <= 0n) return 0n;
  return owing < due ? owing : due;
}

export function settlementService(db, groups, ledger, projects) {
  const memberJoins = `FROM settlements s
    JOIN group_memberships sender ON sender.group_id = s.group_id AND sender.id = s.sender_membership_id
    JOIN users a ON a.id = sender.user_id
    JOIN group_memberships recipient ON recipient.group_id = s.group_id AND recipient.id = s.recipient_membership_id
    JOIN users b ON b.id = recipient.user_id`;
  const select = `SELECT s.id, s.project_id, s.currency, s.amount_minor, s.date, s.reversed_at,s.accounting_status,
    coalesce(a.name,s.payer_name) AS sender_name, coalesce(b.name,s.recipient_name) AS recipient_name
    FROM reported_settlements s
    LEFT JOIN group_memberships sender ON sender.group_id=s.group_id AND sender.id=s.sender_membership_id
    LEFT JOIN users a ON a.id=sender.user_id
    LEFT JOIN group_memberships recipient ON recipient.group_id=s.group_id AND recipient.id=s.recipient_membership_id
    LEFT JOIN users b ON b.id=recipient.user_id`;

  const byId =
    db.prepare(`SELECT s.*, a.name AS sender_name, b.name AS recipient_name, recorder.name AS recorded_by
    ${memberJoins} JOIN users recorder ON recorder.id = s.created_by WHERE s.group_id = ? AND s.id = ? AND s.project_id IS ?`);
  const auditFor =
    db.prepare(`SELECT a.action, a.at, a.before_json, a.after_json, u.name AS actor_name
    FROM audit_events a JOIN users u ON u.id = a.actor_id
    WHERE a.group_id = ? AND a.entity_kind = 'settlement' AND a.entity_id = ? ORDER BY a.id DESC`);
  const bySubmission = db.prepare(
    "SELECT id, project_id FROM settlements WHERE group_id = ? AND created_by = ? AND submission_key = ?",
  );

  function find(groupId, id, pool = null) {
    const payment = byId.get(groupId, positiveId(id), pool);
    if (!payment) throw new InputError("notFound", 404);
    return payment;
  }

  function audit(ctx, groupId, id, action, previous, pool) {
    recordAudit(db, {
      ...ctx,
      groupId,
      kind: "settlement",
      id,
      action,
      before: previous ? snapshot(previous) : null,
      after: snapshot(find(groupId, id, pool)),
    });
  }

  function save(ctx, groupId, id, body, pool = null) {
    return transaction(db, () => {
      const group = groups.requireGroup(ctx.actor, groupId);
      const project = pool ? projects.requireProject(group, pool) : null;
      if (project?.closed_at) throw new InputError("projectClosedError", 409);
      const previous = id === null ? null : find(groupId, id, pool);
      if (previous) {
        if (previous.reversed_at)
          throw new InputError("settlementReversed", 409);
        if (positiveId(body.version) !== previous.version)
          throw new InputError("staleSettlement", 409);
      } else {
        if (!validSubmission(body.submissionKey)) throw new InputError();
        const retry = bySubmission.get(groupId, ctx.actor, body.submissionKey);
        if (retry && retry.project_id !== pool) throw new InputError();
        if (retry) return retry.id;
      }

      const from = positiveId(body.from);
      const to = positiveId(body.to);
      const members = new Set(
        groups.allMembers(groupId).map((member) => member.id),
      );
      if (
        !from ||
        !to ||
        from === to ||
        !members.has(from) ||
        !members.has(to)
      ) {
        throw new InputError("settlementPeopleError");
      }
      const rawNote = body.note ?? "";
      if (
        !validDate(body.date) ||
        body.date > today() ||
        typeof rawNote !== "string" ||
        Array.from(rawNote).length > 2000
      ) {
        throw new InputError();
      }
      let amount;
      try {
        amount = parseDecimal(body.amount, precision(group.currency));
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        throw new InputError("settlementAmountError");
      }
      if (!amount) throw new InputError("settlementAmountError");

      const samePayment =
        previous &&
        from === previous.sender_membership_id &&
        to === previous.recipient_membership_id &&
        amount === previous.amount_minor;
      if (!samePayment) {
        const baseline = ledger.allTime(groupId, previous?.id ?? 0, pool);
        const limit = availableAmount(baseline, from, to);
        if (BigInt(amount) > limit) {
          const error = new InputError("settlementOverpay");
          error.maxAmount = limit;
          throw error;
        }
      }

      const now = Date.now();
      const note = rawNote.trim();
      if (previous) {
        db.prepare(
          `UPDATE settlements SET sender_membership_id = ?, recipient_membership_id = ?, amount_minor = ?,
          date = ?, note = ?, updated_by = ?, updated_at = ?, version = version + 1 WHERE group_id = ? AND id = ?`,
        ).run(from, to, amount, body.date, note, ctx.actor, now, groupId, id);
        audit(ctx, groupId, id, "update", previous, pool);
        return id;
      }
      const result = db
        .prepare(
          `INSERT INTO settlements (group_id, currency, sender_membership_id, recipient_membership_id,
        amount_minor, date, note, created_by, updated_by, created_at, updated_at, submission_key, project_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          groupId,
          group.currency,
          from,
          to,
          amount,
          body.date,
          note,
          ctx.actor,
          ctx.actor,
          now,
          now,
          body.submissionKey,
          pool,
        );
      audit(ctx, groupId, result.lastInsertRowid, "create", null, pool);
      return result.lastInsertRowid;
    });
  }

  return {
    find,
    save,
    list(groupId, query = {}, pool = null, viewer = null) {
      const { from, to, status, member, sort = "newest" } = query;
      const order = new Map([
        ["newest", "s.date DESC, s.id DESC"],
        ["oldest", "s.date ASC, s.id ASC"],
        ["largest", "s.amount_minor DESC, s.date DESC, s.id DESC"],
        ["smallest", "s.amount_minor ASC, s.date DESC, s.id DESC"],
      ]);
      const members = groups.allMembers(groupId);
      const who = member ? positiveId(member) : null;
      if (
        (from && !validDate(from)) ||
        (to && !validDate(to)) ||
        (from && to && from > to) ||
        (status && !["active", "reversed", "historical"].includes(status)) ||
        !order.has(sort) ||
        (member && !members.some(({ id }) => id === who))
      )
        throw new InputError("filterError");
      const search =
        typeof query.q === "string" ? query.q.trim().slice(0, 120) : "";
      const page = Math.min(positiveId(query.page) ?? 1, 1_000_000);
      const rows = db
        .prepare(
          `${select} WHERE s.group_id = $group AND (CASE WHEN $pool IS NULL THEN ${mainPool("s")} ELSE s.project_id=$pool END)
        AND ${projectVisible("s", "$viewer")}
        AND ($from IS NULL OR s.date >= $from) AND ($to IS NULL OR s.date <= $to)
        AND ($member IS NULL OR s.sender_membership_id = $member OR s.recipient_membership_id = $member)
        AND ($status = '' OR ($status = 'active' AND s.reversed_at IS NULL AND s.accounting_status IS NOT 'historical') OR ($status='historical' AND s.accounting_status='historical') OR ($status = 'reversed' AND s.reversed_at IS NOT NULL))
        AND ($search = '' OR instr(case_fold(coalesce(a.name,s.payer_name)), case_fold($search)) > 0 OR instr(case_fold(coalesce(b.name,s.recipient_name)), case_fold($search)) > 0
          OR instr(case_fold(s.note), case_fold($search)) > 0)
        ORDER BY ${order.get(sort)} LIMIT $limit OFFSET $offset`,
        )
        .all({
          group: groupId,
          pool,
          viewer,
          from: from || null,
          to: to || null,
          member: who,
          status: status || "",
          search,
          limit: pageSize + 1,
          offset: (page - 1) * pageSize,
        });
      return {
        page,
        rows: rows.slice(0, pageSize),
        members,
        filters: { from, to, status, member, sort, q: search },
        hasMore: rows.length > pageSize,
      };
    },
    form(group, payment, query = {}, pool = null) {
      const balances = ledger.allTime(group.id, 0, pool);
      const allowed = pool ? projects.memberIds(group.id, pool) : null;
      const members = groups
        .allMembers(group.id)
        .filter(
          (member) =>
            !allowed ||
            allowed.includes(member.id) ||
            balances.get(member.id) ||
            member.id === payment?.sender_membership_id ||
            member.id === payment?.recipient_membership_id,
        );
      const places = precision(group.currency);
      const latestDate = today();
      if (payment) {
        return {
          members,
          places,
          latestDate,
          from: payment.sender_membership_id,
          to: payment.recipient_membership_id,
          amount: decimalString(payment.amount_minor, places),
          date: payment.date,
          note: payment.note,
        };
      }

      const requestedFrom = positiveId(query.from);
      const requestedTo = positiveId(query.to);
      const suggested =
        requestedFrom && requestedTo
          ? (suggestedTransfers(balances).find(
              ({ from, to }) => from === requestedFrom && to === requestedTo,
            )?.amount ?? 0n)
          : 0n;
      const cap = suggested > BigInt(maxMinor) ? BigInt(maxMinor) : suggested;
      return {
        members,
        places,
        latestDate,
        from: cap ? requestedFrom : group.membership_id,
        to: cap ? requestedTo : null,
        amount: cap ? decimalString(cap, places) : "",
        date: latestDate,
        note: "",
        suggestion:
          cap && cap === suggested
            ? {
                from: requestedFrom,
                to: requestedTo,
                minor: cap.toString(),
                full: decimalString(cap, places),
              }
            : null,
        submissionKey: randomUUID(),
      };
    },
    reverse(ctx, groupId, id, version, pool = null) {
      transaction(db, () => {
        const group = groups.requireGroup(ctx.actor, groupId);
        if (pool && projects.requireProject(group, pool).closed_at)
          throw new InputError("projectClosedError", 409);
        const payment = find(groupId, id, pool);
        if (payment.reversed_at)
          throw new InputError("settlementReversed", 409);
        if (positiveId(version) !== payment.version)
          throw new InputError("staleSettlement", 409);
        const now = Date.now();
        db.prepare(
          `UPDATE settlements SET reversed_at = ?, reversed_by = ?, updated_at = ?, updated_by = ?,
          version = version + 1 WHERE group_id = ? AND id = ?`,
        ).run(now, ctx.actor, now, ctx.actor, groupId, id);
        audit(ctx, groupId, id, "reverse", payment, pool);
      });
    },
    history(groupId, id, pool = null) {
      const payment = find(groupId, id, pool);
      const events = auditFor.all(groupId, payment.id).map((row) => ({
        action: row.action,
        at: row.at,
        actor: row.actor_name,
        before: JSON.parse(row.before_json ?? "null"),
        after: JSON.parse(row.after_json),
      }));
      return {
        payment,
        events,
        names: new Map(
          groups.allMembers(groupId).map(({ id, name }) => [id, name]),
        ),
      };
    },
  };
}
