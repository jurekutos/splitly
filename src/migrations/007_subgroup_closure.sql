ALTER TABLE projects ADD COLUMN closed_at INTEGER;
ALTER TABLE projects ADD COLUMN closed_by INTEGER REFERENCES users(id);
ALTER TABLE projects ADD COLUMN close_mode TEXT CHECK (close_mode IN ('settled','shared','transfer'));

CREATE TABLE subgroup_transfers (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  date TEXT NOT NULL CHECK (date(date, '+0 days') IS date AND length(date) = 10),
  UNIQUE (group_id, id),
  FOREIGN KEY (group_id, project_id) REFERENCES projects(group_id,id)
) STRICT;

CREATE TABLE subgroup_transfer_entries (
  group_id INTEGER NOT NULL,
  transfer_id INTEGER NOT NULL,
  membership_id INTEGER NOT NULL,
  signed_amount_minor INTEGER NOT NULL CHECK (signed_amount_minor <> 0),
  PRIMARY KEY (transfer_id,membership_id),
  FOREIGN KEY (group_id, transfer_id) REFERENCES subgroup_transfers(group_id,id),
  FOREIGN KEY (group_id, membership_id) REFERENCES group_memberships(group_id,id)
) STRICT;
CREATE INDEX subgroup_transfers_by_group ON subgroup_transfers(group_id,date);

CREATE TRIGGER subgroup_transfer_requires_open_pool BEFORE INSERT ON subgroup_transfers
WHEN NOT EXISTS (
  SELECT 1 FROM projects WHERE group_id=NEW.group_id AND id=NEW.project_id
    AND closed_at IS NULL AND include_in_group_settlements=0
)
BEGIN SELECT RAISE(ABORT, 'invalid transfer source'); END;

CREATE TRIGGER subgroup_closure_immutable BEFORE UPDATE ON projects
WHEN OLD.closed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'closed subgroup'); END;

CREATE TRIGGER subgroup_closure_complete BEFORE UPDATE OF closed_at ON projects
WHEN NEW.closed_at IS NOT NULL AND (
  NEW.closed_by IS NULL OR NEW.close_mode IS NULL
  OR (NEW.close_mode='shared') <> (NEW.include_in_group_settlements=1)
  OR (NEW.close_mode='transfer') <> EXISTS (
    SELECT 1 FROM subgroup_transfers t WHERE t.group_id=NEW.group_id AND t.project_id=NEW.id
  )
)
BEGIN SELECT RAISE(ABORT, 'invalid closure'); END;

CREATE TRIGGER subgroup_transfer_no_update BEFORE UPDATE ON subgroup_transfers
BEGIN SELECT RAISE(ABORT, 'immutable transfer'); END;
CREATE TRIGGER subgroup_transfer_no_delete BEFORE DELETE ON subgroup_transfers
BEGIN SELECT RAISE(ABORT, 'immutable transfer'); END;

CREATE TRIGGER subgroup_transfer_entry_no_update BEFORE UPDATE ON subgroup_transfer_entries
BEGIN SELECT RAISE(ABORT, 'immutable transfer entry'); END;
CREATE TRIGGER subgroup_transfer_entry_no_delete BEFORE DELETE ON subgroup_transfer_entries
BEGIN SELECT RAISE(ABORT, 'immutable transfer entry'); END;
CREATE TRIGGER subgroup_transfer_entry_open_source BEFORE INSERT ON subgroup_transfer_entries
WHEN EXISTS (
  SELECT 1 FROM subgroup_transfers t JOIN projects p ON p.group_id=t.group_id AND p.id=t.project_id
  WHERE t.group_id=NEW.group_id AND t.id=NEW.transfer_id AND p.closed_at IS NOT NULL
)
BEGIN SELECT RAISE(ABORT, 'closed transfer'); END;
