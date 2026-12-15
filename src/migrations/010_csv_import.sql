CREATE TABLE csv_import_drafts (
  id TEXT PRIMARY KEY, actor_id INTEGER NOT NULL REFERENCES users(id),
  filename TEXT NOT NULL, content TEXT NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX csv_import_draft_expiry ON csv_import_drafts(expires_at);

CREATE TABLE csv_import_batches (
  id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL REFERENCES groups(id),
  project_id INTEGER, actor_id INTEGER NOT NULL REFERENCES users(id),
  filename TEXT NOT NULL, created_at INTEGER NOT NULL,
  record_count INTEGER NOT NULL, historical_count INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status='completed'),
  UNIQUE (group_id,id),
  FOREIGN KEY (group_id,project_id) REFERENCES projects(group_id,id)
) STRICT;

CREATE TABLE csv_import_records (
  id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL, group_id INTEGER NOT NULL,
  project_id INTEGER, source_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
  source_file TEXT NOT NULL, source_row TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense','settlement')),
  accounting_status TEXT NOT NULL CHECK (accounting_status IN ('historical','active')),
  date TEXT NOT NULL CHECK (length(date)=10 AND date IS date(date,'+0 days')),
  title TEXT NOT NULL, source_category TEXT NOT NULL,
  category_code TEXT REFERENCES expense_categories(code),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 1 AND 999999999999),
  currency TEXT NOT NULL,
  payer_membership_id INTEGER, payer_name TEXT, recipient_name TEXT,
  UNIQUE (group_id,source_key), UNIQUE (group_id,id),
  FOREIGN KEY (group_id,batch_id) REFERENCES csv_import_batches(group_id,id),
  FOREIGN KEY (group_id,project_id) REFERENCES projects(group_id,id),
  FOREIGN KEY (group_id,currency) REFERENCES groups(id,currency),
  FOREIGN KEY (group_id,payer_membership_id) REFERENCES group_memberships(group_id,id)
) STRICT;
CREATE INDEX csv_import_fingerprints ON csv_import_records(group_id,fingerprint);
CREATE INDEX csv_import_scope ON csv_import_records(group_id,project_id,date);

CREATE TABLE csv_import_entries (
  record_id INTEGER NOT NULL, group_id INTEGER NOT NULL, source_name TEXT NOT NULL,
  display_name TEXT NOT NULL, membership_id INTEGER,
  signed_amount_minor INTEGER NOT NULL, share_minor INTEGER,
  PRIMARY KEY (record_id,source_name),
  FOREIGN KEY (group_id,record_id) REFERENCES csv_import_records(group_id,id),
  FOREIGN KEY (group_id,membership_id) REFERENCES group_memberships(group_id,id)
) STRICT;

CREATE VIEW spending_expenses AS
SELECT id,group_id,project_id,date,title,category_code,amount_minor,payer_membership_id,deleted_at,currency,description,NULL AS payer_name,NULL AS accounting_status
FROM expenses
UNION ALL
SELECT -id,group_id,project_id,date,title,category_code,amount_minor,payer_membership_id,NULL,currency,title,payer_name,accounting_status
FROM csv_import_records WHERE kind='expense';

CREATE VIEW spending_allocations AS
SELECT group_id,expense_id,membership_id,amount_minor FROM expense_allocations
UNION ALL
SELECT group_id,-record_id,membership_id,share_minor FROM csv_import_entries WHERE membership_id IS NOT NULL;

CREATE VIEW reported_settlements AS
SELECT id,group_id,project_id,date,amount_minor,currency,reversed_at,note,
  sender_membership_id,recipient_membership_id,NULL AS payer_name,NULL AS recipient_name,
  NULL AS accounting_status
FROM settlements
UNION ALL
SELECT r.id * -1,r.group_id,r.project_id,r.date,r.amount_minor,r.currency,NULL,r.title,
  r.payer_membership_id,
  (SELECT e.membership_id FROM csv_import_entries e WHERE e.record_id=r.id AND e.signed_amount_minor<0 LIMIT 1),
  r.payer_name,r.recipient_name,r.accounting_status
FROM csv_import_records r WHERE r.kind='settlement';
