for (const button of document.querySelectorAll("[data-filter-toggle]")) {
  const controls = document.getElementById(
    button.getAttribute("aria-controls"),
  );
  if (!controls) continue;
  const update = (open) => {
    controls.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  update(controls.dataset.openIfActive === "true");
  button.hidden = false;
  button.addEventListener("click", () => update(controls.hidden));
  controls.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    update(false);
    button.focus();
  });
}

const dialog = document.querySelector("[data-create-group-dialog]");
const form = document.querySelector("[data-create-group-form]");
const trigger = document.querySelector("[data-open-create-group]");
if (dialog?.showModal && form && trigger) {
  const fallback = form.closest("details");
  dialog.querySelector("[data-create-group-body]").append(form);
  fallback.hidden = true;
  trigger.setAttribute("aria-haspopup", "dialog");
  for (const cancel of dialog.querySelectorAll("[data-close-create-group]")) {
    cancel.hidden = false;
    cancel.addEventListener("click", () => dialog.close());
  }
  trigger.addEventListener("click", (event) => {
    event.preventDefault();
    dialog.showModal();
    form.elements.name.focus();
  });
  window.splitlyDismissOnBackdrop(dialog, () => dialog.close());
  dialog.addEventListener("close", () => trigger.focus());
}
