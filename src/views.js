import { requireVault } from "/js/settings.js";

const panels = {
  search: document.getElementById("view-search"),
  chat: document.getElementById("chat-workspace"),
};
const VIEW_KEY = "opensearchy.view";
let currentView = "search";

// Zuletzt gewählte Ansicht des Tabs; überlebt ein Neuladen.
export function savedView() {
  const saved = sessionStorage.getItem(VIEW_KEY);
  return saved === "chat" ? "chat" : "search";
}

export function activeView() {
  return currentView;
}

export async function showView(name) {
  if (name === "chat" && !(await requireVault())) return false;
  if (name === currentView) return true;
  const animate = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const source = document.getElementById(currentView === "chat" ? "chat-form" : "search-form");
  const from = animate ? source.getBoundingClientRect() : null;
  currentView = name;
  sessionStorage.setItem(VIEW_KEY, name);
  document.body.classList.toggle("chat-view", name === "chat");
  document.body.classList.toggle("search-home", name === "search");
  for (const [key, panel] of Object.entries(panels)) {
    panel.hidden = key !== name;
  }
  if (from && from.width && from.height) {
    const destination = document.getElementById(name === "chat" ? "chat-form" : "search-form");
    const to = destination.getBoundingClientRect();
    if (to.width && to.height) {
      const ghost = document.createElement("div");
      ghost.className = "view-transition-ghost";
      Object.assign(ghost.style, { left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px` });
      document.body.append(ghost);
      const animation = ghost.animate([
        { transform: "translate(0, 0) scale(1, 1)", opacity: 0.8 },
        { transform: `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${to.width / from.width}, ${to.height / from.height})`, opacity: 0 },
      ], { duration: 1000, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
      animation.onfinish = () => ghost.remove();
      animation.oncancel = () => ghost.remove();
    }
  }
  window.dispatchEvent(new CustomEvent("view-changed", { detail: name }));
  return true;
}
