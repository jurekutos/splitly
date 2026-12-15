import { InputError } from "./audit.js";
import { transaction } from "./db.js";
import { groupSpending, mainPool, projectVisible } from "./projects.js";
import { today, validDate } from "./expenses.js";
import {
  dashboardSpendingChart,
  monthRange,
  monthlyAverage,
  reportPeriod,
} from "./report-periods.js";

export function expensePeriod(query) {
  const currentMonth = today().slice(0, 7);
  if (query.preset !== undefined) {
    if (
      !["thisMonth", "previousMonth", "last12Months", "custom"].includes(
        query.preset,
      )
    )
      throw new InputError("filterError");
    const period = reportPeriod(query);
    const singleMonth = ["thisMonth", "previousMonth"].includes(period.preset);
    return {
      ...period,
      kind: singleMonth ? "month" : "custom",
      month: period.from.slice(0, 7),
    };
  }
  if (query.period === "custom") {
    if (
      !validDate(query.from) ||
      !validDate(query.to) ||
      query.from > query.to
    ) {
      throw new InputError("filterError");
    }
    return {
      kind: "custom",
      month: currentMonth,
      from: query.from,
      to: query.to,
    };
  }
  const month = query.month ?? currentMonth;
  if (typeof month !== "string" || !validDate(month + "-01"))
    throw new InputError("filterError");
  const [year, monthNumber] = month.split("-").map(Number);
  return {
    kind: "month",
    month,
    preset: query.month === undefined ? "thisMonth" : "custom",
    ...monthRange(year, monthNumber - 1),
  };
}

function add(map, id, amount) {
  map.set(id, (map.get(id) ?? 0n) + amount);
}

export function suggestedTransfers(balances) {
  const debtors = [];
  const creditors = [];
  for (const [id, net] of balances) {
    if (net < 0n) debtors.push({ id, amount: -net });
    if (net > 0n) creditors.push({ id, amount: net });
  }
  const largestFirst = (a, b) =>
    a.amount === b.amount ? a.id - b.id : a.amount > b.amount ? -1 : 1;
  debtors.sort(largestFirst);
  creditors.sort(largestFirst);
  const suggestions = [];
  let debtor = 0;
  let creditor = 0;
  while (debtor < debtors.length && creditor < creditors.length) {
    const sender = debtors[debtor];
    const recipient = creditors[creditor];
    const amount =
      sender.amount < recipient.amount ? sender.amount : recipient.amount;
    suggestions.push({ from: sender.id, to: recipient.id, amount });
    sender.amount -= amount;
    recipient.amount -= amount;
    if (sender.amount === 0n) debtor++;
    if (recipient.amount === 0n) creditor++;
  }
  if (debtor !== debtors.length || creditor !== creditors.length)
    throw new Error("Ledger is out of balance");
  return suggestions;
}

export function ledgerService(db, groups, expenses) {
  const expenseEntries = (
    scope,
  ) => `SELECT e.payer_membership_id AS member_id, e.amount_minor AS amount, e.category_code AS category, e.date
      FROM expenses e WHERE e.group_id = $groupId AND e.deleted_at IS NULL AND ${scope}
    UNION ALL
    SELECT a.membership_id, -a.amount_minor, NULL, e.date
      FROM expense_allocations a JOIN expenses e ON e.group_id = a.group_id AND e.id = a.expense_id
      WHERE e.group_id = $groupId AND e.deleted_at IS NULL AND ${scope}`;
  const allEntriesSql =
    expenseEntries(
      `(CASE WHEN $pool IS NULL THEN ${mainPool("e")} ELSE e.project_id=$pool END)`,
    ) +
    `
    UNION ALL
    SELECT sender_membership_id, amount_minor, NULL, date FROM settlements s
      WHERE group_id=$groupId AND (CASE WHEN $pool IS NULL THEN ${mainPool("s")} ELSE s.project_id=$pool END) AND reversed_at IS NULL AND id <> $excluded
    UNION ALL
    SELECT recipient_membership_id, -amount_minor, NULL, date FROM settlements s
      WHERE group_id=$groupId AND (CASE WHEN $pool IS NULL THEN ${mainPool("s")} ELSE s.project_id=$pool END) AND reversed_at IS NULL AND id <> $excluded
    UNION ALL
    SELECT e.membership_id, CAST(CASE WHEN $pool IS NULL THEN e.signed_amount_minor
      ELSE -e.signed_amount_minor END AS TEXT), NULL, t.date
    FROM subgroup_transfers t JOIN subgroup_transfer_entries e ON e.transfer_id=t.id
    WHERE t.group_id=$groupId AND ($pool IS NULL OR t.project_id=$pool)
    UNION ALL
    SELECT e.membership_id,e.signed_amount_minor,NULL,r.date
    FROM effective_csv_import_records r JOIN csv_import_entries e ON e.group_id=r.group_id AND e.record_id=r.id
    WHERE r.group_id=$groupId AND r.accounting_status='active'
      AND (CASE WHEN $pool IS NULL THEN ${mainPool("r")} ELSE r.project_id=$pool END)`;
  const allEntries = db.prepare(allEntriesSql);
  const orderedEntries = db.prepare(
    `SELECT member_id, amount, date FROM (${allEntriesSql}) WHERE date <= $end ORDER BY date`,
  );
  const selectedExpensePeriod = (
    alias,
  ) => `${alias}.date BETWEEN $from AND $to AND
    (CASE WHEN $project IS NOT NULL THEN ${alias}.project_id=$project
          WHEN $scope='regular' THEN ${alias}.project_id IS NULL
          WHEN $scope='default' THEN ${groupSpending(alias)} ELSE 1 END)`;
  const periodEntries = db.prepare(expenseEntries(selectedExpensePeriod("e")));
  const importedPeriodEntries = db.prepare(`
    SELECT e.membership_id,e.signed_amount_minor,e.share_minor
    FROM effective_csv_import_records r JOIN csv_import_entries e ON e.group_id=r.group_id AND e.record_id=r.id
    WHERE r.group_id=$groupId AND r.kind='expense' AND r.accounting_status='active'
      AND ${selectedExpensePeriod("r")}
  `);
  const poolMembers = db.prepare(
    "SELECT membership_id FROM project_members WHERE group_id=? AND project_id=?",
  );
  const periodExpenses = db.prepare(`
    SELECT e.date, e.category_code, e.amount_minor FROM spending_expenses e
    WHERE e.group_id=? AND e.deleted_at IS NULL AND e.date BETWEEN ? AND ? AND ${groupSpending("e")} ORDER BY e.date, e.id
  `);

  function allTime(groupId, excludedSettlement = 0, pool = null) {
    const balances = new Map();
    // A positive net is a receivable. A payment increases its sender's net and decreases its recipient's.
    for (const { member_id, amount } of allEntries.iterate({
      groupId,
      pool,
      excluded: excludedSettlement,
    })) {
      add(balances, member_id, BigInt(amount));
    }
    return balances;
  }

  function balanceEvolution(groupId, buckets, member) {
    const balances = new Map();
    let receivables = 0n;
    const entries = orderedEntries.iterate({
      groupId,
      pool: null,
      excluded: 0,
      end: buckets.at(-1).to,
    });
    try {
      let event = entries.next();
      return buckets.map(({ label, to }) => {
        while (!event.done && event.value.date <= to) {
          const { member_id, amount } = event.value;
          const before = balances.get(member_id) ?? 0n;
          const after = before + BigInt(amount);
          balances.set(member_id, after);
          receivables +=
            (after > 0n ? after : 0n) - (before > 0n ? before : 0n);
          event = entries.next();
        }
        return {
          label,
          amount: member ? (balances.get(member) ?? 0n) : receivables,
        };
      });
    } finally {
      entries.return?.();
    }
  }

  function overview(groupId, pool = null) {
    const balances = allTime(groupId, 0, pool);
    const visible = pool
      ? new Set(poolMembers.all(groupId, pool).map((m) => m.membership_id))
      : null;
    const members = groups.allMembers(groupId);
    return {
      rows: members
        .filter(
          (member) =>
            ((!visible || visible.has(member.id)) && !member.left_at) ||
            balances.get(member.id),
        )
        .map((member) => ({ ...member, net: balances.get(member.id) ?? 0n })),
      totalDebt: [...balances.values()].reduce(
        (total, net) => total + (net > 0n ? net : 0n),
        0n,
      ),
      suggestions: suggestedTransfers(balances),
      memberNames: new Map(members.map(({ id, name }) => [id, name])),
    };
  }

  const incomingTransfers = db.prepare(`
    SELECT t.project_id, t.date, p.name, ${projectVisible("t", "$viewer")} AS visible,
      e.membership_id, CAST(e.signed_amount_minor AS TEXT) AS amount
    FROM subgroup_transfers t
    JOIN projects p ON p.group_id=t.group_id AND p.id=t.project_id
    JOIN subgroup_transfer_entries e ON e.group_id=t.group_id AND e.transfer_id=t.id
    WHERE t.group_id=$groupId ORDER BY t.date DESC, t.id DESC, e.membership_id
  `);

  function groupSettlementOverview(groupId, viewer) {
    return transaction(
      db,
      () => {
        const outstanding = overview(groupId);
        const totals = new Map();
        const sources = new Map();
        for (const row of incomingTransfers.iterate({ groupId, viewer })) {
          const amount = BigInt(row.amount);
          add(totals, row.membership_id, amount);
          if (!row.visible) continue;
          if (!sources.has(row.project_id))
            sources.set(row.project_id, {
              id: row.project_id,
              name: row.name,
              date: row.date,
              balances: new Map(),
            });
          add(sources.get(row.project_id).balances, row.membership_id, amount);
        }
        if (!totals.size) return outstanding;
        const actual = new Map(
          outstanding.rows.map(({ id, net }) => [id, net]),
        );
        const rows = [...outstanding.memberNames]
          .filter(([id]) => actual.has(id) || totals.has(id))
          .map(([id, name]) => {
            const net = actual.get(id) ?? 0n;
            const transferred = totals.get(id) ?? 0n;
            return { name, net, transferred, groupNet: net - transferred };
          });
        return {
          ...outstanding,
          breakdown: {
            rows,
            sources: [...sources.values()].map(({ balances, ...source }) => ({
              ...source,
              entries: suggestedTransfers(balances),
            })),
          },
        };
      },
      { readOnly: true },
    );
  }

  function periodBalances(groupId, period, project = null, scope = "all") {
    const net = new Map();
    const shares = new Map();
    for (const { member_id, amount, category } of periodEntries.iterate({
      groupId,
      from: period.from,
      to: period.to,
      project,
      scope,
    })) {
      const minor = BigInt(amount);
      add(net, member_id, minor);
      if (!category) add(shares, member_id, -minor);
    }
    for (const {
      membership_id,
      signed_amount_minor,
      share_minor,
    } of importedPeriodEntries.iterate({
      groupId,
      from: period.from,
      to: period.to,
      project,
      scope,
    })) {
      add(net, membership_id, BigInt(signed_amount_minor));
      if (share_minor !== null) add(shares, membership_id, BigInt(share_minor));
    }
    return groups
      .allMembers(groupId)
      .filter((member) => !member.left_at || net.has(member.id))
      .map((member) => ({
        ...member,
        share: shares.get(member.id) ?? 0n,
        net: net.get(member.id) ?? 0n,
      }));
  }

  function dashboard(groupId, query, memberId = null) {
    const period = expensePeriod(query);
    const range = { from: period.from, to: period.to };
    const recent = expenses
      .list(groupId, { ...range, project: "default" }, memberId)
      .items.slice(0, 5);
    const categories = new Map();
    const daily = new Map();
    const monthsWithExpenses = new Set();
    let total = 0n;
    for (const { date, category_code, amount_minor } of periodExpenses.iterate(
      groupId,
      period.from,
      period.to,
    )) {
      const amount = BigInt(amount_minor);
      const point = daily.get(date) ?? { date, amount: 0n, count: 0 };
      point.amount += amount;
      point.count++;
      daily.set(date, point);
      monthsWithExpenses.add(date.slice(0, 7));
      add(categories, category_code, amount);
      total += amount;
    }
    const expenseLink = new URLSearchParams({
      ...range,
      project: "default",
    }).toString();
    return {
      ...overview(groupId),
      period,
      recent,
      total,
      average: monthlyAverage(total, monthsWithExpenses.size),
      categories,
      trend: dashboardSpendingChart(daily.values(), period),
      expenseLink,
    };
  }

  return {
    allTime,
    overview,
    dashboard,
    balanceEvolution,
    periodBalances,
    groupSettlementOverview,
  };
}
