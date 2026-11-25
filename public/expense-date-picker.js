const isoDate = (date) => date.toISOString().slice(0, 10);
const utcDate = (year, month, day) => new Date(Date.UTC(year, month, day));
const pickable = (date) => {
  const year = date.getUTCFullYear();
  return year >= 1000 && year <= 9999;
};

function parseDate(text, separator) {
  const padded = (value) => value.padStart(2, "0");
  const raw = text.trim();
  const parts = raw.split(separator).map((part) => part.trim());
  const local =
    parts.length === 3 &&
    /^\d{1,2}$/.test(parts[0]) &&
    /^\d{1,2}$/.test(parts[1]) &&
    /^[1-9]\d{3}$/.test(parts[2]);
  const value = local
    ? [parts[2], padded(parts[1]), padded(parts[0])].join("-")
    : raw;
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return "";
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && isoDate(date) === value
    ? value
    : "";
}

function initializeDatePickers(root) {
  for (const picker of root.querySelectorAll("[data-expense-date-picker]")) {
    const dialog = picker.querySelector("dialog");
    if (!dialog.showModal) continue;
    const label = picker.querySelector("label");
    const stored = picker.querySelector("[name=date]");
    const manual = picker.querySelector("#expense-date-manual");
    const error = picker.querySelector("#expense-date-error");
    const trigger = picker.querySelector("[data-open-calendar]");
    const week = dialog.querySelector("[data-calendar-week]");
    const days = dialog.querySelector("[data-calendar-days]");
    const month = dialog.querySelector("[data-calendar-month]");
    const year = dialog.querySelector("[data-calendar-year]");
    const locale =
      document.documentElement.lang === "en"
        ? "en-GB"
        : document.documentElement.lang;
    const separator = locale === "en-GB" ? "/" : ".";
    const today = picker.dataset.today;
    const formatter = (options) =>
      new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
    const dateLabel = formatter({ dateStyle: "full" });
    const monthName = formatter({ month: "long" });
    const weekday = formatter({ weekday: "short" });
    const fullWeekday = formatter({ weekday: "long" });
    let active;
    let showError = false;

    function display(value) {
      const [y, m, d] = value.split("-");
      return [d, m, y].join(locale === "sl" ? ". " : separator);
    }

    function sync() {
      stored.value = parseDate(manual.value, separator);
      manual.setCustomValidity(stored.value ? "" : picker.dataset.invalid);
      const invalid = !stored.value && showError;
      manual.setAttribute("aria-invalid", String(invalid));
      error.hidden = !invalid;
      error.textContent = invalid ? picker.dataset.invalid : "";
    }

    manual.value = stored.value ? display(stored.value) : "";
    stored.type = "hidden";
    label.htmlFor = manual.id;
    manual.required = true;
    manual.disabled = false;
    manual.hidden =
      trigger.hidden =
      picker.querySelector("#expense-date-format").hidden =
        false;
    sync();

    manual.addEventListener("input", sync);
    manual.addEventListener("blur", () => {
      showError = Boolean(manual.value.trim());
      sync();
      if (stored.value) manual.value = display(stored.value);
    });
    manual.addEventListener("invalid", () => {
      showError = true;
      sync();
    });

    for (let index = 0; index < 12; index++) {
      month.add(new Option(monthName.format(utcDate(2024, index, 1)), index));
    }
    for (let index = 0; index < 7; index++) {
      const date = utcDate(2024, 0, 1 + index);
      const heading = document.createElement("th");
      heading.scope = "col";
      heading.setAttribute("aria-label", fullWeekday.format(date));
      heading.textContent = weekday.format(date);
      week.append(heading);
    }

    function render(focusDay = false) {
      const y = active.getUTCFullYear();
      const m = active.getUTCMonth();
      month.value = m;
      year.value = y;
      dialog.querySelector('[data-calendar-step="-1"]').disabled =
        y === 1000 && m === 0;
      dialog.querySelector('[data-calendar-step="1"]').disabled =
        y === 9999 && m === 11;
      const offset = (utcDate(y, m, 1).getUTCDay() + 6) % 7;
      const count = utcDate(y, m + 1, 0).getUTCDate();
      const rows = [];
      let focused;
      for (let index = 0; index < 42; index++) {
        if (index % 7 === 0) rows.push(document.createElement("tr"));
        const cell = rows.at(-1).insertCell();
        const day = index + 1 - offset;
        if (day < 1 || day > count) continue;
        const date = utcDate(y, m, day);
        const value = isoDate(date);
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = day;
        button.dataset.day = value;
        button.setAttribute("aria-label", dateLabel.format(date));
        cell.setAttribute("aria-selected", String(value === stored.value));
        if (value === today) button.setAttribute("aria-current", "date");
        button.tabIndex = day === active.getUTCDate() ? 0 : -1;
        if (button.tabIndex === 0) focused = button;
        cell.append(button);
      }
      days.replaceChildren(...rows);
      if (focusDay) focused?.focus({ preventScroll: true });
    }

    function moveMonth(targetYear, targetMonth, focusDay = false) {
      const first = utcDate(targetYear, targetMonth, 1);
      if (!pickable(first)) return;
      const last = utcDate(targetYear, targetMonth + 1, 0).getUTCDate();
      active = utcDate(
        targetYear,
        targetMonth,
        Math.min(active.getUTCDate(), last),
      );
      render(focusDay);
    }

    function position() {
      dialog.removeAttribute("data-anchored");
      dialog.style.removeProperty("top");
      dialog.style.removeProperty("left");
      const anchor = trigger.getBoundingClientRect();
      const calendar = dialog.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      if (width <= 600 || anchor.bottom < 0 || anchor.top > height) return;
      const below = anchor.bottom + 8;
      const above = anchor.top - calendar.height - 8;
      const top = below + calendar.height <= height - 8 ? below : above;
      if (top < 8) return;
      dialog.setAttribute("data-anchored", "");
      dialog.style.top = top + "px";
      dialog.style.left =
        Math.max(
          8,
          Math.min(anchor.right - calendar.width, width - calendar.width - 8),
        ) + "px";
    }

    function choose(value) {
      const changed = value !== stored.value;
      manual.value = display(value);
      showError = false;
      sync();
      if (changed) manual.dispatchEvent(new Event("input", { bubbles: true }));
      dialog.close();
    }

    trigger.addEventListener("click", () => {
      active = new Date((stored.value || today) + "T00:00:00Z");
      render();
      dialog.showModal();
      trigger.setAttribute("aria-expanded", "true");
      position();
      window.addEventListener("resize", position);
      days.querySelector('[tabindex="0"]').focus({ preventScroll: true });
    });
    dialog.addEventListener("close", () => {
      window.removeEventListener("resize", position);
      trigger.setAttribute("aria-expanded", "false");
      trigger.focus({ preventScroll: true });
    });
    function closeCalendar(event) {
      event.preventDefault();
      event.stopPropagation();
      dialog.close();
    }
    dialog.addEventListener("cancel", closeCalendar);
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeCalendar(event);
    });
    dialog.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (button?.dataset.day) choose(button.dataset.day);
      if (button?.hasAttribute("data-calendar-today")) choose(today);
      if (button?.hasAttribute("data-close-calendar")) dialog.close();
      if (button?.dataset.calendarStep) {
        moveMonth(
          active.getUTCFullYear(),
          active.getUTCMonth() + Number(button.dataset.calendarStep),
        );
        if (button.disabled) month.focus();
      }
      if (event.target === dialog) {
        const bounds = dialog.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          dialog.close();
      }
    });
    month.addEventListener("change", () =>
      moveMonth(active.getUTCFullYear(), Number(month.value)),
    );
    year.addEventListener("change", () => {
      if (/^[1-9]\d{3}$/.test(year.value))
        moveMonth(Number(year.value), active.getUTCMonth());
      else year.value = active.getUTCFullYear();
    });
    year.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      year.dispatchEvent(new Event("change"));
      days.querySelector('[tabindex="0"]').focus();
    });
    days.addEventListener("keydown", (event) => {
      const day = event.target.closest("[data-day]");
      if (!day) return;
      const date = new Date(day.dataset.day + "T00:00:00Z");
      const weekDay = (date.getUTCDay() + 6) % 7;
      const offsets = {
        ArrowLeft: -1,
        ArrowRight: 1,
        ArrowUp: -7,
        ArrowDown: 7,
        Home: -weekDay,
        End: 6 - weekDay,
      };
      if (Object.hasOwn(offsets, event.key)) {
        event.preventDefault();
        date.setUTCDate(date.getUTCDate() + offsets[event.key]);
        if (!pickable(date)) return;
        active = date;
        render(true);
      } else if (event.key === "PageUp" || event.key === "PageDown") {
        event.preventDefault();
        const offset = event.key === "PageUp" ? -1 : 1;
        moveMonth(
          date.getUTCFullYear(),
          date.getUTCMonth() + offset * (event.shiftKey ? 12 : 1),
          true,
        );
      }
    });
  }
}

initializeDatePickers(document);
document.addEventListener("splitly:panel", (event) =>
  initializeDatePickers(event.target),
);
