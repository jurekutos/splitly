import { createHash } from "node:crypto";
import {
  normalizedEmail,
  normalizedName,
  randomToken,
  validToken,
} from "./accounts.js";
import { InputError, positiveId, recordAudit } from "./audit.js";
import { transaction } from "./db.js";
import { validCurrency } from "./money.js";

const inviteLifetime = 7 * 24 * 60 * 60 * 1000;
const maxGroups = 100;
const maxMembers = 100;

export function inviteHash(token) {
  return validToken(token)
    ? createHash("sha256").update(token).digest("hex")
    : null;
}

export function groupService(db) {
  const groupSelect = `SELECT g.*, m.id AS membership_id, m.role FROM groups g
    JOIN group_memberships m ON m.group_id = g.id
    WHERE g.deleted_at IS NULL AND m.left_at IS NULL AND m.user_id = ?`;
  const accessible = db.prepare(
    groupSelect +
      ` AND g.id = ?
    AND EXISTS (SELECT 1 FROM users WHERE id = m.user_id AND deleted_at IS NULL AND email_verified_at IS NOT NULL)`,
  );
  const list = db.prepare(
    groupSelect + " ORDER BY g.name COLLATE NOCASE, g.id",
  );
  const lastGroup = db.prepare(
    "SELECT group_id FROM user_last_group WHERE user_id = ?",
  );
  const changeLast = db.prepare(`INSERT INTO user_last_group VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET group_id = excluded.group_id, updated_at = excluded.updated_at`);
  const clearLast = db.prepare(
    "DELETE FROM user_last_group WHERE user_id = ? AND group_id = ?",
  );
  const activeMembers =
    db.prepare(`SELECT m.id, m.role, m.user_id, u.name FROM group_memberships m JOIN users u ON u.id = m.user_id
    WHERE m.group_id = ? AND m.left_at IS NULL ORDER BY u.name COLLATE NOCASE, m.id`);
  const allMembers =
    db.prepare(`SELECT m.id, m.role, m.left_at, u.name FROM group_memberships m JOIN users u ON u.id = m.user_id
    WHERE m.group_id = ? ORDER BY u.name COLLATE NOCASE, m.id`);
  const addMember =
    db.prepare(`INSERT INTO group_memberships (group_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET left_at = NULL, role = excluded.role RETURNING id`);
  const adminCount = db.prepare(`SELECT count(*) AS n FROM group_memberships
    WHERE group_id = ? AND role = 'admin' AND left_at IS NULL`);
  const revokeByMember =
    db.prepare(`UPDATE invitations SET revoked_at = ? WHERE group_id = ? AND inviter_id = ?
    AND accepted_at IS NULL AND revoked_at IS NULL`);
  const pendingInvites =
    db.prepare(`SELECT id, recipient_email, created_at, expires_at FROM invitations WHERE group_id = ?
    AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY id DESC`);
  const validInvite =
    db.prepare(`SELECT i.id, i.group_id, i.recipient_email FROM invitations i JOIN groups g ON g.id = i.group_id
    WHERE token_hash = ? AND expires_at > ? AND accepted_at IS NULL AND revoked_at IS NULL AND g.deleted_at IS NULL`);

  function requireGroup(userId, groupId, admin = false) {
    const group = accessible.get(userId, positiveId(groupId));
    if (!group) throw new InputError("notFound", 404);
    if (admin && group.role !== "admin") throw new InputError("adminOnly", 403);
    return group;
  }
  function audit(ctx, groupId, kind, id, action, before, after) {
    recordAudit(db, { ...ctx, groupId, kind, id, action, before, after });
  }
  function depart(ctx, groupId, member) {
    if (member.role === "admin" && adminCount.get(groupId).n <= 1)
      throw new InputError("lastAdmin");
    const now = Date.now();
    db.prepare(
      "UPDATE group_memberships SET left_at = ? WHERE group_id = ? AND id = ?",
    ).run(now, groupId, member.id);
    clearLast.run(member.user_id, groupId);
    revokeByMember.run(now, groupId, member.id);
    audit(
      ctx,
      groupId,
      "membership",
      member.id,
      "leave",
      { role: member.role },
      { leftAt: now },
    );
  }
  function checkGroupLimit(userId) {
    if (list.all(userId).length >= maxGroups)
      throw new InputError("groupLimit");
  }
  return {
    list: (userId) => list.all(userId),
    selected(userId, groupList) {
      const selectedId = lastGroup.get(userId)?.group_id;
      return (
        groupList.find(({ id }) => id === selectedId) || groupList[0] || null
      );
    },
    requireGroup,
    activeMembers: (id) => activeMembers.all(id),
    allMembers: (id) => allMembers.all(id),
    invitations: (id) => pendingInvites.all(id, Date.now()),
    inviteAvailable: (hash) =>
      Boolean(hash && validInvite.get(hash, Date.now())),
    select(userId, id) {
      const group = requireGroup(userId, id);
      changeLast.run(userId, group.id, Date.now());
      return group.id;
    },
    create(ctx, body) {
      const name = normalizedName(body.name);
      const currency = body.currency === undefined ? "EUR" : body.currency;
      if (!name || !validCurrency(currency)) throw new InputError();
      return transaction(db, () => {
        checkGroupLimit(ctx.actor);
        const now = Date.now();
        const { lastInsertRowid: id } = db
          .prepare(
            `INSERT INTO groups (name, currency, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)`,
          )
          .run(name, currency, ctx.actor, now, now);
        const member = addMember.get(id, ctx.actor, "admin", now);
        changeLast.run(ctx.actor, id, now);
        audit(ctx, id, "group", id, "create", null, { name, currency });
        audit(ctx, id, "membership", member.id, "join", null, {
          role: "admin",
        });
        return id;
      });
    },
    update(ctx, id, body) {
      const name = normalizedName(body.name);
      if (!name || !validCurrency(body.currency)) throw new InputError();
      transaction(db, () => {
        const group = requireGroup(ctx.actor, id, true);
        if (
          body.currency !== group.currency &&
          db
            .prepare(
              `SELECT 1 FROM expenses WHERE group_id=$group
              UNION ALL SELECT 1 FROM settlements WHERE group_id=$group
              UNION ALL SELECT 1 FROM csv_import_records WHERE group_id=$group
              UNION ALL SELECT 1 FROM subgroup_transfers WHERE group_id=$group LIMIT 1`,
            )
            .get({ group: id })
        ) {
          throw new InputError("currencyLocked");
        }
        db.prepare(
          "UPDATE groups SET name = ?, currency = ?, updated_at = ? WHERE id = ?",
        ).run(name, body.currency, Date.now(), id);
        audit(
          ctx,
          id,
          "group",
          id,
          "update",
          { name: group.name, currency: group.currency },
          { name, currency: body.currency },
        );
      });
    },
    changeRole(ctx, id, memberId, role) {
      if (!["admin", "member"].includes(role)) throw new InputError();
      transaction(db, () => {
        requireGroup(ctx.actor, id, true);
        const member = activeMembers
          .all(id)
          .find((item) => item.id === memberId);
        if (!member) throw new InputError("notFound", 404);
        if (member.role === role) return;
        if (role === "member" && adminCount.get(id).n <= 1)
          throw new InputError("lastAdmin");
        db.prepare(
          "UPDATE group_memberships SET role = ? WHERE group_id = ? AND id = ?",
        ).run(role, id, memberId);
        audit(
          ctx,
          id,
          "membership",
          memberId,
          "update",
          { role: member.role },
          { role },
        );
      });
    },
    leave(ctx, id, memberId) {
      transaction(db, () => {
        const group = requireGroup(ctx.actor, id, memberId !== null);
        const member = activeMembers
          .all(id)
          .find((item) => item.id === (memberId ?? group.membership_id));
        if (!member) throw new InputError("notFound", 404);
        depart(ctx, id, member);
      });
    },
    leaveForDeletion(ctx) {
      for (const group of list.all(ctx.actor)) {
        depart(ctx, group.id, {
          id: group.membership_id,
          role: group.role,
          user_id: ctx.actor,
        });
      }
    },
    remove(ctx, id, confirmation) {
      transaction(db, () => {
        const group = requireGroup(ctx.actor, id, true);
        if (confirmation !== group.name)
          throw new InputError("confirmGroupError");
        const now = Date.now();
        db.prepare(
          "UPDATE groups SET deleted_at = ?, updated_at = ? WHERE id = ?",
        ).run(now, now, id);
        db.prepare("DELETE FROM user_last_group WHERE group_id = ?").run(id);
        db.prepare(
          `UPDATE invitations SET revoked_at = ? WHERE group_id = ? AND accepted_at IS NULL
          AND revoked_at IS NULL`,
        ).run(now, id);
        audit(
          ctx,
          id,
          "group",
          id,
          "delete",
          { name: group.name, currency: group.currency },
          { deletedAt: now },
        );
      });
    },
    invite(ctx, id, body) {
      const email = body.kind === "email" ? normalizedEmail(body.email) : null;
      if (
        !["email", "link"].includes(body.kind) ||
        (body.kind === "email" && !email)
      )
        throw new InputError();
      return transaction(db, () => {
        const group = requireGroup(ctx.actor, id, true);
        const now = Date.now();
        const pending = pendingInvites.all(id, now);
        if (pending.length >= 50) throw new InputError("inviteLimit");
        if (email) {
          const previous = pending.filter(
            (invite) => invite.recipient_email === email,
          );
          for (const invite of previous) {
            db.prepare(
              "UPDATE invitations SET revoked_at = ? WHERE group_id = ? AND id = ?",
            ).run(now, id, invite.id);
            audit(ctx, id, "invitation", invite.id, "revoke", null, {
              revokedAt: now,
            });
          }
        }
        const token = randomToken();
        const expires = now + inviteLifetime;
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO invitations
          (group_id, inviter_id, recipient_email, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(id, group.membership_id, email, inviteHash(token), now, expires);
        audit(ctx, id, "invitation", lastInsertRowid, "create", null, {
          expiresAt: expires,
          emailRestricted: Boolean(email),
        });
        const recipient =
          email &&
          db
            .prepare(
              "SELECT locale FROM users WHERE email = ? AND deleted_at IS NULL",
            )
            .get(email);
        return {
          id: lastInsertRowid,
          token,
          email,
          locale: recipient?.locale || "sl",
        };
      });
    },
    revoke(ctx, id, inviteId) {
      transaction(db, () => {
        requireGroup(ctx.actor, id, true);
        const now = Date.now();
        const result = db
          .prepare(
            `UPDATE invitations SET revoked_at = ? WHERE group_id = ? AND id = ?
          AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
          )
          .run(now, id, inviteId, now);
        if (!result.changes) throw new InputError("notFound", 404);
        audit(ctx, id, "invitation", inviteId, "revoke", null, {
          revokedAt: now,
        });
      });
    },
    accept(ctx, hash) {
      return transaction(db, () => {
        const now = Date.now();
        const invite = hash && validInvite.get(hash, now);
        const user = db
          .prepare(
            "SELECT email FROM users WHERE id = ? AND deleted_at IS NULL AND email_verified_at IS NOT NULL",
          )
          .get(ctx.actor);
        if (
          !invite ||
          !user ||
          (invite.recipient_email && invite.recipient_email !== user.email)
        )
          throw new InputError("invalidInvite");
        const id = invite.group_id;
        if (accessible.get(ctx.actor, id)) {
          changeLast.run(ctx.actor, id, now);
          return id;
        }
        checkGroupLimit(ctx.actor);
        if (activeMembers.all(id).length >= maxMembers)
          throw new InputError("memberLimit");
        const member = addMember.get(id, ctx.actor, "member", now);
        db.prepare(
          "UPDATE invitations SET accepted_at = ?, accepted_by = ? WHERE id = ?",
        ).run(now, ctx.actor, invite.id);
        changeLast.run(ctx.actor, id, now);
        audit(ctx, id, "membership", member.id, "join", null, {
          role: "member",
        });
        audit(ctx, id, "invitation", invite.id, "accept", null, {
          membershipId: member.id,
        });
        return id;
      });
    },
  };
}
