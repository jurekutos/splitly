import { Router } from "express";
import { InputError, positiveId } from "./audit.js";
import { reportPeriod, customRange } from "./report-periods.js";
import multer from "multer";
import sharp from "sharp";
import {
  hashPassword,
  matchesPassword,
  normalizedEmail,
  normalizedName,
  validPassword,
} from "./accounts.js";

function page(res, title, options = {}) {
  return res.render("page", { screen: "auth", title, ...options });
}

function flash(req, res, route, notice) {
  req.session.notice = notice;
  return res.redirect(303, route);
}

export function authRoutes({
  users,
  dummyHash,
  sendToken,
  endSession,
  startSession,
}) {
  const router = Router({ caseSensitive: true });
  for (const title of ["register", "login", "forgot", "resend"]) {
    router.get("/" + title, (_req, res) => page(res, title));
  }
  router.post("/register", async (req, res) => {
    const name = normalizedName(req.body.name);
    const email = normalizedEmail(req.body.email);
    const password = req.body.password;
    if (!name || !email || !validPassword(password)) {
      return page(res.status(422), "register", { error: "inputError" });
    }
    const created = users.register({
      name,
      email,
      passwordHash: await hashPassword(password),
      locale: res.locals.locale,
      theme: res.locals.theme,
    });
    sendToken(created, "verify", req.requestId);
    return flash(req, res, "/login", "signupSent");
  });
  router.post("/login", async (req, res) => {
    const email = normalizedEmail(req.body.email);
    const user = email ? users.byEmail(email) : null;
    const matches = await matchesPassword(
      user?.password_hash || dummyHash,
      req.body.password,
    );
    if (!user || !matches)
      return page(res.status(401), "login", { error: "loginError" });
    if (!user.email_verified_at)
      return page(res.status(403), "login", { error: "verificationNeeded" });
    await startSession(req, user);
    res.redirect(303, "/app");
  });
  router.post("/logout", async (req, res) => {
    await endSession(req, res);
    res.redirect(303, "/");
  });
  for (const [title, purpose] of [
    ["forgot", "reset"],
    ["resend", "verify"],
  ]) {
    router.post("/" + title, (req, res) => {
      const email = normalizedEmail(req.body.email);
      if (!email) return page(res.status(422), title, { error: "inputError" });
      sendToken(users.byEmail(email), purpose, req.requestId);
      return flash(req, res, "/" + title, "mailSent");
    });
  }
  for (const purpose of ["verify", "reset"]) {
    router.get("/" + purpose, (req, res) => {
      if (!users.tokenIsValid(req.query.token, purpose)) {
        return page(res.status(400), purpose, { error: "tokenError" });
      }
      return page(res, purpose, { token: req.query.token });
    });
    router.post("/" + purpose, async (req, res) => {
      const { token, password } = req.body;
      if (!users.tokenIsValid(token, purpose))
        return page(res.status(400), purpose, { error: "tokenError" });
      if (purpose === "reset" && !validPassword(password)) {
        return page(res.status(422), purpose, { token, error: "passwordRule" });
      }
      const account =
        purpose === "verify" ? users.verificationAccount(token) : null;
      if (
        purpose === "verify" &&
        !(await matchesPassword(account?.password_hash || dummyHash, password))
      ) {
        return page(res.status(400), purpose, {
          token,
          error: "verificationPasswordError",
        });
      }
      const changed = users.consume(
        token,
        purpose,
        purpose === "reset" ? await hashPassword(password) : null,
        account?.auth_version,
      );
      if (!changed)
        return page(res.status(400), purpose, { error: "tokenError" });
      req.session.locale = res.locals.locale;
      return flash(
        req,
        res,
        "/login",
        purpose === "verify" ? "verified" : "passwordReset",
      );
    });
  }
  return router;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 2 * 1024 * 1024,
    files: 1,
    fields: 1,
    parts: 3,
    fieldSize: 256,
  },
}).single("photo");

export function profileRoutes({
  users,
  sendToken,
  startSession,
  endSession,
  checkCsrf,
  groups,
}) {
  const router = Router({ caseSensitive: true });
  const sections = [
    "profile",
    "security",
    "appearance",
    "exportData",
    "accountManagement",
  ];
  const settings = (res, error) => {
    const action = res.locals.path.split("/").at(-1);
    const section =
      action === "password"
        ? "security"
        : action === "delete"
          ? "accountManagement"
          : "profile";
    return res.status(422).render("page", {
      screen: "settings",
      title: "settings",
      settingsError: error,
      settingsAction: res.locals.path.endsWith("/avatar/remove")
        ? "avatar"
        : action,
      settingsSection: section,
      sections,
    });
  };
  router.get("/", (req, res) => {
    const selected = sections.includes(req.query.section)
      ? req.query.section
      : null;
    return res.render("page", {
      screen: "settings",
      title: "settings",
      settingsSection: selected || "profile",
      sections,
      exportPeriods:
        selected === "exportData"
          ? Object.fromEntries(
              ["thisMonth", "previousMonth", "last12Months"].map((preset) => [
                preset,
                reportPeriod({ preset }),
              ]),
            )
          : null,
      preferenceReturn:
        selected === "appearance"
          ? "/app/settings?section=appearance"
          : "/app/settings",
    });
  });
  router.get("/export", (req, res) => {
    const { period, format, from, to } = req.query;
    const group = groups.requireGroup(req.user.id, positiveId(req.query.group));
    if (
      !["csv", "csv-excel", "xlsx"].includes(format) ||
      !["all", "thisMonth", "previousMonth", "last12Months", "custom"].includes(
        period,
      )
    )
      throw new InputError("filterError");
    const params = new URLSearchParams({ format });
    if (period === "all") params.set("period", "all");
    else {
      const range =
        period === "custom"
          ? customRange({ from, to })
          : reportPeriod({ preset: period });
      params.set("from", range.from);
      params.set("to", range.to);
    }
    return res.redirect(
      303,
      "/app/groups/" + group.id + "/statistics/export?" + params,
    );
  });
  router.post("/name", (req, res) => {
    const name = normalizedName(req.body.name);
    if (!name) return settings(res, "inputError");
    users.updateName(req.user.id, name);
    return flash(req, res, "/app/settings", "saved");
  });
  router.post("/email", async (req, res) => {
    const email = normalizedEmail(req.body.email);
    if (
      !email ||
      !(await matchesPassword(req.user.password_hash, req.body.currentPassword))
    ) {
      return settings(res, "profileError");
    }
    if (email === req.user.email)
      return flash(req, res, "/app/settings", "saved");
    const changed = users.updateEmail(req.user, email);
    if (!changed) return settings(res, "profileError");
    await new Promise((resolve, reject) =>
      req.session.regenerate((error) => (error ? reject(error) : resolve())),
    );
    Object.assign(req.session, {
      locale: changed.locale,
      theme: changed.theme,
    });
    sendToken(changed, "verify", req.requestId);
    return flash(req, res, "/login", "emailChanged");
  });
  router.post("/password", async (req, res) => {
    const { currentPassword, password } = req.body;
    if (!validPassword(password)) return settings(res, "passwordRule");
    if (!(await matchesPassword(req.user.password_hash, currentPassword)))
      return settings(res, "profileError");
    const changed = users.updatePassword(
      req.user,
      await hashPassword(password),
    );
    if (!changed) return settings(res, "profileError");
    await startSession(req, changed);
    return flash(req, res, "/app/settings?section=security", "saved");
  });
  router.get("/avatar", (req, res) => {
    const data = users.avatar(req.user.id);
    if (!data) return res.sendStatus(404);
    return res.type("image/webp").send(Buffer.from(data));
  });
  router.post(
    "/avatar",
    (req, res, next) => {
      upload(req, res, (error) =>
        error ? settings(res, "avatarError") : next(),
      );
    },
    checkCsrf,
    async (req, res) => {
      const input = req.file?.buffer;
      if (!input) return settings(res, "avatarError");
      const png = input
        .subarray(0, 8)
        .equals(Buffer.from("89504e470d0a1a0a", "hex"));
      const jpeg = input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff;
      const webp =
        input.toString("ascii", 0, 4) === "RIFF" &&
        input.toString("ascii", 8, 12) === "WEBP";
      if (!png && !jpeg && !webp) return settings(res, "avatarError");
      let image;
      try {
        const photo = sharp(input, {
          limitInputPixels: 16_000_000,
          failOn: "warning",
        });
        const { format, pages } = await photo.metadata();
        if (!["jpeg", "png", "webp"].includes(format) || (pages ?? 1) !== 1)
          return settings(res, "avatarError");
        image = await photo
          .rotate()
          .resize(256, 256, { fit: "cover" })
          .webp({ quality: 82 })
          .toBuffer();
      } catch {
        return settings(res, "avatarError");
      }
      if (image.length > 262_144) return settings(res, "avatarError");
      users.saveAvatar(req.user.id, image);
      return flash(req, res, "/app/settings", "saved");
    },
  );
  router.post("/avatar/remove", (req, res) => {
    users.saveAvatar(req.user.id, null);
    return flash(req, res, "/app/settings", "saved");
  });
  router.post("/delete", async (req, res) => {
    const { confirmation, currentPassword } = req.body;
    if (
      confirmation !== req.user.email ||
      !(await matchesPassword(req.user.password_hash, currentPassword))
    )
      return settings(res, "profileError");
    try {
      if (
        !users.requestDeletion(req.user, () =>
          groups.leaveForDeletion({
            actor: req.user.id,
            requestId: req.requestId,
          }),
        )
      ) {
        return settings(res, "profileError");
      }
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return settings(res, error.message);
    }
    await endSession(req, res);
    res.redirect(303, "/");
  });
  return router;
}
