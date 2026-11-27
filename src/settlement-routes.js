import { InputError, positiveId } from "./audit.js";
import { reportPeriod } from "./report-periods.js";

export function mountSettlements(
  scoped,
  { ledger, settlements, ctx, base, render },
) {
  scoped.get("/", (req, res) => {
    try {
      return render(res, "groupHome", "dashboard", {
        ledgerView: ledger.dashboard(req.group.id, req.query),
      });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return render(res.status(error.status), "groupHome", "dashboard", {
        ledgerView: ledger.dashboard(req.group.id, {}),
        error: error.message,
      });
    }
  });

  scoped.get("/settlements", (req, res) => {
    const outstanding = ledger.overview(req.group.id);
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
      const listing = settlements.list(req.group.id, {
        ...req.query,
        from: limits.from,
        to: limits.to,
      });
      return render(res, "settlementList", "settlements", {
        outstanding,
        listing,
        period,
      });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return render(res.status(error.status), "settlementList", "settlements", {
        outstanding,
        listing: settlements.list(req.group.id),
        period: "all",
        error: error.message,
      });
    }
  });

  function viewForm(req, res, payment = null, validation = null) {
    if (payment?.reversed_at) throw new InputError("settlementReversed", 409);
    const form = settlements.form(req.group, payment, req.query);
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
      const saved = settlements.save(ctx(req), group, id, req.body);
      req.session.notice = id ? "saved" : "settlementRecorded";
      if (!id && req.get("X-Splitly-Panel") === "settlement-create") {
        return res.status(204).end();
      }
      return res.redirect(303, base(req) + "/settlements/" + saved);
    } catch (error) {
      if (
        !(error instanceof InputError) ||
        error.status === 404 ||
        error.message === "settlementReversed"
      )
        throw error;
      return viewForm(req, res, id ? settlements.find(group, id) : null, error);
    }
  }

  scoped.get("/settlements/new", (req, res) => viewForm(req, res));
  scoped.post("/settlements", save);
  scoped.get("/settlements/:settlementId", (req, res) =>
    render(res, "settlementDetail", "settlementDetail", {
      ...settlements.history(req.group.id, req.params.settlementId),
    }),
  );
  scoped.get("/settlements/:settlementId/edit", (req, res) =>
    viewForm(req, res, settlements.find(req.group.id, req.params.settlementId)),
  );
  scoped.post("/settlements/:settlementId/edit", save);
  scoped.get("/settlements/:settlementId/history", (req, res) =>
    render(
      res,
      "settlementHistory",
      "settlementHistory",
      settlements.history(req.group.id, req.params.settlementId),
    ),
  );
  scoped.get("/settlements/:settlementId/reverse", (req, res) => {
    const payment = settlements.find(req.group.id, req.params.settlementId);
    if (payment.reversed_at) throw new InputError("settlementReversed", 409);
    return render(res, "settlementReverse", "reverseSettlement", { payment });
  });
  scoped.post("/settlements/:settlementId/reverse", (req, res) => {
    if (req.body.confirm !== "yes") throw new InputError("confirmReversal");
    const id = positiveId(req.params.settlementId);
    settlements.reverse(ctx(req), req.group.id, id, req.body.version);
    res.redirect(303, base(req) + "/settlements/" + id);
  });
}
