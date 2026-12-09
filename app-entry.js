import { getDeviceSupport } from "./device-support.js";
import { showMapStartupFailure } from "./activity-scenes/map-startup-error.js";

const support = getDeviceSupport({
  navigator: globalThis.navigator,
});
const queryParams = new URLSearchParams(globalThis.location?.search ?? "");

async function startSupportedApplication() {
  document.body.dataset.deviceSupport =
    support.mode === "degraded" ? "degraded" : "supported";
  if (queryParams.get("performanceDiagnostics") === "1") {
    let diagnostics;
    try {
      const { createPerformanceDiagnostics } =
        await import("./activity-scenes/performance-diagnostics.js");
      diagnostics = createPerformanceDiagnostics();
      globalThis.__performanceDiagnostics = diagnostics;
      diagnostics.start();
    } catch (error) {
      diagnostics?.destroy?.();
      delete globalThis.__performanceDiagnostics;
      document.body.dataset.performanceDiagnostics = "failed";
      console.warn("Performance diagnostics could not start.", error);
    }
  }
  try {
    await import("./main.js");
  } catch (error) {
    showMapStartupFailure(error, { fallbackCode: "application_module_failed" });
    console.error("Amble could not load.", error);
  }
}

startSupportedApplication();
