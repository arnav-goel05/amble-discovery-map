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
  const update = ({ state, fetchedAt } = {}) => {
    root.dataset.state = state || "fresh";
    root.hidden = !["stale", "unavailable"].includes(state);
    if (state === "unavailable")
      message.textContent =
        "Event information unavailable. Please try again later.";
    else if (state === "stale") {
      const updated = new Date(fetchedAt);
      const lastUpdated =
        fetchedAt && Number.isFinite(updated.getTime())
          ? ` Last updated ${new Intl.DateTimeFormat("en-SG", {
              timeZone: "Asia/Singapore",
              day: "numeric",
              month: "short",
              year: "numeric",
              hour: "numeric",
              minute: "2-digit",
            }).format(updated)} (Singapore time).`
          : "";
      message.textContent = `Event information may be outdated.${lastUpdated}`;
    } else message.textContent = "";
    notice.refresh();
  };
  const api = { root, update, destroy: () => notice.destroy() };
  root.__snapshotStatus = api;
  return api;
}
