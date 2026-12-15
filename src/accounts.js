import { createHash, randomBytes } from "node:crypto";
import { Algorithm, hash, verify } from "@node-rs/argon2";
import { transaction } from "./db.js";

export const randomToken = () => randomBytes(32).toString("hex");
export const validToken = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const passwordOptions = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};
const minute = 60_000;

export const hashPassword = (password) => hash(password, passwordOptions);
export const validPassword = (value) =>
  typeof value === "string" &&
  Array.from(value).length >= 8 &&
  Buffer.byteLength(value) <= 512;
export const matchesPassword = async (encoded, value) =>
  typeof value === "string" &&
  Buffer.byteLength(value) <= 512 &&
  verify(encoded, value);
export const normalizedEmail = (value) => {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return email.length <= 254 &&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      email,
    )
    ? email
    : null;
};
export const normalizedName = (value) => {
  const name = typeof value === "string" ? value.trim() : "";
  return name && Array.from(name).length <= 80 && !/[\p{Cc}]/u.test(name)
    ? name
    : null;
};

export function accounts(db) {
  const getBy = {
    id: db.prepare(
      "SELECT id, name, email, password_hash, email_verified_at, locale, theme, auth_version, avatar IS NOT NULL AS has_avatar FROM users WHERE id = ? AND deleted_at IS NULL",
    ),
    email: db.prepare(
      "SELECT id, email, password_hash, email_verified_at, locale, auth_version FROM users WHERE email = ? AND deleted_at IS NULL",
    ),
  };
  const clearTokens = db.prepare("DELETE FROM email_tokens WHERE user_id = ?");
  const markUsed = db.prepare(
    "UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL",
  );
  const findToken =
    db.prepare(`SELECT tokens.user_id, users.password_hash, users.auth_version FROM email_tokens AS tokens
    JOIN users ON users.id = tokens.user_id
    WHERE tokens.token_hash = ? AND tokens.purpose = ?
    AND tokens.used_at IS NULL AND tokens.expires_at > ? AND users.deleted_at IS NULL
    AND (tokens.purpose = 'reset' OR users.email_verified_at IS NULL)`);
  const changePassword =
    db.prepare(`UPDATE users SET password_hash = ?, auth_version = auth_version + 1, updated_at = ?
    WHERE id = ? AND auth_version = ? AND deleted_at IS NULL`);
  return {
    byId: (id) => getBy.id.get(id),
    byEmail: (email) => getBy.email.get(email),
    register({ name, email, passwordHash, locale, theme }) {
      const at = Date.now();
      const result = db
        .prepare(
          `INSERT INTO users (name, email, password_hash, locale, theme, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING`,
        )
        .run(name, email, passwordHash, locale, theme, at, at);
      return result.changes ? getBy.id.get(result.lastInsertRowid) : null;
    },
    issue(user, purpose) {
      const token = randomToken();
      const now = Date.now();
      return transaction(db, () => {
        const current = getBy.email.get(user.email);
        if (
          !current ||
          current.id !== user.id ||
          current.auth_version !== user.auth_version ||
          (purpose === "verify" && current.email_verified_at)
        )
          return null;
        db.prepare("DELETE FROM email_tokens WHERE expires_at <= ?").run(now);
        db.prepare(
          "INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)",
        ).run(
          digest(token),
          current.id,
          purpose,
          now + (purpose === "verify" ? 1440 : 30) * minute,
        );
        return { email: current.email, locale: current.locale, purpose, token };
      });
    },
    tokenIsValid(token, purpose) {
      return (
        validToken(token) &&
        Boolean(findToken.get(digest(token), purpose, Date.now()))
      );
    },
    verificationAccount(token) {
      return validToken(token)
        ? findToken.get(digest(token), "verify", Date.now())
        : null;
    },
    consume(token, purpose, passwordHash, verificationVersion) {
      if (!validToken(token)) return false;
      return transaction(db, () => {
        const now = Date.now();
        const match = findToken.get(digest(token), purpose, now);
        if (
          !match ||
          (purpose === "verify" && match.auth_version !== verificationVersion)
        )
          return false;
        const id = match.user_id;
        if (purpose === "verify") {
          db.prepare(
            "UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?",
          ).run(now, now, id);
        } else {
          const user = getBy.id.get(id);
          changePassword.run(passwordHash, now, id, user.auth_version);
        }
        markUsed.run(now, id, purpose);
        return true;
      });
    },
    updatePreferences(id, locale, theme) {
      db.prepare(
        "UPDATE users SET locale = coalesce(?, locale), theme = coalesce(?, theme), updated_at = ? WHERE id = ? AND deleted_at IS NULL",
      ).run(locale, theme, Date.now(), id);
    },
    updateName(id, name) {
      db.prepare(
        "UPDATE users SET name = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
      ).run(name, Date.now(), id);
    },
    updateEmail(user, email) {
      return transaction(db, () => {
        if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email))
          return null;
        const result = db
          .prepare(
            `UPDATE users SET email = ?, email_verified_at = NULL, auth_version = auth_version + 1, updated_at = ?
          WHERE id = ? AND auth_version = ? AND deleted_at IS NULL`,
          )
          .run(email, Date.now(), user.id, user.auth_version);
        if (!result.changes) return null;
        clearTokens.run(user.id);
        return getBy.id.get(user.id);
      });
    },
    updatePassword(user, passwordHash) {
      return transaction(db, () => {
        const result = changePassword.run(
          passwordHash,
          Date.now(),
          user.id,
          user.auth_version,
        );
        if (!result.changes) return null;
        markUsed.run(Date.now(), user.id, "reset");
        return getBy.id.get(user.id);
      });
    },
    avatar(id) {
      return db
        .prepare("SELECT avatar FROM users WHERE id = ? AND deleted_at IS NULL")
        .get(id)?.avatar;
    },
    saveAvatar(id, image) {
      db.prepare(
        "UPDATE users SET avatar = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
      ).run(image, Date.now(), id);
    },
    requestDeletion(user, onDelete) {
      return transaction(db, () => {
        const now = Date.now();
        const result = db
          .prepare(
            `UPDATE users SET deletion_requested_at = ?, deleted_at = ?, updated_at = ?,
          name = ?, email = ?, password_hash = '', email_verified_at = NULL,
          avatar = NULL, locale='sl', theme='dark', auth_version = auth_version + 1
          WHERE id = ? AND auth_version = ? AND deleted_at IS NULL`,
          )
          .run(
            now,
            now,
            now,
            "#" + user.id,
            randomToken() + "@deleted.invalid",
            user.id,
            user.auth_version,
          );
        if (!result.changes) return false;
        onDelete();
        clearTokens.run(user.id);
        db.prepare(
          `UPDATE sessions SET data=NULL
          WHERE CASE WHEN json_valid(data) THEN json_extract(data,'$.userId') END=?`,
        ).run(user.id);
        db.prepare("DELETE FROM csv_import_drafts WHERE actor_id=?").run(
          user.id,
        );
        db.prepare(
          `UPDATE invitations SET recipient_email=NULL,
          revoked_at=CASE WHEN accepted_at IS NULL THEN coalesce(revoked_at,?) ELSE revoked_at END
          WHERE recipient_email=?`,
        ).run(now, user.email);
        return true;
      });
    },
  };
}
