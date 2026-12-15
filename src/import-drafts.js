import { InputError } from "./audit.js";

export const maxCsvBytes = 1_048_576;
const draftLifetime = 30 * 60_000;
const maxPendingDrafts = 128;

export function cleanupCsvDrafts(db, now = Date.now()) {
  return db
    .prepare("DELETE FROM csv_import_drafts WHERE expires_at<=?")
    .run(now).changes;
}

export function storeCsvDraft(
  db,
  { id, actor, filename, content },
  now = Date.now(),
) {
  if (Buffer.byteLength(content) > maxCsvBytes)
    throw new InputError("importCsvError");
  cleanupCsvDrafts(db, now);
  db.prepare("DELETE FROM csv_import_drafts WHERE actor_id=?").run(actor);
  if (
    db.prepare("SELECT count(*) AS n FROM csv_import_drafts").get().n >=
    maxPendingDrafts
  )
    throw new InputError("importDraftCapacity", 503);
  db.prepare("INSERT INTO csv_import_drafts VALUES (?,?,?,?,?)").run(
    id,
    actor,
    filename.slice(0, 255),
    content,
    now + draftLifetime,
  );
}
