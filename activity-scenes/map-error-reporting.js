const reporters = new WeakMap();
const MAX_ERROR_COUNT = 999999;

// MapLibre's unhandled ErrorEvent fallback prints the raw Error, including AJAX
// URLs. Browser API keys can be present in those URLs, so never inspect/log it.
export function installMapErrorReporting(
  map,
  { body = document.body, warn = (message) => console.warn(message) } = {},
) {
  if (reporters.has(map)) return reporters.get(map);
  let warned = false;
  const onError = () => {
    const previous = Number(body.dataset.mapErrorCount);
    body.dataset.mapErrorCount = String(
      Math.min(
        MAX_ERROR_COUNT,
        (Number.isSafeInteger(previous) && previous >= 0 ? previous : 0) + 1,
      ),
    );
    if (!warned) {
      warned = true;
      warn("A map resource could not load. Reload to try again.");
    }
  };
  const dispose = () => {
    map.off("error", onError);
    map.off("remove", dispose);
    reporters.delete(map);
  };
  map.on("error", onError);
  map.once("remove", dispose);
  reporters.set(map, dispose);
  return dispose;
}
