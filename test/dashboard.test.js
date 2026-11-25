import assert from "node:assert/strict";
import { test } from "node:test";
import { dashboardSpendingChart } from "../src/report-periods.js";

const rows = [
  { date: "2025-12-29", amount: 12001n, count: 2 },
  { date: "2026-01-01", amount: 8000n, count: 1 },
  { date: "2026-01-05", amount: 3300n, count: 1 },
];

test("dashboard weekly buckets preserve exact amounts and counts across years", () => {
  const { type, points } = dashboardSpendingChart(rows, {
    from: "2025-12-29",
    to: "2026-01-15",
    preset: "custom",
  });
  assert.equal(type, "bar");
  assert.deepEqual(points, [
    { from: "2025-12-29", to: "2026-01-04", amount: 20001n, count: 3 },
    { from: "2026-01-05", to: "2026-01-11", amount: 3300n, count: 1 },
    { from: "2026-01-12", to: "2026-01-15", amount: 0n, count: 0 },
  ]);
});

test("short custom and twelve-month charts include empty days or months", () => {
  const daily = dashboardSpendingChart(rows, {
    from: "2025-12-30",
    to: "2026-01-02",
  });
  assert.equal(daily.type, "bar");
  assert.deepEqual(
    daily.points.map(({ amount }) => amount),
    [0n, 0n, 8000n, 0n],
  );
  const monthly = dashboardSpendingChart(rows, {
    from: "2025-02-01",
    to: "2026-01-31",
    preset: "last12Months",
  });
  assert.equal(monthly.type, "line");
  assert.equal(monthly.points.length, 12);
  assert.deepEqual(
    monthly.points
      .slice(-2)
      .map(({ label, amount, count }) => [label, amount, count]),
    [
      ["2025-12", 12001n, 2],
      ["2026-01", 11300n, 2],
    ],
  );
  assert.ok(
    monthly.points
      .slice(0, -2)
      .every(({ amount, count }) => amount === 0n && count === 0),
  );
});
