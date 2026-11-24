import { InputError } from "./audit.js";

export const currencies = Intl.supportedValuesOf("currency");
const currencySet = new Set(currencies);
export const maxMinor = 999_999_999_999;

export function validCurrency(code) {
  return currencySet.has(code);
}

export function precision(code) {
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency: code,
  }).resolvedOptions().maximumFractionDigits;
}

export function parseDecimal(input, places, limit = maxMinor) {
  if (typeof input !== "string" || input.length > 20)
    throw new InputError("splitError");
  const parts = /^(\d+)(?:[.,](\d+))?$/.exec(input.trim());
  if (!parts || (parts[2]?.length ?? 0) > places)
    throw new InputError("splitError");
  const parsed = BigInt(parts[1] + (parts[2] || "").padEnd(places, "0"));
  if (parsed > BigInt(limit)) throw new InputError("splitError");
  return Number(parsed);
}

export function decimalString(minor, places) {
  if (!places) return String(minor);
  const sign = minor < 0 ? "-" : "";
  const digits = String(minor < 0 ? -minor : minor).padStart(places + 1, "0");
  return sign + digits.slice(0, -places) + "." + digits.slice(-places);
}

export function moneyLabel(minor, currency, locale) {
  const formatter = new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
  });
  return formatter.format(
    decimalString(minor, formatter.resolvedOptions().maximumFractionDigits),
  );
}

export function splitAmount(amount, inputs, method, currency) {
  const members = [...inputs].sort((a, b) => a.membershipId - b.membershipId);
  if (
    !Number.isSafeInteger(amount) ||
    amount < 1 ||
    amount > maxMinor ||
    !members.length ||
    members.some(
      ({ membershipId }, index) =>
        !Number.isSafeInteger(membershipId) ||
        membershipId < 1 ||
        membershipId === members[index - 1]?.membershipId,
    )
  )
    throw new InputError("splitError");

  if (method === "equal") {
    const share = Math.floor(amount / members.length);
    return members.map(({ membershipId }, index) => ({
      membershipId,
      amountMinor: share + Number(index < amount % members.length),
      percentBps: null,
    }));
  }
  if (method === "exact") {
    const shares = members.map(({ membershipId, value }) => ({
      membershipId,
      amountMinor: parseDecimal(value, precision(currency)),
      percentBps: null,
    }));
    if (
      shares.reduce((sum, share) => sum + BigInt(share.amountMinor), 0n) !==
      BigInt(amount)
    )
      throw new InputError("splitError");
    return shares;
  }
  if (method !== "percent") throw new InputError("splitError");
  const shares = members.map(({ membershipId, value }) => {
    const percentBps = parseDecimal(value, 2, 10_000);
    const product = BigInt(percentBps) * BigInt(amount);
    return {
      membershipId,
      percentBps,
      amountMinor: Number(product / 10_000n),
      remainder: Number(product % 10_000n),
    };
  });
  if (shares.reduce((sum, share) => sum + share.percentBps, 0) !== 10_000)
    throw new InputError("splitError");
  const remaining =
    amount - shares.reduce((sum, share) => sum + share.amountMinor, 0);
  const ranked = [...shares].sort(
    (a, b) => b.remainder - a.remainder || a.membershipId - b.membershipId,
  );
  for (const share of ranked.slice(0, remaining)) share.amountMinor++;
  return shares.map(({ membershipId, percentBps, amountMinor }) => ({
    membershipId,
    percentBps,
    amountMinor,
  }));
}
