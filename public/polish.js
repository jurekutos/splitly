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
  function openCreateGroup() {
    dialog.showModal();
    form.elements.name.focus();
  }
  trigger.addEventListener("click", (event) => {
    event.preventDefault();
    openCreateGroup();
  });
  if (form.hasAttribute("data-create-error")) openCreateGroup();
  window.splitlyDismissOnBackdrop(dialog, () => dialog.close());
  dialog.addEventListener("close", () => trigger.focus());
}

for (const form of document.querySelectorAll("[data-group-submit]")) {
  let submitting = false;
  const button = form.querySelector("button:not([type=button])");
  form.addEventListener("submit", (event) => {
    if (submitting) {
      event.preventDefault();
      return;
    }
    submitting = true;
    form.setAttribute("aria-busy", "true");
    button.disabled = true;
  });
  window.addEventListener("pageshow", () => {
    submitting = false;
    form.removeAttribute("aria-busy");
    button.disabled = false;
  });
}

for (const copy of document.querySelectorAll("[data-invite-copy]")) {
  const button = copy.querySelector("[data-copy-invite]");
  const field = copy.querySelector("input");
  const status = copy.querySelector("[role=status]");
  button.hidden = false;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      status.textContent = copy.dataset.copied;
    } catch {
      field.focus();
      field.select();
      status.textContent = copy.dataset.copyError;
    }
  });
}

const projectDialog = document.querySelector("[data-project-confirm-dialog]");
const projectTrigger = document.querySelector("[data-project-confirm-open]");
const projectForm = document.querySelector("[data-project-confirm-form]");
if (projectDialog?.showModal && projectTrigger && projectForm) {
  projectForm.closest("[data-project-confirm-fallback]").hidden = true;
  projectDialog.querySelector("[data-panel-body]").append(projectForm);
  const cancel = projectForm.querySelector("[data-project-confirm-cancel]");
  cancel.hidden = false;
  projectTrigger.hidden = false;
  projectTrigger.addEventListener("click", () => {
    projectDialog.showModal();
    cancel.focus();
  });
  cancel.addEventListener("click", () => projectDialog.close());
  window.splitlyDismissOnBackdrop(projectDialog, () => projectDialog.close());
  projectDialog.addEventListener("close", () => projectTrigger.focus());
}
