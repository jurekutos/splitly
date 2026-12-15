CREATE TABLE csv_import_voids (
  batch_id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL,
  actor_id INTEGER NOT NULL REFERENCES users(id),
  voided_at INTEGER NOT NULL,
  FOREIGN KEY (group_id,batch_id) REFERENCES csv_import_batches(group_id,id)
) STRICT;

-- Existing records keep their original source key. Corrected imports get a new
-- unique record key and retain the same source identity for duplicate detection.
ALTER TABLE csv_import_records ADD COLUMN source_identity TEXT;
CREATE INDEX csv_import_source_identity
  ON csv_import_records(group_id,coalesce(source_identity,source_key));

CREATE VIEW effective_csv_import_records AS
SELECT r.* FROM csv_import_records r
WHERE NOT EXISTS (SELECT 1 FROM csv_import_voids v
                  WHERE v.group_id=r.group_id AND v.batch_id=r.batch_id);

DROP VIEW spending_expenses;
CREATE VIEW spending_expenses AS
SELECT id,group_id,project_id,date,title,category_code,amount_minor,payer_membership_id,deleted_at,currency,description,NULL AS payer_name,NULL AS accounting_status
FROM expenses
UNION ALL
SELECT -id,group_id,project_id,date,title,category_code,amount_minor,payer_membership_id,NULL,currency,title,payer_name,accounting_status
FROM effective_csv_import_records WHERE kind='expense';

DROP VIEW spending_allocations;
CREATE VIEW spending_allocations AS
SELECT group_id,expense_id,membership_id,amount_minor FROM expense_allocations
UNION ALL
SELECT e.group_id,-e.record_id,e.membership_id,e.share_minor
FROM csv_import_entries e JOIN effective_csv_import_records r ON r.group_id=e.group_id AND r.id=e.record_id
WHERE e.membership_id IS NOT NULL AND r.kind='expense';

DROP VIEW reported_settlements;
CREATE VIEW reported_settlements AS
SELECT id,group_id,project_id,date,amount_minor,currency,reversed_at,note,
  sender_membership_id,recipient_membership_id,NULL AS payer_name,NULL AS recipient_name,
  NULL AS accounting_status
FROM settlements
UNION ALL
SELECT -r.id,r.group_id,r.project_id,r.date,r.amount_minor,r.currency,NULL,r.title,
  r.payer_membership_id,
  (SELECT e.membership_id FROM csv_import_entries e WHERE e.record_id=r.id AND e.signed_amount_minor<0 LIMIT 1),
  r.payer_name,r.recipient_name,r.accounting_status
FROM effective_csv_import_records r WHERE r.kind='settlement';

CREATE TRIGGER csv_import_voids_no_update BEFORE UPDATE ON csv_import_voids
BEGIN SELECT RAISE(ABORT,'immutable import void'); END;
CREATE TRIGGER csv_import_voids_no_delete BEFORE DELETE ON csv_import_voids
BEGIN SELECT RAISE(ABORT,'immutable import void'); END;
