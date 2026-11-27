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

const datePickers = new WeakMap();
let openCalendar;
const calendarToday = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Ljubljana",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function dateControl(input) {
  return datePickers.get(input)?.manual || input;
}

function setDateMode(input, { enabled, required = false }) {
  input.disabled = !enabled;
  const control = dateControl(input);
  control.disabled = !enabled;
  control.required = enabled && required;
  const picker = datePickers.get(input);
  if (picker) picker.trigger.disabled = !enabled;
  refreshDateRange(input.form);
}

function refreshDateRange(form) {
  if (!form?.hasAttribute("data-date-range")) return;
  const { from, to } = form.elements;
  const start = datePickers.get(from);
  const end = datePickers.get(to);
  if (start && end)
    end.validate(
      !from.disabled &&
        !to.disabled &&
        from.value &&
        to.value &&
        from.value > to.value,
    );
}

function repositionCalendar() {
  if (!openCalendar?.element.matches(":popover-open")) {
    openCalendar = undefined;
    return;
  }
  openCalendar.position();
}

window.addEventListener("resize", repositionCalendar);
document.addEventListener("scroll", repositionCalendar, {
  capture: true,
  passive: true,
});
window.visualViewport?.addEventListener("resize", repositionCalendar);
window.visualViewport?.addEventListener("scroll", repositionCalendar);

function initializeDatePickers(root) {
  for (const picker of root.querySelectorAll("[data-date-picker]")) {
    const dialog = picker.querySelector("[popover]");
    if (!dialog.showPopover) continue;
    const label = picker.querySelector("label");
    const stored = picker.querySelector('input[type="date"]');
    const manual = picker.querySelector("input[aria-describedby]");
    const error = picker.querySelector(".splitly-date-error");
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
    const min = stored.min;
    const max = stored.max;
    const allowed = (value) => value >= min && value <= max;
    let today;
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

    function validate(reversed = false) {
      const message =
        !stored.value && (manual.required || manual.value.trim())
          ? picker.dataset.invalid
          : reversed
            ? picker.dataset.rangeError
            : "";
      manual.setCustomValidity(message);
      const invalid = Boolean(message && showError);
      manual.setAttribute("aria-invalid", String(invalid));
      error.hidden = !invalid;
      error.textContent = invalid ? message : "";
    }

    // The named field is the source of truth for the calendar and form submission.
    const initialValue = stored.value;
    let committed = initialValue;

    function updateValue(value, format = false) {
      const previous = stored.value;
      stored.value = allowed(value) ? value : "";
      if (format) manual.value = stored.value ? display(stored.value) : "";
      validate();
      refreshDateRange(stored.form);
      return previous !== stored.value;
    }

    function commit() {
      if (!stored.value && manual.value.trim()) return;
      if (stored.value === committed) return;
      committed = stored.value;
      stored.dispatchEvent(new Event("change", { bubbles: true }));
    }

    manual.required = stored.required;
    stored.type = "hidden";
    label.htmlFor = manual.id;
    manual.disabled = stored.disabled;
    manual.hidden = trigger.hidden = false;
    manual.placeholder = picker.dataset.placeholder;
    datePickers.set(stored, { manual, trigger, validate });
    updateValue(initialValue, true);

    manual.addEventListener("input", () =>
      updateValue(parseDate(manual.value, separator)),
    );
    manual.addEventListener("change", () => {
      const value = parseDate(manual.value, separator);
      showError = Boolean(manual.value.trim());
      updateValue(value, allowed(value) || !manual.value.trim());
      commit();
    });
    manual.addEventListener("invalid", () => {
      showError = true;
      updateValue(parseDate(manual.value, separator));
    });
    stored.form.addEventListener("reset", () =>
      queueMicrotask(() => {
        committed = initialValue;
        showError = false;
        updateValue(initialValue, true);
      }),
    );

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

    function focusDayButton(button) {
      button.focus({ preventScroll: true });
      const day = button.getBoundingClientRect();
      const view = dialog.getBoundingClientRect();
      if (day.bottom > view.bottom)
        dialog.scrollTop += day.bottom - view.bottom + 2;
      if (day.top < view.top) dialog.scrollTop -= view.top - day.top + 2;
    }

    function render(focusDay = false) {
      const retainDayFocus = focusDay || days.contains(document.activeElement);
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
        button.setAttribute("aria-disabled", String(!allowed(value)));
        button.setAttribute("aria-label", dateLabel.format(date));
        cell.setAttribute("aria-selected", String(value === stored.value));
        if (value === today) button.setAttribute("aria-current", "date");
        button.tabIndex = day === active.getUTCDate() ? 0 : -1;
        if (button.tabIndex === 0) focused = button;
        cell.append(button);
      }
      days.replaceChildren(...rows);
      if (retainDayFocus) focusDayButton(focused);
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
      const field = trigger.parentElement.getBoundingClientRect();
      const viewport = window.visualViewport;
      const x = viewport?.offsetLeft ?? 0;
      const y = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? document.documentElement.clientWidth;
      const height = viewport?.height ?? document.documentElement.clientHeight;
      const edge = 8;
      const gap = 6;
      const scrollArea = trigger
        .closest("[data-panel-body]")
        ?.getBoundingClientRect();
      if (
        !field.width ||
        field.bottom < Math.max(y, scrollArea?.top ?? y) ||
        field.top > Math.min(y + height, scrollArea?.bottom ?? y + height)
      ) {
        dialog.hidePopover();
        return;
      }

      dialog.style.maxWidth = Math.max(0, width - 2 * edge) + "px";
      const below = Math.max(0, y + height - edge - field.bottom - gap);
      const above = Math.max(0, field.top - gap - y - edge);
      const naturalHeight =
        dialog.scrollHeight + dialog.offsetHeight - dialog.clientHeight;
      const flip = naturalHeight > below && above > below;
      dialog.style.maxHeight = (flip ? above : below) + "px";
      const calendar = dialog.getBoundingClientRect();
      dialog.style.top =
        (flip ? field.top - gap - calendar.height : field.bottom + gap) + "px";
      dialog.style.left =
        Math.max(
          x + edge,
          Math.min(field.left, x + width - calendar.width - edge),
        ) + "px";
    }

    function close(restoreFocus = false) {
      dialog.hidePopover();
      if (restoreFocus) trigger.focus({ preventScroll: true });
    }

    function choose(value) {
      if (!allowed(value)) return;
      showError = false;
      const changed = updateValue(value, true);
      close(true);
      if (changed) stored.dispatchEvent(new Event("input", { bubbles: true }));
      commit();
    }

    trigger.addEventListener("click", () => {
      if (dialog.matches(":popover-open")) {
        close(true);
        return;
      }
      today = calendarToday.format(new Date());
      active = new Date(
        (stored.value || (allowed(today) ? today : max)) + "T00:00:00Z",
      );
      dialog.querySelector("[data-calendar-today]").disabled = !allowed(today);
      render();
      dialog.showPopover({ source: trigger });
      openCalendar = { element: dialog, position };
      trigger.setAttribute("aria-expanded", "true");
      position();
      if (dialog.matches(":popover-open"))
        focusDayButton(days.querySelector('[tabindex="0"]'));
    });
    dialog.addEventListener("beforetoggle", (event) => {
      if (event.newState !== "closed") return;
      trigger.setAttribute("aria-expanded", "false");
      if (openCalendar?.element === dialog) openCalendar = undefined;
    });
    dialog.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    });
    picker.addEventListener("focusout", ({ relatedTarget }) => {
      if (
        relatedTarget &&
        !picker.contains(relatedTarget) &&
        dialog.matches(":popover-open")
      )
        close();
    });
    dialog.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (button?.dataset.day) choose(button.dataset.day);
      if (button?.hasAttribute("data-calendar-today")) choose(today);
      if (button?.hasAttribute("data-close-calendar")) close(true);
      if (button?.dataset.calendarStep) {
        moveMonth(
          active.getUTCFullYear(),
          active.getUTCMonth() + Number(button.dataset.calendarStep),
        );
        if (button.disabled) month.focus();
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
      focusDayButton(days.querySelector('[tabindex="0"]'));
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

window.splitlyDatePicker = { control: dateControl, setMode: setDateMode };
initializeDatePickers(document);
document.addEventListener("splitly:panel", (event) =>
  initializeDatePickers(event.target),
);
