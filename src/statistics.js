import { groupSpending, mainPool, projectVisible } from "./projects.js";
import { InputError, positiveId } from "./audit.js";
import {
  dashboardSpendingChart,
  monthRange,
  precedingRange,
  monthlyAverage,
  reportPeriod,
  timeBuckets,
  yearRange,
} from "./report-periods.js";

const settlementPageSize = 20;

function increment(map, key, value) {
  map.set(key, (map.get(key) ?? 0n) + BigInt(value));
}

export function statisticsService(db, groups, ledger, categories, projects) {
  const expenseFilter = `e.group_id = $groupId AND e.deleted_at IS NULL AND e.date BETWEEN $from AND $to
    AND (CASE WHEN $project IS NOT NULL THEN e.project_id=$project
      WHEN $scope='regular' THEN e.project_id IS NULL
      WHEN $scope='default' THEN ${groupSpending("e")} ELSE 1 END)
    AND ($category IS NULL OR e.category_code = $category)
    AND ($member IS NULL OR e.payer_membership_id = $member OR EXISTS (
      SELECT 1 FROM spending_allocations filtered WHERE filtered.group_id = e.group_id
        AND filtered.expense_id = e.id AND filtered.membership_id = $member))
    AND ($payer IS NULL OR e.payer_membership_id = $payer)
    AND ($participant IS NULL OR EXISTS (
      SELECT 1 FROM spending_allocations p WHERE p.group_id=e.group_id AND p.expense_id=e.id AND p.membership_id=$participant))`;
  const expenseRows =
    db.prepare(`SELECT e.id, e.title, e.date, e.amount_minor, e.category_code, e.payer_membership_id, e.payer_name,e.accounting_status, ${projectVisible("e", "$viewer")} AS visible
    FROM spending_expenses e WHERE ${expenseFilter} ORDER BY e.date, e.id`);
  const comparisonRows = db.prepare(
    `SELECT e.amount_minor, e.category_code FROM spending_expenses e WHERE ${expenseFilter}`,
  );
  const allocationRows =
    db.prepare(`SELECT a.membership_id, a.amount_minor FROM spending_expenses e
    JOIN spending_allocations a ON a.group_id = e.group_id AND a.expense_id = e.id WHERE ${expenseFilter}`);
  const recentSettlements =
    db.prepare(`SELECT id, project_id, date, amount_minor, sender_membership_id, recipient_membership_id, reversed_at, payer_name, recipient_name, accounting_status
    FROM reported_settlements s WHERE group_id = $groupId
    AND (CASE WHEN $scope='regular' THEN s.project_id IS NULL
      WHEN $paymentPool IS NULL THEN ${mainPool("s")} ELSE s.project_id=$paymentPool END)
    AND ${projectVisible("s", "$viewer")} AND date BETWEEN $from AND $to
    AND ($member IS NULL OR sender_membership_id = $member OR recipient_membership_id = $member)
    ORDER BY date DESC, id DESC LIMIT $limit OFFSET $offset`);

  const availableYears = db.prepare(`
    SELECT substr(e.date, 1, 4) AS year FROM spending_expenses e
      WHERE e.group_id=$group AND e.deleted_at IS NULL AND ${projectVisible("e", "$viewer")}
    UNION
    SELECT substr(s.date, 1, 4) FROM reported_settlements s
      WHERE s.group_id=$group AND ${projectVisible("s", "$viewer")}
  `);

  const historyBounds = db.prepare(`
    SELECT min(first) AS first, max(last) AS last FROM (
      SELECT min(date) AS first, max(date) AS last FROM spending_expenses
        WHERE group_id=$group AND deleted_at IS NULL
      UNION ALL
      SELECT min(date), max(date) FROM reported_settlements WHERE group_id=$group
    )
  `);

  function totalFor(criteria, range) {
    if (!range || range.from < "1000-01-01") return null;
    let total = 0n;
    for (const { amount_minor } of comparisonRows.iterate({
      ...criteria,
      ...range,
    }))
      total += BigInt(amount_minor);
    return { ...range, total };
  }

  function comparisons(criteria, period) {
    const [year, month] = period.to.split("-").map(Number);
    return [
      {
        label: "monthComparison",
        current: totalFor(criteria, monthRange(year, month - 1)),
        previous: totalFor(criteria, monthRange(year, month - 2)),
      },
      {
        label: "yearComparison",
        current: totalFor(criteria, yearRange(year)),
        previous: totalFor(criteria, yearRange(year - 1)),
      },
    ];
  }

  function report(group, query, tab) {
    const groupId = group.id;
    const allYears = query.preset === "year" && query.year === "all";
    const period = reportPeriod(
      query.year === "all" ? { ...query, year: undefined } : query,
    );
    if (allYears) {
      const { first, last } = historyBounds.get({ group: groupId });
      period.from = first ? first.slice(0, 4) + "-01-01" : period.from;
      period.to = last ? last.slice(0, 4) + "-12-31" : period.to;
      period.year = "all";
    }
    const scope = query.project || "default";
    const selectedProject = ["default", "regular", "all"].includes(scope)
      ? null
      : projects.requireProject(group, scope);
    const paymentPool = selectedProject?.id ?? null;
    const people = groups.allMembers(groupId);
    const member = query.member ? positiveId(query.member) : null;
    const category = query.category || null;
    const payer = query.payer ? positiveId(query.payer) : null;
    const participant = query.participant
      ? positiveId(query.participant)
      : null;
    const comparison = query.comparison || "calendarComparison";
    if (
      [
        [query.member, member],
        [query.payer, payer],
        [query.participant, participant],
      ].some(
        ([input, value]) => input && !people.some(({ id }) => id === value),
      ) ||
      !["calendarComparison", "previousPeriod"].includes(comparison) ||
      (category && !categories.includes(category))
    )
      throw new InputError("filterError");

    const criteria = {
      groupId,
      member,
      category,
      payer,
      participant,
      scope,
      project: selectedProject?.id ?? null,
    };
    const params = { ...criteria, from: period.from, to: period.to };
    const monthly = new Map();
    const yearly = new Map();
    const byCategory = new Map();
    const paid = new Map();
    const shares = new Map();
    const largest = [];
    let total = 0n;
    let expenseCount = 0;
    let hasRestricted = false;
    let hasImported = false;
    const buckets = timeBuckets(period.from, period.to);
    const spending = new Map();
    for (const row of expenseRows.iterate({
      ...params,
      viewer: group.membership_id,
    })) {
      const amount = BigInt(row.amount_minor);
      total += amount;
      expenseCount++;
      if (!row.visible) hasRestricted = true;
      if (row.id < 0) hasImported = true;
      increment(monthly, row.date.slice(0, 7), amount);
      increment(yearly, row.date.slice(0, 4), amount);
      increment(byCategory, row.category_code, amount);
      if (row.payer_membership_id)
        increment(paid, row.payer_membership_id, amount);
      const day = spending.get(row.date) ?? {
        date: row.date,
        amount: 0n,
        count: 0,
      };
      day.amount += amount;
      day.count++;
      spending.set(row.date, day);
      if (
        row.visible &&
        (largest.length < 5 || row.amount_minor >= largest.at(-1).amount_minor)
      ) {
        largest.push(row);
        largest.sort(
          (a, b) =>
            b.amount_minor - a.amount_minor ||
            b.date.localeCompare(a.date) ||
            b.id - a.id,
        );
        if (largest.length > 5) largest.pop();
      }
    }
    for (const row of allocationRows.iterate(params))
      if (row.amount_minor !== null)
        increment(shares, row.membership_id, row.amount_minor);
    const page = Math.min(positiveId(query.paymentPage) ?? 1, 1_000_000);
    const payments = recentSettlements.all({
      groupId,
      from: period.from,
      to: period.to,
      member,
      paymentPool,
      scope,
      viewer: group.membership_id,
      limit: settlementPageSize + 1,
      offset: (page - 1) * settlementPageSize,
    });
    const participantTotals = people
      .filter(({ id, left_at }) =>
        member ? id === member : !left_at || paid.has(id) || shares.has(id),
      )
      .map((person) => ({
        ...person,
        paid: paid.get(person.id) ?? 0n,
        share: shares.get(person.id) ?? 0n,
      }));
    const categoryPeriod = allYears ? null : precedingRange(period);
    const previousCategories = new Map();
    if (tab === "categories" && categoryPeriod) {
      for (const row of comparisonRows.iterate({
        ...criteria,
        ...categoryPeriod,
      })) {
        increment(previousCategories, row.category_code, row.amount_minor);
      }
    }
    const spendingComparisons =
      tab === "trends" ? comparisons(criteria, period) : [];
    if (!allYears && tab === "trends" && comparison === "previousPeriod") {
      spendingComparisons.push({
        label: "previousPeriod",
        current: { from: period.from, to: period.to, total },
        previous: totalFor(
          criteria,
          precedingRange({ from: period.from, to: period.to }),
        ),
      });
    }
    return {
      period,
      scope,
      selectedProject,
      paymentPool,
      hasRestricted,
      hasImported,
      projects: projects.list(group),
      years: [
        ...new Set([
          allYears ? reportPeriod({}).year : period.year,
          reportPeriod({}).year,
          ...availableYears
            .all({ group: groupId, viewer: group.membership_id })
            .map(({ year }) => year),
        ]),
      ].sort((a, b) => Number(b) - Number(a)),
      people,
      member,
      category,
      payer,
      participant,
      comparison,
      total,
      expenseCount,
      primaryCategory: [...byCategory].reduce(
        (best, item) => (!best || item[1] > best[1] ? item : best),
        null,
      )?.[0],
      average: monthlyAverage(total, monthly.size),
      monthly,
      yearly,
      byCategory,
      largest,
      participantTotals,
      trend: dashboardSpendingChart(spending.values(), period),
      categoryPeriod,
      previousCategories,
      names: new Map(people.map(({ id, name }) => [id, name])),
      comparisons: spendingComparisons,
      evolution:
        tab === "trends"
          ? ledger
              .balanceEvolution(groupId, buckets, member)
              .map((point, index) => ({ ...point, ...buckets[index] }))
          : [],
      payments: payments.slice(0, settlementPageSize),
      page,
      morePayments: payments.length > settlementPageSize,
    };
  }

  return { report };
}
