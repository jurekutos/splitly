import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

export class ConfigurationError extends Error {}

export function loadConfig(env = process.env) {
  const mode = env.NODE_ENV || "development";
  if (!["development", "test", "production"].includes(mode))
    throw new ConfigurationError("Invalid NODE_ENV");
  const production = mode === "production";
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new ConfigurationError("Invalid PORT");
  if (production && !env.APP_URL)
    throw new ConfigurationError("Production requires APP_URL");
  let url;
  try {
    url = new URL(env.APP_URL || "http://127.0.0.1:" + port);
  } catch {
    throw new ConfigurationError("Invalid APP_URL");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href !== url.origin + "/"
  ) {
    throw new ConfigurationError("APP_URL must be an HTTP(S) origin");
  }
  if (
    production &&
    (url.protocol !== "https:" ||
      (env.SESSION_SECRET?.length ?? 0) < 32 ||
      !env.SMTP_URL ||
      !env.MAIL_FROM ||
      !env.DATABASE_PATH)
  ) {
    throw new ConfigurationError(
      "Production requires HTTPS APP_URL, SESSION_SECRET (32+ characters), SMTP_URL, MAIL_FROM and DATABASE_PATH",
    );
  }
  if (env.SMTP_URL) {
    try {
      const smtp = new URL(env.SMTP_URL);
      if (
        !["smtp:", "smtps:"].includes(smtp.protocol) ||
        !smtp.hostname ||
        smtp.search ||
        smtp.hash ||
        !["", "/"].includes(smtp.pathname) ||
        (smtp.port && (Number(smtp.port) < 1 || Number(smtp.port) > 65535))
      ) {
        throw new ConfigurationError();
      }
      decodeURIComponent(smtp.username);
      decodeURIComponent(smtp.password);
    } catch {
      throw new ConfigurationError("Invalid SMTP_URL");
    }
  }
  if (
    env.CONTACT_EMAIL &&
    !/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+$/.test(env.CONTACT_EMAIL)
  )
    throw new ConfigurationError("Invalid CONTACT_EMAIL");
  return {
    production,
    port,
    host: env.HOST || "127.0.0.1",
    origin: url.origin,
    databasePath: resolve(env.DATABASE_PATH || "./data/splitly.sqlite"),
    secret: env.SESSION_SECRET || randomBytes(32).toString("hex"),
    smtpUrl: env.SMTP_URL,
    mailFrom: env.MAIL_FROM,
    contactEmail: env.CONTACT_EMAIL,
    trustProxy: env.TRUST_PROXY || false,
  };
}
