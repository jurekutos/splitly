import { InputError } from "./audit.js";
import { today, validDate } from "./expenses.js";

const presets = [
  "thisMonth",
  "previousMonth",
  "last12Months",
  "year",
  "custom",
];

function calendarDate(year, month, day) {
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
}

export function monthRange(year, month) {
  return {
    from: calendarDate(year, month, 1),
    to: calendarDate(year, month + 1, 0),
  };
}

export function yearRange(year) {
  return { from: calendarDate(year, 0, 1), to: calendarDate(year, 11, 31) };
}

export function customRange({ from, to }) {
  if (!validDate(from) || !validDate(to) || from > to)
    throw new InputError("filterError");
  return { from, to };
}

export function reportPeriod(query) {
  const [year, month] = today().split("-").map(Number);
  const current = monthRange(year, month - 1);
  const preset = query.preset ?? "thisMonth";
  const selectedYear = query.year ?? String(year);
  if (
    !presets.includes(preset) ||
    typeof selectedYear !== "string" ||
    !/^[1-9]\d{3}$/.test(selectedYear)
  ) {
    throw new InputError("filterError");
  }
  let range = current;
  if (preset === "custom") range = customRange(query);
  if (preset === "previousMonth") range = monthRange(year, month - 2);
  if (preset === "last12Months")
    range = { from: monthRange(year, month - 12).from, to: current.to };
  if (preset === "year") range = yearRange(Number(selectedYear));
  return { ...range, preset, year: selectedYear };
}

export function precedingRange({ from, to, preset }) {
  const [year, month] = from.split("-").map(Number);
  let range;
  if (preset === "thisMonth" || preset === "previousMonth") {
    range = monthRange(year, month - 2);
  } else if (preset === "last12Months") {
    range = {
      from: monthRange(year, month - 13).from,
      to: monthRange(year, month - 2).to,
    };
  } else if (preset === "year") {
    range = yearRange(year - 1);
  } else {
    const day = 86_400_000;
    const start = Date.parse(from + "T00:00:00Z");
    const end = Date.parse(to + "T00:00:00Z");
    const iso = (time) => new Date(time).toISOString().slice(0, 10);
    range = { from: iso(start - (end - start + day)), to: iso(start - day) };
  }
  return validDate(range.from) && validDate(range.to) ? range : null;
}

export function monthlyAverage(total, monthsWithExpenses) {
  const months = BigInt(monthsWithExpenses);
  return { amount: months ? (total + months / 2n) / months : 0n };
}

export function timeBuckets(from, to, maximum = 24) {
  const [startYear, startMonth] = from.split("-").map(Number);
  const [endYear, endMonth] = to.split("-").map(Number);
  const months = (endYear - startYear) * 12 + endMonth - startMonth + 1;
  const result = [];
  if (months === 1) {
    const start = Number(from.slice(8));
    const end = Number(to.slice(8));
    for (let day = start; day <= end; day++) {
      const date = calendarDate(startYear, startMonth - 1, day);
      result.push({ label: date, from: date, to: date });
    }
    return result;
  }
  if (months <= maximum) {
    for (let i = 0; i < months; i++) {
      const month = monthRange(startYear, startMonth - 1 + i);
      result.push({
        label: month.from.slice(0, 7),
        from: month.from < from ? from : month.from,
        to: month.to > to ? to : month.to,
      });
    }
  } else {
    const width = Math.ceil((endYear - startYear + 1) / maximum);
    for (let year = startYear; year <= endYear; year += width) {
      const last = Math.min(year + width - 1, endYear);
      const start = yearRange(year).from;
      const end = yearRange(last).to;
      result.push({
        label: year === last ? String(year) : year + "–" + last,
        from: start < from ? from : start,
        to: end > to ? to : end,
      });
    }
  }
  return result;
}

export function dashboardSpendingChart(rows, { from, to, preset }) {
  const day = 86_400_000;
  const first = Date.parse(from + "T00:00:00Z");
  const last = Date.parse(to + "T00:00:00Z");
  const length = (last - first) / day + 1;
  const long = preset === "last12Months" || length > 62;
  const dateAt = (offset) =>
    new Date(first + offset * day).toISOString().slice(0, 10);
  const buckets = [];
  if (long) {
    buckets.push(...timeBuckets(from, to, 120));
  } else {
    const step = length > 14 ? 7 : 1;
    for (let start = 0; start < length; start += step) {
      buckets.push({
        from: dateAt(start),
        to: dateAt(Math.min(start + step, length) - 1),
      });
    }
  }
  const points = buckets.map((bucket) => ({ ...bucket, amount: 0n, count: 0 }));
  let index = 0;
  for (const { date, amount, count } of rows) {
    while (index < points.length && date > points[index].to) index++;
    if (index < points.length && date >= points[index].from) {
      points[index].amount += amount;
      points[index].count += count;
    }
  }
  return { type: long ? "line" : "bar", points };
}
