import { attachMapNotice } from "./shared/map-notice-stack.js";

export function createSnapshotStatus() {
  const existing = document.getElementById("snapshot-status");
  if (existing) return existing.__snapshotStatus;
  const root = document.createElement("div");
  root.id = "snapshot-status";
  root.className = "snapshot-freshness";
  root.hidden = true;
  root.setAttribute("role", "status");
  root.setAttribute("aria-live", "polite");
  const message = document.createElement("span");
  message.id = "snapshot-freshness";
  root.appendChild(message);
  const notice = attachMapNotice(root);
  const update = ({ state } = {}) => {
    root.dataset.state = state || "fresh";
    root.hidden = state !== "unavailable" && state !== "stale";
    if (state === "unavailable")
      message.textContent =
        "Event information unavailable. Please try again later.";
    else if (state === "stale")
      message.textContent =
        "Event information may be outdated. Please check with the organizer.";
    else message.textContent = "";
    notice.refresh();
  };
  const api = { root, update, destroy: () => notice.destroy() };
  root.__snapshotStatus = api;
  return api;
}
