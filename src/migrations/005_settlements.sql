CREATE TABLE settlements (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL,
  currency TEXT NOT NULL,
  sender_membership_id INTEGER NOT NULL,
  recipient_membership_id INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 1 AND 999999999999),
  date TEXT NOT NULL CHECK (date(date, '+0 days') IS date AND length(date) = 10),
  note TEXT NOT NULL CHECK (length(note) <= 2000),
  created_by INTEGER NOT NULL REFERENCES users(id),
  updated_by INTEGER NOT NULL REFERENCES users(id),
  reversed_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  reversed_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  submission_key TEXT NOT NULL CHECK (length(submission_key) = 36),
  UNIQUE (group_id, created_by, submission_key),
  FOREIGN KEY (group_id, currency) REFERENCES groups(id, currency),
  FOREIGN KEY (group_id, sender_membership_id) REFERENCES group_memberships(group_id, id),
  FOREIGN KEY (group_id, recipient_membership_id) REFERENCES group_memberships(group_id, id),
  CHECK (sender_membership_id <> recipient_membership_id),
  CHECK ((reversed_at IS NULL) = (reversed_by IS NULL))
) STRICT;

CREATE INDEX settlements_by_group_date ON settlements(group_id, date DESC, id DESC);
CREATE INDEX active_settlements_by_group ON settlements(group_id, id) WHERE reversed_at IS NULL;
