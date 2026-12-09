import { attachMapNotice } from "../activity-scenes/shared/map-notice-stack.js";

// Reporting a delayed view must not cancel traversal: late content can still
// reach full quality. The manager slows its readiness polling after the deadline.
export function createGeometryLoadStatus({
  document: documentRef = globalThis.document,
  now = Date.now,
  delayMs = 15_000,
} = {}) {
  const beganAt = now();
  let notice = null;
  let registration = null;
  let destroyed = false;
  return {
    update({ ready = false, failed = false, inView = true } = {}) {
      if (destroyed) return 1000;
      const delayed =
        inView && !ready && (failed || now() - beganAt >= delayMs);
      const body = documentRef?.body;
      if (body)
        body.dataset.geometryState = !inView
          ? "out-of-view"
          : ready
            ? "ready"
            : delayed
              ? "delayed"
              : "loading";
      if (delayed && !notice && body) {
        notice = documentRef.createElement("p");
        notice.className = "geometry-load-notice";
        notice.setAttribute("role", "status");
        notice.textContent =
          "3D buildings are taking longer to load. You can keep exploring, or reload to try again.";
        registration = attachMapNotice(notice, documentRef);
      }
      if (!delayed && notice) {
        registration?.destroy();
        registration = null;
        notice = null;
      }
      return delayed || !inView ? 1000 : 100;
    },
    destroy() {
      destroyed = true;
      registration?.destroy();
      registration = null;
      notice = null;
    },
  };
}
