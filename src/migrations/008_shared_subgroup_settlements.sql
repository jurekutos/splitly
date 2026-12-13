DROP TRIGGER settlement_project_insert;

CREATE TRIGGER settlement_project_insert BEFORE INSERT ON settlements
WHEN NEW.project_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM projects WHERE id=NEW.project_id AND group_id=NEW.group_id AND closed_at IS NULL
)
BEGIN SELECT RAISE(ABORT, 'invalid settlement subgroup'); END;
