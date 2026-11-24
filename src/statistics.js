import { InputError, positiveId } from "./audit.js";
import {
  monthRange,
  monthlyAverage,
  reportPeriod,
  timeBuckets,
  yearRange,
} from "./report-periods.js";

const settlementPageSize = 20;

function increment(map, key, value) {
  map.set(key, (map.get(key) ?? 0n) + BigInt(value));
}

export function statisticsService(db, groups, ledger, categories) {
  const expenseFilter = `e.group_id = $groupId AND e.deleted_at IS NULL AND e.date BETWEEN $from AND $to
    AND ($category IS NULL OR e.category_code = $category)
    AND ($member IS NULL OR e.payer_membership_id = $member OR EXISTS (
      SELECT 1 FROM expense_allocations filtered WHERE filtered.group_id = e.group_id
        AND filtered.expense_id = e.id AND filtered.membership_id = $member))
    AND ($payer IS NULL OR e.payer_membership_id = $payer)
    AND ($participant IS NULL OR EXISTS (
      SELECT 1 FROM expense_allocations p WHERE p.group_id=e.group_id AND p.expense_id=e.id AND p.membership_id=$participant))`;
  const expenseRows =
    db.prepare(`SELECT e.id, e.title, e.date, e.amount_minor, e.category_code, e.payer_membership_id
    FROM expenses e WHERE ${expenseFilter} ORDER BY e.date, e.id`);
  const comparisonRows = db.prepare(
    `SELECT e.amount_minor FROM expenses e WHERE ${expenseFilter}`,
  );
  const allocationRows =
    db.prepare(`SELECT a.membership_id, a.amount_minor FROM expenses e
    JOIN expense_allocations a ON a.group_id = e.group_id AND a.expense_id = e.id WHERE ${expenseFilter}`);
  const recentSettlements =
    db.prepare(`SELECT id, date, amount_minor, sender_membership_id, recipient_membership_id, reversed_at
    FROM settlements WHERE group_id = $groupId AND date BETWEEN $from AND $to
    AND ($member IS NULL OR sender_membership_id = $member OR recipient_membership_id = $member)
    ORDER BY date DESC, id DESC LIMIT $limit OFFSET $offset`);

  function totalFor(criteria, range) {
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

  function comparePrevious(criteria, period, total) {
    const day = 86400000;
    const start = Date.parse(period.from + "T00:00:00Z");
    const end = Date.parse(period.to + "T00:00:00Z");
    const minimum = Date.parse("1000-01-01T00:00:00Z");
    const from = new Date(Math.max(minimum, start - (end - start + day)))
      .toISOString()
      .slice(0, 10);
    const to = new Date(start - day).toISOString().slice(0, 10);
    return [
      {
        label: "previousPeriod",
        current: { from: period.from, to: period.to, total },
        previous: totalFor(criteria, { from, to }),
      },
    ];
  }

  function report(groupId, query) {
    const period = reportPeriod(query);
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

    const criteria = { groupId, member, category, payer, participant };
    const params = { ...criteria, from: period.from, to: period.to };
    const monthly = new Map();
    const yearly = new Map();
    const byCategory = new Map();
    const paid = new Map();
    const shares = new Map();
    const largest = [];
    let total = 0n;
    let expenseCount = 0;
    const buckets = timeBuckets(period.from, period.to);
    let periodIndex = 0;
    const trend = buckets.map(({ label }) => ({ label, amount: 0n }));
    for (const row of expenseRows.iterate(params)) {
      const amount = BigInt(row.amount_minor);
      total += amount;
      expenseCount++;
      increment(monthly, row.date.slice(0, 7), amount);
      increment(yearly, row.date.slice(0, 4), amount);
      increment(byCategory, row.category_code, amount);
      increment(paid, row.payer_membership_id, amount);
      while (row.date > buckets[periodIndex].to) periodIndex++;
      trend[periodIndex].amount += amount;
      if (
        largest.length < 10 ||
        row.amount_minor >= largest.at(-1).amount_minor
      ) {
        largest.push(row);
        largest.sort(
          (a, b) =>
            b.amount_minor - a.amount_minor ||
            b.date.localeCompare(a.date) ||
            b.id - a.id,
        );
        if (largest.length > 10) largest.pop();
      }
    }
    for (const row of allocationRows.iterate(params))
      increment(shares, row.membership_id, row.amount_minor);
    const page = Math.min(positiveId(query.paymentPage) ?? 1, 1_000_000);
    const payments = recentSettlements.all({
      groupId,
      from: period.from,
      to: period.to,
      member,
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
    return {
      period,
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
      average: monthlyAverage(total, period),
      monthly,
      yearly,
      byCategory,
      largest,
      participantTotals,
      trend,
      names: new Map(people.map(({ id, name }) => [id, name])),
      comparisons:
        comparison === "previousPeriod"
          ? comparePrevious(criteria, period, total)
          : comparisons(criteria, period),
      evolution: ledger.balanceEvolution(groupId, buckets, member),
      payments: payments.slice(0, settlementPageSize),
      page,
      morePayments: payments.length > settlementPageSize,
    };
  }

  return { report };
}
