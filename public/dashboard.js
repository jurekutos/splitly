const periodForm = document.querySelector("[data-dashboard-period]");
if (periodForm) {
  const preset = periodForm.elements.preset;
  const from = periodForm.elements.from;
  const to = periodForm.elements.to;
  const dates = periodForm.querySelector("[data-dashboard-dates]");
  const error = document.getElementById("dashboard-date-error");

  function validRange() {
    const complete = Boolean(from.value && to.value);
    const valid =
      complete &&
      from.validity.valid &&
      to.validity.valid &&
      from.value <= to.value;
    error.textContent =
      complete && !valid ? periodForm.dataset.invalidRange : "";
    error.hidden = !error.textContent;
    return valid;
  }

  function setMode() {
    const custom = preset.value === "custom";
    dates.hidden = !custom;
    for (const input of [from, to]) {
      input.disabled = !custom;
      input.required = custom;
    }
    if (custom) validRange();
    else {
      error.hidden = true;
      error.textContent = "";
    }
  }
  setMode();
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      periodForm.reset();
      setMode();
    }
  });
  preset.addEventListener("change", () => {
    setMode();
    if (preset.value !== "custom") periodForm.requestSubmit();
    else from.focus();
  });
  for (const input of [from, to]) {
    input.addEventListener("change", () => {
      if (validRange()) periodForm.requestSubmit();
    });
  }
  periodForm.addEventListener("submit", (event) => {
    if (preset.value === "custom" && !validRange()) event.preventDefault();
  });
}
