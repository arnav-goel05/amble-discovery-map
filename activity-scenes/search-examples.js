// These are invitations to explore supported filters, not availability claims.
export const SEARCH_EXAMPLES = Object.freeze([
  "free exhibitions this weekend",
  "performances near me",
  "workshops under $25",
  "tours in the current map area",
  "exhibitions today",
  "performances in the next 7 days",
  "workshops from $25 to $50",
  "tours anywhere in Singapore",
  "events at a mystery location",
  "events in the next 30 days",
]);

export const SEARCH_EXAMPLE_TIMING = Object.freeze({
  start: 650,
  type: 65,
  hold: 1600,
  erase: 18,
  gap: 350,
});

export function createSearchExamples({ input, root, isIdle }) {
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let timer = null;
  let active = false;
  let destroyed = false;
  let index = 0;
  let length = 0;
  let erasing = false;
  let written = null;
  const write = (text) => {
    input.placeholder = text;
    written = text;
  };
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  const eligible = () =>
    !destroyed &&
    root.isConnected &&
    !document.hidden &&
    document.activeElement !== input &&
    !input.value &&
    !root.classList.contains("is-collapsed") &&
    isIdle();
  const schedule = (delay) => {
    timer = setTimeout(tick, delay);
  };
  function tick() {
    timer = null;
    if (!eligible()) return sync();
    const phrase = SEARCH_EXAMPLES[index];
    length += erasing ? -1 : 1;
    write(phrase.slice(0, length));
    if (length === phrase.length) {
      erasing = true;
      schedule(SEARCH_EXAMPLE_TIMING.hold);
    } else if (length === 0) {
      erasing = false;
      index = (index + 1) % SEARCH_EXAMPLES.length;
      schedule(SEARCH_EXAMPLE_TIMING.gap);
    } else {
      schedule(
        erasing ? SEARCH_EXAMPLE_TIMING.erase : SEARCH_EXAMPLE_TIMING.type,
      );
    }
  }
  function sync() {
    if (!eligible()) {
      active = false;
      cancel();
      // Contextual prompts such as "Search Where" belong to the filter UI.
      if (written !== null && input.placeholder === written)
        input.placeholder = "Add filter";
      written = null;
      return;
    }
    if (active) {
      // Catalogue refreshes can redraw the idle input's default prompt.
      // Preserve the current animation position (also for the static variant).
      if (input.placeholder === "Add filter" && written !== null)
        write(written);
      return;
    }
    active = true;
    length = 0;
    erasing = false;
    if (motion.matches) write(SEARCH_EXAMPLES[0]);
    else {
      write("");
      schedule(SEARCH_EXAMPLE_TIMING.start);
    }
  }
  const motionChanged = () => {
    active = false;
    cancel();
    sync();
  };
  input.addEventListener("focus", sync);
  input.addEventListener("blur", sync);
  input.addEventListener("input", sync);
  document.addEventListener("visibilitychange", sync);
  motion.addEventListener("change", motionChanged);
  const observer = new MutationObserver(sync);
  observer.observe(root, { attributes: true, attributeFilter: ["class"] });
  sync();
  return {
    sync,
    destroy() {
      destroyed = true;
      sync();
      observer.disconnect();
      input.removeEventListener("focus", sync);
      input.removeEventListener("blur", sync);
      input.removeEventListener("input", sync);
      document.removeEventListener("visibilitychange", sync);
      motion.removeEventListener("change", motionChanged);
    },
  };
}
