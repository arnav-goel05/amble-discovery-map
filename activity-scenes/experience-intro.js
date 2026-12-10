const INTRO_ID = "experience-intro";
const DEFAULT_POLL_INTERVAL_MS = 120;
const DEFAULT_READY_SETTLE_MS = 0;
const DEFAULT_LOADING_TIMEOUT_MS = 15_000;

export function createForegroundClock() {
  let hiddenSince = document.hidden ? performance.now() : null;
  let hiddenDuration = 0;
  const updateVisibility = () => {
    if (document.hidden) hiddenSince ??= performance.now();
    else if (hiddenSince !== null) {
      hiddenDuration += performance.now() - hiddenSince;
      hiddenSince = null;
    }
  };
  document.addEventListener("visibilitychange", updateVisibility);
  return {
    now: () => (hiddenSince ?? performance.now()) - hiddenDuration,
    destroy: () =>
      document.removeEventListener("visibilitychange", updateVisibility),
  };
}

function createMarkup() {
  const root = document.createElement("div");
  root.id = INTRO_ID;
  root.className = "experience-intro";
  root.tabIndex = -1;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-labelledby", "experience-intro-title");
  root.innerHTML = `
    <div class="experience-intro__content">
      <div class="experience-intro__brand">
        <img class="experience-intro__wordmark" src="/brand/amble-wordmark.png" alt="Amble" width="300" height="95" decoding="async" fetchpriority="high" />
        <h1 id="experience-intro-title" class="experience-intro__title">There is too much happening in Singapore, you just didn't know it</h1>
      </div>
      <div class="experience-intro__loading" role="status" aria-live="polite">
        <span>Bringing Singapore into view</span>
        <span class="experience-intro__dots" aria-hidden="true"><i></i><i></i><i></i></span>
      </div>
      <div class="experience-intro__error" role="alert" hidden>
        <span>Singapore couldn't finish loading. Check your connection and try again.</span>
        <button class="experience-intro__retry" type="button">Try again</button>
      </div>
      <button class="experience-intro__enter" type="button" hidden disabled>Let's explore</button>
    </div>`;
  document.body.appendChild(root);
  return root;
}

export function isInitialSceneReady(dataset = document.body.dataset) {
  return (
    dataset.mapLoaded === "true" && dataset.landmarkEventPills === "mounted"
  );
}

export function getInitialSceneFailure(dataset = document.body.dataset) {
  if (dataset.applicationState !== "failed") return null;
  return dataset.applicationError || "application_failed";
}

export function createExperienceIntro({
  root = document.getElementById(INTRO_ID),
  skip = false,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  readySettleMs = DEFAULT_READY_SETTLE_MS,
  loadingTimeoutMs = DEFAULT_LOADING_TIMEOUT_MS,
  loadingNow = () => performance.now(),
  sceneReady = () => isInitialSceneReady(),
  sceneFailure = () => getInitialSceneFailure(),
  recheckWhileReady = false,
  onComplete = () =>
    document
      .querySelector(".maplibregl-canvas")
      ?.focus({ preventScroll: true }),
  onEnter = () => {},
  onRetry = () => globalThis.location?.reload(),
} = {}) {
  root ||= createMarkup();
  if (skip) {
    root.remove();
    document.body.dataset.experienceIntro = "skipped";
    return {
      destroy() {},
      reveal() {},
      showFailure() {},
      resumeAfterFailure() {},
      recheck() {},
      enter: () => false,
    };
  }

  const button = root.querySelector(".experience-intro__enter");
  const loading = root.querySelector(".experience-intro__loading");
  const errorMessage = root.querySelector(".experience-intro__error");
  const retryButton = root.querySelector(".experience-intro__retry");
  let pollTimer = null;
  let removalTimer = null;
  let ready = false;
  let failed = false;
  let leaving = false;
  let dismissed = false;
  let sceneReadySince = null;
  let waitingSince = loadingNow();

  document.body.dataset.experienceIntro = "loading";
  root.focus({ preventScroll: true });

  const stopWaiting = () => {
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
  };

  const reveal = (reason = "scene-ready") => {
    if (ready || failed || dismissed) return;
    ready = true;
    if (!recheckWhileReady) stopWaiting();
    document.body.dataset.experienceIntro = "ready";
    document.body.dataset.interfaceUsableAt = String(performance.now());
    document.body.dataset.interfaceUsable = "true";
    root.dataset.readyReason = reason;
    button.textContent = "Let's explore";
    loading.hidden = true;
    button.hidden = false;
    button.disabled = false;
    requestAnimationFrame(() => {
      if (ready && !failed) root.classList.add("is-ready");
    });
  };

  const cancelDismissal = () => {
    if (!leaving) return;
    leaving = false;
    clearTimeout(removalTimer);
    removalTimer = null;
    root.classList.remove("is-leaving");
  };

  const showFailure = (reason = "application_failed") => {
    if ((ready && !recheckWhileReady) || failed || dismissed) return false;
    failed = true;
    ready = false;
    cancelDismissal();
    root.classList.remove("is-ready");
    if (recheckWhileReady) {
      delete document.body.dataset.interfaceUsable;
      delete document.body.dataset.interfaceUsableAt;
      delete root.dataset.readyReason;
    }
    stopWaiting();
    sceneReadySince = null;
    document.body.dataset.experienceIntro = "error";
    root.dataset.failureReason = String(reason);
    loading.hidden = true;
    button.hidden = true;
    button.disabled = true;
    errorMessage.hidden = false;
    const message = {
      webgl2_unavailable:
        "The 3D map needs WebGL2 graphics. Use a modern browser with hardware acceleration enabled, then try again after changing your settings.",
      map_loading_timeout:
        "The 3D map is taking too long to prepare. Try again to restart it.",
      map_geometry_failed:
        "Some of the 3D buildings couldn't load. Try again to reload the map.",
    }[reason];
    errorMessage.querySelector("span").textContent =
      message ??
      "Singapore couldn't finish loading. Check your connection and try again.";
    root.classList.add("is-error");
    requestAnimationFrame(() => retryButton.focus({ preventScroll: true }));
    return true;
  };

  const checkScene = () => {
    const failure = sceneFailure();
    if (failure) {
      showFailure(failure);
      return;
    }
    if (sceneReady()) {
      sceneReadySince ??= performance.now();
      if (performance.now() - sceneReadySince >= readySettleMs)
        reveal("scene-ready");
    } else {
      if (ready) {
        cancelDismissal();
        ready = false;
        waitingSince = loadingNow();
        document.body.dataset.experienceIntro = "loading";
        delete document.body.dataset.interfaceUsable;
        delete document.body.dataset.interfaceUsableAt;
        delete root.dataset.readyReason;
        if (document.activeElement === button)
          root.focus({ preventScroll: true });
        root.classList.remove("is-ready");
        button.disabled = true;
        button.hidden = true;
        loading.hidden = false;
      }
      sceneReadySince = null;
      if (loadingNow() - waitingSince >= loadingTimeoutMs)
        showFailure("interface_loading_timeout");
    }
  };

  const recheck = () => {
    if (recheckWhileReady && !failed && !dismissed) checkScene();
  };

  const resumeAfterFailure = (reason) => {
    if (!failed || dismissed || root.dataset.failureReason !== reason) return;
    failed = false;
    waitingSince = loadingNow();
    delete root.dataset.failureReason;
    document.body.dataset.experienceIntro = "loading";
    root.classList.remove("is-error");
    root.focus({ preventScroll: true });
    errorMessage.hidden = true;
    loading.hidden = false;
    pollTimer = setInterval(checkScene, pollIntervalMs);
    checkScene();
  };

  const retry = () => {
    if (!failed || dismissed) return false;
    onRetry(root.dataset.failureReason);
    return true;
  };

  const keepFocusInIntro = (event) => {
    if (event.key !== "Tab" || !root.isConnected) return;
    event.preventDefault();
    const focusTarget = failed
      ? retryButton
      : ready && !leaving
        ? button
        : root;
    focusTarget.focus({ preventScroll: true });
  };

  const finishDismissal = () => {
    recheck();
    if (!leaving || dismissed) return;
    leaving = false;
    dismissed = true;
    stopWaiting();
    clearTimeout(removalTimer);
    removalTimer = null;
    document.removeEventListener("keydown", keepFocusInIntro);
    if (!root.isConnected) return;
    root.remove();
    document.body.dataset.experienceIntro = "complete";
    onComplete();
  };

  const dismiss = () => {
    recheck();
    if (!ready || leaving || dismissed) return false;
    leaving = true;
    if (!recheckWhileReady) stopWaiting();
    button.disabled = true;
    onEnter();
    root.classList.add("is-leaving");
    document.body.dataset.experienceIntro = "leaving";
    removalTimer = setTimeout(finishDismissal, 800);
    return true;
  };

  const handleTransitionEnd = (event) => {
    if (leaving && event.target === root && event.propertyName === "opacity")
      finishDismissal();
  };

  button.addEventListener("click", dismiss);
  retryButton.addEventListener("click", retry);
  root.addEventListener("transitionend", handleTransitionEnd);
  document.addEventListener("keydown", keepFocusInIntro);
  pollTimer = setInterval(checkScene, pollIntervalMs);
  checkScene();

  return {
    reveal,
    showFailure,
    resumeAfterFailure,
    recheck,
    enter: dismiss,
    destroy() {
      dismissed = true;
      stopWaiting();
      if (removalTimer !== null) clearTimeout(removalTimer);
      button.removeEventListener("click", dismiss);
      retryButton.removeEventListener("click", retry);
      root.removeEventListener("transitionend", handleTransitionEnd);
      document.removeEventListener("keydown", keepFocusInIntro);
      root.remove();
    },
  };
}
