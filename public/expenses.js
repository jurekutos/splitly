function toMinor(value, places) {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(value.trim());
  if (!match || (match[2]?.length ?? 0) > places) return null;
  return BigInt(match[1] + (match[2] || "").padEnd(places, "0"));
}

function initializeExpenseForms(root) {
  for (const form of root.querySelectorAll("[data-expense-form]")) {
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
        row,
        check: row.querySelector('[name="participants"]'),
        label: row.querySelector("[data-share-input]"),
        input: row.querySelector("[data-share-input] input"),
        output: row.querySelector("[data-preview]"),
      }))
      .sort((a, b) => Number(a.check.value) - Number(b.check.value));
    const locale = document.documentElement.lang;
    const format = new Intl.NumberFormat(locale, {
      style: "currency",
      currency: form.dataset.currency,
    });
    const factor = 10 ** places;
    const money = (value) => format.format(Number(value) / factor);
    const receipts = form.querySelector("[data-selected-receipts]");
    const max = 999999999999n;

    form.elements.receipts.addEventListener("change", ({ target }) => {
      receipts.replaceChildren(
        ...Array.from(target.files, ({ name }) => {
          const item = document.createElement("li");
          item.textContent = name;
          return item;
        }),
      );
      receipts.hidden = !target.files.length;
    });

    const tally = (allocated, total) =>
      summary.dataset.label + " " + allocated + " / " + total;
    // Allocation order and remainder handling mirror splitAmount in src/money.js.
    function refresh() {
      const method = selector.value;
      help.textContent = help.dataset[method];
      const checked = participants.filter(
        ({ check }) => check.checked && !check.disabled,
      );
      const amount = toMinor(form.elements.amount.value, places);
      for (const entry of participants) {
        entry.label.hidden =
          method === "equal" || !entry.check.checked || entry.check.disabled;
        entry.input.disabled = entry.label.hidden;
        entry.output.textContent = "";
      }
      summary.textContent = "";
      const warn = () => {
        summary.textContent +=
          (summary.textContent ? " \u00b7 " : "") + form.dataset.splitError;
      };
      if (!checked.length || amount === null || amount === 0n || amount > max) {
        if (!checked.length || form.elements.amount.value.trim()) warn();
        return;
      }
      if (method === "exact") {
        const values = checked.map(({ input }) => toMinor(input.value, places));
        if (values.some((value) => value === null || value > max)) {
          warn();
          return;
        }
        const entered = values.reduce((sum, value) => sum + value, 0n);
        checked.forEach(({ output }, index) => {
          output.textContent = money(values[index]);
        });
        summary.textContent = tally(money(entered), money(amount));
        if (entered < amount)
          summary.textContent +=
            " \u00b7 " +
            summary.dataset.remaining +
            " " +
            money(amount - entered);
        if (entered !== amount) warn();
      } else if (method === "equal") {
        const count = BigInt(checked.length);
        checked.forEach(({ output }, index) => {
          output.textContent = money(
            amount / count + BigInt(BigInt(index) < amount % count),
          );
        });
        summary.textContent = tally(money(amount), money(amount));
      } else if (method === "percent") {
        const shares = checked.map((entry) => ({
          entry,
          weight: toMinor(entry.input.value, 2),
        }));
        if (shares.some(({ weight }) => weight === null || weight > 10000n)) {
          warn();
          return;
        }
        const entered = shares.reduce((sum, share) => sum + share.weight, 0n);
        summary.textContent = tally(
          percentage.format(Number(entered) / 10000),
          percentage.format(1),
        );
        if (entered !== 10000n) {
          warn();
          return;
        }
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
          entry.output.textContent = money(
            minor + BigInt(BigInt(index) < remaining),
          );
        });
        summary.textContent += " \u00b7 " + tally(money(amount), money(amount));
      }
    }

    const project = form.elements.project;
    if (project) {
      const allowed = () =>
        project.selectedOptions[0]?.dataset.members?.split(",") ?? null;
      let modifiedSplit =
        form.dataset.editing === "true" ||
        form.querySelector("[role=alert]") !== null;
      for (const { check, input } of participants) {
        check.addEventListener("input", () => {
          modifiedSplit = true;
        });
        input.addEventListener("input", () => {
          modifiedSplit = true;
        });
      }
      function updateProject(event) {
        const members = allowed();
        const original =
          form.dataset.editing === "true" &&
          form.dataset.originalProject === project.value;
        for (const entry of participants) {
          const retained = original && entry.check.defaultChecked;
          const eligible =
            retained ||
            (entry.row.dataset.former !== "true" &&
              (!members || members.includes(entry.check.value)));
          if (event && !modifiedSplit) entry.check.checked = eligible;
          entry.check.disabled = !eligible;
          entry.row.hidden = !eligible;
        }
        const payer = form.elements.payer;
        for (const option of payer.options) {
          const retained = original && option.defaultSelected;
          option.disabled =
            !retained &&
            (option.dataset.former === "true" ||
              Boolean(members && !members.includes(option.value)));
          option.hidden = option.disabled;
        }
        if (payer.selectedOptions[0]?.disabled) payer.selectedIndex = -1;
        refresh();
      }
      project.addEventListener("change", updateProject);
      updateProject();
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
}
function initializePaymentForms(root) {
  for (const form of root.querySelectorAll("[data-settlement-form]")) {
    const { from, to, amount } = form.elements;
    const controls = form.querySelector("[data-suggestion-controls]");
    const preview = form.querySelector("[data-payment-preview]");
    const places = Number(form.dataset.places);
    const suggested = BigInt(form.dataset.suggestedMinor || 0);
    const currency = new Intl.NumberFormat(document.documentElement.lang, {
      style: "currency",
      currency: form.dataset.currency,
    });
    function refresh() {
      to.setCustomValidity(
        from.value && from.value === to.value ? form.dataset.peopleError : "",
      );
      if (!controls) return;
      controls.hidden =
        from.value !== form.dataset.suggestedFrom ||
        to.value !== form.dataset.suggestedTo;
      const paid = toMinor(amount.value, places);
      preview.hidden =
        controls.hidden || paid === null || paid < 1n || paid > suggested;
      if (!preview.hidden)
        preview.querySelector("output").value = currency.format(
          Number(suggested - paid) / 10 ** places,
        );
    }
    form.addEventListener("input", refresh);
    form.addEventListener("change", refresh);
    controls
      ?.querySelector("[data-full-payment]")
      .addEventListener("click", () => {
        amount.value = form.dataset.suggestedFull;
        refresh();
        amount.focus();
      });
    refresh();
  }
}

initializeExpenseForms(document);
initializePaymentForms(document);
document.addEventListener("splitly:panel", ({ target }) => {
  initializeExpenseForms(target);
  initializePaymentForms(target);
});

for (const filter of document.querySelectorAll(
  "[data-auto-date-filter], [data-expense-filter]",
)) {
  const { period, from, to, q } = filter.elements;
  const dates = filter.querySelector(
    "[data-expense-dates], [data-filter-dates]",
  );
  const legacy = filter.querySelector("[data-legacy-month]");
  let timer;
  let submitting = false;

  function updateDates() {
    dates.hidden = period.value !== "custom";
    for (const input of [from, to])
      window.splitlyDatePicker.setMode(input, { enabled: !dates.hidden });
  }
  function apply() {
    clearTimeout(timer);
    if (!submitting) filter.requestSubmit();
  }

  filter.addEventListener("input", (event) => {
    if (event.target !== q || event.isComposing) return;
    clearTimeout(timer);
    timer = setTimeout(apply, 300);
  });
  filter.addEventListener("compositionend", ({ target }) => {
    if (target !== q) return;
    clearTimeout(timer);
    timer = setTimeout(apply, 300);
  });
  filter.addEventListener("change", ({ target }) => {
    if (
      ![period, from, to].includes(target) &&
      !target.closest("[data-extra-filters], #expense-filters")
    )
      return;
    if (legacy && [period, from, to].includes(target)) legacy.value = "";
    updateDates();
    if (target === period && !dates.hidden && !from.value)
      window.splitlyDatePicker.control(from).focus();
    apply();
  });
  filter.addEventListener("submit", (event) => {
    clearTimeout(timer);
    if (submitting) event.preventDefault();
    else submitting = true;
  });
  filter.addEventListener("formdata", ({ formData }) => {
    for (const key of ["from", "to", "month"]) {
      if (!formData.get(key)) formData.delete(key);
    }
  });
  window.addEventListener("pageshow", () => {
    submitting = false;
    updateDates();
  });
  updateDates();
}

document.addEventListener("click", (event) => {
  const link = event.target.closest(
    "[data-expense-history], [data-settlement-history]",
  );
  if (
    !link ||
    event.button ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  const history = (link.closest("[data-panel-body]") || document).querySelector(
    "#expense-history, #settlement-history",
  );
  if (!history) return;
  event.preventDefault();
  link.closest("details").open = false;
  history.open = true;
  const summary = history.querySelector("summary");
  summary.focus({ preventScroll: true });
  summary.scrollIntoView({ block: "nearest" });
});
