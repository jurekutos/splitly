CREATE TABLE groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE (id, currency)
) STRICT;

CREATE TABLE group_memberships (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  joined_at INTEGER NOT NULL,
  left_at INTEGER,
  UNIQUE (group_id, user_id),
  UNIQUE (group_id, id)
) STRICT;
CREATE INDEX memberships_by_user ON group_memberships(user_id, left_at);

CREATE TABLE user_last_group (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  group_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (group_id, user_id) REFERENCES group_memberships(group_id, user_id)
) STRICT;

CREATE TABLE invitations (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  inviter_id INTEGER NOT NULL,
  recipient_email TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by INTEGER REFERENCES users(id),
  revoked_at INTEGER,
  FOREIGN KEY (group_id, inviter_id) REFERENCES group_memberships(group_id, id),
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL)),
  CHECK (accepted_at IS NULL OR revoked_at IS NULL)
) STRICT;
CREATE INDEX invitations_by_group ON invitations(group_id, expires_at);

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  entity_kind TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor_id INTEGER NOT NULL REFERENCES users(id),
  at INTEGER NOT NULL,
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT CHECK (after_json IS NULL OR json_valid(after_json)),
  request_id TEXT NOT NULL
) STRICT;
CREATE INDEX audit_by_entity ON audit_events(group_id, entity_kind, entity_id, id DESC);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;

CREATE TRIGGER retain_last_admin BEFORE UPDATE OF role, left_at ON group_memberships
WHEN OLD.role = 'admin' AND OLD.left_at IS NULL
  AND (NEW.role <> 'admin' OR NEW.left_at IS NOT NULL)
  AND EXISTS (SELECT 1 FROM groups WHERE id = OLD.group_id AND deleted_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM group_memberships
    WHERE group_id = OLD.group_id AND id <> OLD.id AND role = 'admin' AND left_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'a live group requires an administrator');
END;

CREATE TRIGGER retain_memberships BEFORE DELETE ON group_memberships BEGIN
  SELECT RAISE(ABORT, 'group membership history is retained');
END;
