import { InputError, positiveId, recordAudit } from "./audit.js";
import { normalizedName } from "./accounts.js";
import { transaction } from "./db.js";

// These predicates share the same project reference but represent distinct scopes.
export const groupSpending = (alias) =>
  `(${alias}.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id=${alias}.project_id AND p.include_in_group_spending=1))`;
export const mainPool = (alias) =>
  `(${alias}.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id=${alias}.project_id AND p.include_in_group_settlements=1))`;
export const projectVisible = (alias, member) =>
  `(${alias}.project_id IS NULL OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.group_id=${alias}.group_id AND pm.project_id=${alias}.project_id AND pm.membership_id=${member}))`;

export function projectService(db, groups) {
  const find = db.prepare("SELECT * FROM projects WHERE group_id=? AND id=?");
  const members = db.prepare(
    "SELECT membership_id FROM project_members WHERE group_id=? AND project_id=? ORDER BY membership_id",
  );
  const historicalPayments = db.prepare(
    `SELECT 1 FROM reported_settlements s WHERE group_id=$group
      AND (CASE WHEN $project IS NULL THEN ${mainPool("s")} ELSE s.project_id=$project END)
      AND coalesce(s.accounting_status,'active')='active' LIMIT 1`,
  );
  const hasExpenses = db.prepare(
    "SELECT 1 FROM spending_expenses WHERE group_id=? AND project_id=? AND coalesce(accounting_status,'active')='active' LIMIT 1",
  );
  const insertMember = db.prepare(
    "INSERT INTO project_members VALUES (?,?,?,?)",
  );
  const projectRows = db.prepare(`SELECT p.*, EXISTS (
    SELECT 1 FROM project_members pm WHERE pm.group_id=p.group_id AND pm.project_id=p.id AND pm.membership_id=?
  ) AS accessible FROM projects p WHERE p.group_id=? ORDER BY p.updated_at DESC, p.id DESC`);
  const amounts = db.prepare(
    "SELECT amount_minor FROM spending_expenses WHERE group_id=? AND project_id=? AND deleted_at IS NULL AND date BETWEEN ? AND ?",
  );
  const hasParticipation =
    db.prepare(`SELECT 1 FROM expenses e WHERE e.group_id=? AND e.project_id=? AND
    (e.payer_membership_id=? OR EXISTS (SELECT 1 FROM expense_allocations a
      WHERE a.group_id=e.group_id AND a.expense_id=e.id AND a.membership_id=?)) LIMIT 1`);
  const importedParticipation = db.prepare(`SELECT 1 FROM csv_import_entries e
    JOIN csv_import_records r ON r.group_id=e.group_id AND r.id=e.record_id
    WHERE r.group_id=? AND r.project_id=? AND e.membership_id=? LIMIT 1`);
  const memberIds = (groupId, projectId) =>
    members.all(groupId, projectId).map(({ membership_id }) => membership_id);

  function requireProject(group, id, manage = false) {
    const project = find.get(group.id, positiveId(id));
    if (
      !project ||
      (!(manage && group.role === "admin") &&
        !memberIds(group.id, project.id).includes(group.membership_id))
    )
      throw new InputError("notFound", 404);
    return project;
  }

  function pool(groupId, projectId) {
    return projectId &&
      find.get(groupId, projectId)?.include_in_group_settlements === 0
      ? projectId
      : null;
  }

  function assertMove(groupId, source, target) {
    const before = pool(groupId, source);
    const after = pool(groupId, target);
    if (
      before !== after &&
      (historicalPayments.get({ group: groupId, project: before }) ||
        historicalPayments.get({ group: groupId, project: after }))
    )
      throw new InputError("projectPoolLocked");
  }

  function save(ctx, groupId, id, body) {
    return transaction(db, () => {
      const group = groups.requireGroup(ctx.actor, groupId, true);
      const previous = id === null ? null : requireProject(group, id, true);
      if (previous?.closed_at) throw new InputError("projectClosedError", 409);
      const oldMembers = previous ? memberIds(groupId, id) : [];
      const active = groups.activeMembers(groupId).map(({ id }) => id);
      const selected =
        body.members === undefined &&
        body.memberSelection === undefined &&
        !previous
          ? active
          : [
              ...new Set(
                [body.members]
                  .flat()
                  .filter((value) => value !== undefined)
                  .map(positiveId),
              ),
            ];
      const name = normalizedName(body.name);
      const description =
        typeof body.description === "string" ? body.description.trim() : "";
      const flag = (key) => {
        const value =
          body[key] ??
          (key === "settlements"
            ? String(previous?.include_in_group_settlements ?? 0)
            : "1");
        if (!["0", "1"].includes(value)) throw new InputError();
        return Number(value);
      };
      if (
        !name ||
        Array.from(description).length > 2000 ||
        !selected.some((id) => active.includes(id)) ||
        selected.some((id) => !active.includes(id) && !oldMembers.includes(id))
      )
        throw new InputError("projectMembersError");
      const spending = flag("spending");
      const settlements = flag("settlements");
      if (
        previous &&
        settlements !== previous.include_in_group_settlements &&
        (historicalPayments.get({ group: groupId, project: id }) ||
          (hasExpenses.get(groupId, id) &&
            historicalPayments.get({ group: groupId, project: null })))
      )
        throw new InputError("projectPoolLocked");
      if (
        previous &&
        oldMembers.some(
          (member) =>
            !selected.includes(member) &&
            (hasParticipation.get(groupId, id, member, member) ||
              importedParticipation.get(groupId, id, member)),
        )
      )
        throw new InputError("projectMemberHistory");
      const now = Date.now();
      if (previous) {
        db.prepare(
          `UPDATE projects SET name=?, description=?, include_in_group_spending=?,
          include_in_group_settlements=?, updated_at=? WHERE group_id=? AND id=?`,
        ).run(name, description, spending, settlements, now, groupId, id);
        for (const member of oldMembers.filter(
          (member) => !selected.includes(member),
        )) {
          db.prepare(
            "DELETE FROM project_members WHERE group_id=? AND project_id=? AND membership_id=?",
          ).run(groupId, id, member);
        }
      } else {
        id = db
          .prepare(
            `INSERT INTO projects (group_id,name,description,include_in_group_spending,
          include_in_group_settlements,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
          )
          .run(
            groupId,
            name,
            description,
            spending,
            settlements,
            ctx.actor,
            now,
            now,
          ).lastInsertRowid;
      }
      for (const member of selected.filter(
        (member) => !oldMembers.includes(member),
      ))
        insertMember.run(groupId, id, member, now);
      recordAudit(db, {
        ...ctx,
        groupId,
        kind: "project",
        id,
        action: previous ? "update" : "create",
        before: previous && { ...previous, members: oldMembers },
        after: { ...find.get(groupId, id), members: selected },
      });
      return id;
    });
  }

  function archive(ctx, groupId, id, archived) {
    return transaction(db, () => {
      const group = groups.requireGroup(ctx.actor, groupId, true);
      const before = requireProject(group, id, true);
      if (before.closed_at) throw new InputError("projectClosedError", 409);
      if (Boolean(before.archived_at) === archived) return;
      const now = Date.now();
      db.prepare(
        "UPDATE projects SET archived_at=?,updated_at=? WHERE group_id=? AND id=?",
      ).run(archived ? now : null, now, groupId, id);
      recordAudit(db, {
        ...ctx,
        groupId,
        kind: "project",
        id,
        action: archived ? "archive" : "restore",
        before,
        after: find.get(groupId, id),
      });
    });
  }
  function list(group, range, manage = false) {
    const active = new Set(
      groups.activeMembers(group.id).map((member) => member.id),
    );
    return projectRows
      .all(group.membership_id, group.id)
      .filter((p) => p.accessible || (manage && group.role === "admin"))
      .map((p) => {
        const ids = memberIds(group.id, p.id);
        return {
          ...p,
          members: ids.filter((id) => active.has(id)),
          memberCount: ids.filter((id) => active.has(id)).length,
          total:
            p.accessible && range
              ? [
                  ...amounts.iterate(group.id, p.id, range.from, range.to),
                ].reduce((sum, row) => sum + BigInt(row.amount_minor), 0n)
              : null,
        };
      });
  }
  return { requireProject, memberIds, pool, assertMove, save, archive, list };
}
