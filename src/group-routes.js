import { Router } from "express";
import { InputError, positiveId } from "./audit.js";
import { expenseService, today } from "./expenses.js";
import { groupService, inviteHash } from "./groups.js";
import { currencies, decimalString, moneyLabel, precision } from "./money.js";
import { receiptUpload, sanitizeReceipts } from "./receipts.js";
import { formatMemberCount, locales } from "./i18n.js";
import { subgroupClosure } from "./subgroup-closure.js";
import { projectService } from "./projects.js";
import { expensePeriod, ledgerService } from "./ledger.js";
import { settlementService } from "./settlements.js";
import { mountSettlements } from "./settlement-routes.js";
import { statisticsService } from "./statistics.js";
import { exportService } from "./exports.js";
import { mountImport } from "./import-routes.js";
import { importService } from "./import-service.js";
import { mountStatistics } from "./statistics-routes.js";

export function groupPath(id) {
  return "/app/groups/" + id;
}

export function isReceiptUpload(req) {
  return (
    /^\/app\/groups\/[1-9]\d*\/expenses(?:\/[1-9]\d*\/edit)?$/.test(req.path) &&
    req.is("multipart/form-data")
  );
}

function render(res, screen, title, props = {}) {
  return res.render("page", { screen, title, ...props });
}

export function mountGroups(
  app,
  { db, context, limit, deliver, config, requireUser },
) {
  const groups = groupService(db);
  const projects = projectService(db, groups);
  const expenses = expenseService(db, groups, projects);
  const ledger = ledgerService(db, groups, expenses);
  const closure = subgroupClosure(db, groups, projects, ledger);
  const settlements = settlementService(db, groups, ledger, projects);
  const statistics = statisticsService(
    db,
    groups,
    ledger,
    expenses.categories,
    projects,
  );
  const exportData = exportService(db, groups);
  const router = Router({ caseSensitive: true, strict: true });
  const ctx = (req) => ({ actor: req.user.id, requestId: req.requestId });

  function saveInvitation(req, res, next) {
    if (req.query.token !== undefined) {
      const hash = inviteHash(req.query.token);
      if (!hash || !groups.inviteAvailable(hash))
        return render(res.status(404), "message", "invalidInvite");
      req.session.invitation = hash;
      if (!req.user && locales.includes(req.query.lang))
        req.session.locale = req.query.lang;
      return res.redirect(303, "/invite");
    }
    next();
  }
  app.get("/invite", limit(90), saveInvitation, (req, res) => {
    if (!groups.inviteAvailable(req.session.invitation))
      return render(res.status(404), "message", "invalidInvite");
    return render(res, "invite", "joinGroup");
  });
  app.post("/invite/dismiss", (req, res) => {
    delete req.session.invitation;
    res.redirect(303, "/");
  });
  app.post("/invite", limit(30), requireUser, (req, res) => {
    try {
      const groupId = groups.accept(ctx(req), req.session.invitation);
      delete req.session.invitation;
      res.redirect(303, groupPath(groupId));
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      render(res.status(error.status), "invite", "joinGroup", {
        error: error.message,
      });
    }
  });

  router.use((req, res, next) => {
    const groupList = groups.list(req.user.id);
    Object.assign(res.locals, {
      groupList,
      currentGroup: groups.selected(req.user.id, groupList),
      currencies,
      groupPath,
      currentProject: null,
      memberCountLabel: (count) => formatMemberCount(res.locals.locale, count),
      decimalMoney: (amount, currency) =>
        decimalString(amount, precision(currency)),
      money: (amount, currency) =>
        moneyLabel(amount, currency, res.locals.locale),
    });
    next();
  });
  mountImport(router, {
    groups,
    projects,
    imports: importService(db, groups, projects, ledger),
    checkCsrf: context.checkCsrf,
    limit,
    render,
    ctx,
  });
  router.get("/", (req, res) => {
    if (
      req.session.invitation &&
      groups.inviteAvailable(req.session.invitation)
    )
      return res.redirect(303, "/invite");
    const group = res.locals.currentGroup;
    if (group) return res.redirect(303, groupPath(group.id));
    return render(res, "dashboard", "dashboard");
  });
  for (const destination of ["/expenses", "/settlements", "/statistics"]) {
    router.get(destination, (_req, res) => {
      const group = res.locals.currentGroup;
      return res.redirect(
        303,
        group ? groupPath(group.id) + destination : "/app/groups",
      );
    });
  }
  function groupsPage(res, createError = null, values = {}) {
    return render(res, "groups", "groups", {
      createError,
      createValues: values,
      groupCards: res.locals.groupList.map((group) => ({
        ...group,
        memberCount: groups.activeMembers(group.id).length,
        debt: [...ledger.allTime(group.id).values()].reduce(
          (total, net) => total + (net > 0n ? net : 0n),
          0n,
        ),
      })),
    });
  }
  router.get("/groups", (_req, res) => groupsPage(res));
  router.post("/groups", (req, res) => {
    try {
      return res.redirect(303, groupPath(groups.create(ctx(req), req.body)));
    } catch (error) {
      if (!(error instanceof InputError) || error.status !== 422) throw error;
      return groupsPage(res.status(error.status), error.message, req.body);
    }
  });
  router.post("/groups/switch", (req, res) =>
    res.redirect(303, groupPath(groups.select(req.user.id, req.body.group))),
  );

  const scoped = Router({
    mergeParams: true,
    caseSensitive: true,
    strict: true,
  });
  for (const interval of ["/invites", "/invites/:inviteId/revoke"])
    scoped.post(interval, limit(25));
  router.use(
    "/groups/:groupId",
    (req, res, next) => {
      const group = groups.requireGroup(req.user.id, req.params.groupId);
      req.group = group;
      res.locals.currentGroup = group;
      next();
    },
    scoped,
  );
  const id = (req) => req.group.id;
  const base = (req) => groupPath(id(req));
  const groupTab = (path) =>
    path.startsWith("/invites")
      ? "invitations"
      : path.startsWith("/members")
        ? "members"
        : "general";
  const groupBack = (req, res) =>
    res.redirect(303, base(req) + "/manage?tab=" + groupTab(req.path));
  const expenseBack = (req, res) => res.redirect(303, base(req) + "/expenses");
  const groupPage = (req, res, managementError, status = 200) => {
    const share = req.session.sharedInvitation;
    const managementTabs = ["members", "invitations", "general"];
    const isAdmin = req.group.role === "admin";
    const invitations = isAdmin ? groups.invitations(id(req)) : [];
    const members = groups.allMembers(id(req));
    const activeMembers = members.filter((member) => !member.left_at);
    const shared = share?.groupId === id(req) && req.group.role === "admin";
    const managementTab = managementTabs.includes(req.query.tab)
      ? req.query.tab
      : req.method === "POST"
        ? groupTab(req.path)
        : shared
          ? "invitations"
          : "members";
    const sharedLink = shared && managementTab === "invitations";
    const generatedInvite = sharedLink
      ? invitations.find(({ id }) => id === share.id)
      : null;
    if (sharedLink) delete req.session.sharedInvitation;
    return render(res.status(status), "group", "manageGroup", {
      members,
      memberCount: activeMembers.length,
      canLeave:
        !isAdmin ||
        activeMembers.some(
          (member) =>
            member.id !== req.group.membership_id && member.role === "admin",
        ),
      invitations,
      generatedInvite,
      inviteUrl: generatedInvite ? share.url : null,
      unavailableInvite: sharedLink && !generatedInvite,
      managementError,
      managementValues: managementError ? req.body : {},
      managementTabs,
      managementTab,
      currencyLocked: Boolean(
        db
          .prepare("SELECT 1 FROM expenses WHERE group_id = ? LIMIT 1")
          .get(id(req)),
      ),
    });
  };

  mountSettlements(scoped, {
    ledger,
    settlements,
    ctx,
    base,
    render,
    projects,
  });
  mountStatistics(scoped, {
    db,
    groups,
    statistics,
    ledger,
    exportData,
    render,
    limit,
    categories: expenses.categories,
  });
  function manageAction(action) {
    return (req, res) => {
      try {
        return action(req, res);
      } catch (error) {
        if (!(error instanceof InputError) || error.status !== 422) throw error;
        return groupPage(req, res, error.message, error.status);
      }
    };
  }
  scoped.get("/manage", (req, res) => groupPage(req, res, null));
  scoped.post(
    "/manage",
    manageAction((req, res) => {
      groups.update(ctx(req), id(req), req.body);
      req.session.notice = "saved";
      groupBack(req, res);
    }),
  );
  scoped.post(
    "/leave",
    manageAction((req, res) => {
      if (req.body.confirm !== "yes") throw new InputError("confirmLeaveError");
      groups.leave(ctx(req), id(req), null);
      res.redirect(303, "/app/groups");
    }),
  );
  scoped.post(
    "/delete",
    manageAction((req, res) => {
      groups.remove(ctx(req), id(req), req.body.confirm);
      res.redirect(303, "/app/groups");
    }),
  );
  scoped.post(
    "/members/:memberId/role",
    manageAction((req, res) => {
      groups.changeRole(
        ctx(req),
        id(req),
        positiveId(req.params.memberId),
        req.body.role,
      );
      groupBack(req, res);
    }),
  );
  scoped.post(
    "/members/:memberId/remove",
    manageAction((req, res) => {
      const memberId = positiveId(req.params.memberId);
      if (!memberId) throw new InputError("notFound", 404);
      if (req.body.confirm !== "yes") throw new InputError("confirmLeaveError");
      groups.leave(ctx(req), id(req), memberId);
      res.redirect(
        303,
        memberId === req.group.membership_id
          ? "/app/groups"
          : base(req) + "/manage?tab=members",
      );
    }),
  );
  scoped.post(
    "/invites",
    manageAction((req, res) => {
      const invite = groups.invite(ctx(req), id(req), req.body);
      if (invite.email) {
        deliver({ ...invite, purpose: "invite" }, req.requestId);
        req.session.notice = "invitationQueued";
      } else {
        const url = new URL("/invite", config.origin);
        url.searchParams.set("token", invite.token);
        req.session.sharedInvitation = {
          groupId: id(req),
          id: invite.id,
          url: url.href,
        };
      }
      groupBack(req, res);
    }),
  );
  scoped.post(
    "/invites/:inviteId/revoke",
    manageAction((req, res) => {
      groups.revoke(ctx(req), id(req), positiveId(req.params.inviteId));
      groupBack(req, res);
    }),
  );

  function expenseView(req, res, previous = null, error = null, status = 200) {
    const selection =
      req.method === "POST"
        ? positiveId(req.body?.project)
        : positiveId(req.query.project);
    const selectedProject = selection
      ? projects.list(req.group).find((project) => project.id === selection)
      : null;
    if (selection && !selectedProject && req.method === "GET")
      throw new InputError("notFound", 404);
    if (selectedProject?.closed_at && req.method === "GET")
      throw new InputError("projectClosedError", 409);
    if (!previous && selectedProject?.archived_at && req.method === "GET")
      throw new InputError("projectArchivedError", 409);
    const form = expenses.form(
      req.group,
      req.user.id,
      previous,
      selectedProject,
    );
    if (req.method === "POST" && req.body && status !== 409) {
      const fields = req.body;
      const ids = new Set([fields.participants].flat().map(positiveId));
      for (const member of form.participants) {
        member.selected = ids.has(member.id);
        const share = fields["share_" + member.id];
        member.share = typeof share === "string" ? share : "";
      }
      const text = (key, fallback = "") =>
        typeof fields[key] === "string" ? fields[key] : fallback;
      Object.assign(form, {
        projectId: fields.project === "" ? null : form.projectId,
        amount: text("amount"),
        date: text("date", today()),
        payer: positiveId(fields.payer),
        method: expenses.methods.includes(fields.method)
          ? fields.method
          : "equal",
        titleValue: text("title"),
        descriptionValue: text("description"),
        categoryValue: text("category"),
      });
    }
    render(
      res.status(status),
      "expenseForm",
      previous ? "editExpense" : "addExpense",
      {
        form,
        categories: expenses.categories,
        places: precision(req.group.currency),
        todayDate: today(),
        error,
      },
    );
  }
  scoped.get("/expenses", (req, res) =>
    render(res, "expenses", "expenses", {
      listing: expenses.list(id(req), req.query, req.group.membership_id),
      categories: expenses.categories,
      members: groups.allMembers(id(req)),
      expenseProjects: projects.list(req.group),
    }),
  );
  scoped.get("/expenses/new", (req, res) => expenseView(req, res));
  scoped.get("/expenses/deleted", (req, res) =>
    render(res, "deletedExpenses", "deletedExpenses", {
      items: expenses.deleted(id(req), req.group.membership_id),
    }),
  );
  scoped.param("expenseId", (req, _res, next, expenseId) => {
    const expense = expenses.find(id(req), expenseId, true);
    if (expense.project_id) {
      const project = projects.requireProject(req.group, expense.project_id);
      req.expenseProject = project;
      if (
        project.closed_at &&
        (req.method !== "GET" || /\/(edit|delete)$/.test(req.path))
      )
        throw new InputError("projectClosedError", 409);
    }
    next();
  });
  const visibleExpenseHistory = (req, expenseId) => {
    const details = expenses.history(id(req), expenseId);
    const allowed = new Set(
      projects.list(req.group).map((project) => project.id),
    );
    const visible = (snapshot) =>
      snapshot?.projectId && !allowed.has(snapshot.projectId) ? null : snapshot;
    return {
      expense: details.expense,
      history: details.history
        .map(
          ({
            before_json: _beforeJson,
            after_json: _afterJson,
            before,
            after,
            ...entry
          }) => ({
            ...entry,
            before: visible(before),
            after: visible(after),
          }),
        )
        .filter(({ before, after }) => before || after),
    };
  };
  scoped.get("/expenses/:expenseId", (req, res) => {
    const expenseId = positiveId(req.params.expenseId);
    const details = visibleExpenseHistory(req, expenseId);
    if (details.expense.deleted_at) throw new InputError("notFound", 404);
    const saved = req.session.savedExpense;
    const confirmed =
      saved?.groupId === id(req) && saved.expenseId === expenseId;
    if (confirmed) delete req.session.savedExpense;
    render(res, "expenseDetail", "expenseDetail", {
      ...details,
      expenseClosed: Boolean(req.expenseProject?.closed_at),
      members: groups.allMembers(id(req)),
      notice: confirmed ? "saved" : null,
    });
  });
  scoped.get("/expenses/:expenseId/edit", (req, res) =>
    expenseView(req, res, expenses.find(id(req), req.params.expenseId)),
  );
  scoped.get("/expenses/:expenseId/history", (req, res) =>
    render(res, "expenseHistory", "expenseHistory", {
      ...visibleExpenseHistory(req, positiveId(req.params.expenseId)),
      members: groups.allMembers(id(req)),
    }),
  );
  scoped.get("/expenses/:expenseId/receipts/:key", (req, res) => {
    const file = expenses.receipt(
      id(req),
      positiveId(req.params.expenseId),
      req.params.key,
    );
    if (!file) throw new InputError("notFound", 404);
    const downloadName =
      file.mime === "image/webp"
        ? file.original_filename.replace(/\.[^.]+$/, ".webp")
        : file.original_filename;
    res
      .attachment(downloadName)
      .type(file.mime)
      .set("Content-Security-Policy", "sandbox")
      .send(Buffer.from(file.content));
  });
  scoped.get("/expenses/:expenseId/delete", (req, res) =>
    render(res, "expenseDelete", "deleteExpense", {
      expense: expenses.find(id(req), req.params.expenseId),
    }),
  );
  scoped.post("/expenses/:expenseId/delete", (req, res) => {
    if (req.body.confirm !== "yes") throw new InputError("confirmExpenseError");
    expenses.remove(
      ctx(req),
      id(req),
      positiveId(req.params.expenseId),
      req.body.version,
    );
    expenseBack(req, res);
  });

  function captureUpload(req, res, next) {
    if (!req.is("multipart/form-data")) return next();
    receiptUpload(req, res, (error) => {
      if (!error) return context.checkCsrf(req, res, next);
      const previous = req.params.expenseId
        ? expenses.find(id(req), req.params.expenseId)
        : null;
      return expenseView(req, res, previous, "receiptError", 422);
    });
  }
  async function saveExpense(req, res) {
    const previous = req.params.expenseId
      ? expenses.find(id(req), req.params.expenseId)
      : null;
    try {
      const files = await sanitizeReceipts(req.files || []);
      const expenseId = expenses.save(
        ctx(req),
        id(req),
        previous?.id ?? null,
        req.body,
        files,
      );
      req.session.savedExpense = { groupId: id(req), expenseId };
      res.redirect(303, base(req) + "/expenses/" + expenseId);
    } catch (error) {
      if (
        !(error instanceof InputError) ||
        ([404, 409].includes(error.status) && error.message !== "staleExpense")
      )
        throw error;
      const latest =
        error.status === 409 ? expenses.find(id(req), previous.id) : previous;
      expenseView(req, res, latest, error.message, error.status);
    }
  }
  scoped.post("/expenses", captureUpload, saveExpense);
  scoped.post("/expenses/:expenseId/edit", captureUpload, saveExpense);

  const projectBase = (req) => base(req) + "/projects/" + req.project.id;
  const projectProps = (req) => {
    const activeMembers = groups.allMembers(id(req));
    const selected = req.project
      ? projects.memberIds(id(req), req.project.id)
      : activeMembers.filter((m) => !m.left_at).map((m) => m.id);
    return {
      projectMembers: activeMembers.filter(
        (m) => !m.left_at || selected.includes(m.id),
      ),
      selected,
    };
  };
  const projectEdit = (req, res, error = null, status = 200) =>
    render(
      res.status(status),
      req.project ? "projectSettings" : "projectNew",
      req.project ? "settings" : "newProject",
      {
        ...projectProps(req),
        error,
        fields: req.method === "POST" ? req.body : null,
      },
    );
  const saveProject = (req, res) => {
    try {
      const saved = projects.save(
        ctx(req),
        id(req),
        req.project?.id ?? null,
        req.body,
      );
      req.session.notice = "saved";
      return res.redirect(
        303,
        base(req) + "/projects/" + saved + (req.project ? "/settings" : ""),
      );
    } catch (error) {
      if (!(error instanceof InputError) || error.status !== 422) throw error;
      return projectEdit(req, res, error.message, error.status);
    }
  };
  scoped.get("/projects", (req, res) => {
    const projectPeriod = expensePeriod(req.query);
    const status = ["archived", "closed"].includes(req.query.status)
      ? req.query.status
      : "active";
    render(res, "projects", "projects", {
      projectPeriod,
      projectStatus: status,
      projectList: projects
        .list(req.group, projectPeriod, true)
        .filter(
          (project) =>
            (project.closed_at
              ? "closed"
              : project.archived_at
                ? "archived"
                : "active") === status,
        ),
    });
  });
  scoped.get("/projects/new", (req, res) => {
    groups.requireGroup(req.user.id, id(req), true);
    projectEdit(req, res);
  });
  scoped.post("/projects", saveProject);
  const projectRouter = Router({
    mergeParams: true,
    caseSensitive: true,
    strict: true,
  });
  scoped.use(
    "/projects/:projectId",
    (req, res, next) => {
      const settings =
        req.path.endsWith("/settings") ||
        req.path.endsWith("/archive") ||
        req.path.endsWith("/restore");
      req.project = projects.requireProject(
        req.group,
        req.params.projectId,
        settings,
      );
      res.locals.currentProject = req.project;
      res.locals.projectRoot = projectBase(req);
      res.locals.projectAccess = projects
        .memberIds(id(req), req.project.id)
        .includes(req.group.membership_id);
      if (res.locals.projectAccess && req.project.close_mode === "transfer") {
        res.locals.closureTransfers = closure.details(id(req), req.project.id);
        res.locals.closureNames = new Map(
          groups.allMembers(id(req)).map(({ id, name }) => [id, name]),
        );
      }
      next();
    },
    projectRouter,
  );
  projectRouter.get("/", (req, res) => {
    const allTime =
      req.query.preset === "all" ||
      !["preset", "month", "period"].some(
        (key) => req.query[key] !== undefined,
      );
    const projectPeriod = allTime
      ? { preset: "all", from: "1000-01-01", to: "9999-12-31" }
      : expensePeriod(req.query);
    const project = projects
      .list(req.group, projectPeriod)
      .find((p) => p.id === req.project.id);
    const shared = Boolean(project.include_in_group_settlements);
    const contribution = ledger.periodBalances(
      id(req),
      projectPeriod,
      project.id,
    );
    render(res, "projectHome", "overview", {
      project,
      projectPeriod,
      contribution,
      outstanding: shared ? null : ledger.overview(id(req), project.id),
      recent: expenses
        .list(
          id(req),
          { ...projectPeriod, period: "custom", project: project.id },
          req.group.membership_id,
        )
        .items.slice(0, 5),
    });
  });
  projectRouter.get("/expenses", (req, res) =>
    render(res, "expenses", "expenses", {
      listing: expenses.list(
        id(req),
        { ...req.query, project: req.project.id },
        req.group.membership_id,
      ),
      categories: expenses.categories,
      members: groups.allMembers(id(req)),
      expenseProjects: [],
    }),
  );
  projectRouter.get("/expenses/deleted", (req, res) =>
    render(res, "deletedExpenses", "deletedExpenses", {
      items: expenses.deleted(id(req), req.group.membership_id, req.project.id),
    }),
  );
  function closePage(req, res, error = null) {
    groups.requireGroup(req.user.id, id(req), true);
    if (req.project.closed_at) return res.redirect(303, projectBase(req));
    return render(
      res.status(error?.status ?? 200),
      "projectClose",
      "closeProject",
      {
        preview: closure.preview(req.group, req.project),
        error: error?.message ?? null,
      },
    );
  }
  projectRouter.get("/close", (req, res) => closePage(req, res));
  projectRouter.post("/close", (req, res) => {
    try {
      closure.close(
        ctx(req),
        id(req),
        req.project.id,
        req.body.mode,
        req.body.preview,
      );
      return res.redirect(303, projectBase(req));
    } catch (error) {
      if (!(error instanceof InputError) || ![409, 422].includes(error.status))
        throw error;
      return closePage(req, res, error);
    }
  });
  projectRouter.get("/settings", (req, res) => projectEdit(req, res));
  projectRouter.post("/settings", saveProject);
  for (const action of ["archive", "restore"])
    projectRouter.post("/" + action, (req, res) => {
      if (req.body.confirm !== "yes") throw new InputError();
      projects.archive(ctx(req), id(req), req.project.id, action === "archive");
      res.redirect(303, projectBase(req) + "/settings");
    });
  mountSettlements(projectRouter, {
    ledger,
    settlements,
    projects,
    ctx,
    base: projectBase,
    render,
    projectOnly: true,
  });
  scoped.use((error, req, res, next) => {
    if (!(error instanceof InputError) || !req.group) return next(error);
    if (
      req.method === "POST" &&
      !req.path.startsWith("/expenses") &&
      !req.path.startsWith("/settlements") &&
      !req.path.startsWith("/projects") &&
      error.status === 422
    ) {
      return groupPage(req, res, error.message, error.status);
    }
    return next(error);
  });
  app.use("/app", router);

  return groups;
}
