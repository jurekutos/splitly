const shell = document.querySelector(".app-shell");
const toggle = document.querySelector("[data-sidebar-toggle]");
if (shell && toggle) {
  function collapse(value) {
    shell.classList.toggle("is-collapsed", value);
    toggle.setAttribute("aria-pressed", String(value));
  }
  try {
    collapse(localStorage.getItem("splitly-sidebar") === "collapsed");
  } catch {}
  toggle.addEventListener("click", () => {
    const collapsed = !shell.classList.contains("is-collapsed");
    collapse(collapsed);
    try {
      localStorage.setItem(
        "splitly-sidebar",
        collapsed ? "collapsed" : "expanded",
      );
    } catch {}
  });
}

const pickers =
  ".group-picker, .mobile-more, .language-picker, .expense-more, .group-removal, [data-kpi-help]";
document.addEventListener("click", ({ target }) => {
  for (const details of document.querySelectorAll(pickers)) {
    if (details.open && !details.contains(target)) details.open = false;
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const details = event.target.closest("details[open]");
  if (!details?.matches(pickers)) return;
  details.open = false;
  details.querySelector("summary").focus();
});

window.splitlyDismissOnBackdrop = function (dialog, close) {
  function isBackdropClick(event) {
    if (event.target !== dialog || event.button !== 0) return false;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    return (
      event.clientX < left ||
      event.clientX >= right ||
      event.clientY < top ||
      event.clientY >= bottom
    );
  }
  let pressedBackdrop = false;
  dialog.addEventListener("pointerdown", (event) => {
    pressedBackdrop = isBackdropClick(event);
  });
  dialog.addEventListener("click", (event) => {
    if (pressedBackdrop && isBackdropClick(event)) close();
    pressedBackdrop = false;
  });
};

if (document.querySelector("[data-settlement-recorded]")) {
  const action = document.querySelector(
    '.app-page-heading [data-panel="modal"][href$="/settlements/new"]',
  );
  (action || document.querySelector("#main"))?.focus({ preventScroll: true });
}

for (const help of document.querySelectorAll("[data-kpi-help]")) {
  help.addEventListener("toggle", () => {
    if (!help.open) return;
    const note = help.querySelector("p");
    const mobileNav = document.querySelector(".mobile-nav");
    const availableBottom = innerHeight - (mobileNav?.offsetHeight ?? 0);
    if (note.getBoundingClientRect().bottom > availableBottom) {
      note.scrollIntoView({ block: "center", inline: "nearest" });
    }
  });
}

const panel = document.querySelector("[data-remote-panel]");
if (panel?.showModal) {
  const body = panel.querySelector("[data-panel-body]");
  const heading = panel.querySelector("h2");
  const closeButton = panel.querySelector("[data-panel-close]");
  let opener;
  let request;
  let saving = false;
  let changed = false;
  const ownUrl = (url) => {
    const target = new URL(url, location.href);
    return (
      target.origin === location.origin &&
      /^\/app\/groups\/\d+\/(?:projects\/\d+\/)?(?:expenses|settlements)(?:\/|$)/.test(
        target.pathname,
      )
    );
  };
  function close() {
    if (!saving) panel.close();
  }
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !event.target.closest(".expense-more[open]"))
      return;
    event.preventDefault();
  });
  function render(html, response) {
    const page = new DOMParser().parseFromString(html, "text/html");
    const content = page.querySelector("[data-page-content]");
    if (!content) {
      location.assign(response.url);
      return;
    }
    heading.textContent = page.querySelector(
      ".app-page-heading h1",
    ).textContent;
    body.replaceChildren(...content.childNodes);
    body.removeAttribute("aria-busy");
    panel.scrollTop = 0;
    body.scrollTop = 0;
    body.dispatchEvent(new CustomEvent("splitly:panel", { bubbles: true }));
    const alert = body.querySelector("[role=alert]");
    if (alert) alert.tabIndex = -1;
    (
      alert ||
      body.querySelector("form input:not([type=hidden])") ||
      closeButton
    ).focus();
  }
  async function load(url) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    panel.toggleAttribute(
      "data-expense-panel",
      new URL(url, location.href).pathname.includes("/expenses"),
    );
    heading.textContent = panel.dataset.loadingLabel;
    body.textContent = "";
    body.setAttribute("aria-busy", "true");
    try {
      const response = await fetch(url, { signal: controller.signal });
      const html = await response.text();
      if (!controller.signal.aborted) render(html, response);
    } catch (error) {
      if (error.name !== "AbortError") location.assign(url);
    }
  }
  document.addEventListener("click", (event) => {
    if (event.target.closest("[data-panel-body] a[data-panel-cancel]")) {
      event.preventDefault();
      close();
      return;
    }
    const link =
      event.target.closest(
        "a[data-panel], [data-panel-body] a[data-panel-link]",
      ) ||
      (!event.target.closest("a,button,input,select,textarea,label") &&
        event.target
          .closest("[data-record-row]")
          ?.querySelector("a[data-panel]"));
    if (
      event.defaultPrevented ||
      event.button ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      !link ||
      !ownUrl(link.href)
    )
      return;
    event.preventDefault();
    if (saving) return;
    if (!panel.open) {
      opener = link;
      changed = false;
      panel.dataset.variant = link.dataset.panel;
      panel.showModal();
      closeButton.focus();
    }
    void load(link.href);
  });
  body.addEventListener("submit", async (event) => {
    const form = event.target;
    if (form.getAttribute("method") !== "post" || !ownUrl(form.action)) return;
    event.preventDefault();
    if (saving) return;
    saving = true;
    const values = event.submitter
      ? new FormData(form, event.submitter)
      : new FormData(form);
    const data =
      form.enctype === "multipart/form-data"
        ? values
        : new URLSearchParams(values);
    form.setAttribute("aria-busy", "true");
    const submitter = event.submitter;
    if (submitter) submitter.disabled = true;
    try {
      const settlementCreate =
        panel.dataset.variant === "modal" &&
        new URL(form.action).pathname.endsWith("/settlements");
      const response = await fetch(form.action, {
        method: "POST",
        body: data,
        headers: settlementCreate
          ? { "X-Splitly-Panel": "settlement-create" }
          : undefined,
      });
      if (settlementCreate && response.status === 204) {
        changed = true;
        panel.close();
        return;
      }
      if (response.redirected && response.ok) {
        changed = true;
        if (
          opener?.hasAttribute("data-panel-refresh") ||
          /\/(expenses|settlements)\/?$/.test(new URL(response.url).pathname)
        ) {
          panel.close();
          return;
        }
      }
      render(await response.text(), response);
    } catch {
      const error = document.createElement("p");
      error.className = "alert";
      error.setAttribute("role", "alert");
      error.tabIndex = -1;
      error.textContent = panel.dataset.errorLabel;
      form.prepend(error);
      error.focus();
    } finally {
      saving = false;
      if (submitter) submitter.disabled = false;
      form.removeAttribute("aria-busy");
    }
  });
  window.splitlyDismissOnBackdrop(panel, close);
  closeButton.addEventListener("click", close);
  panel.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  panel.addEventListener("close", () => {
    request?.abort();
    body.replaceChildren();
    opener?.focus({ preventScroll: true });
    if (changed) location.reload();
  });
}

const groups = document.querySelector("[data-group-view]");
if (groups) {
  const controls = document.querySelectorAll("[data-group-layout]");
  const preferenceKey = "splitly-groups-" + groups.dataset.groupViewUser;
  function view(layout) {
    groups.dataset.groupView = layout;
    for (const control of controls)
      control.setAttribute(
        "aria-pressed",
        String(control.dataset.groupLayout === layout),
      );
  }
  try {
    if (localStorage.getItem(preferenceKey) === "list") view("list");
  } catch {}
  for (const control of controls)
    control.addEventListener("click", () => {
      view(control.dataset.groupLayout);
      try {
        localStorage.setItem(preferenceKey, control.dataset.groupLayout);
      } catch {}
    });
}
