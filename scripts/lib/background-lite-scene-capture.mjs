import fs from "node:fs";
import path from "node:path";

function resolveAsset(directory, relative) {
  let decoded;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return null;
  }
  const candidate = path.resolve(directory, decoded);
  return candidate === directory ||
    candidate.startsWith(`${directory}${path.sep}`)
    ? candidate
    : null;
}

export const DEFAULT_MIXED_SCENE_CAMERA = "#17.2/1.2902844/103.8515235/0/45";

export function validateMixedSceneCamera(camera, actual) {
  if (
    ![
      "longitude",
      "latitude",
      "zoom",
      "bearing",
      "pitch",
      "minPitch",
      "maxPitch",
    ]
      .map((field) => actual?.[field])
      .every(Number.isFinite)
  )
    throw new Error("Actual pilot camera must contain finite numeric fields");
  const parts = String(camera).replace(/^#/, "").split("/").map(Number);
  if (parts.length !== 5 || parts.some((value) => !Number.isFinite(value)))
    throw new Error(
      "Mixed-scene camera must specify zoom/latitude/longitude/bearing/pitch",
    );
  const [zoom, latitude, longitude, bearing, pitch] = parts;
  if (pitch < actual.minPitch || pitch > actual.maxPitch)
    throw new Error(
      `Requested pilot pitch ${pitch} is outside app range ${actual.minPitch}–${actual.maxPitch}`,
    );
  const angleDifference = ((actual.bearing - bearing + 540) % 360) - 180;
  if (
    Math.abs(actual.zoom - zoom) > 1e-4 ||
    Math.abs(actual.latitude - latitude) > 1e-6 ||
    Math.abs(actual.longitude - longitude) > 1e-6 ||
    Math.abs(angleDifference) > 1e-3 ||
    Math.abs(actual.pitch - pitch) > 1e-3
  )
    throw new Error(
      `Actual pilot camera differs from requested camera: ${JSON.stringify({ requested: { zoom, latitude, longitude, bearing, pitch }, actual })}`,
    );
  return actual;
}

export function relevantGeometryRequest(url, baseUrl, assetPrefix) {
  try {
    const request = new URL(url, baseUrl),
      base = new URL(baseUrl);
    return (
      request.origin === base.origin &&
      (request.pathname.startsWith(assetPrefix) ||
        /\.(?:b3dm|glb|wasm)$/i.test(request.pathname) ||
        /(?:^|\/)(?:draco|basis)(?:[-_/]|\.)/i.test(request.pathname) ||
        /(?:^|\/)(?:gltf|3d-tiles)[\w.-]*\.js$/i.test(request.pathname))
    );
  } catch {
    return false;
  }
}
export function relevantGeometryConsole(message) {
  return /3D\s*tile|Tile3DLayer|3DTileLoader|GLTFLoader|ScenegraphLayer|draco|basis|WebGL|GL_INVALID|Amble could not start/i.test(
    message,
  );
}

async function waitForScene(page, errors) {
  try {
    await page.waitForFunction(
      () =>
        document.body.dataset.backgroundViewLoaded === "true" &&
        Number(document.body.dataset.poiTileLoadCount ?? 0) > 0 &&
        typeof globalThis.__buildingLayerDiagnosticSnapshot === "function",
      null,
      { timeout: 90_000 },
    );
  } catch (error) {
    const state = await page.evaluate(() => ({ ...document.body.dataset }));
    throw new Error(
      `Scene readiness timed out: ${JSON.stringify({ state, errors })}`,
      { cause: error },
    );
  }
  await page.evaluate(async () => {
    const signature = () =>
      [
        document.body.dataset.tileRefinementState,
        document.body.dataset.backgroundViewSelectedTileCount,
        document.body.dataset.backgroundViewReadyTileCount,
        document.body.dataset.poiViewSelectedTileCount,
        document.body.dataset.poiViewReadyTileCount,
      ].join("|");
    let previous = signature();
    let stableSince = performance.now();
    const deadline = performance.now() + 60_000;
    while (performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const current = signature();
      const backgroundSelected = Number(
        document.body.dataset.backgroundViewSelectedTileCount ?? 0,
      );
      const backgroundReady = Number(
        document.body.dataset.backgroundViewReadyTileCount ?? -1,
      );
      const overlaySelected = Number(
        document.body.dataset.poiViewSelectedTileCount ?? 0,
      );
      const overlayReady = Number(
        document.body.dataset.poiViewReadyTileCount ?? -1,
      );
      if (current !== previous) {
        previous = current;
        stableSince = performance.now();
      } else if (
        backgroundSelected > 0 &&
        backgroundSelected === backgroundReady &&
        overlaySelected > 0 &&
        overlaySelected === overlayReady &&
        performance.now() - stableSince >= 5_000
      ) {
        return;
      }
    }
    throw new Error(`Scene counts did not stabilize: ${signature()}`);
  });
}

export function createMixedSceneRenderer({
  root,
  outputRoot,
  baseUrl,
  assetPrefix,
  overlayRoot,
  validationBackgroundTileset,
  validationOverlayTileset,
  snapshotId,
  selectedPois,
  selectedLandmarks,
  activities,
  backgroundScreenSpaceError,
  camera = DEFAULT_MIXED_SCENE_CAMERA,
}) {
  return async function render(browser, { variant, backgroundRoot, filename }) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      serviceWorkers: "block",
    });
    const errors = [];
    let capturing = true;
    try {
      const missingAssets = [];
      const requestedAssets = new Set();
      const roots = { background: backgroundRoot, overlays: overlayRoot };
      await context.route(`${baseUrl}${assetPrefix}**`, async (route) => {
        const pathname = decodeURIComponent(
          new URL(route.request().url()).pathname,
        );
        const match =
          /^\/__background-lite-validation__\/(background|overlays)\/(.+)$/u.exec(
            pathname,
          );
        if (!match) return route.abort("blockedbyclient");
        const assetFilename = resolveAsset(roots[match[1]], match[2]);
        requestedAssets.add(pathname);
        if (match[1] === "background" && match[2] === "tileset.json")
          return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify(validationBackgroundTileset),
          });
        if (match[1] === "overlays" && match[2] === "tileset.json")
          return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify(validationOverlayTileset),
          });
        if (
          !assetFilename ||
          !fs.existsSync(assetFilename) ||
          !fs.statSync(assetFilename).isFile()
        ) {
          missingAssets.push(pathname);
          return route.fulfill({
            status: 404,
            body: "missing validation asset",
          });
        }
        return route.fulfill({
          contentType: assetFilename.endsWith(".json")
            ? "application/json"
            : "application/octet-stream",
          body: fs.readFileSync(assetFilename),
        });
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => {
        if (capturing) errors.push(`page: ${error.message}`);
      });
      page.on("console", (message) => {
        if (
          capturing &&
          message.type() === "error" &&
          relevantGeometryConsole(message.text())
        )
          errors.push(`console: ${message.text()}`);
      });
      page.on("requestfailed", (request) => {
        if (
          capturing &&
          relevantGeometryRequest(request.url(), baseUrl, assetPrefix)
        )
          errors.push(
            `request: ${request.url()} ${request.failure()?.errorText ?? "failed"}`,
          );
      });
      page.on("response", (response) => {
        if (
          capturing &&
          relevantGeometryRequest(response.url(), baseUrl, assetPrefix) &&
          (response.status() >= 400 ||
            (response.headers()["content-type"] ?? "").includes("text/html"))
        )
          errors.push(`${response.status()}: ${response.url()}`);
      });
      await page.addInitScript(
        (input) => {
          globalThis.__EVENT_PIPELINE_SNAPSHOT__ = {
            snapshotId: input.snapshotId,
            pois: input.pois,
            landmarks: input.landmarks,
            activities: input.activities,
            backgroundScreenSpaceError: input.backgroundScreenSpaceError,
            buildingAssetManifest: {
              schemaVersion: "local-building-assets-v1",
              state: "ready",
              manifestId: `five-scene-${input.snapshotId}`,
              localOnly: true,
              background: {
                complete: true,
                opacity: 0.3,
                url: input.backgroundUrl,
              },
              overlays: {
                complete: true,
                empty: false,
                opacity: 1,
                url: input.overlayUrl,
              },
            },
          };
        },
        {
          snapshotId,
          pois: selectedPois,
          landmarks: selectedLandmarks,
          activities,
          backgroundScreenSpaceError,
          backgroundUrl: `${assetPrefix}background/tileset.json`,
          overlayUrl: `${assetPrefix}overlays/tileset.json`,
        },
      );
      await page.goto(
        `${baseUrl}/?performanceDiagnostics=1&performanceVariant=full${camera}`,
        { waitUntil: "domcontentloaded" },
      );
      await page.waitForFunction(
        () => globalThis._map && document.body.dataset.mapLoaded === "true",
        null,
        { timeout: 15000 },
      );
      const actualCamera = await page.evaluate(() => {
        const map = globalThis._map,
          center = map.getCenter();
        return {
          longitude: center.lng,
          latitude: center.lat,
          zoom: map.getZoom(),
          bearing: map.getBearing(),
          pitch: map.getPitch(),
          minPitch: map.getMinPitch(),
          maxPitch: map.getMaxPitch(),
        };
      });
      validateMixedSceneCamera(camera, actualCamera);
      await waitForScene(page, errors);
      if (errors.length || missingAssets.length)
        throw new Error(
          `Mixed-scene geometry failed: ${JSON.stringify({ errors, missingAssets })}`,
        );
      const diagnostic = await page.evaluate(() =>
        globalThis.__buildingLayerDiagnosticSnapshot(),
      );
      const observedCamera = await page.evaluate(() => location.hash);
      const renderState = await page.evaluate(() => ({
        backgroundOpacity: document.body.dataset.backgroundOpacity,
        overlayOpacity: document.body.dataset.poiOpacity,
        buildingAssetState: document.body.dataset.buildingAssetState,
        overlayDepthPreference: document.body.dataset.overlayDepthPreference,
      }));
      await page.addStyleTag({
        content: `
        body > *:not(#map),
        .performance-diagnostics,
        #map .maplibregl-control-container { display: none !important; }
      `,
      });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      const screenshotPath = path.join(outputRoot, filename);
      const mapBox = await page.locator("#map").boundingBox();
      if (!mapBox) throw new Error("Map has no screenshot bounds");
      await page.screenshot({
        path: screenshotPath,
        animations: "disabled",
        clip: mapBox,
      });
      return {
        actualCamera,
        variant,
        diagnostic,
        errors,
        missingAssets: [...new Set(missingAssets)].sort(),
        observedCamera,
        renderState,
        requestedAssetCount: requestedAssets.size,
        screenshot: path
          .relative(root, screenshotPath)
          .split(path.sep)
          .join("/"),
      };
    } finally {
      capturing = false;
      await context.close();
    }
  };
}
