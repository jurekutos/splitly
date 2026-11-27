CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  include_in_group_spending INTEGER NOT NULL DEFAULT 1 CHECK (include_in_group_spending IN (0,1)),
  include_in_group_settlements INTEGER NOT NULL DEFAULT 1 CHECK (include_in_group_settlements IN (0,1)),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  UNIQUE (group_id, id)
) STRICT;

CREATE INDEX projects_by_group ON projects(group_id, archived_at, id);

CREATE TABLE project_members (
  group_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  membership_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, project_id, membership_id),
  FOREIGN KEY (group_id, project_id) REFERENCES projects(group_id, id),
  FOREIGN KEY (group_id, membership_id) REFERENCES group_memberships(group_id, id)
) STRICT;

ALTER TABLE expenses ADD COLUMN project_id INTEGER REFERENCES projects(id);
ALTER TABLE settlements ADD COLUMN project_id INTEGER REFERENCES projects(id);
CREATE INDEX expenses_by_project ON expenses(group_id, project_id, date) WHERE deleted_at IS NULL;
CREATE INDEX settlements_by_pool ON settlements(group_id, project_id, date);

CREATE TRIGGER expense_project_insert BEFORE INSERT ON expenses
WHEN NEW.project_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM projects WHERE id=NEW.project_id AND group_id=NEW.group_id AND archived_at IS NULL
)
BEGIN SELECT RAISE(ABORT, 'invalid expense project'); END;

CREATE TRIGGER expense_project_update BEFORE UPDATE OF project_id, group_id ON expenses
WHEN NEW.project_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM projects WHERE id=NEW.project_id AND group_id=NEW.group_id
    AND (archived_at IS NULL OR NEW.project_id IS OLD.project_id)
)
BEGIN SELECT RAISE(ABORT, 'invalid expense project'); END;

CREATE TRIGGER settlement_project_insert BEFORE INSERT ON settlements
WHEN NEW.project_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM projects WHERE id=NEW.project_id AND group_id=NEW.group_id AND include_in_group_settlements=0
)
BEGIN SELECT RAISE(ABORT, 'invalid settlement pool'); END;

CREATE TRIGGER settlement_project_immutable BEFORE UPDATE OF project_id, group_id ON settlements
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.group_id IS NOT OLD.group_id
BEGIN SELECT RAISE(ABORT, 'immutable settlement pool'); END;

CREATE TRIGGER project_group_immutable BEFORE UPDATE OF group_id ON projects
WHEN NEW.group_id IS NOT OLD.group_id
BEGIN SELECT RAISE(ABORT, 'immutable project group'); END;
