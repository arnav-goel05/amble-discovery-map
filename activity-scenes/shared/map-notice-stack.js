const STACK_ID = "map-notice-stack";

export function attachMapNotice(node, documentRef = globalThis.document) {
  const previous = node.id && documentRef.getElementById?.(node.id);
  if (previous && previous !== node) previous.__mapNotice?.destroy();
  let root = documentRef.getElementById?.(STACK_ID);
  if (!root) {
    root = documentRef.createElement("div");
    root.id = STACK_ID;
    root.className = "map-notice-stack";
    root.tabIndex = 0;
    root.setAttribute("aria-label", "Map service updates");
    const notices = new Set();
    const measure = () => {
      const scale =
        Number(
          documentRef.defaultView?.getComputedStyle(documentRef.documentElement)
            .zoom,
        ) || 1;
      const height = root.hidden
        ? 0
        : (root.getBoundingClientRect?.().height || 0) / scale;
      const bottom =
        Number.parseFloat(
          documentRef.defaultView?.getComputedStyle(root).bottom,
        ) || 76;
      documentRef.documentElement?.style.setProperty(
        "--map-notice-inset",
        height ? `${Math.ceil(height + bottom + 8)}px` : "0px",
      );
    };
    const refresh = () => {
      root.hidden = ![...notices].some((notice) => !notice.hidden);
      documentRef.body.dataset.mapNotices = root.hidden ? "hidden" : "visible";
      measure();
    };
    const Observer = documentRef.defaultView?.ResizeObserver;
    const observer = Observer ? new Observer(measure) : null;
    root.__noticeStack = { notices, refresh, observer };
    documentRef.body.appendChild(root);
    observer?.observe(root);
  }
  const stack = root.__noticeStack;
  stack.notices.add(node);
  root.appendChild(node);
  stack.refresh();
  let removed = false;
  const registration = {
    refresh: () => {
      if (!removed) stack.refresh();
    },
    destroy() {
      if (removed) return;
      removed = true;
      node.remove();
      stack.notices.delete(node);
      stack.refresh();
      if (!stack.notices.size) {
        stack.observer?.disconnect();
        root.remove();
      }
    },
  };
  node.__mapNotice = registration;
  return registration;
}
