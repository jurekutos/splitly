import { randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { rateLimit } from "express-rate-limit";
import session from "express-session";
import helmet from "helmet";
import { accounts, hashPassword, randomToken, validToken } from "./accounts.js";
import { logEvent } from "./diagnostics.js";
import { SQLiteSessions } from "./db.js";
import { InputError } from "./audit.js";
import { isCsvUpload } from "./import-routes.js";
import { isReceiptUpload, mountGroups } from "./group-routes.js";
import { locales, themes, translate } from "./i18n.js";
import { authRoutes, profileRoutes } from "./routes.js";

const sessionMaxAge = 12 * 60 * 60 * 1000;
const publicPages = ["/about", "/contact", "/privacy", "/terms"];

function safeReturn(path) {
  return (
    typeof path === "string" &&
    (safePages.has(path) ||
      /^\/app\/groups\/[1-9]\d*\/projects(?:\/new|\/[1-9]\d*(?:\/close|\/settings|\/expenses(?:\/deleted)?|\/settlements(?:\/new|\/[1-9]\d*(?:\/edit|\/history|\/reverse)?)?)?)?$/.test(
        path,
      ) ||
      /^\/app\/groups\/[1-9]\d*(?:\/manage|\/expenses(?:\/new|\/deleted|\/[1-9]\d*(?:\/edit|\/history|\/delete)?)?|\/settlements(?:\/new|\/[1-9]\d*(?:\/edit|\/history|\/reverse)?)?|\/statistics(?:\/export)?)?$/.test(
        path,
      ))
  );
}
const safePages = new Set([
  "/",
  ...publicPages,
  "/login",
  "/register",
  "/forgot",
  "/resend",
  "/app",
  "/app/settings",
  "/app/settings/import",
  "/app/settings?section=appearance",
  "/app/groups",
  "/app/expenses",
  "/app/settlements",
  "/invite",
  "/app/statistics",
]);

export async function createApp({
  config,
  db,
  mail,
  logger = console,
  isReady = () => true,
}) {
  const app = express();
  const cookieName =
    config.environment === "staging" ? "splitly.staging.sid" : "splitly.sid";
  const users = accounts(db);
  const dummyHash = await hashPassword(randomToken());
  const cookie = {
    httpOnly: true,
    sameSite: "lax",
    secure: config.production,
    path: "/",
  };
  app.disable("x-powered-by");
  app.enable("case sensitive routing");
  app.set("trust proxy", config.trustProxy);
  app.locals.staging = config.environment === "staging";
  app.set("view engine", "ejs");
  app.set("views", fileURLToPath(new URL("./views/", import.meta.url)));
  app.use(
    helmet({
      referrerPolicy: { policy: "no-referrer" },
      strictTransportSecurity: config.production || false,
      contentSecurityPolicy: {
        directives: {
          upgradeInsecureRequests: config.production ? [] : null,
          formAction: ["'self'"],
        },
      },
    }),
  );
  app.use((req, res, next) => {
    req.requestId = randomUUID();
    res.set("X-Request-ID", req.requestId);
    next();
  });
  app.get("/healthz", (_req, res) =>
    res.set("Cache-Control", "no-store").json({ status: "ok" }),
  );
  app.get("/readyz", (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      if (
        isReady() &&
        db.prepare("SELECT 1 FROM schema_migrations LIMIT 1").get()
      )
        return res.json({ status: "ready" });
    } catch {
      /* Report dependency failure without returning details. */
    }
    return res.status(503).json({ status: "unavailable" });
  });
  const fontDirectory = new URL(
    "../node_modules/@fontsource-variable/inter/files/",
    import.meta.url,
  );
  for (const subset of ["latin", "latin-ext"]) {
    const filename = "inter-" + subset + "-wght-normal.woff2";
    app.get("/assets/" + filename, (_req, res) =>
      res.sendFile(fileURLToPath(new URL(filename, fontDirectory)), {
        maxAge: "7d",
      }),
    );
  }
  const chartAsset = fileURLToPath(
    new URL("./chart.umd.min.js", import.meta.resolve("chart.js")),
  );
  app.get("/assets/chart.umd.min.js", (_req, res) =>
    res.sendFile(chartAsset, { maxAge: "4h" }),
  );
  app.use(
    "/assets",
    express.static(fileURLToPath(new URL("../public/", import.meta.url)), {
      index: false,
      redirect: false,
    }),
  );
  app.use(
    express.urlencoded({ extended: false, limit: "32kb", parameterLimit: 540 }),
  );
  app.use(
    session({
      name: cookieName,
      secret: config.secret,
      resave: false,
      saveUninitialized: false,
      cookie: { ...cookie, maxAge: sessionMaxAge },
      store: new SQLiteSessions(db),
    }),
  );
  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const user = req.session.userId ? users.byId(req.session.userId) : null;
    req.user =
      user?.email_verified_at && user.auth_version === req.session.authVersion
        ? user
        : null;
    const linkLocale =
      ["/verify", "/reset", "/invite"].includes(req.path) &&
      locales.includes(req.query.lang)
        ? req.query.lang
        : null;
    const locale = req.user?.locale || linkLocale || req.session.locale || "sl";
    const theme = req.user?.theme || req.session.theme || "dark";
    req.session.csrf ??= randomToken();
    const initials = req.user?.name
      .split(/\s+/u)
      .slice(0, 2)
      .map((word) => Array.from(word)[0])
      .join("")
      .toLocaleUpperCase(locale);
    Object.assign(res.locals, {
      user: req.user,
      initials,
      locale,
      theme,
      t: translate(locale),
      csrf: req.session.csrf,
      path: req.path,
      preferenceReturn: safeReturn(req.path) ? req.path : "/",
      groupList: [],
      currentGroup: null,
      groupPath: null,
      contactEmail: config.contactEmail,
      notice: req.session.notice || null,
      error: null,
      token: "",
      privatePage: false,
    });
    if (req.method === "GET" && req.session.notice) delete req.session.notice;
    next();
  });

  function checkCsrf(req, res, next) {
    const submitted = req.body?._csrf;
    const expected = req.session.csrf;
    if (
      validToken(submitted) &&
      timingSafeEqual(Buffer.from(submitted), Buffer.from(expected))
    )
      return next();
    res.status(403).render("page", {
      screen: "message",
      title: "requestError",
      error: "csrfError",
    });
  }

  app.use((req, res, next) => {
    if (
      req.method === "POST" &&
      !(req.path === "/app/settings/avatar" && req.is("multipart/form-data")) &&
      !isCsvUpload(req) &&
      !isReceiptUpload(req)
    )
      return checkCsrf(req, res, next);
    next();
  });

  const requireUser = (req, res, next) => {
    if (req.user) return next();
    res.redirect(303, "/login");
  };
  const limit = (max) =>
    rateLimit({
      windowMs: 15 * 60_000,
      limit: max,
      legacyHeaders: false,
      standardHeaders: "draft-8",
      handler: (_req, res) =>
        res.status(429).render("page", {
          screen: "message",
          title: "requestError",
          error: "rateError",
        }),
    });
  app.post(
    ["/register", "/login", "/forgot", "/resend", "/verify", "/reset"],
    limit(30),
  );
  app.post(
    [
      "/app/settings/email",
      "/app/settings/password",
      "/app/settings/delete",
      "/app/settings/avatar",
    ],
    limit(20),
  );

  async function endSession(req, res) {
    await new Promise((resolve, reject) =>
      req.session.destroy((error) => (error ? reject(error) : resolve())),
    );
    res.clearCookie(cookieName, cookie);
  }
  async function startSession(req, user) {
    const invitation = req.session.invitation;
    await new Promise((resolve, reject) =>
      req.session.regenerate((error) => (error ? reject(error) : resolve())),
    );
    req.session.userId = user.id;
    req.session.authVersion = user.auth_version;
    if (invitation) req.session.invitation = invitation;
  }
  function deliver(message, requestId) {
    if (message) {
      setImmediate(async () => {
        try {
          await mail(message);
        } catch {
          logEvent(logger, "error", "mail_delivery_failed", { requestId });
        }
      });
    }
  }
  function sendToken(user, purpose, requestId) {
    deliver(user && users.issue(user, purpose), requestId);
  }
  const context = {
    users,
    dummyHash,
    sendToken,
    endSession,
    startSession,
    checkCsrf,
  };
  app.get("/", (req, res) =>
    req.user
      ? res.redirect(303, "/app")
      : res.render("page", { screen: "home", title: "home" }),
  );
  for (const path of publicPages) {
    const title = path.slice(1);
    app.get(path, (_req, res) =>
      res.render("page", { screen: "public", title }),
    );
  }
  app.post("/preferences", (req, res) => {
    const { locale, theme, returnTo } = req.body;
    if (
      (locale === undefined && theme === undefined) ||
      (locale !== undefined && !locales.includes(locale)) ||
      (theme !== undefined && !themes.includes(theme))
    ) {
      return res.status(400).render("page", {
        screen: "message",
        title: "requestError",
        error: "inputError",
      });
    }
    if (req.user)
      users.updatePreferences(req.user.id, locale ?? null, theme ?? null);
    else {
      if (locale !== undefined) req.session.locale = locale;
      if (theme !== undefined) req.session.theme = theme;
    }
    res.redirect(303, safeReturn(returnTo) ? returnTo : "/");
  });
  app.use(authRoutes(context));
  app.use("/app", requireUser, (_req, res, next) => {
    res.locals.privatePage = true;
    next();
  });
  const groups = mountGroups(app, {
    db,
    context,
    limit,
    deliver,
    config,
    requireUser,
  });
  app.use("/app/settings", profileRoutes({ ...context, groups }));
  app.use((_req, res) =>
    res.status(404).render("page", { screen: "message", title: "notFound" }),
  );
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof InputError) {
      return res.status(error.status).render("page", {
        screen: "message",
        title: error.status === 404 ? "notFound" : "requestError",
        error: error.status === 404 ? null : error.message,
      });
    }
    const status =
      error.status === 413 ? 413 : error.status === 400 ? 400 : 500;
    if (status === 500)
      logEvent(logger, "error", "request_failed", {
        requestId: req.requestId,
        status,
      });
    res.set("Cache-Control", "no-store");
    res.status(status).render("page", {
      user: null,
      initials: "",
      locale: "sl",
      theme: "dark",
      t: translate("sl"),
      csrf: "",
      path: "",
      preferenceReturn: "/",
      contactEmail: null,
      notice: null,
      privatePage: false,
      token: "",
      screen: "message",
      title: "requestError",
      error: status === 500 ? "serverError" : "inputError",
    });
  });
  return app;
}
