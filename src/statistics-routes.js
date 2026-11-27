import { InputError } from "./audit.js";
import { transaction } from "./db.js";
import { asCsv, asWorkbook, workbookType } from "./exports.js";
import { customRange, reportPeriod } from "./report-periods.js";

export function mountStatistics(
  scoped,
  { db, groups, ledger, statistics, exportData, render, limit, categories },
) {
  function page(req, res, query, error = null, status = 200) {
    const tabs = ["overview", "categories", "people", "trends", "settlements"];
    const tab = tabs.includes(req.query.tab) ? req.query.tab : "overview";
    const { report, periodBalances, outstanding } = transaction(
      db,
      () => {
        groups.requireGroup(req.user.id, req.group.id);
        const report = statistics.report(req.group, query, tab);
        return {
          report,
          outstanding:
            tab === "settlements" ? ledger.overview(req.group.id) : null,
          periodBalances:
            tab === "settlements"
              ? ledger.periodBalances(
                  req.group.id,
                  report.period,
                  report.selectedProject?.id ?? null,
                  report.scope,
                )
              : null,
        };
      },
      { readOnly: true },
    );
    const filters = new URLSearchParams({
      tab,
      preset: report.period.preset,
      year: report.period.year,
      project: report.scope,
    });
    if (report.period.preset === "custom") {
      filters.set("from", report.period.from);
      filters.set("to", report.period.to);
    }
    for (const key of [
      "member",
      "category",
      "payer",
      "participant",
      "comparison",
    ]) {
      if (report[key]) filters.set(key, report[key]);
    }
    return render(res.status(status), "statistics", "statistics", {
      report,
      periodBalances,
      outstanding,
      categories,
      filters,
      tabs,
      tab,
      error,
    });
  }
  scoped.get("/statistics", (req, res) => {
    try {
      return page(req, res, req.query);
    } catch (error) {
      if (!(error instanceof InputError) || error.status === 404) throw error;
      return page(req, res, {}, error.message, error.status);
    }
  });

  function exportPage(res, range, error = null, status = 200) {
    return render(res.status(status), "export", "exportData", { range, error });
  }
  scoped.get("/statistics/export", limit(24), async (req, res) => {
    const { format } = req.query;
    const defaults = reportPeriod({});
    if (format === undefined) {
      try {
        const range =
          req.query.from === undefined && req.query.to === undefined
            ? defaults
            : customRange(req.query);
        return exportPage(res, range);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        return exportPage(res, defaults, error.message, error.status);
      }
    }
    try {
      if (!["csv", "csv-excel", "xlsx"].includes(format))
        throw new InputError();
      const all = req.query.period === "all";
      const range = all ? { from: null, to: null } : customRange(req.query);
      const records = exportData(req.user.id, req.group.id, range);
      const isWorkbook = format === "xlsx";
      const content = isWorkbook
        ? await asWorkbook(records)
        : asCsv(records, { excel: format === "csv-excel" });
      // Workbook compression awaits; ensure the requester still has group access before delivery.
      groups.requireGroup(req.user.id, req.group.id);
      const filename =
        "splitly-group-" +
        req.group.id +
        "-" +
        (all ? "all" : range.from + "_" + range.to) +
        "." +
        (isWorkbook ? "xlsx" : "csv");
      return res
        .attachment(filename)
        .type(isWorkbook ? workbookType : "text/csv; charset=utf-8")
        .send(content);
    } catch (error) {
      if (!(error instanceof InputError) || error.status === 404) throw error;
      const { from, to } = req.query;
      return exportPage(
        res,
        {
          from: typeof from === "string" ? from : defaults.from,
          to: typeof to === "string" ? to : defaults.to,
        },
        error.message,
        error.status,
      );
    }
  });
}
