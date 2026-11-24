CREATE TABLE expenses (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 1 AND 999999999999),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  date TEXT NOT NULL CHECK (date(date, '+0 days') IS date AND length(date) = 10),
  payer_membership_id INTEGER NOT NULL,
  category_code TEXT NOT NULL REFERENCES expense_categories(code),
  description TEXT NOT NULL CHECK (length(description) <= 2000),
  split_method TEXT NOT NULL CHECK (split_method IN ('equal', 'exact', 'percent')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  updated_by INTEGER NOT NULL REFERENCES users(id),
  deleted_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (group_id, payer_membership_id) REFERENCES group_memberships(group_id, id),
  FOREIGN KEY (group_id, currency) REFERENCES groups(id, currency),
  UNIQUE (group_id, id),
  CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
) STRICT;
CREATE INDEX expenses_by_group_date ON expenses(group_id, deleted_at, date DESC, id DESC);
CREATE INDEX expenses_by_category ON expenses(group_id, category_code, date);
CREATE INDEX expenses_by_payer ON expenses(group_id, payer_membership_id, date);

CREATE TABLE expense_allocations (
  group_id INTEGER NOT NULL,
  expense_id INTEGER NOT NULL,
  membership_id INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 0 AND 999999999999),
  percent_bps INTEGER CHECK (percent_bps BETWEEN 0 AND 10000),
  PRIMARY KEY (expense_id, membership_id),
  FOREIGN KEY (group_id, expense_id) REFERENCES expenses(group_id, id),
  FOREIGN KEY (group_id, membership_id) REFERENCES group_memberships(group_id, id)
) STRICT;
CREATE INDEX allocations_by_member ON expense_allocations(group_id, membership_id, expense_id);

CREATE TABLE expense_attachments (
  storage_key TEXT PRIMARY KEY,
  group_id INTEGER NOT NULL,
  expense_id INTEGER NOT NULL,
  original_filename TEXT NOT NULL,
  mime TEXT NOT NULL CHECK (mime IN ('image/webp', 'application/pdf')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
  content BLOB NOT NULL CHECK (length(content) = size_bytes),
  uploader_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  FOREIGN KEY (group_id, expense_id) REFERENCES expenses(group_id, id)
) STRICT;
CREATE INDEX receipts_by_expense ON expense_attachments(group_id, expense_id, deleted_at);

CREATE TABLE user_group_split_preferences (
  group_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('equal', 'exact', 'percent')),
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (group_id, user_id) REFERENCES group_memberships(group_id, user_id)
) STRICT;
