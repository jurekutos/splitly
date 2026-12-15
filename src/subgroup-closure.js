import { createHash } from "node:crypto";
import { InputError, recordAudit } from "./audit.js";
import { transaction } from "./db.js";
import { today } from "./expenses.js";
import { suggestedTransfers } from "./ledger.js";

export function subgroupClosure(db, groups, projects, ledger) {
  const sums = db.prepare(
    `
    SELECT (SELECT coalesce(sum(amount_minor),0) FROM spending_expenses
      WHERE group_id=? AND project_id=? AND deleted_at IS NULL) AS spending,
    (SELECT coalesce(sum(amount_minor),0) FROM reported_settlements
      WHERE group_id=? AND project_id=? AND reversed_at IS NULL AND accounting_status IS NOT 'historical') AS payments
  `,
  );
  sums.setReadBigInts(true);
  const transfers = db.prepare(`
    SELECT e.membership_id, CAST(e.signed_amount_minor AS TEXT) AS amount
    FROM subgroup_transfers t JOIN subgroup_transfer_entries e ON e.transfer_id=t.id
    WHERE t.group_id=? AND t.project_id=? ORDER BY e.membership_id
  `);
  const vector = (balances) =>
    [...balances]
      .filter(([, amount]) => amount !== 0n)
      .sort(([a], [b]) => a - b);
  function details(groupId, projectId) {
    return suggestedTransfers(
      new Map(
        transfers
          .all(groupId, projectId)
          .map(({ membership_id, amount }) => [membership_id, BigInt(amount)]),
      ),
    );
  }
  function preview(group, project) {
    const source = project.include_in_group_settlements
      ? []
      : vector(ledger.allTime(group.id, 0, project.id));
    const main = ledger.allTime(group.id);
    const after = new Map(main);
    for (const [member, amount] of source)
      after.set(member, (main.get(member) ?? 0n) + amount);
    const names = new Map(
      groups.allMembers(group.id).map(({ id, name }) => [id, name]),
    );
    if (source.some(([member]) => !names.has(member)))
      throw new Error("Missing historical member");
    const totals = sums.get(group.id, project.id, group.id, project.id);
    const token = createHash("sha256")
      .update(
        JSON.stringify(
          [
            project.id,
            project.include_in_group_settlements,
            source,
            vector(main),
            totals,
          ],
          (_, value) => (typeof value === "bigint" ? value.toString() : value),
        ),
      )
      .digest("hex");
    return {
      ...totals,
      source,
      names,
      token,
      outstanding: suggestedTransfers(new Map(source)),
      mainBefore: suggestedTransfers(main),
      mainAfter: suggestedTransfers(after),
    };
  }
  function close(ctx, groupId, projectId, mode, token) {
    return transaction(db, () => {
      const group = groups.requireGroup(ctx.actor, groupId, true);
      const project = projects.requireProject(group, projectId);
      if (project.closed_at) return;
      const current = preview(group, project);
      if (token !== current.token)
        throw new InputError("projectCloseStale", 409);
      const required = project.include_in_group_settlements
        ? "shared"
        : current.source.length
          ? "transfer"
          : "settled";
      if (mode !== required)
        throw new InputError("projectCloseOutstanding", 422);
      const now = Date.now();
      let transferId = null;
      if (required === "transfer") {
        transferId = db
          .prepare(
            `INSERT INTO subgroup_transfers
          (group_id,project_id,created_by,created_at,date) VALUES (?,?,?,?,?)`,
          )
          .run(groupId, project.id, ctx.actor, now, today()).lastInsertRowid;
        const insert = db.prepare(
          "INSERT INTO subgroup_transfer_entries VALUES (?,?,?,?)",
        );
        for (const [member, amount] of current.source)
          insert.run(groupId, transferId, member, amount);
      }
      db.prepare(
        "UPDATE projects SET closed_at=?,closed_by=?,close_mode=?,updated_at=? WHERE group_id=? AND id=?",
      ).run(now, ctx.actor, required, now, groupId, project.id);
      recordAudit(db, {
        ...ctx,
        groupId,
        kind: "project",
        id: project.id,
        action: "close",
        before: { closedAt: null },
        after: {
          closedAt: now,
          mode: required,
          transferId,
          destinationGroupId: transferId ? groupId : null,
          balances: current.source.map(([member, amount]) => [
            member,
            amount.toString(),
          ]),
        },
      });
    });
  }
  return { preview, close, details };
}
