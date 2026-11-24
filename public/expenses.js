const dialog = document.querySelector("#quick-expense");
const openLink = document.querySelector("[data-open-expense]");
if (dialog?.showModal && openLink) {
  openLink.addEventListener("click", (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    dialog.showModal();
    dialog.querySelector('[name="title"]').focus();
  });
  dialog
    .querySelector("[data-close-expense]")
    .addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => openLink.focus());
}

function toMinor(value, places) {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(value.trim());
  if (!match || (match[2]?.length ?? 0) > places) return null;
  return BigInt(match[1] + (match[2] || "").padEnd(places, "0"));
}

for (const form of document.querySelectorAll("[data-expense-form]")) {
  const places = Number(form.dataset.places);
  const selector = form.elements.method;
  const help = form.querySelector("[data-split-help]");
  const summary = form.querySelector("[data-share-total]");
  const percentage = new Intl.NumberFormat(document.documentElement.lang, {
    style: "percent",
    maximumFractionDigits: 2,
  });
  const participants = [...form.querySelectorAll("[data-participant]")]
    .map((row) => ({
      check: row.querySelector('[name="participants"]'),
      label: row.querySelector("[data-share-input]"),
      input: row.querySelector("[data-share-input] input"),
      output: row.querySelector("[data-preview]"),
    }))
    .sort((a, b) => Number(a.check.value) - Number(b.check.value));
  const format = new Intl.NumberFormat(document.documentElement.lang, {
    minimumFractionDigits: places,
    maximumFractionDigits: places,
    useGrouping: false,
  });

  function refresh() {
    const method = selector.value;
    help.textContent = help.dataset[method];
    const checked = participants.filter(({ check }) => check.checked);
    const amount = toMinor(form.elements.amount.value, places);
    for (const entry of participants) {
      entry.label.hidden = method === "equal" || !entry.check.checked;
      entry.input.disabled = entry.label.hidden;
      entry.output.textContent = "";
    }
    summary.textContent = "";
    if (!checked.length || amount === null || amount > 999999999999n) return;
    const factor = 10 ** places;
    if (method === "exact") {
      const values = checked.map(({ input }) => toMinor(input.value, places));
      if (values.every((value) => value !== null && value <= 999999999999n)) {
        const entered = values.reduce((sum, value) => sum + value, 0n);
        summary.textContent =
          summary.dataset.label +
          " " +
          format.format(Number(entered) / factor) +
          " / " +
          format.format(Number(amount) / factor);
      }
    } else if (method === "equal") {
      const count = BigInt(checked.length);
      checked.forEach(({ output }, index) => {
        output.textContent = format.format(
          Number(amount / count + BigInt(BigInt(index) < amount % count)) /
            factor,
        );
      });
    } else if (method === "percent") {
      const shares = checked.map((entry) => ({
        entry,
        weight: toMinor(entry.input.value, 2),
      }));
      if (shares.some(({ weight }) => weight === null || weight > 10000n))
        return;
      const entered = shares.reduce((sum, share) => sum + share.weight, 0n);
      summary.textContent =
        summary.dataset.label +
        " " +
        percentage.format(Number(entered) / 10000) +
        " / " +
        percentage.format(1);
      if (entered !== 10000n) return;
      for (const share of shares) {
        const weighted = share.weight * amount;
        share.minor = weighted / 10000n;
        share.remainder = Number(weighted % 10000n);
      }
      shares.sort(
        (a, b) =>
          b.remainder - a.remainder ||
          Number(a.entry.check.value) - Number(b.entry.check.value),
      );
      const remaining =
        amount - shares.reduce((sum, share) => sum + share.minor, 0n);
      shares.forEach(({ entry, minor }, index) => {
        entry.output.textContent = format.format(
          Number(minor + BigInt(BigInt(index) < remaining)) / factor,
        );
      });
    }
  }

  form.addEventListener("input", refresh);
  form.addEventListener(
    "invalid",
    (event) => {
      const details = event.target.closest("details");
      if (details) details.open = true;
    },
    true,
  );
  selector.addEventListener("change", () => {
    for (const participant of participants) participant.input.value = "";
    refresh();
  });
  for (const participant of participants) {
    participant.check.addEventListener("change", () => {
      if (!participant.check.checked) participant.input.value = "";
      refresh();
    });
  }
  refresh();
}
