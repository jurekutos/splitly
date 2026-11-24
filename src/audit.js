export class InputError extends Error {
  constructor(key = "inputError", status = 422) {
    super(key);
    this.status = status;
  }
}

export function recordAudit(
  db,
  { groupId, kind, id, action, actor, requestId, before = null, after = null },
) {
  db.prepare(
    `INSERT INTO audit_events
    (group_id, entity_kind, entity_id, action, actor_id, at, before_json, after_json, request_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    groupId,
    kind,
    id,
    action,
    actor,
    Date.now(),
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after),
    requestId,
  );
}

export function positiveId(value) {
  const number =
    typeof value === "string" && /^[1-9]\d*$/.test(value)
      ? Number(value)
      : value;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}
