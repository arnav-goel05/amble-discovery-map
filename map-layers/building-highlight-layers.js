import { CompatibleTile3DLayer } from "./compatible-tile3d-layer.js";
import { MapboxLayer } from "@deck.gl/mapbox";
import { TILE_REFINEMENT } from "@loaders.gl/tiles";
import { CompatibleTiles3DLoader } from "./compatible-tiles3d-loader.js";
import { createGeometryLoadStatus } from "./geometry-load-status.js";

const BACKGROUND_LAYER_ID = "buildings-3d";
const POI_LAYER_ID = "event-venues-3d";
// Preserve the source/material colour. Background prominence is controlled by
// layer opacity instead of multiplying a second grey tint into every surface.
const BACKGROUND_COLOR = [255, 255, 255, 255];
const BACKGROUND_OPACITY = 0.3;
const BACKGROUND_ZOOM_RANGE = [13, 22.1];
const POI_ZOOM_RANGE = [13, 22.1];
const BACKGROUND_SCREEN_SPACE_ERROR = 8;
const POI_SCREEN_SPACE_ERROR = 4;
const MAX_TILE_REQUESTS = 12;
const POI_MEMORY_USAGE_MB = 256;
const INITIAL_VIEW_SETTLE_MS = 600;
const MOVEMENT_REVEAL_STABLE_MS = 300;
const MOVEMENT_REVEAL_POLL_MS = 50;
const MAX_REFINEMENT_WAIT_MS = 8_000;
const BACKGROUND_FADE_MS = 400;
const PRELOAD_OPACITY = 0.001;
export const LOCAL_BUILDING_ASSET_SCHEMA = "local-building-assets-v1";
export function buildingFadeProgress(now, startedAt, duration) {
  return duration > 0
    ? Math.min(1, Math.max(0, (now - startedAt) / duration))
    : 1;
}
export const LOCAL_BUILDING_RENDER_POLICY = Object.freeze({
  backgroundOpacity: BACKGROUND_OPACITY,
  buildingZoomRange: Object.freeze([...BACKGROUND_ZOOM_RANGE]),
  backgroundScreenSpaceError: BACKGROUND_SCREEN_SPACE_ERROR,
  highlightedScreenSpaceError: POI_SCREEN_SPACE_ERROR,
  hideBuildingsDuringMovement: false,
  maintainFullDetailDuringMovement: true,
  movementRevealStableMs: MOVEMENT_REVEAL_STABLE_MS,
  overlayOpacity: 1,
  overlayDepthParameters: Object.freeze({
    depthFunc: 515,
    depthTest: true,
    polygonOffset: Object.freeze([-1, -1]),
    polygonOffsetFill: true,
  }),
});

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}

const poiIdentity = (poi) =>
  typeof poi?.contentHash === "string" && poi.contentHash
    ? `hash:${poi.contentHash}`
    : `value:${JSON.stringify(canonical(poi))}`;

export function rendererAssetManifestState(manifest, pois = []) {
  if (!manifest)
    return { errors: [], overlayEmpty: pois.length === 0, state: "legacy" };
  const errors = [];
  if (manifest.schemaVersion !== LOCAL_BUILDING_ASSET_SCHEMA)
    errors.push("manifest-schema-invalid");
  if (!["ready", "active-local"].includes(manifest.state))
    errors.push("manifest-not-active");
  if (manifest.background?.complete !== true)
    errors.push("background-incomplete");
  if (typeof manifest.background?.url !== "string" || !manifest.background.url)
    errors.push("background-url-missing");
  if (manifest.background?.opacity !== BACKGROUND_OPACITY)
    errors.push("background-opacity-invalid");
  const overlayEmpty = manifest.overlays?.empty === true && pois.length === 0;
  if (manifest.overlays?.complete !== true) errors.push("overlays-incomplete");
  if (
    !overlayEmpty &&
    (typeof manifest.overlays?.url !== "string" || !manifest.overlays.url)
  )
    errors.push("overlay-url-missing");
  if (manifest.overlays?.opacity !== 1) errors.push("overlay-opacity-invalid");
  if (
    manifest.overlays?.identityCount !== undefined &&
    (!Number.isSafeInteger(manifest.overlays.identityCount) ||
      manifest.overlays.identityCount < 0)
  )
    errors.push("overlay-identity-count-invalid");
  const configuredOwnerCount = new Set(pois.map(({ id }) => id)).size;
  if (
    manifest.overlays?.ownerCount !== undefined &&
    manifest.overlays.ownerCount < configuredOwnerCount
  )
    errors.push("overlay-owner-count-mismatch");
  return {
    errors,
    overlayEmpty,
    state: errors.length
      ? "intentionally-unavailable"
      : overlayEmpty
        ? "empty-overlay"
        : "ready",
  };
}

export function overlayOnlyReloadPlan({
  backgroundUrl,
  previousPois = [],
  nextPois = [],
  previousOverlayUrl,
  nextOverlayUrl,
}) {
  const reconciliation = reconcilePoiGeometry(previousPois, nextPois);
  const overlayChanged =
    reconciliation.actions.some(({ action }) => action !== "noop") ||
    previousOverlayUrl !== nextOverlayUrl;
  return {
    ...reconciliation,
    backgroundChanged: false,
    backgroundUrl,
    overlayChanged,
    overlayUrl: nextOverlayUrl,
  };
}

export function geometryIdentityKeys(pois = []) {
  const keys = new Set();
  for (const poi of pois)
    for (const [tile, batchIds] of Object.entries(poi?.tiles ?? {})) {
      for (const batchId of batchIds ?? []) keys.add(`${tile}#${batchId}`);
    }
  return keys;
}

export function validatePoiGeometrySet(
  pois = [],
  { backgroundIdentityKeys = null } = {},
) {
  if (!Array.isArray(pois)) throw new TypeError("POIs must be an array");
  const poiIds = new Set();
  const geometryOwners = new Map();
  for (const poi of pois) {
    if (!poi?.id) throw new Error("POI identity is missing");
    if (poiIds.has(poi.id))
      throw new Error(`Duplicate POI identity: ${poi.id}`);
    poiIds.add(poi.id);
    for (const key of geometryIdentityKeys([poi])) {
      const owner = geometryOwners.get(key);
      if (owner && owner !== poi.id)
        throw new Error(
          `Highlight geometry identity ${key} belongs to more than one POI (${owner}, ${poi.id})`,
        );
      geometryOwners.set(key, poi.id);
      if (backgroundIdentityKeys?.has(key))
        throw new Error(
          `Highlighted geometry identity ${key} remains in the background`,
        );
    }
  }
  return pois;
}

export function backgroundViewReadiness(tileset, started = true) {
  const selectedTiles = Array.isArray(tileset?.selectedTiles)
    ? tileset.selectedTiles
    : [];
  const readyTiles = selectedTiles.filter(
    (tile) => tile?.contentAvailable === false || Boolean(tile?.content),
  );
  return {
    loaded: Boolean(
      started &&
      selectedTiles.length > 0 &&
      tileset?.isLoaded?.() &&
      readyTiles.length === selectedTiles.length,
    ),
    readyCount: readyTiles.length,
    selectedCount: selectedTiles.length,
  };
}

export function optionalTilesetViewReadiness(readiness, tileset) {
  const emptyViewLoaded = readiness.selectedCount === 0 && Boolean(tileset);
  return {
    loaded: readiness.loaded || emptyViewLoaded,
    renderable:
      emptyViewLoaded ||
      (readiness.selectedCount > 0 &&
        readiness.readyCount === readiness.selectedCount),
  };
}

export function buildingMovementReadiness({
  backgroundRequired = true,
  backgroundTileset,
  highlightedRequired = false,
  highlightedTileset,
} = {}) {
  const background = backgroundViewReadiness(backgroundTileset);
  const highlighted = backgroundViewReadiness(highlightedTileset);
  const highlightedView = highlightedRequired
    ? optionalTilesetViewReadiness(highlighted, highlightedTileset)
    : { loaded: true, renderable: true };
  return {
    background,
    highlighted,
    renderable:
      (!backgroundRequired ||
        (background.loaded &&
          background.selectedCount > 0 &&
          background.readyCount === background.selectedCount)) &&
      highlightedView.loaded &&
      highlightedView.renderable,
    signature: [
      background.selectedCount,
      background.readyCount,
      ...(backgroundTileset?.selectedTiles ?? [])
        .map((tile) => String(tile?.id ?? ""))
        .sort(),
      highlighted.selectedCount,
      highlighted.readyCount,
      ...(highlightedTileset?.selectedTiles ?? [])
        .map((tile) => String(tile?.id ?? ""))
        .sort(),
    ].join("|"),
  };
}

export function movementRevealDecision({
  renderable = false,
  stable = false,
} = {}) {
  if (!renderable)
    return { freezeTraversal: false, reveal: false, state: "loading" };
  if (!stable)
    return { freezeTraversal: false, reveal: false, state: "stabilizing" };
  return { freezeTraversal: true, reveal: true, state: "ready" };
}

export function reconcilePoiGeometry(previousPois = [], nextPois = []) {
  validatePoiGeometrySet(previousPois);
  validatePoiGeometrySet(nextPois);
  const previous = new Map(previousPois.map((poi) => [poi.id, poi]));
  const next = new Map(nextPois.map((poi) => [poi.id, poi]));
  const actions = [];
  const pois = [];
  for (const [id, incoming] of next) {
    const current = previous.get(id);
    if (!current) {
      actions.push({ id, action: "create" });
      pois.push(incoming);
    } else if (poiIdentity(current) === poiIdentity(incoming)) {
      actions.push({ id, action: "noop" });
      pois.push(current);
    } else {
      actions.push({ id, action: "update" });
      pois.push(incoming);
    }
  }
  const restorePoiIds = [];
  for (const id of previous.keys())
    if (!next.has(id)) {
      actions.push({ id, action: "remove" });
      restorePoiIds.push(id);
    }
  return { actions, pois, restorePoiIds };
}

function incrementBodyCounter(name) {
  document.body.dataset[name] = String(
    Number(document.body.dataset[name] || 0) + 1,
  );
}

const drawTrackingClasses = new WeakMap();

class InitialViewTileLayer extends CompatibleTile3DLayer {
  getSubLayerClass(id, DefaultLayer) {
    const Layer = super.getSubLayerClass(id, DefaultLayer);
    if (!drawTrackingClasses.has(Layer)) {
      drawTrackingClasses.set(
        Layer,
        class extends Layer {
          draw(options) {
            const capture = this.parent?.props.initialViewCapture;
            if (!capture?.drawn || this.props.opacity !== capture.opacity)
              return super.draw(options);

            // A loaded scenegraph can still skip GPU draws while its textures
            // upload. Check the result returned by luma's model draw call.
            const models = [...(this.getModels() ?? [])];
            this.state.scenegraph?.traverse(({ model }) => models.push(model));
            let drawn = false;
            let complete = true;
            const restore = models.map((model) => {
              const original = model.draw;
              model.draw = function (...args) {
                const didDraw = original.apply(this, args);
                drawn ||= didDraw === true;
                complete &&= didDraw === true || this.getVertexCount() === 0;
                return didDraw;
              };
              return () => {
                model.draw = original;
              };
            });
            try {
              super.draw(options);
              if (drawn && complete) capture.drawn.add(this.props.tile);
            } catch (error) {
              capture.errors.add(this.props.tile);
              throw error;
            } finally {
              restore.forEach((restoreDraw) => restoreDraw());
            }
          }
        },
      );
    }
    return drawTrackingClasses.get(Layer);
  }
}
InitialViewTileLayer.layerName = "InitialViewTileLayer";

function viewportTraversal(tileset, viewport) {
  // Read the published per-viewport traversal, including unresolved visible
  // requests that are absent from selectedTiles until their content loads.
  if (
    !viewport ||
    !tileset?.frameNumber ||
    tileset.traverseCounter > 0 ||
    !tileset.lastUpdatedVieports?.some((candidate) =>
      viewport.equals(candidate),
    )
  )
    return null;
  return tileset.frameStateData?.[viewport.id] ?? null;
}

function isVisibleInTraversal(tile, tileset) {
  return (
    tile._touchedFrame === tileset.frameNumber &&
    tile.isVisibleAndInRequestVolume
  );
}

function isReplacedBySelection(tile, selected) {
  // A REPLACE ancestor can remain queued after the SDK selects its children.
  // _shouldRefine tells us the traversal can use the finer coverage. Other
  // branches, including ADD tiles, still need their own content.
  if (
    !tile.hasRenderContent ||
    tile.refine !== TILE_REFINEMENT.REPLACE ||
    !tile._shouldRefine
  )
    return false;
  return selected.some((descendant) => {
    if (
      !descendant.isVisibleAndInRequestVolume ||
      !descendant.hasRenderContent ||
      !requiresInitialDraw(descendant)
    )
      return false;
    for (let parent = descendant.parent; parent; parent = parent.parent)
      if (parent === tile) return true;
    return false;
  });
}

function hasSelectedCoarseCoverage(tile, selected) {
  // A selected REPLACE tile is the SDK's coverage for its refining subtree.
  // Keep ADD branches and tileset metadata outside that substitution.
  if (
    !tile.hasRenderContent ||
    tile.refine !== TILE_REFINEMENT.REPLACE ||
    selected.includes(tile)
  )
    return false;
  for (
    let parent = tile.parent;
    parent?.refine === TILE_REFINEMENT.REPLACE;
    parent = parent.parent
  ) {
    if (
      parent.hasRenderContent &&
      parent.isVisibleAndInRequestVolume &&
      selected.includes(parent) &&
      requiresInitialDraw(parent)
    )
      return true;
  }
  return false;
}

function hasVisibleRequests(tileset, capture, selected, allowCoarseCoverage) {
  for (const tile of capture.pending)
    if (
      isVisibleInTraversal(tile, tileset) &&
      !tile.contentReady &&
      !tile.contentFailed &&
      !isReplacedBySelection(tile, selected) &&
      !(allowCoarseCoverage && hasSelectedCoarseCoverage(tile, selected))
    )
      return true;
  return false;
}

export function initialTraversalReadyForFade(
  tileset,
  capture,
  allowCoarseCoverage = false,
) {
  const traversal = viewportTraversal(tileset, capture.viewport);
  if (!traversal) return false;
  const { selectedTiles } = traversal;
  return (
    !hasVisibleRequests(tileset, capture, selectedTiles, allowCoarseCoverage) &&
    selectedTiles.every(
      (tile) =>
        !tile.isVisibleAndInRequestVolume ||
        !tile.hasRenderContent ||
        Boolean(tile.content),
    )
  );
}

function createInitialViewCapture(opacity) {
  return {
    opacity,
    drawn: null,
    enabled: false,
    finished: false,
    viewport: null,
    frame: null,
    errors: new WeakSet(),
    pending: new Set(),
  };
}

class InitialViewMapboxLayer extends MapboxLayer {
  render(gl, matrix) {
    const capture = this.props.initialViewCapture;
    if (!capture.enabled) return super.render(gl, matrix);
    capture.drawn = new Set();
    try {
      super.render(gl, matrix);
      capture.viewport = this.deck.props.userData.currentViewport;
      capture.frame = capture.drawn;
    } finally {
      capture.drawn = null;
    }
  }
}

function requiresInitialDraw(tile) {
  const gltf = tile.content?.gltf;
  const json = gltf?.json ?? gltf;
  // Background separation can leave a valid B3DM with an empty glTF scene.
  // Those files have nothing to submit to WebGL. Unknown or undecoded content
  // remains required, including any scene with nodes or meshes.
  const emptyScene =
    json?.asset?.version === "2.0" &&
    (json.meshes === undefined ||
      (Array.isArray(json.meshes) && !json.meshes.length)) &&
    Array.isArray(json.scenes) &&
    json.scenes.length > 0 &&
    json.scenes.every(
      (scene) =>
        scene &&
        (scene.nodes === undefined ||
          (Array.isArray(scene.nodes) && !scene.nodes.length)),
    );
  return !emptyScene;
}

export function initialLayerStatus(
  tileset,
  capture,
  failures,
  allowCoarseCoverage = false,
  allowDrawnCoverage = false,
) {
  if (failures.metadata) return { status: "failed" };
  const traversal = viewportTraversal(tileset, capture.viewport);
  if (!traversal) return { status: "loading" };
  // The SDK may publish a root tile even if its bounds do not intersect
  // this camera. Only visible render content can be required here.
  const selected = traversal.selectedTiles.filter(
    (tile) =>
      tile.hasRenderContent &&
      tile.isVisibleAndInRequestVolume &&
      requiresInitialDraw(tile),
  );
  if (
    selected.some((tile) => capture.errors.has(tile)) ||
    [...failures.tiles].some(
      (tile) =>
        tile.isVisibleAndInRequestVolume &&
        (selected.includes(tile) ||
          (isVisibleInTraversal(tile, tileset) &&
            !isReplacedBySelection(tile, selected))),
    )
  )
    return { status: "failed" };
  if (
    selected.some((tile) => !capture.frame?.has(tile)) ||
    hasVisibleRequests(tileset, capture, selected, allowCoarseCoverage)
  ) {
    // The regional index can still be refining deferred branches after the
    // opening background has rendered. Require a current draw, not a timer.
    if (allowDrawnCoverage && selected.some((tile) => capture.frame?.has(tile)))
      return { status: "ready", signature: "drawn-background" };
    return { status: "loading" };
  }
  return {
    status: "ready",
    signature: JSON.stringify(selected.map((tile) => tile.id).sort()),
  };
}

function observeTileLoads(tileset, capture, onError) {
  const handlers = {
    onTileError: (tile, message) => onError(new Error(String(message)), tile),
  };
  if (capture && !capture.finished) {
    capture.pending.clear();
    handlers.onTraversalComplete = (selected) => {
      // Later passes stop listing requests that have already started. Retain
      // those until their outcome is known, and use only current visible tiles.
      for (const frame of Object.values(tileset.frameStateData))
        for (const tile of frame._requestedTiles) capture.pending.add(tile);
      for (const tile of capture.pending)
        if (tile.contentReady || tile.contentFailed || tile.isDestroyed())
          capture.pending.delete(tile);
      return selected;
    };
  }
  tileset.setProps(handlers);
}

function createBackgroundLayer({
  data,
  maximumScreenSpaceError = BACKGROUND_SCREEN_SPACE_ERROR,
  maximumMemoryUsage,
  onTilesetReady,
  onContentReady,
  onTileActivity,
  onTilesetError,
  initialViewCapture,
}) {
  let contentReady = false;
  const onError = (error, tile) => {
    incrementBodyCounter("tileErrorCount");
    onTilesetError?.(error, tile);
    console.warn("Tile load error", error);
  };
  const Layer = initialViewCapture ? InitialViewMapboxLayer : MapboxLayer;
  return new Layer({
    id: BACKGROUND_LAYER_ID,
    type: initialViewCapture ? InitialViewTileLayer : CompatibleTile3DLayer,
    ...(initialViewCapture ? { initialViewCapture } : {}),
    tileFadeDuration: window.matchMedia?.("(prefers-reduced-motion: reduce)")
      .matches
      ? 0
      : undefined,
    data,
    loader: CompatibleTiles3DLoader,
    // Deck.gl skips viewport activation for a fully transparent composite layer.
    // Keep an imperceptible opacity so initial tiles continue preloading.
    opacity: PRELOAD_OPACITY,
    _subLayerProps: { scenegraph: { getColor: BACKGROUND_COLOR } },
    loadOptions: {
      draco: { workerUrl: "/draco-worker.js" },
      tileset: {
        throttleRequests: true,
        maxRequests: MAX_TILE_REQUESTS,
        maximumMemoryUsage,
        viewDistanceScale: 1,
        updateTransforms: true,
        maximumScreenSpaceError,
      },
    },
    onTilesetLoad: (tileset) => {
      observeTileLoads(tileset, initialViewCapture, onError);
      document.body.dataset.tilesetLoadedAt = String(performance.now());
      document.body.dataset.tilesetLoaded = "true";
      onTilesetReady(tileset);
    },
    onTileLoad: () => {
      incrementBodyCounter("tileLoadCount");
      onTileActivity?.();
      if (!contentReady) {
        contentReady = true;
        onContentReady?.();
      }
    },
    onTileError: onError,
  });
}

function createPoiLayer({
  data,
  opacity = PRELOAD_OPACITY,
  onTilesetReady,
  onContentReady,
  onTileActivity,
  onTilesetError,
  initialViewCapture,
}) {
  let contentReady = false;
  const onError = (error, tile) => {
    incrementBodyCounter("poiTileErrorCount");
    onTilesetError?.(error, tile);
    console.warn("Combined POI tile load error", error);
  };
  const Layer = initialViewCapture ? InitialViewMapboxLayer : MapboxLayer;
  return new Layer({
    id: POI_LAYER_ID,
    type: initialViewCapture ? InitialViewTileLayer : CompatibleTile3DLayer,
    ...(initialViewCapture ? { initialViewCapture } : {}),
    tileFadeDuration: window.matchMedia?.("(prefers-reduced-motion: reduce)")
      .matches
      ? 0
      : undefined,
    data,
    loader: CompatibleTiles3DLoader,
    opacity,
    parameters: LOCAL_BUILDING_RENDER_POLICY.overlayDepthParameters,
    _subLayerProps: {
      scenegraph: { getColor: [255, 255, 255, 255] },
      mesh: { getColor: [255, 255, 255, 255] },
    },
    loadOptions: {
      draco: { workerUrl: "/draco-worker.js" },
      tileset: {
        throttleRequests: true,
        maxRequests: MAX_TILE_REQUESTS,
        maximumMemoryUsage: POI_MEMORY_USAGE_MB,
        viewDistanceScale: 1,
        updateTransforms: true,
        maximumScreenSpaceError: POI_SCREEN_SPACE_ERROR,
      },
    },
    onTilesetLoad: (tileset) => {
      observeTileLoads(tileset, initialViewCapture, onError);
      document.body.dataset.poiCombinedTilesetLoaded = "true";
      onTilesetReady(tileset);
    },
    onTileLoad: () => {
      incrementBodyCounter("poiTileLoadCount");
      onTileActivity?.();
      if (!contentReady) {
        contentReady = true;
        onContentReady?.();
      }
    },
    onTileError: onError,
  });
}

export function createBuildingHighlightLayerManager({
  assetManifest = null,
  background,
  backgroundScreenSpaceError = BACKGROUND_SCREEN_SPACE_ERROR,
  lightingEffect,
  map,
  pois,
  poiTilesetUrl,
  diagnosticWorkloads = null,
  trackInitialView = false,
  onBackgroundReady,
  onBackgroundError,
  onPoiReady,
  onPoiError,
}) {
  validatePoiGeometrySet(pois);
  const initialManifestState = rendererAssetManifestState(assetManifest, pois);
  if (assetManifest && initialManifestState.errors.length) {
    document.body.dataset.buildingAssetState = initialManifestState.state;
    document.body.dataset.buildingAssetErrors =
      initialManifestState.errors.join(",");
    throw new Error(
      `Local building assets are incomplete: ${initialManifestState.errors.join(", ")}`,
    );
  }
  if (
    !Number.isFinite(backgroundScreenSpaceError) ||
    backgroundScreenSpaceError <= 0
  )
    throw new TypeError("Background screen-space error must be positive");
  const background3dEnabled = diagnosticWorkloads?.background3d !== false;
  const highlighted3dEnabled = diagnosticWorkloads?.highlighted3d !== false;
  let configuredPois = [...pois];
  let combinedPoiTilesetUrl = poiTilesetUrl;
  let backgroundTileset = null;
  let poiTileset = null;
  let selectedPoiId = null;
  let started = false;
  let backgroundRevealed = false;
  let backgroundOpacity = PRELOAD_OPACITY;
  let poiOpacity = PRELOAD_OPACITY;
  let opacityAnimationFrame = null;
  let initialReadinessTimer = null;
  let geometryLoadStatus = null;
  let movementRevealTimer = null;
  let lastBackgroundTileActivity = Date.now();
  let lastTileActivity = Date.now();
  let lastReadinessSignature = "";
  let lastReadinessChange = Date.now();
  let initialReadinessStartedAt = Date.now();
  let backgroundFailed = false;
  let overlayFailed = false;
  let overlayReloadCount = 0;
  let movementGeneration = 0;
  let movementReadinessSignature = "";
  let movementReadinessChangedAt = 0;
  const backgroundCapture = createInitialViewCapture(BACKGROUND_OPACITY);
  const poiCapture = createInitialViewCapture(1);
  const backgroundFailures = { metadata: false, tiles: new Set() };
  const poiFailures = { metadata: false, tiles: new Set() };
  let initialViewCandidate = null;
  let initialViewTrackingFinished = !trackInitialView;

  const recordInitialFailure = (failures, tile) => {
    if (initialViewTrackingFinished) return;
    if (tile) failures.tiles.add(tile);
    else failures.metadata = true;
  };

  const resetInitialView = () => {
    initialViewCandidate = null;
    backgroundCapture.viewport = poiCapture.viewport = null;
    backgroundCapture.frame = poiCapture.frame = null;
  };

  const updateAssetState = () => {
    let state = initialManifestState.state;
    if (backgroundFailed) state = "background-failed";
    else if (overlayFailed) state = "overlay-failed";
    else if (assetManifest && backgroundRevealed)
      state =
        initialManifestState.overlayEmpty || poiTileset
          ? "complete"
          : "overlay-loading";
    document.body.dataset.buildingAssetState = state;
    document.body.dataset.buildingAssetErrors = [
      ...(initialManifestState.errors ?? []),
      ...(backgroundFailed ? ["background-load-failed"] : []),
      ...(overlayFailed ? ["overlay-load-failed"] : []),
    ].join(",");
  };

  const applyRefinementState = (tileset, screenSpaceError) => {
    tileset?.setProps({ maximumScreenSpaceError: screenSpaceError });
  };

  const setTileTraversal = (loadTiles) => {
    backgroundTileset?.setProps({ loadTiles });
    poiTileset?.setProps({ loadTiles });
    document.body.dataset.tileTraversalState = loadTiles ? "active" : "paused";
  };

  const updateRefinementMetadata = (
    state,
    backgroundScreenSpaceError,
    poiScreenSpaceError,
  ) => {
    document.body.dataset.tileRefinementState = state;
    document.body.dataset.backgroundCurrentMaximumScreenSpaceError = String(
      backgroundScreenSpaceError,
    );
    document.body.dataset.poiCurrentMaximumScreenSpaceError =
      String(poiScreenSpaceError);
  };

  const setFullDetailState = (state) => {
    applyRefinementState(backgroundTileset, backgroundScreenSpaceError);
    applyRefinementState(poiTileset, POI_SCREEN_SPACE_ERROR);
    updateRefinementMetadata(
      state,
      backgroundScreenSpaceError,
      POI_SCREEN_SPACE_ERROR,
    );
    map.triggerRepaint?.();
  };

  const animateBuildingOpacity = (
    backgroundTarget,
    poiTarget,
    duration = BACKGROUND_FADE_MS,
  ) => {
    if (!backgroundRevealed && backgroundTarget > 0) backgroundRevealed = true;
    if (opacityAnimationFrame !== null)
      cancelAnimationFrame(opacityAnimationFrame);
    const initialBackgroundOpacity = backgroundOpacity;
    const initialPoiOpacity = poiOpacity;
    const startedAt = performance.now();
    const update = (now) => {
      const progress = buildingFadeProgress(now, startedAt, duration);
      const eased = 1 - (1 - progress) ** 3;
      backgroundOpacity =
        initialBackgroundOpacity +
        (backgroundTarget - initialBackgroundOpacity) * eased;
      poiOpacity = initialPoiOpacity + (poiTarget - initialPoiOpacity) * eased;
      backgroundLayer?.setProps({ opacity: backgroundOpacity });
      poiLayer?.setProps({ opacity: poiOpacity });
      map.triggerRepaint?.();
      if (progress < 1) opacityAnimationFrame = requestAnimationFrame(update);
      else opacityAnimationFrame = null;
    };
    opacityAnimationFrame = requestAnimationFrame(update);
  };

  const noteTileActivity = ({ background: isBackground = false } = {}) => {
    const now = Date.now();
    lastTileActivity = now;
    if (isBackground) lastBackgroundTileActivity = now;
  };

  const cancelMovementReveal = () => {
    movementGeneration += 1;
    if (movementRevealTimer !== null) clearTimeout(movementRevealTimer);
    movementRevealTimer = null;
  };

  const scheduleMovementReveal = (generation) => {
    if (!started || generation !== movementGeneration || map.isMoving?.())
      return;
    const zoom = map.getZoom?.();
    // Layers outside their zoom range do not traverse tiles at this destination.
    const isInView = ([min, max]) =>
      zoom == null || (zoom >= min && zoom < max);
    const readiness = buildingMovementReadiness({
      backgroundRequired:
        background3dEnabled && isInView(BACKGROUND_ZOOM_RANGE),
      backgroundTileset,
      highlightedRequired: Boolean(poiLayer) && isInView(POI_ZOOM_RANGE),
      highlightedTileset: poiTileset,
    });
    if (readiness.signature !== movementReadinessSignature) {
      movementReadinessSignature = readiness.signature;
      movementReadinessChangedAt = Date.now();
    }
    // Keep traversal active while the destination selection is still changing.
    // A renderable snapshot only proves that the tiles selected at this instant
    // are ready; it does not prove that refinement has discovered the complete
    // destination set yet.
    const stableSince = Math.max(movementReadinessChangedAt, lastTileActivity);
    const stable = Date.now() - stableSince >= MOVEMENT_REVEAL_STABLE_MS;
    const decision = movementRevealDecision({
      renderable: readiness.renderable,
      stable,
    });
    document.body.dataset.movementBuildingReadiness = decision.state;
    if (decision.reveal) {
      movementRevealTimer = null;
      setTileTraversal(false);
      setFullDetailState("full-detail");
      return;
    }
    movementRevealTimer = window.setTimeout(
      () => scheduleMovementReveal(generation),
      MOVEMENT_REVEAL_POLL_MS,
    );
  };

  const backgroundLayer = background3dEnabled
    ? createBackgroundLayer({
        ...background,
        initialViewCapture: trackInitialView ? backgroundCapture : null,
        maximumScreenSpaceError: backgroundScreenSpaceError,
        onTilesetReady: (tileset) => {
          backgroundTileset = tileset;
          applyRefinementState(backgroundTileset, backgroundScreenSpaceError);
        },
        onContentReady: onBackgroundReady,
        onTileActivity: () => noteTileActivity({ background: true }),
        onTilesetError: (error, tile) => {
          recordInitialFailure(backgroundFailures, tile);
          backgroundFailed = true;
          if (!backgroundRevealed) geometryLoadStatus?.update({ failed: true });
          updateAssetState();
          onBackgroundError?.(error);
        },
      })
    : null;
  const backgroundPlaceholderLayer = {
    id: BACKGROUND_LAYER_ID,
    type: "custom",
    renderingMode: "3d",
    onAdd() {},
    render() {},
  };
  const makePoiLayer = () =>
    highlighted3dEnabled && configuredPois.length
      ? createPoiLayer({
          data: combinedPoiTilesetUrl,
          initialViewCapture:
            trackInitialView && !initialViewTrackingFinished
              ? poiCapture
              : null,
          opacity: backgroundRevealed ? 1 : PRELOAD_OPACITY,
          onTilesetReady: (tileset) => {
            poiTileset = tileset;
            applyRefinementState(poiTileset, POI_SCREEN_SPACE_ERROR);
          },
          onContentReady: onPoiReady,
          onTileActivity: () => noteTileActivity(),
          onTilesetError: (error, tile) => {
            recordInitialFailure(poiFailures, tile);
            overlayFailed = true;
            if (!backgroundRevealed)
              geometryLoadStatus?.update({ failed: true });
            updateAssetState();
            onPoiError?.(error);
          },
        })
      : null;
  let poiLayer = makePoiLayer();

  const updateMetadata = () => {
    document.body.dataset.poiActiveLayerCount = String(
      started && poiLayer ? 1 : 0,
    );
    document.body.dataset.poiActiveLayerIds =
      started && poiLayer ? POI_LAYER_ID : "";
    document.body.dataset.poiActiveLayerScreenSpaceErrors =
      started && poiLayer ? `${POI_LAYER_ID}:${POI_SCREEN_SPACE_ERROR}` : "";
    document.body.dataset.poiSelectedLayerId = selectedPoiId || "";
  };

  const isBackgroundViewLoaded = () => {
    // The intro can fully cover the canvas, which lets the browser deprioritize
    // WebGL frames. Keep driving tile selection until the visible view is ready.
    map.triggerRepaint?.();
    const readiness = background3dEnabled
      ? backgroundViewReadiness(backgroundTileset, started)
      : { loaded: true, readyCount: 0, selectedCount: 0 };
    const poiReadiness = poiLayer
      ? backgroundViewReadiness(poiTileset, started)
      : { loaded: true, readyCount: 0, selectedCount: 0 };
    const signature = [
      readiness.selectedCount,
      readiness.readyCount,
      ...(backgroundTileset?.selectedTiles ?? []).map((tile) => tile.id).sort(),
      poiReadiness.selectedCount,
      poiReadiness.readyCount,
      ...(poiTileset?.selectedTiles ?? []).map((tile) => tile.id).sort(),
    ].join("|");
    if (signature !== lastReadinessSignature) {
      lastReadinessSignature = signature;
      lastReadinessChange = Date.now();
    }
    const stableSince = Math.max(
      lastBackgroundTileActivity,
      lastReadinessChange,
    );
    const readinessTimedOut =
      Date.now() - initialReadinessStartedAt >= MAX_REFINEMENT_WAIT_MS;
    const poiViewReadiness = poiLayer
      ? optionalTilesetViewReadiness(poiReadiness, poiTileset)
      : { loaded: true, renderable: true };
    const selectedViewsRenderable =
      (!background3dEnabled || readiness.selectedCount > 0) &&
      readiness.readyCount === readiness.selectedCount &&
      poiViewReadiness.renderable;
    const normallyLoaded =
      readiness.loaded &&
      poiViewReadiness.loaded &&
      Date.now() - stableSince >= INITIAL_VIEW_SETTLE_MS;
    const visibleTraversalsLoaded =
      !initialViewTrackingFinished &&
      Date.now() - lastReadinessChange >= INITIAL_VIEW_SETTLE_MS &&
      (!backgroundLayer ||
        initialTraversalReadyForFade(
          backgroundTileset,
          backgroundCapture,
          true,
        )) &&
      (!poiLayer || initialTraversalReadyForFade(poiTileset, poiCapture));
    const loaded =
      !map.isMoving?.() &&
      (normallyLoaded ||
        visibleTraversalsLoaded ||
        (readinessTimedOut && selectedViewsRenderable));
    if (loaded && !backgroundRevealed) {
      if (backgroundLayer || poiLayer)
        // The gated opening covers the map until full-opacity draws complete.
        animateBuildingOpacity(
          BACKGROUND_OPACITY,
          1,
          trackInitialView ? 0 : BACKGROUND_FADE_MS,
        );
      else backgroundRevealed = true;
    }
    document.body.dataset.backgroundViewLoaded = String(loaded);
    document.body.dataset.backgroundViewReadyTileCount = String(
      readiness.readyCount,
    );
    document.body.dataset.backgroundViewSelectedTileCount = String(
      readiness.selectedCount,
    );
    document.body.dataset.poiViewReadyTileCount = String(
      poiReadiness.readyCount,
    );
    document.body.dataset.poiViewSelectedTileCount = String(
      poiReadiness.selectedCount,
    );
    return loaded;
  };

  const pollInitialReadiness = () => {
    if (!started || backgroundRevealed) {
      initialReadinessTimer = null;
      return;
    }
    const ready = isBackgroundViewLoaded();
    const zoom = map.getZoom?.();
    const delay =
      geometryLoadStatus?.update({
        ready,
        failed: backgroundFailed || overlayFailed,
        inView:
          zoom == null ||
          (zoom >= BACKGROUND_ZOOM_RANGE[0] &&
            zoom <= BACKGROUND_ZOOM_RANGE[1]),
      }) ?? 100;
    // Preserve eventual refinement even after a recoverable slow-load notice.
    if (!ready)
      initialReadinessTimer = window.setTimeout(pollInitialReadiness, delay);
    else initialReadinessTimer = null;
  };

  const handleMoveStart = () => {
    if (!started) return;
    if (!initialViewTrackingFinished) resetInitialView();
    cancelMovementReveal();
    setTileTraversal(true);
    document.body.dataset.movementBuildingReadiness = "moving";
    updateRefinementMetadata(
      "moving-visible",
      backgroundScreenSpaceError,
      POI_SCREEN_SPACE_ERROR,
    );
    map.triggerRepaint?.();
  };

  const handleMoveEnd = () => {
    if (!started) return;
    if (movementRevealTimer !== null) clearTimeout(movementRevealTimer);
    movementRevealTimer = null;
    setTileTraversal(true);
    // Retain the current presentation throughout the gesture. Newly selected
    // tiles fade independently in CompatibleTile3DLayer.
    setFullDetailState("progressive-loading");
    movementReadinessSignature = "";
    movementReadinessChangedAt = Date.now();
    const generation = movementGeneration;
    // Allow the final camera update before checking destination stability.
    map.triggerRepaint?.();
    movementRevealTimer = window.setTimeout(() => {
      movementRevealTimer = null;
      scheduleMovementReveal(generation);
    }, MOVEMENT_REVEAL_POLL_MS);
  };

  const setSelectedPoi = (id = null) => {
    selectedPoiId = configuredPois.some((poi) => poi.id === id) ? id : null;
    document.body.dataset.poiSelectedMaximumScreenSpaceError = selectedPoiId
      ? String(POI_SCREEN_SPACE_ERROR)
      : "";
    updateMetadata();
    return Boolean(selectedPoiId);
  };

  const start = () => {
    if (started || map.getLayer(BACKGROUND_LAYER_ID)) return false;
    map.addLayer(backgroundLayer ?? backgroundPlaceholderLayer);
    map.setLayoutProperty?.(BACKGROUND_LAYER_ID, "visibility", "visible");
    map.setLayerZoomRange(BACKGROUND_LAYER_ID, ...BACKGROUND_ZOOM_RANGE);
    backgroundLayer?.deck.setProps({ effects: [lightingEffect] });
    if (poiLayer) {
      map.addLayer(poiLayer);
      map.setLayoutProperty?.(POI_LAYER_ID, "visibility", "visible");
      map.setLayerZoomRange(POI_LAYER_ID, ...POI_ZOOM_RANGE);
      poiLayer.deck.setProps({ effects: [lightingEffect] });
    }
    started = true;
    geometryLoadStatus = createGeometryLoadStatus();
    geometryLoadStatus.update();
    initialReadinessStartedAt = Date.now();
    document.body.dataset.buildingsLayerStarted = "true";
    document.body.dataset.backgroundBuildings = "colour-preserving-lite";
    document.body.dataset.backgroundOpacity = String(BACKGROUND_OPACITY);
    document.body.dataset.poiOpacity = "1";
    document.body.dataset.overlayDepthPreference = "polygon-offset--1";
    document.body.dataset.buildingAssetManifestId =
      assetManifest?.manifestId ?? "";
    document.body.dataset.backgroundAssetIdentity =
      assetManifest?.background?.manifestId ?? "";
    document.body.dataset.overlayAssetIdentity =
      assetManifest?.overlays?.catalogueId ?? "";
    document.body.dataset.background3dEnabled = String(background3dEnabled);
    document.body.dataset.highlighted3dEnabled = String(highlighted3dEnabled);
    document.body.dataset.backgroundTilesetUrl = background.data;
    document.body.dataset.backgroundPoiExcluded = configuredPois
      .map((poi) => poi.label)
      .join(",");
    document.body.dataset.poiFullOpacity = configuredPois
      .map((poi) => poi.label)
      .join(",");
    document.body.dataset.poiHighlightManager = "combined";
    document.body.dataset.backgroundMaximumScreenSpaceError = String(
      backgroundScreenSpaceError,
    );
    document.body.dataset.poiDefaultMaximumScreenSpaceError = String(
      POI_SCREEN_SPACE_ERROR,
    );
    document.body.dataset.poiConfiguredLayerCount = String(
      configuredPois.length,
    );
    document.body.dataset.poiCombinedVenueCount = String(configuredPois.length);
    document.body.dataset.poiCombinedTilesetUrl = combinedPoiTilesetUrl;
    document.body.dataset.poiPreload = "disabled";
    document.body.dataset.poiPreloadCount = "0";
    document.body.dataset.tileRefinementMovingMaximumScreenSpaceError = String(
      POI_SCREEN_SPACE_ERROR,
    );
    document.body.dataset.tileRefinementSettleMs = "0";
    document.body.dataset.initialViewSettleMs = String(INITIAL_VIEW_SETTLE_MS);
    document.body.dataset.tileRefinementMaximumWaitMs = String(
      MAX_REFINEMENT_WAIT_MS,
    );
    document.body.dataset.tileTraversalState = "active";
    document.body.dataset.backgroundInteractionVisibility = "visible";
    document.body.dataset.poiInteractionVisibility = "visible";
    document.body.dataset.movementBuildingReadiness = "ready";
    updateRefinementMetadata(
      "full-detail",
      backgroundScreenSpaceError,
      POI_SCREEN_SPACE_ERROR,
    );
    map.on?.("movestart", handleMoveStart);
    map.on?.("moveend", handleMoveEnd);
    if (trackInitialView) map.on?.("resize", resetInitialView);
    initialReadinessTimer = window.setTimeout(pollInitialReadiness, 0);
    updateMetadata();
    updateAssetState();
    return true;
  };

  const destroy = () => {
    resetInitialView();
    backgroundCapture.enabled = poiCapture.enabled = false;
    geometryLoadStatus?.destroy();
    geometryLoadStatus = null;
    map.off?.("movestart", handleMoveStart);
    map.off?.("moveend", handleMoveEnd);
    if (trackInitialView) map.off?.("resize", resetInitialView);
    if (initialReadinessTimer !== null) clearTimeout(initialReadinessTimer);
    cancelMovementReveal();
    if (opacityAnimationFrame !== null)
      cancelAnimationFrame(opacityAnimationFrame);
    try {
      if (map.getLayer(POI_LAYER_ID)) map.removeLayer(POI_LAYER_ID);
      if (map.getLayer(BACKGROUND_LAYER_ID))
        map.removeLayer(BACKGROUND_LAYER_ID);
    } catch {
      // Map removal already finalized its style and custom layers.
    }
    started = false;
    backgroundTileset = null;
    poiTileset = null;
    opacityAnimationFrame = null;
    initialReadinessTimer = null;
    movementRevealTimer = null;
    updateMetadata();
  };

  const reconcile = ({
    pois: nextPois,
    poiTilesetUrl: nextTilesetUrl = combinedPoiTilesetUrl,
    backgroundTilesetUrl = background.data,
    snapshotId = "",
  }) => {
    const result = reconcilePoiGeometry(configuredPois, nextPois);
    const geometryChanged =
      result.actions.some(({ action }) => action !== "noop") ||
      nextTilesetUrl !== combinedPoiTilesetUrl ||
      backgroundTilesetUrl !== background.data;
    if (!geometryChanged) return { ...result, changed: false };
    resetInitialView();
    if (backgroundTilesetUrl !== background.data) {
      background.data = backgroundTilesetUrl;
      backgroundTileset = null;
      backgroundFailed = false;
      backgroundFailures.metadata = false;
      backgroundFailures.tiles.clear();
      backgroundLayer?.setProps({ data: backgroundTilesetUrl });
      document.body.dataset.backgroundTilesetUrl = backgroundTilesetUrl;
    }
    if (started && map.getLayer(POI_LAYER_ID)) map.removeLayer(POI_LAYER_ID);
    configuredPois = result.pois;
    combinedPoiTilesetUrl = nextTilesetUrl;
    poiTileset = null;
    overlayFailed = false;
    poiFailures.metadata = false;
    poiFailures.tiles.clear();
    overlayReloadCount += 1;
    poiLayer = makePoiLayer();
    if (started && poiLayer) {
      map.addLayer(poiLayer);
      map.setLayerZoomRange(POI_LAYER_ID, ...POI_ZOOM_RANGE);
      poiLayer.deck.setProps({ effects: [lightingEffect] });
    }
    if (selectedPoiId && !configuredPois.some(({ id }) => id === selectedPoiId))
      selectedPoiId = null;
    document.body.dataset.backgroundPoiExcluded = configuredPois
      .map((poi) => poi.label)
      .join(",");
    document.body.dataset.poiFullOpacity = configuredPois
      .map((poi) => poi.label)
      .join(",");
    document.body.dataset.poiConfiguredLayerCount = String(
      configuredPois.length,
    );
    document.body.dataset.poiCombinedVenueCount = String(configuredPois.length);
    document.body.dataset.poiCombinedTilesetUrl = combinedPoiTilesetUrl;
    document.body.dataset.poiSnapshotId = snapshotId;
    document.body.dataset.poiRestoreIds = result.restorePoiIds.join(",");
    document.body.dataset.overlayReloadCount = String(overlayReloadCount);
    document.body.dataset.buildingAssetState = configuredPois.length
      ? "overlay-loading"
      : "empty-overlay";
    updateMetadata();
    return { ...result, changed: true };
  };

  const finishInitialViewTracking = () => {
    if (initialViewTrackingFinished) return;
    initialViewTrackingFinished = true;
    map.off?.("resize", resetInitialView);
    for (const tileset of [backgroundTileset, poiTileset])
      tileset?.setProps({ onTraversalComplete: (selected) => selected });
    for (const capture of [backgroundCapture, poiCapture]) {
      capture.enabled = false;
      capture.finished = true;
      capture.pending.clear();
    }
    backgroundFailures.tiles.clear();
    poiFailures.tiles.clear();
    resetInitialView();
  };

  const getInitialViewStatus = () => {
    if (!started) return "loading";
    if (initialViewTrackingFinished) return "ready";
    if (map.isMoving?.()) return "loading";
    const zoom = map.getZoom?.();
    const inView = ([min, max]) => zoom == null || (zoom >= min && zoom < max);
    const layers = [];
    if (backgroundLayer && inView(BACKGROUND_ZOOM_RANGE))
      layers.push([
        backgroundTileset,
        backgroundCapture,
        backgroundFailures,
        true,
        backgroundRevealed,
      ]);
    if (poiLayer && inView(POI_ZOOM_RANGE))
      layers.push([poiTileset, poiCapture, poiFailures]);
    if (layers.length === 0) return "ready";
    const results = layers.map((args) => initialLayerStatus(...args));
    if (results.some(({ status }) => status === "failed")) {
      backgroundCapture.enabled = poiCapture.enabled = false;
      return "failed";
    }
    const viewport = layers[0][1].viewport;
    if (
      results.some(({ status }) => status === "loading") ||
      layers.some(([, capture]) => !viewport?.equals(capture.viewport))
    ) {
      initialViewCandidate = null;
    } else {
      const signature = results.map((result) => result.signature).join("|");
      if (
        initialViewCandidate?.signature !== signature ||
        !viewport.equals(initialViewCandidate?.viewport)
      ) {
        initialViewCandidate = {
          signature,
          viewport,
          since: performance.now(),
        };
      }
      if (
        performance.now() - initialViewCandidate.since >=
        INITIAL_VIEW_SETTLE_MS
      ) {
        return "ready";
      }
    }
    for (const [, capture] of layers) capture.enabled = true;
    if (initialReadinessTimer === null && opacityAnimationFrame === null)
      map.triggerRepaint?.();
    return "loading";
  };

  const diagnosticTilesetSnapshot = (tileset) => {
    const selected = Array.isArray(tileset?.selectedTiles)
      ? tileset.selectedTiles
      : [];
    return {
      present: Boolean(tileset),
      loaded: Boolean(tileset?.isLoaded?.()),
      loadTiles: tileset?.options?.loadTiles ?? null,
      maximumScreenSpaceError:
        tileset?.options?.maximumScreenSpaceError ?? null,
      selectedCount: selected.length,
      renderableCount: selected.filter(
        (tile) => tile?.contentAvailable === false || Boolean(tile?.content),
      ).length,
      selected: selected.slice(0, 100).map((tile) => ({
        id: String(tile?.id ?? ""),
        contentUrl:
          tile?.contentUrl ??
          tile?.content?.url ??
          tile?.header?.content?.uri ??
          tile?.header?.content?.url ??
          null,
        geometricError: tile?.geometricError ?? null,
      })),
    };
  };

  const diagnosticSnapshot = () => ({
    started,
    background3dEnabled,
    highlighted3dEnabled,
    assetState: document.body.dataset.buildingAssetState ?? null,
    backgroundOpacity,
    poiOpacity,
    overlayReloadCount,
    backgroundUrl: background.data,
    overlayUrl: combinedPoiTilesetUrl,
    backgroundLayerPresent: Boolean(map.getLayer(BACKGROUND_LAYER_ID)),
    poiLayerPresent: Boolean(map.getLayer(POI_LAYER_ID)),
    refinementState: document.body.dataset.tileRefinementState ?? null,
    traversalState: document.body.dataset.tileTraversalState ?? null,
    background: diagnosticTilesetSnapshot(backgroundTileset),
    highlighted: diagnosticTilesetSnapshot(poiTileset),
  });

  const setDiagnosticTileTraversal = (loadTiles) => {
    setTileTraversal(loadTiles === true);
    return diagnosticSnapshot();
  };

  return {
    destroy,
    diagnosticSnapshot,
    finishInitialViewTracking,
    getInitialViewStatus,
    isBackgroundViewLoaded,
    reconcile,
    setDiagnosticTileTraversal,
    setSelectedPoi,
    start,
  };
}
