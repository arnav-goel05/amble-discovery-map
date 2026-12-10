import { createExperienceIntro } from "./experience-intro.js";

export function mapStartupFailureCode(error, GPUInitializationError) {
  return (typeof GPUInitializationError === "function" &&
    error instanceof GPUInitializationError) ||
    error?.name === "GPUInitializationError"
    ? "webgl2_unavailable"
    : "application_start_failed";
}

export function createMapWithStartupErrors(
  mapLibrary,
  options,
  { onContainerReplaced } = {},
) {
  let constructing = true;
  let initializationError = null;
  // MapLibre 6.4.1 emits its GPU initialization error before callers can attach
  // listeners and returns a partial Map. Retain that specific event so startup
  // cannot continue into unrelated TypeErrors on the incomplete instance.
  class StartupMap extends mapLibrary.Map {
    fire(...args) {
      const [event] = args;
      if (
        constructing &&
        mapStartupFailureCode(
          event?.error,
          mapLibrary.GPUInitializationError,
        ) === "webgl2_unavailable"
      ) {
        initializationError = event.error;
        return this;
      }
      return super.fire(...args);
    }
  }
  try {
    const map = new StartupMap(options);
    if (initializationError) {
      const container = map.getContainer();
      try {
        map.remove();
      } catch {
        // 6.4.1's partial instance has no painter/handlers; its public remove()
        // can stop before DOM cleanup. Replace the failed map-owned container
        // to detach its remaining canvas, controls and DOM event listeners.
      } finally {
        const cleanContainer = container.cloneNode(false);
        cleanContainer.classList.remove("maplibregl-map");
        container.replaceWith(cleanContainer);
        onContainerReplaced?.(cleanContainer);
      }
      throw initializationError;
    }
    return map;
  } finally {
    constructing = false;
  }
}

// Recreate a visible error surface even when the intro was skipped/removed.
// Only MapLibre's specific initialization error is classified as a GPU failure.
export function showMapStartupFailure(
  error,
  {
    GPUInitializationError,
    fallbackCode = "application_start_failed",
    onRetry,
  } = {},
) {
  const code = mapStartupFailureCode(error, GPUInitializationError);
  const reason = code === "webgl2_unavailable" ? code : fallbackCode;
  document.body.dataset.applicationState = "failed";
  document.body.dataset.applicationError = reason;
  document.getElementById("experience-intro")?.remove();
  return createExperienceIntro({
    sceneReady: () => false,
    sceneFailure: () => reason,
    ...(onRetry ? { onRetry } : {}),
  });
}
