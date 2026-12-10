import "./style.css";

import { installMapErrorReporting } from "./activity-scenes/map-error-reporting.js";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { addEsplanadePerformanceScene } from "./activity-scenes/esplanade-performance";
import { addRestaurantExplorer } from "./activity-scenes/restaurant-explorer";
import { addPlanBuilder } from "./activity-scenes/plan-builder";
import { PLAN_UI_ENABLED } from "./activity-scenes/plan-feature.js";
import { resetSavedMapView } from "./activity-scenes/map-initial-state";
import { dismissOpenOverlaysFromMapClick } from "./activity-scenes/overlay-coordinator";
import { loadPublicSnapshot } from "./activity-scenes/shared/api-client.js";
import { withRequestDeadline } from "./activity-scenes/shared/request-deadline.js";
import { createSnapshotStatus } from "./activity-scenes/snapshot-status.js";
import { attachMapNotice } from "./activity-scenes/shared/map-notice-stack.js";
import {
  createExperienceIntro,
  createForegroundClock,
  getInitialSceneFailure,
} from "./activity-scenes/experience-intro.js";
import {
  createMapWithStartupErrors,
  mapStartupFailureCode,
  showMapStartupFailure,
} from "./activity-scenes/map-startup-error.js";
import { createEventDiscoveryView } from "./activity-scenes/events/event-discovery-view.js";
import { createFeatureTour } from "./activity-scenes/feature-tour.js";
import { createAssistantController } from "./activity-scenes/assistant/assistant-controller.js";
import { resolveVoiceUiEnabled } from "./activity-scenes/assistant/voice-ui-policy.js";
import { createApplicationActionControls } from "./activity-scenes/assistant/actions/application-actions.js";
import { createRuntimeActionDispatcher } from "./activity-scenes/assistant/runtime-action-dispatcher.js";
import { createDiscoveryAreaLayerManager } from "./map-layers/discovery-area-layers.js";
import discoveryAreasUrl from "./data/discovery-areas.geojson?url";
import transitContextUrl from "./data/transit-context.geojson?url";
import buildingAssetRelease from "./data/building-asset-release.json";
import { selectBuildingAssetUrls } from "./activity-scenes/building-asset-selection.js";
import { createLocationController } from "./activity-scenes/location/location-controller.js";
import {
  createLocationModel,
  resolveCoarseAreaFromFeatures,
} from "./activity-scenes/location/location-model.js";
import { createLocationContextLayerManager } from "./map-layers/location-context-layers.js";
import { createTransitContextLayerManager } from "./map-layers/transit-context-layers.js";
import { resolveCandidateEnvelopeAreas } from "./activity-scenes/assistant/candidate-area-resolution.js";
import {
  loadLocalBuildingAssetManifest,
  planLocalOverlaySnapshotReconcile,
} from "./activity-scenes/local-building-assets.js";

const INITIAL_CAMERA = {
  center: [103.857897, 1.285844],
  zoom: 15.3,
  pitch: 45,
  bearing: -30,
};
const EXPLORE_CAMERA = {
  center: [103.8559, 1.2892],
  zoom: 16.7,
  pitch: 45,
  bearing: -30,
};
const DISCOVERY_MAP_STALL_MS = 40_000;
const DISCOVERY_MAP_MAX_WAIT_MS = 90_000;
// Snapshot metadata and the parallel catalogue requests have separate deadlines.
const DISCOVERY_INTRO_TIMEOUT_MS = DISCOVERY_MAP_MAX_WAIT_MS + 25_000;
const DISCOVERY_MAP_POLL_MS = 120;
const VOICE_UI_ENABLED = resolveVoiceUiEnabled({
  configuredValue: import.meta.env.VITE_VOICE_UI_ENABLED,
  development: import.meta.env.DEV,
});
const RESTAURANT_UI_ENABLED =
  import.meta.env.VITE_RESTAURANT_UI_ENABLED === "true";

function normalizeInjectedActivityFixture(snapshot) {
  const canonical = snapshot.activities?.records ?? snapshot.activities;
  if (Array.isArray(canonical))
    return { landmarks: snapshot.landmarks ?? [], activities: canonical };
  const activities = new Map();
  const landmarks = (snapshot.landmarks ?? []).map((landmark) => {
    const activityRefs = [];
    for (const event of landmark.events ?? []) {
      const activityId =
        event.activityId ??
        event.parentActivityId ??
        event.parentListingId ??
        `activity:${event.id}`;
      const sessionId = `session:${activityId}`;
      const venueGroupId = `venue-group:${activityId}:${landmark.id}`;
      const activity = activities.get(activityId) ?? {
        schemaVersion: "1.0",
        activityId,
        title: event.title,
        description: event.description ?? null,
        artworkUrl: event.artworkUrl ?? null,
        category: event.category ?? null,
        organizer: event.organizer ?? null,
        price: event.price ?? null,
        lifecycleState: event.lifecycleState ?? "active",
        freshness: event.freshness ?? "current",
        sources: [],
        sessions: [
          {
            sessionId,
            schedule: event.schedule ?? {
              kind: "exact",
              start: event.startsAt ?? null,
              end: event.endsAt ?? null,
              displayText: event.dateText ?? null,
            },
            availability: event.availability ?? "unknown",
            venueGroupIds: [],
          },
        ],
        venueGroups: [],
        sourceOffers: [],
        scheduleSummary: {
          kind: event.schedule?.kind ?? "exact",
          label:
            event.schedule?.displayText ??
            event.dateText ??
            "Schedule unavailable",
          sessionCount: 1,
        },
      };
      const session = activity.sessions[0];
      if (!session.venueGroupIds.includes(venueGroupId))
        session.venueGroupIds.push(venueGroupId);
      if (
        !activity.venueGroups.some(
          (group) => group.venueGroupId === venueGroupId,
        )
      )
        activity.venueGroups.push({
          venueGroupId,
          activityId,
          label: event.venue ?? landmark.label,
          address: event.address ?? null,
          publicPlacement: "mapped",
          mappingStatus: "approved",
          approvedLocationId: landmark.id,
          coordinates: landmark.anchor,
          sessionIds: [sessionId],
        });
      activities.set(activityId, activity);
      activityRefs.push({ activityId, venueGroupIds: [venueGroupId] });
    }
    const { events: _events, ...publicLandmark } = landmark;
    return { ...publicLandmark, activityRefs };
  });
  for (const event of snapshot.offMapEvents ?? snapshot.events?.offMap ?? []) {
    const activityId =
      event.activityId ??
      event.parentActivityId ??
      event.parentListingId ??
      `activity:${event.id}`;
    const sessionId = `session:${activityId}`;
    const venueGroupId = `venue-group:${activityId}:off-map`;
    activities.set(activityId, {
      schemaVersion: "1.0",
      activityId,
      title: event.title,
      description: event.description ?? null,
      artworkUrl: event.artworkUrl ?? null,
      category: event.category ?? null,
      organizer: event.organizer ?? null,
      price: event.price ?? null,
      lifecycleState: event.lifecycleState ?? "active",
      freshness: event.freshness ?? "current",
      sources: [],
      sessions: [
        {
          sessionId,
          schedule: event.schedule ?? {
            kind: "unverified",
            start: null,
            end: null,
            displayText: event.dateText ?? null,
          },
          availability: event.availability ?? "unknown",
          venueGroupIds: [venueGroupId],
        },
      ],
      venueGroups: [
        {
          venueGroupId,
          activityId,
          label: event.venue ?? "Location TBA",
          address: event.address ?? null,
          publicPlacement: "off_map",
          mappingStatus: event.mappingStatus ?? "not_required",
          approvedLocationId: null,
          coordinates: null,
          sessionIds: [sessionId],
          offMapSubtype: event.offMapSubtype ?? "geometry_unavailable",
        },
      ],
      sourceOffers: [],
      scheduleSummary: {
        kind: event.schedule?.kind ?? "unverified",
        label:
          event.schedule?.displayText ??
          event.dateText ??
          "Schedule unavailable",
        sessionCount: 1,
      },
    });
  }
  return { landmarks, activities: [...activities.values()] };
}

async function bootstrapApplication() {
  const queryParams = new URLSearchParams(window.location.search);
  const legacyMapView = queryParams.get("view") === "map";
  let performanceVariant = null;
  if (
    queryParams.get("performanceDiagnostics") === "1" &&
    queryParams.has("performanceVariant")
  ) {
    const { requestedPerformanceVariant } =
      await import("./activity-scenes/performance-diagnostic-variants.js");
    performanceVariant = requestedPerformanceVariant(window.location.search);
  }
  const bypassIntroForE2E = import.meta.env.VITE_AMBLE_E2E_BYPASS_INTRO === "1";
  resetSavedMapView({ preserve: bypassIntroForE2E });
  const hasInitialCameraHash = Boolean(window.location.hash);
  let buildingHighlights = null;
  let map = null;
  let sharedActionDispatch = null;
  const gateDiscoveryStartup = !legacyMapView && !bypassIntroForE2E;
  const discoveryClock = gateDiscoveryStartup ? createForegroundClock() : null;
  let discoveryView = null;
  let discoveryIntroEntered = false;
  let discoveryListReady = false;
  let discoveryListFailure = null;
  let discoveryMapStartup = "idle";
  let discoveryMapFailure = null;
  const featureTour = createFeatureTour({
    executeCapability: (actionId, argumentsValue) =>
      sharedActionDispatch?.(actionId, argumentsValue),
  });
  const experienceIntro = createExperienceIntro({
    skip: bypassIntroForE2E,
    ...(gateDiscoveryStartup
      ? {
          sceneReady: () =>
            discoveryListReady &&
            (discoveryView.getMode() !== "wide" ||
              discoveryOpeningMapIsReady()),
          sceneFailure: () =>
            discoveryListFailure ??
            (discoveryView?.getMode() === "wide"
              ? discoveryMapFailure
              : null) ??
            getInitialSceneFailure(),
          recheckWhileReady: true,
          loadingTimeoutMs: DISCOVERY_INTRO_TIMEOUT_MS,
          loadingNow: discoveryClock.now,
          onComplete: () => {
            discoveryIntroEntered = true;
            if (discoveryView.isMapVisible() && discoveryMapStartup === "ready")
              buildingHighlights?.finishInitialViewTracking();
            discoveryView.element.inert = false;
            discoveryView.element.removeAttribute("aria-hidden");
            const focusTarget =
              discoveryView.getMode() === "wide"
                ? map?.getCanvas()
                : discoveryView.element.querySelector(
                    "#event-discovery-heading",
                  );
            focusTarget?.focus({ preventScroll: true });
          },
        }
      : {}),
    onEnter: () => {
      if (gateDiscoveryStartup) return;
      if (!map || hasInitialCameraHash) {
        window.setTimeout(() => featureTour.start(), 850);
        return;
      }
      const reduceMotion = window.matchMedia?.(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      let tourStarted = false;
      const startTour = () => {
        if (tourStarted) return;
        tourStarted = true;
        featureTour.start();
      };
      map.once("moveend", startTour);
      map.easeTo({ ...EXPLORE_CAMERA, duration: reduceMotion ? 0 : 5_000 });
      window.setTimeout(startTour, reduceMotion ? 850 : 5_300);
    },
  });
  const injectedSnapshot = globalThis.__EVENT_PIPELINE_SNAPSHOT__;
  let activeSnapshot = null;
  let approvedPois = [];
  let approvedLandmarks = [];
  let approvedActivities = [];
  let discoveryAreaAsset = { type: "FeatureCollection", features: [] };
  let transitContextAsset = { type: "FeatureCollection", features: [] };
  const loadContextAsset = async (url) => {
    try {
      return await withRequestDeadline(
        async (signal) => {
          const response = await fetch(url, { signal });
          return response.ok ? await response.json() : null;
        },
        { timeoutMs: 6_000 },
      );
    } catch {
      return null;
    }
  };
  let contextNotice = null;
  let contextNoticesActive = true;
  const discoveryAreasPromise = loadContextAsset(discoveryAreasUrl).then(
    (areas) => {
      if (areas) discoveryAreaAsset = areas;
    },
  );
  const snapshotStatus = createSnapshotStatus();
  if (queryParams.has("emptyApprovedSnapshot")) {
    document.body.dataset.snapshotState = "empty-test-fixture";
  } else if (injectedSnapshot) {
    const injectedActivities =
      normalizeInjectedActivityFixture(injectedSnapshot);
    approvedPois = injectedSnapshot.pois ?? [];
    approvedLandmarks = injectedActivities.landmarks;
    approvedActivities = injectedActivities.activities;
    document.body.dataset.snapshotState = injectedSnapshot.stale
      ? "potentially-outdated"
      : "injected-test-fixture";
    if (injectedSnapshot.snapshotId)
      document.body.dataset.snapshotId = injectedSnapshot.snapshotId;
    snapshotStatus.update({
      state: injectedSnapshot.stale ? "stale" : "fresh",
      fetchedAt: injectedSnapshot.publishedAt,
    });
  } else {
    try {
      activeSnapshot = await loadPublicSnapshot();
      approvedPois = activeSnapshot.pois;
      approvedLandmarks = activeSnapshot.landmarks;
      approvedActivities = activeSnapshot.activities?.records ?? [];
      document.body.dataset.snapshotState = activeSnapshot.stale
        ? "potentially-outdated"
        : "fresh";
      document.body.dataset.snapshotId = activeSnapshot.metadata.snapshotId;
      snapshotStatus.update({
        state: activeSnapshot.stale ? "stale" : "fresh",
        fetchedAt: activeSnapshot.metadata.publishedAt,
      });
    } catch (error) {
      discoveryListFailure = error.code ?? "snapshot_unavailable";
      document.body.dataset.snapshotState = "unavailable";
      document.body.dataset.snapshotError =
        error.code ?? "snapshot_unavailable";
      snapshotStatus.update({ state: "unavailable" });
    }
  }
  const mapScenes = [];
  let eventSceneController = null;
  let performanceVariantController = null;
  let startMapPromise = null;
  let mapStartRevision = 0;
  let canStartMap = false;
  let mapCanvas = null;
  let savedDiscoveryCamera = null;
  let mapErrorNotice = null;
  let mapStartupTimer = null;
  let mapMarkersMounted = false;
  let assetManifest = null;
  discoveryView = legacyMapView
    ? null
    : createEventDiscoveryView({
        root: document.body,
        mapElement: document.getElementById("map"),
        onQueryChange: (query) => eventSceneController?.setTitleQuery(query),
        onSelectRow: (row, trigger) =>
          eventSceneController?.selectDiscoveryRow(row, trigger),
        onResetFilters: () =>
          eventSceneController?.dispatch("event.clearfilters"),
        onModeChange: (mode) => {
          eventSceneController?.refreshDiscoveryMode();
          if (gateDiscoveryStartup && mode !== "wide" && discoveryListReady) {
            if (discoveryMapFailure)
              experienceIntro.resumeAfterFailure(discoveryMapFailure);
            experienceIntro.resumeAfterFailure("interface_loading_timeout");
          }
          if (mode === "phone") disposeMap(map);
          else if (canStartMap && shouldStartMap()) ensureMap();
          if (gateDiscoveryStartup) experienceIntro.recheck();
        },
        onMapVisibilityChange: (visible) => {
          if (!canStartMap) return;
          if (visible) {
            map?.resize();
            ensureMap();
          } else {
            stopMapStartupWatch();
            if (!discoveryIntroEntered && discoveryMapStartup === "ready")
              discoveryMapStartup = "idle";
          }
        },
        onMapRetry: () => {
          if (discoveryMapStartup !== "failed") return;
          discoveryMapFailure = null;
          discoveryMapStartup = "idle";
          ensureMap();
        },
        onZoomIn: () => map?.zoomIn({ duration: mapZoomDuration() }),
        onZoomOut: () => map?.zoomOut({ duration: mapZoomDuration() }),
      });
  if (gateDiscoveryStartup) {
    discoveryView.element.inert = true;
    discoveryView.element.setAttribute("aria-hidden", "true");
  }
  const mapZoomDuration = () =>
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 300;
  const locationController = createLocationController({
    model: createLocationModel({
      resolveCoarseArea: (coordinates) =>
        resolveCoarseAreaFromFeatures(coordinates, discoveryAreaAsset),
    }),
  });
  const areaIdOf = ({ event, landmark }) => {
    const explicit = event?.areaId || landmark?.areaId || landmark?.subzoneId;
    if (explicit) return explicit;
    const source = event?.coordinates || landmark?.anchor;
    return resolveCoarseAreaFromFeatures(
      Array.isArray(source) ? source : [source?.lng, source?.lat],
      discoveryAreaAsset,
    );
  };
  if (discoveryView?.getMode() !== "phone") await discoveryAreasPromise;
  const initialDiscoveryAreaAsset = discoveryAreaAsset;
  if (performanceVariant?.workloads.interface !== false) {
    const eventScenes = addEsplanadePerformanceScene(null, {
      landmarks: approvedLandmarks,
      activities: approvedActivities,
      locationController,
      discoveryAreaAsset,
      areaIdOf,
      discoveryView,
      onLandmarkSelected: (landmarkId) =>
        buildingHighlights?.setSelectedPoi(landmarkId),
      diagnosticWorkloads: performanceVariant?.workloads ?? null,
    });
    eventSceneController = eventScenes.find(
      ({ id }) => id === "landmark-event-pills",
    );
    if (discoveryView && eventSceneController) {
      discoveryListReady = !discoveryListFailure;
      if (!gateDiscoveryStartup) {
        document.body.dataset.interfaceUsableAt = String(performance.now());
        document.body.dataset.interfaceUsable = "true";
      }
    }
    void discoveryAreasPromise.then(() => {
      if (
        contextNoticesActive &&
        discoveryAreaAsset !== initialDiscoveryAreaAsset
      )
        eventSceneController?.refreshDiscoveryAreas();
    });
  }

  const builtInPoiTilesets = [
    {
      id: "esplanade",
      label: "esplanade-complex",
      data: "poi-tiles/esplanade/tileset.json",
    },
    {
      id: "artscience",
      label: "artscience-museum",
      data: "poi-tiles/artscience/tileset.json",
    },
    {
      id: "the-star",
      label: "the-star",
      data: "poi-tiles/the-star/tileset.json",
    },
  ];
  const composePoiTilesets = (landmarks, pois) => {
    const ids = new Set(landmarks.map(({ id }) => id));
    const anchors = new Map(landmarks.map(({ id, anchor }) => [id, anchor]));
    return [
      ...new Map(
        [
          ...builtInPoiTilesets.filter(({ id }) => ids.has(id)),
          ...pois.map(({ id, label, data }) => ({ id, label, data })),
        ].map((poi) => [poi.id, { ...poi, anchor: anchors.get(poi.id) }]),
      ).values(),
    ];
  };
  let poiTilesets = composePoiTilesets(approvedLandmarks, approvedPois);
  const dismissPanelsFromMap = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    dismissOpenOverlaysFromMapClick(event);
  };
  async function startMap(revision) {
    const transitContextPromise = loadContextAsset(transitContextUrl);
    const [
      { AmbientLight, DirectionalLight, LightingEffect },
      maplibregl,
      { createBuildingHighlightLayerManager },
    ] = await Promise.all([
      import("@deck.gl/core"),
      import("maplibre-gl"),
      import("./map-layers/building-highlight-layers"),
    ]);
    if (
      revision !== mapStartRevision ||
      !shouldStartMap() ||
      !contextNoticesActive
    )
      return false;
    // Vite bundles the worker's shared ESM imports with this URL.
    maplibregl.setWorkerUrl(maplibreWorkerUrl);
    const localBuildingAssets = await loadLocalBuildingAssetManifest({
      enabled:
        import.meta.env.DEV &&
        import.meta.env.VITE_LOCAL_BUILDING_ASSETS === "1",
      manifestUrl:
        import.meta.env.VITE_LOCAL_BUILDING_ASSET_MANIFEST_URL || undefined,
    });
    document.body.dataset.localBuildingAssetState = localBuildingAssets.state;
    document.body.dataset.localBuildingAssetObservedState =
      localBuildingAssets.observedState ?? "";
    document.body.dataset.localBuildingAssetError =
      localBuildingAssets.error ?? "";
    document.body.dataset.localBuildingAssetManifestUrl =
      localBuildingAssets.url ?? "";
    const offlineE2eMap = import.meta.env.VITE_AMBLE_E2E_OFFLINE_MAP === "1";
    const { background: tilesetUrl, overlays: poiTilesetUrl } =
      selectBuildingAssetUrls({
        release: buildingAssetRelease,
        snapshot: injectedSnapshot,
        activeMetadata: activeSnapshot?.metadata,
        regionalBackground: gateDiscoveryStartup,
        geometryFixture:
          import.meta.env.VITE_AMBLE_E2E_GEOMETRY_FIXTURE === "1",
      });
    assetManifest =
      injectedSnapshot?.buildingAssetManifest ?? localBuildingAssets.manifest;
    if (
      revision !== mapStartRevision ||
      !shouldStartMap() ||
      !contextNoticesActive
    )
      return false;
    const optimizedTilesMemoryMb = 192;
    const baseMapSource = offlineE2eMap
      ? {
          type: "geojson",
          data: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                properties: {},
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [-180, -85],
                      [180, -85],
                      [180, 85],
                      [-180, 85],
                      [-180, -85],
                    ],
                  ],
                },
              },
            ],
          },
        }
      : {
          type: "raster",
          tiles: [
            "https://a.basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}.png",
            "https://b.basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}.png",
            "https://c.basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}.png",
            "https://d.basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}.png",
          ].map((url) => {
            const key = import.meta.env.VITE_CARTO_BASEMAP_API_KEY?.trim();
            return key ? `${url}?key=${encodeURIComponent(key)}` : url;
          }),
          tileSize: 256,
          attribution:
            '<a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> / <a href="https://carto.com/attributions">CARTO</a> / <a href="https://www.sla.gov.sg/">SLA</a> / <a href="https://www.onemap.gov.sg/legal/termsofuse.html">OneMap</a>',
        };

    const mapOptions = {
      container: "map",
      attributionControl: false,
      style: {
        version: 8,
        glyphs: offlineE2eMap
          ? "/__fixture-fonts/{fontstack}/{range}.pbf"
          : "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
        sources: {
          "carto-voyager-nolabels": baseMapSource,
        },
        layers: [
          {
            id: "carto-voyager-nolabels",
            type: offlineE2eMap ? "fill" : "raster",
            source: "carto-voyager-nolabels",
            paint: offlineE2eMap
              ? { "fill-color": "#eef1ed" }
              : {
                  // Keep the raster ground locked to continuously rendered 3D geometry
                  // instead of crossfading between integer tile zoom levels.
                  "raster-fade-duration": 0,
                },
          },
        ],
      },
      minZoom: 8,
      minPitch: 45,
      maxPitch: 45,
      canvasContextAttributes: { antialias: true },
      renderWorldCopies: false,
      hash: true,
      ...(savedDiscoveryCamera ?? INITIAL_CAMERA),
    };
    map = window._map = createMapWithStartupErrors(maplibregl, mapOptions, {
      onContainerReplaced: discoveryView?.replaceMapElement,
    });
    installMapErrorReporting(map);
    globalThis.__performanceDiagnostics?.attachMap?.(map);
    document.body.dataset.mapInitialized = "true";
    document.body.dataset.mapInitializedAt = String(performance.now());

    mapCanvas = map.getCanvas();
    mapCanvas.addEventListener("click", dismissPanelsFromMap);

    map.dragRotate.enable();
    map.touchZoomRotate.enableRotation();
    document.body.dataset.mouseRotation = "enabled";

    const ambientLight = new AmbientLight({
      intensity: 5.5,
    });

    const directionalLight1 = new DirectionalLight({
      color: [235, 238, 238],
      intensity: 3.2,
      direction: [0, -1, 0.1],
    });

    const directionalLight2 = new DirectionalLight({
      color: [235, 238, 238],
      intensity: 1.4,
      direction: [0, 1, 0.1],
    });

    const lightingEffect = new LightingEffect({
      ambientLight,
      directionalLight1,
      directionalLight2,
    });

    buildingHighlights = createBuildingHighlightLayerManager({
      assetManifest,
      trackInitialView: gateDiscoveryStartup,
      background: {
        data: assetManifest?.background?.url ?? tilesetUrl,
        maximumMemoryUsage: optimizedTilesMemoryMb,
      },
      lightingEffect,
      map,
      backgroundScreenSpaceError:
        injectedSnapshot?.backgroundScreenSpaceError ?? 8,
      pois: poiTilesets,
      poiTilesetUrl: assetManifest?.overlays?.url ?? poiTilesetUrl,
      diagnosticWorkloads: performanceVariant?.workloads ?? null,
    });
    const dockActivityActions = () => {
      const controls = document.querySelector(
        ".landmark-event-search__controls",
      );
      const restaurantButton = document.getElementById(
        "restaurant-search-button",
      );
      const planButton = document.getElementById("plan-builder-button");
      if (!controls || !planButton) return;

      const actions = document.createElement("div");
      actions.className = "landmark-event-search__actions";
      actions.setAttribute("aria-label", "Map actions");
      if (restaurantButton) actions.append(restaurantButton);
      actions.append(planButton);
      controls.appendChild(actions);
    };

    const addOverlayLayers = () => {
      if (!map.getSource("water-overlay")) {
        map.addSource("water-overlay", {
          type: "geojson",
          data: "data/water.geojson",
        });
      }

      if (!map.getSource("parks-overlay")) {
        map.addSource("parks-overlay", {
          type: "geojson",
          data: "data/parks.geojson",
        });
      }

      if (!map.getLayer("water-overlay-fill")) {
        map.addLayer({
          id: "water-overlay-fill",
          type: "fill",
          source: "water-overlay",
          filter: ["==", ["geometry-type"], "Polygon"],
          paint: {
            "fill-antialias": true,
            "fill-color": "#66c5d5",
            "fill-opacity": [
              "interpolate",
              ["linear"],
              ["zoom"],
              10,
              0.38,
              14,
              0.5,
              18,
              0.62,
            ],
          },
        });
      }

      if (!map.getLayer("parks-overlay-fill")) {
        map.addLayer({
          id: "parks-overlay-fill",
          type: "fill",
          source: "parks-overlay",
          filter: ["==", ["geometry-type"], "Polygon"],
          paint: {
            "fill-antialias": true,
            "fill-color": "#65b96f",
            "fill-opacity": [
              "interpolate",
              ["linear"],
              ["zoom"],
              10,
              0.32,
              14,
              0.48,
              18,
              0.58,
            ],
          },
        });
      }

      if (!map.getLayer("water-overlay-line")) {
        map.addLayer({
          id: "water-overlay-line",
          type: "line",
          source: "water-overlay",
          filter: ["==", ["geometry-type"], "LineString"],
          paint: {
            "line-color": "#3eb3c9",
            "line-opacity": 0.72,
            "line-width": [
              "interpolate",
              ["linear"],
              ["zoom"],
              10,
              0.8,
              14,
              1.8,
              18,
              4,
            ],
          },
        });
      }

      if (!map.getLayer("parks-overlay-line")) {
        map.addLayer({
          id: "parks-overlay-line",
          type: "line",
          source: "parks-overlay",
          filter: ["==", ["geometry-type"], "LineString"],
          paint: {
            "line-color": "#3e9650",
            "line-opacity": 0.52,
            "line-width": [
              "interpolate",
              ["linear"],
              ["zoom"],
              10,
              0.6,
              14,
              1.4,
              18,
              3,
            ],
          },
        });
      }

      document.body.dataset.overlayLayersLoaded = "true";
      document.body.dataset.overlayLayersLoadedAt = String(performance.now());
    };

    const currentMap = map;
    const activateMap = async () => {
      document.body.dataset.mapLoaded = "true";
      addOverlayLayers();
      // Geometry and optional geographic context load in parallel, never serially.
      buildingHighlights.start();
      const [transitContext] = await Promise.all([
        transitContextPromise,
        discoveryAreasPromise,
      ]);
      if (!contextNoticesActive || map !== currentMap) return;
      eventSceneController?.attachMap(currentMap, discoveryAreaAsset);
      mapMarkersMounted = Boolean(eventSceneController);
      if (transitContext) transitContextAsset = transitContext;
      document.body.dataset.mapContextState =
        discoveryAreaAsset.features.length && transitContext
          ? "ready"
          : "unavailable";
      document.getElementById("map-context-status")?.__mapNotice?.destroy();
      contextNotice = null;
      if (
        contextNoticesActive &&
        (!discoveryAreaAsset.features.length || !transitContext)
      ) {
        const notice = document.createElement("p");
        notice.id = "map-context-status";
        notice.className = "map-context-notice";
        notice.setAttribute("role", "status");
        notice.textContent =
          "Some area or transit information couldn't load. Reload to try again.";
        contextNotice = attachMapNotice(notice);
      }

      const start = async () => {
        const discoveryAreaLayers = createDiscoveryAreaLayerManager({
          map,
          featureCollection: discoveryAreaAsset,
          beforeLayerId: "buildings-3d",
          reducedMotion: window.matchMedia?.("(prefers-reduced-motion: reduce)")
            .matches,
        });
        discoveryAreaLayers.start();
        window._discoveryAreaLayers = discoveryAreaLayers;
        mapScenes.push({
          id: "discovery-area-layers",
          finalize: () => {
            discoveryAreaLayers.destroy();
            delete window._discoveryAreaLayers;
          },
        });
        const locationLayers = createLocationContextLayerManager({
          map,
          beforeLayerId: "buildings-3d",
          reducedMotion: window.matchMedia?.("(prefers-reduced-motion: reduce)")
            .matches,
        });
        const transitLayers = createTransitContextLayerManager({
          map,
          featureCollection: transitContextAsset,
          beforeLayerId: "buildings-3d",
          reducedMotion: window.matchMedia?.("(prefers-reduced-motion: reduce)")
            .matches,
        });
        locationLayers.start();
        transitLayers.start();
        const unsubscribeLocationLayers = locationController.subscribe(
          (snapshot) => locationLayers.reconcile(snapshot),
        );
        if (!locationController.startWatch())
          void locationController.requestLocation();
        mapScenes.push({
          id: "location-context-layers",
          finalize: () => {
            unsubscribeLocationLayers();
            locationLayers.destroy();
            transitLayers.destroy();
          },
        });
        const restaurantController = RESTAURANT_UI_ENABLED
          ? addRestaurantExplorer(map)
          : null;
        const planningController = PLAN_UI_ENABLED
          ? addPlanBuilder({ map, locationController })
          : null;
        if (restaurantController) mapScenes.push(restaurantController);
        if (planningController) mapScenes.push(planningController);
        let applicationControls = null;
        let assistantController = null;
        const mapGuidanceController = null;
        sharedActionDispatch = createRuntimeActionDispatcher({
          map,
          initialCamera: INITIAL_CAMERA,
          featureTour,
          experienceIntro,
          eventController: eventSceneController,
          restaurantController,
          planningController,
          locationController,
          locationLayers,
          transitLayers,
          discoveryAreaLayers,
          applicationControls: () => applicationControls,
          invokeConnector: (actionId, argumentsValue) => {
            if (
              !assistantController ||
              (!actionId.startsWith("map.") &&
                !actionId.startsWith("event.") &&
                !actionId.startsWith("navigation.") &&
                !actionId.startsWith("plan.") &&
                !actionId.startsWith("restaurant.") &&
                !actionId.startsWith("tour."))
            )
              return null;
            return assistantController.executeCapability(
              actionId,
              argumentsValue,
            );
          },
        });
        const dispatchRegisteredCapability = (actionId, argumentsValue) =>
          sharedActionDispatch(actionId, argumentsValue);
        restaurantController?.setDirectActionDispatcher?.(
          dispatchRegisteredCapability,
        );
        planningController?.setDirectActionDispatcher?.(
          dispatchRegisteredCapability,
        );
        applicationControls = createApplicationActionControls({
          dispatch: dispatchRegisteredCapability,
        });
        mapScenes.push(applicationControls);
        assistantController = createAssistantController({
          voiceUiEnabled: VOICE_UI_ENABLED,
          getCandidateEnvelope: () =>
            globalThis.__ASSISTANT_APPROVED_CANDIDATES__ || {
              schemaVersion: "1.0",
              sourceSnapshotId:
                document.body.dataset.snapshotId || "in-memory-current",
              generatedAt: new Date().toISOString(),
              ...resolveCandidateEnvelopeAreas(
                {
                  candidates: [
                    ...(eventSceneController?.getApprovedCandidates?.() || []),
                    ...(restaurantController?.getCandidates?.() || []),
                    ...(planningController?.getApprovedCandidates?.() || []),
                  ],
                },
                discoveryAreaAsset,
              ),
              sources: [],
            },
          onSelectCandidate: (candidateId) => {
            if (candidateId.startsWith("event:"))
              eventSceneController?.selectCandidate?.(candidateId);
            else if (candidateId.startsWith("restaurant:"))
              restaurantController?.selectCandidate?.(candidateId);
            else planningController?.selectCandidate?.(candidateId);
          },
          map,
          areaLayerManager: discoveryAreaLayers,
          locationLayers,
          transitLayers,
          eventController: eventSceneController,
          restaurantController,
          planningController,
          featureTour,
          mapGuidanceController,
          experienceIntro,
          getTransitStations: () => transitLayers.getStations?.() || [],
          locationController,
          dispatchAction: sharedActionDispatch,
        });
        mapScenes.push(assistantController);
        if (
          queryParams.get("performanceDiagnostics") === "1" &&
          queryParams.has("performanceVariant")
        ) {
          const { installPerformanceVariantController } =
            await import("./activity-scenes/performance-diagnostic-variants.js");
          if (map !== currentMap) return;
          performanceVariantController = installPerformanceVariantController({
            map,
            buildingHighlights,
            eventScene: eventSceneController,
            search: window.location.search,
          });
        }
        if (legacyMapView) dockActivityActions();
      };

      await start();
    };
    currentMap.once("load", () => {
      void activateMap().catch((error) => {
        if (map !== currentMap) return;
        if (gateDiscoveryStartup && discoveryMapStartup !== "ready")
          failDiscoveryMap(mapStartupFailureCode(error));
        console.error("Amble could not finish starting the map.", error);
      });
    });

    if (gateDiscoveryStartup) {
      const handleOpeningViewportChange = () => {
        if (map === currentMap) invalidateOpeningMapView();
      };
      currentMap.on("movestart", handleOpeningViewportChange);
      currentMap.on("resize", handleOpeningViewportChange);
      currentMap.on("webglcontextlost", () =>
        queueMicrotask(() => {
          if (
            map === currentMap &&
            (discoveryMapStartup !== "ready" || !discoveryIntroEntered)
          ) {
            failDiscoveryMap("map_graphics_context_lost");
          }
        }),
      );
    }
    currentMap.once("remove", () => {
      if (map !== currentMap) return;
      if (legacyMapView) cleanupAppLayers({ mapRemoved: true });
      else disposeMap(currentMap, { remove: false });
    });
    if (!gateDiscoveryStartup) document.body.dataset.mapState = "available";
    mapErrorNotice?.remove();
    mapErrorNotice = null;
    return true;
  }

  function shouldStartMap() {
    if (
      gateDiscoveryStartup &&
      (discoveryListFailure || discoveryMapStartup === "failed")
    )
      return false;
    return (
      legacyMapView ||
      (bypassIntroForE2E && discoveryView.getMode() !== "phone") ||
      discoveryView.isMapVisible()
    );
  }

  function stopMapStartupWatch() {
    if (mapStartupTimer !== null) clearInterval(mapStartupTimer);
    mapStartupTimer = null;
  }

  function failDiscoveryMap(reason) {
    discoveryMapStartup = "failed";
    discoveryMapFailure = reason;
    document.body.dataset.mapState = "unavailable";
    discoveryView.setMapStartup("failed", reason);
    disposeMap(map, { preserveStartupFailure: true });
    queueMicrotask(experienceIntro.recheck);
  }

  function invalidateOpeningMapView() {
    if (discoveryIntroEntered || discoveryMapStartup !== "ready") return;
    discoveryMapStartup = "idle";
    if (discoveryView.isMapVisible()) watchDiscoveryMapStartup();
    queueMicrotask(experienceIntro.recheck);
  }

  function discoveryOpeningMapIsReady() {
    if (discoveryMapStartup !== "ready") return false;
    const geometry = buildingHighlights?.getInitialViewStatus();
    if (geometry === "ready") return true;
    if (geometry === "failed") failDiscoveryMap("map_geometry_failed");
    else invalidateOpeningMapView();
    return false;
  }

  function watchDiscoveryMapStartup() {
    if (mapStartupTimer !== null || discoveryMapStartup === "ready") return;
    discoveryMapStartup = "loading";
    document.body.dataset.mapState = "loading";
    discoveryView.setMapStartup("loading");
    const { dataset } = document.body;
    const mapLoadProgress = () =>
      [
        dataset.mapInitializedAt,
        dataset.mapLoaded,
        dataset.tilesetLoadedAt,
        dataset.poiCombinedTilesetLoaded,
        dataset.tileLoadCount,
        dataset.poiTileLoadCount,
      ].join(":");
    const startedAt = discoveryClock.now();
    let lastProgressAt = startedAt;
    let previousProgress = mapLoadProgress();
    mapStartupTimer = setInterval(() => {
      const geometry = buildingHighlights?.getInitialViewStatus();
      if (geometry === "failed") {
        failDiscoveryMap("map_geometry_failed");
      } else if (mapMarkersMounted && geometry === "ready") {
        stopMapStartupWatch();
        discoveryMapStartup = "ready";
        discoveryView.setMapStartup("ready");
        if (discoveryIntroEntered)
          buildingHighlights.finishInitialViewTracking();
        document.body.dataset.mapState = "available";
        document.body.dataset.mapStartupReadyAt = String(performance.now());
      } else {
        const now = discoveryClock.now();
        const progress = mapLoadProgress();
        if (progress !== previousProgress) {
          previousProgress = progress;
          lastProgressAt = now;
        }
        if (
          now - lastProgressAt >= DISCOVERY_MAP_STALL_MS ||
          now - startedAt >= DISCOVERY_MAP_MAX_WAIT_MS
        ) {
          failDiscoveryMap("map_loading_timeout");
        }
      }
    }, DISCOVERY_MAP_POLL_MS);
  }

  function ensureMap() {
    if (!shouldStartMap()) return;
    if (gateDiscoveryStartup) watchDiscoveryMapStartup();
    if (!startMapPromise) {
      const revision = ++mapStartRevision;
      startMapPromise = startMap(revision)
        .then((started) => {
          if (!started && revision === mapStartRevision) startMapPromise = null;
        })
        .catch((error) => {
          if (revision !== mapStartRevision) return;
          startMapPromise = null;
          if (discoveryView?.getMode() === "phone") return;
          if (gateDiscoveryStartup) {
            failDiscoveryMap(mapStartupFailureCode(error));
          } else {
            disposeMap(map);
            document.body.dataset.mapState = "unavailable";
            if (legacyMapView) showMapStartupFailure(error);
            else showDiscoveryMapFailure(error);
          }
          console.error("Amble could not start the map.", error);
        });
    }
    return startMapPromise;
  }

  function showDiscoveryMapFailure(error) {
    mapErrorNotice?.remove();
    const notice = document.createElement("div");
    notice.className = "event-discovery-map-error";
    notice.setAttribute("role", "status");
    const message = document.createElement("p");
    message.textContent =
      mapStartupFailureCode(error) === "webgl2_unavailable"
        ? "The event map needs WebGL 2. You can still browse events in the list."
        : "The event map couldn’t load. You can still browse events in the list.";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "Retry map";
    retry.addEventListener("click", () => {
      retry.disabled = true;
      ensureMap();
    });
    notice.append(message, retry);
    discoveryView.element.querySelector("#event-discovery-map").append(notice);
    mapErrorNotice = notice;
  }

  function disposeMap(
    currentMap,
    { remove = true, preserveStartupFailure = false } = {},
  ) {
    if (currentMap && currentMap !== map) return;
    stopMapStartupWatch();
    mapStartRevision++;
    startMapPromise = null;
    if (gateDiscoveryStartup && !preserveStartupFailure) {
      discoveryMapStartup = "idle";
      discoveryMapFailure = null;
      discoveryView.setMapStartup("idle");
      delete document.body.dataset.mapState;
    }
    if (!currentMap) return;
    savedDiscoveryCamera = {
      center: currentMap.getCenter(),
      zoom: currentMap.getZoom(),
      pitch: currentMap.getPitch(),
      bearing: currentMap.getBearing(),
    };
    map = null;
    mapMarkersMounted = false;
    delete window._map;
    mapCanvas?.removeEventListener("click", dismissPanelsFromMap);
    mapCanvas = null;
    eventSceneController?.detachMap();
    for (const scene of mapScenes.splice(0).reverse()) scene.finalize?.();
    sharedActionDispatch = null;
    contextNotice?.destroy();
    contextNotice = null;
    performanceVariantController?.destroy();
    performanceVariantController = null;
    globalThis.__performanceDiagnostics?.attachMap?.(null);
    buildingHighlights?.destroy();
    buildingHighlights = null;
    locationController.stopWatch();
    if (remove) currentMap.remove();
    delete document.body.dataset.mapInitialized;
    delete document.body.dataset.mapLoaded;
    delete document.body.dataset.mapStartupReadyAt;
  }

  const reconcileActiveSnapshot = async () => {
    try {
      const next = await loadPublicSnapshot();
      snapshotStatus.update({
        state: next.stale ? "stale" : "fresh",
        fetchedAt: next.metadata.publishedAt,
      });
      document.body.dataset.snapshotState = next.stale
        ? "potentially-outdated"
        : "fresh";
      document.body.dataset.snapshotId = next.metadata.snapshotId;
      if (activeSnapshot?.metadata?.contentHash === next.metadata.contentHash) {
        activeSnapshot = next;
        document.body.dataset.snapshotReconciled = "noop";
        return { changed: false };
      }
      const nextPois = composePoiTilesets(next.landmarks, next.pois);
      const overlayPlan = planLocalOverlaySnapshotReconcile({
        assetManifest,
        currentPois: poiTilesets,
        nextPois,
        nextSnapshotId: next.metadata.snapshotId,
        nextTilesetUrl: next.metadata.tilesetRef,
      });
      const geometry = buildingHighlights?.reconcile({
        pois: overlayPlan.pois,
        poiTilesetUrl: overlayPlan.tilesetUrl,
        backgroundTilesetUrl:
          assetManifest?.background?.url ??
          selectBuildingAssetUrls({
            release: buildingAssetRelease,
            activeMetadata: next.metadata,
            regionalBackground: gateDiscoveryStartup,
            geometryFixture:
              import.meta.env.VITE_AMBLE_E2E_GEOMETRY_FIXTURE === "1",
          }).background,
        snapshotId: overlayPlan.snapshotMismatch
          ? assetManifest.snapshotId
          : next.metadata.snapshotId,
      }) ?? { changed: false };
      document.body.dataset.localOverlaySnapshotState = overlayPlan.pinned
        ? overlayPlan.snapshotMismatch
          ? "pinned-snapshot-mismatch"
          : "pinned-current"
        : "snapshot-managed";
      document.body.dataset.localOverlaySnapshotId =
        overlayPlan.pinned && overlayPlan.snapshotMismatch
          ? assetManifest.snapshotId
          : next.metadata.snapshotId;
      const events = eventSceneController?.reconcile?.({
        landmarks: next.landmarks,
        activities: next.activities?.records ?? [],
        sourceSnapshotId: next.metadata.snapshotId,
      }) || { changed: false };
      approvedLandmarks = next.landmarks;
      approvedPois = next.pois;
      approvedActivities = next.activities?.records ?? [];
      poiTilesets = overlayPlan.pois;
      activeSnapshot = next;
      document.body.dataset.snapshotReconciled =
        geometry.changed || events.changed ? "updated" : "noop";
      return { changed: geometry.changed || events.changed };
    } catch (error) {
      const hasApprovedData =
        approvedLandmarks.length > 0 || approvedPois.length > 0;
      snapshotStatus.update({
        state: hasApprovedData ? "stale" : "unavailable",
        fetchedAt: activeSnapshot?.metadata?.publishedAt,
      });
      document.body.dataset.snapshotState = hasApprovedData
        ? "potentially-outdated"
        : "unavailable";
      document.body.dataset.snapshotError =
        error.code || "snapshot_unavailable";
      return { changed: false, error: error.code || "snapshot_unavailable" };
    }
  };
  const requestSnapshotRefresh = () => {
    reconcileActiveSnapshot();
  };
  window.addEventListener(
    "whats-here:snapshot-refresh",
    requestSnapshotRefresh,
  );

  const cleanupAppLayers = ({ mapRemoved = false } = {}) => {
    globalThis.__performanceDiagnostics?.destroy?.();
    delete globalThis.__performanceDiagnostics;
    experienceIntro.destroy();
    discoveryClock?.destroy();
    featureTour.destroy();
    disposeMap(map, { remove: !mapRemoved });
    eventSceneController?.finalize();
    window.removeEventListener(
      "whats-here:snapshot-refresh",
      requestSnapshotRefresh,
    );
    snapshotStatus.destroy();
    contextNoticesActive = false;
    mapErrorNotice?.remove();
    locationController.destroy();
    discoveryView?.destroy?.();
  };

  canStartMap = true;
  if (shouldStartMap()) await ensureMap();
  if (import.meta.hot) import.meta.hot.dispose(cleanupAppLayers);
}

bootstrapApplication().catch((error) => {
  showMapStartupFailure(error);
  console.error("Amble could not start.", error);
});
