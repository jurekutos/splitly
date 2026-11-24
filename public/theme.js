const root = document.documentElement;
const storedTheme = root.dataset.theme;
const system = window.matchMedia("(prefers-color-scheme: dark)");
let followsSystem = false;
try {
  followsSystem = localStorage.getItem("splitly-theme-mode") === "system";
} catch {}

function applyTheme() {
  root.dataset.theme = followsSystem
    ? system.matches
      ? "dark"
      : "light"
    : storedTheme;
  const quick = document.querySelector("[data-public-theme]");
  if (quick) {
    quick.value = root.dataset.theme === "dark" ? "light" : "dark";
    quick.querySelector("span").textContent =
      quick.value === "light"
        ? quick.dataset.lightLabel
        : quick.dataset.darkLabel;
  }
  document.dispatchEvent(new Event("splitly:theme"));
}
applyTheme();
system.addEventListener("change", () => {
  if (followsSystem) applyTheme();
});

document.addEventListener("DOMContentLoaded", () => {
  applyTheme();
  const systemButton = document.querySelector("[data-system-theme]");
  const choices = document.querySelectorAll("[data-theme-choice]");
  function markChoice() {
    systemButton?.setAttribute("aria-pressed", String(followsSystem));
    for (const choice of choices)
      choice.setAttribute(
        "aria-pressed",
        String(!followsSystem && choice.value === storedTheme),
      );
  }
  if (systemButton) {
    systemButton.hidden = false;
    systemButton.addEventListener("click", () => {
      try {
        localStorage.setItem("splitly-theme-mode", "system");
      } catch {}
      followsSystem = true;
      applyTheme();
      markChoice();
    });
  }
  markChoice();
});
document.addEventListener("submit", (event) => {
  const button = event.submitter;
  if (button?.name !== "theme") return;
  try {
    localStorage.removeItem("splitly-theme-mode");
  } catch {}
});
