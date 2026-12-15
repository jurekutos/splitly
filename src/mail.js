import nodemailer from "nodemailer";
import { translate } from "./i18n.js";

export function createMailer(config) {
  const smtp = config.smtpUrl ? new URL(config.smtpUrl) : null;
  const secure = smtp?.protocol === "smtps:";
  const transport = smtp
    ? nodemailer.createTransport({
        host: smtp.hostname.replace(/^\[|\]$/g, ""),
        port: Number(smtp.port || (secure ? 465 : 587)),
        secure,
        requireTLS: !secure,
        auth: smtp.username
          ? {
              user: decodeURIComponent(smtp.username),
              pass: decodeURIComponent(smtp.password),
            }
          : undefined,
        disableFileAccess: true,
        disableUrlAccess: true,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 30_000,
      })
    : null;
  return async ({ email, locale, purpose, token }) => {
    if (
      config.environment === "staging" &&
      !config.stagingRecipients.includes(email.trim().toLowerCase())
    )
      return;
    const t = translate(locale);
    const path = { verify: "/verify", reset: "/reset", invite: "/invite" }[
      purpose
    ];
    const url = new URL(path, config.origin);
    url.searchParams.set("token", token);
    url.searchParams.set("lang", locale);
    if (!transport) {
      if (config.production) throw new Error("SMTP required");
      console.log("[Splitly dev mail] %s %s", purpose, url.href);
      return;
    }
    await transport.sendMail({
      from: config.mailFrom,
      to: { address: email },
      subject: t(purpose + "Subject"),
      text: [t(purpose + "Mail"), url.href, t("mailIgnore")].join("\n\n"),
    });
  };
}
