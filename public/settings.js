const settings = document.querySelector("[data-settings-shell]");
if (settings) {
  for (const toggle of settings.querySelectorAll("[data-password-toggle]")) {
    const input = document.getElementById(toggle.getAttribute("aria-controls"));
    toggle.hidden = false;
    toggle.addEventListener("click", () => {
      const revealing = input.type === "password";
      input.type = revealing ? "text" : "password";
      toggle.textContent = revealing
        ? toggle.dataset.hide
        : toggle.dataset.show;
    });
  }

  const nav = settings.querySelector("[data-settings-nav]");
  if (nav.scrollWidth > nav.clientWidth)
    nav
      .querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  let dirty = false;
  const leave = settings.querySelector("[data-settings-leave]");
  const proceed = leave.querySelector("[data-settings-continue]");
  const stay = leave.querySelector("[data-settings-stay]");
  let requestedLink;
  settings.addEventListener("input", (event) => {
    const { target } = event;
    if (
      event.isTrusted &&
      target === document.activeElement &&
      !target.matches(":autofill, :-webkit-autofill") &&
      target.closest("[data-settings-post], [data-settings-language]")
    )
      dirty = true;
  });
  nav.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (
      !dirty ||
      !link ||
      link.hasAttribute("aria-current") ||
      event.button ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    requestedLink = link;
    proceed.href = link.href;
    leave.hidden = false;
    stay.focus();
  });
  stay.addEventListener("click", () => {
    leave.hidden = true;
    requestedLink?.focus();
  });

  for (const form of settings.querySelectorAll("[data-settings-post]")) {
    let submitting = false;
    let button;
    form.addEventListener("submit", (event) => {
      if (submitting) {
        event.preventDefault();
        return;
      }
      submitting = true;
      form.setAttribute("aria-busy", "true");
      button = event.submitter;
      if (button) button.disabled = true;
    });
    window.addEventListener("pageshow", () => {
      submitting = false;
      form.removeAttribute("aria-busy");
      if (button) button.disabled = false;
    });
  }

  const avatar = settings.querySelector("[data-avatar-form] input[type=file]");
  if (avatar) {
    const preview = settings.querySelector("[data-photo-preview]");
    const picker = avatar.closest(".settings-photo-picker");
    const filename = picker.querySelector("[data-photo-name]");
    picker.dataset.enhanced = "";
    const avatarInitials = preview.parentElement.querySelector(".avatar");
    const existing = preview.getAttribute("src");
    let reader;
    avatar.addEventListener("change", () => {
      reader?.abort();
      const file = avatar.files[0];
      filename.textContent = file?.name ?? "";
      if (
        !file ||
        !["image/jpeg", "image/png", "image/webp"].includes(file.type) ||
        file.size > 2 * 1024 * 1024
      ) {
        if (existing) preview.src = existing;
        else preview.removeAttribute("src");
        preview.hidden = !existing;
        if (avatarInitials) avatarInitials.hidden = Boolean(existing);
        return;
      }
      reader = new FileReader();
      reader.addEventListener("load", () => {
        preview.src = reader.result;
        preview.hidden = false;
        if (avatarInitials) avatarInitials.hidden = true;
      });
      reader.readAsDataURL(file);
    });
  }

  const exportForm = settings.querySelector("[data-settings-export]");
  if (exportForm) {
    const { period, format, from, to } = exportForm.elements;
    const dates = exportForm.querySelector("[data-export-dates]");
    const range = exportForm.querySelector("[data-export-range]");
    const formatHelp = exportForm.querySelector("[data-export-format]");
    const status = exportForm.querySelector("[data-export-status]");
    const locale = document.documentElement.lang;
    const date = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
      dateStyle: "medium",
      timeZone: "UTC",
    });
    function update() {
      const custom = period.value === "custom";
      dates.hidden = !custom;
      for (const input of [from, to])
        window.splitlyDatePicker.setMode(input, {
          enabled: custom,
          required: true,
        });
      range.textContent = custom
        ? from.value && to.value && from.value <= to.value
          ? date.formatRange(
              new Date(from.value + "T00:00:00Z"),
              new Date(to.value + "T00:00:00Z"),
            )
          : ""
        : period.selectedOptions[0].dataset.range;
      formatHelp.textContent = format.selectedOptions[0].dataset.info;
      status.textContent = "";
    }
    exportForm.addEventListener("change", ({ target }) => {
      if (
        [period, format, from, to, exportForm.elements.group].includes(target)
      )
        update();
    });
    exportForm.addEventListener("submit", () => {
      status.textContent = status.dataset.requested;
    });
    window.addEventListener("pageshow", update);
    update();
  }
}
