import { InputError, positiveId } from "./audit.js";
import { reportPeriod } from "./report-periods.js";

export function mountSettlements(
  scoped,
  { ledger, settlements, ctx, base, render, projectOnly = false, projects },
) {
  const pool = (req) => req.project?.id ?? null;
  if (projectOnly)
    scoped.use("/settlements", (req, res, next) => {
      res.locals.settlementRoot = base(req) + "/settlements";
      next();
    });
  function dashboard(req, query) {
    const view = ledger.dashboard(req.group.id, query, req.group.membership_id);
    view.projects = projects
      .list(req.group, view.period)
      .filter((p) => !p.archived_at && !p.closed_at)
      .slice(0, 4);
    return view;
  }
  if (!projectOnly)
    scoped.get("/", (req, res) => {
      try {
        return render(res, "groupHome", "dashboard", {
          ledgerView: dashboard(req, req.query),
        });
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        return render(res.status(error.status), "groupHome", "dashboard", {
          ledgerView: dashboard(req, {}),
          error: error.message,
        });
      }
    });

  scoped.get("/settlements", (req, res) => {
    if (req.project?.include_in_group_settlements)
      return render(res, "projectShared", "settlements");
    const outstanding = ledger.overview(req.group.id, pool(req));
    try {
      const { from, to } = req.query;
      const period = req.query.period ?? (from || to ? "custom" : "all");
      if (
        ![
          "all",
          "custom",
          "thisMonth",
          "previousMonth",
          "last12Months",
        ].includes(period)
      )
        throw new InputError("filterError");
      const limits =
        period === "all" || period === "custom"
          ? { from, to }
          : reportPeriod({ preset: period });
      const listing = settlements.list(
        req.group.id,
        {
          ...req.query,
          from: limits.from,
          to: limits.to,
        },
        pool(req),
      );
      return render(res, "settlementList", "settlements", {
        outstanding,
        listing,
        period,
      });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return render(res.status(error.status), "settlementList", "settlements", {
        outstanding,
        listing: settlements.list(req.group.id, {}, pool(req)),
        period: "all",
        error: error.message,
      });
    }
  });

  function viewForm(req, res, payment = null, validation = null) {
    if (req.project?.closed_at) throw new InputError("projectClosedError", 409);
    if (payment?.reversed_at) throw new InputError("settlementReversed", 409);
    const form = settlements.form(req.group, payment, req.query, pool(req));
    if (validation && validation.status !== 409) {
      const body = req.body;
      const text = (key, fallback = "") =>
        typeof body[key] === "string" ? body[key] : fallback;
      Object.assign(form, {
        from: positiveId(body.from),
        to: positiveId(body.to),
        amount: text("amount"),
        date: text("date"),
        note: text("note"),
        submissionKey: text("submissionKey", form.submissionKey),
      });
    }
    return render(
      res.status(validation?.status ?? 200),
      "settlementForm",
      payment ? "editSettlement" : "recordSettlement",
      {
        form,
        payment,
        error: validation?.message ?? null,
        maxAmount: validation?.maxAmount,
      },
    );
  }

  function save(req, res) {
    const group = req.group.id;
    const id = req.params.settlementId
      ? positiveId(req.params.settlementId)
      : null;
    if (req.params.settlementId && !id) throw new InputError("notFound", 404);
    try {
      const saved = settlements.save(ctx(req), group, id, req.body, pool(req));
      req.session.notice = id ? "saved" : "settlementRecorded";
      if (!id && req.get("X-Splitly-Panel") === "settlement-create") {
        return res.status(204).end();
      }
      return res.redirect(303, base(req) + "/settlements/" + saved);
    } catch (error) {
      if (
        !(error instanceof InputError) ||
        error.status === 404 ||
        ["settlementReversed", "projectClosedError"].includes(error.message)
      )
        throw error;
      return viewForm(
        req,
        res,
        id ? settlements.find(group, id, pool(req)) : null,
        error,
      );
    }
  }

  if (projectOnly)
    scoped.use("/settlements", (req, _res, next) => {
      if (req.project.include_in_group_settlements)
        throw new InputError("projectSharedPool", 404);
      next();
    });
  scoped.get("/settlements/new", (req, res) => viewForm(req, res));
  scoped.post("/settlements", save);
  scoped.get("/settlements/:settlementId", (req, res) =>
    render(res, "settlementDetail", "settlementDetail", {
      ...settlements.history(req.group.id, req.params.settlementId, pool(req)),
    }),
  );
  scoped.get("/settlements/:settlementId/edit", (req, res) =>
    viewForm(
      req,
      res,
      settlements.find(req.group.id, req.params.settlementId, pool(req)),
    ),
  );
  scoped.post("/settlements/:settlementId/edit", save);
  scoped.get("/settlements/:settlementId/history", (req, res) =>
    render(
      res,
      "settlementHistory",
      "settlementHistory",
      settlements.history(req.group.id, req.params.settlementId, pool(req)),
    ),
  );
  scoped.get("/settlements/:settlementId/reverse", (req, res) => {
    if (req.project?.closed_at) throw new InputError("projectClosedError", 409);
    const payment = settlements.find(
      req.group.id,
      req.params.settlementId,
      pool(req),
    );
    if (payment.reversed_at) throw new InputError("settlementReversed", 409);
    return render(res, "settlementReverse", "reverseSettlement", { payment });
  });
  scoped.post("/settlements/:settlementId/reverse", (req, res) => {
    if (req.body.confirm !== "yes") throw new InputError("confirmReversal");
    const id = positiveId(req.params.settlementId);
    settlements.reverse(
      ctx(req),
      req.group.id,
      id,
      req.body.version,
      pool(req),
    );
    res.redirect(303, base(req) + "/settlements/" + id);
  });
}
