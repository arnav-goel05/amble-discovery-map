import eventArtwork from "../scripts/lib/event-artwork.cjs";
import { APPROVED_SNAPSHOT } from "./generated-approved-snapshot.mjs";
import buildingAssetRelease from "../data/building-asset-release.json" with { type: "json" };
import { cachedR2TileResponse, tileObjectKey } from "./workers-vpc-proxy.mjs";
import { dealResponse } from "./restaurant-deals.mjs";
import { canonicalRedirect, discoveryResponse } from "./site-discovery.mjs";
import VOICE_POLICY from "../data/realtime-voice-policy.json" with { type: "json" };
import { createRealtimeRelay } from "./realtime-relay.mjs";
import { D1VoiceBudgetRepository } from "./voice-budget-repository.mjs";
import snapshotGeometry from "../scripts/lib/snapshot-geometry-contract.cjs";
import regionalIndex from "../scripts/lib/regional-background-index.cjs";

const {
  validateSnapshotGeometryReferences,
  validateSnapshotGeometryInventory,
  geometryAssetForReference,
  validateSnapshotGeometryTilesets,
} = snapshotGeometry;

function validateCloudSnapshotGeometry({ manifest, assets }) {
  if (!validateSnapshotGeometryReferences(manifest)) return null;
  const inventory = validateSnapshotGeometryInventory(
    assets[manifest.geometryAssetsRef],
    { snapshotId: manifest.snapshotId },
  );
  validateSnapshotGeometryTilesets(
    inventory,
    [assets[manifest.tilesetRef], assets[manifest.backgroundTilesetRef]],
    { baseReleaseId: buildingAssetRelease.releaseId },
  );
  return inventory;
}

// This generated snapshot is immutable for the lifetime of a Worker revision.
// Validate its graph once, rather than walking the whole city for every tile.
const DEFAULT_SNAPSHOT_GEOMETRY = (() => {
  try {
    return { inventory: validateCloudSnapshotGeometry(APPROVED_SNAPSHOT) };
  } catch {
    return { invalid: true };
  }
})();

const PRIVATE_PATH = /^(?:\/admin\.html|\/api\/admin(?:\/|$))/;
const RESTAURANT_TTL_MS = 24 * 60 * 60 * 1000;
const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
export function createVoiceRelayRuntimeCache() {
  let relay = null;
  return Object.freeze({
    get() {
      return relay;
    },
    getOrCreate(factory) {
      if (!relay) relay = factory();
      return relay;
    },
  });
}

const VOICE_RELAY_RUNTIME = createVoiceRelayRuntimeCache();
const DIRECT_VOICE_STREAM_PATH = "/api/voice/stream";
const APPROVED_ACTIVITIES =
  APPROVED_SNAPSHOT.assets[APPROVED_SNAPSHOT.manifest.activitiesRef]?.records ||
  [];
const APPROVED_ACTIVITY_BY_ID = new Map(
  APPROVED_ACTIVITIES.map((activity) => [activity.activityId, activity]),
);
const APPROVED_VOICE_CANDIDATE_IDS = APPROVED_SNAPSHOT.assets[
  "landmarks.json"
].flatMap((landmark) =>
  (landmark.activityRefs || []).flatMap(({ activityId }) => [
    activityId,
    `event:${activityId}`,
  ]),
);
const APPROVED_VOICE_CANDIDATES = APPROVED_SNAPSHOT.assets[
  "landmarks.json"
].flatMap((landmark) =>
  (landmark.activityRefs || []).map(({ activityId }) => {
    const activity = APPROVED_ACTIVITY_BY_ID.get(activityId) || {};
    return {
      candidateId: `event:${activityId}`,
      candidateType: "event",
      name: activity.title,
      areaId: landmark.areaId || landmark.subzoneId || null,
      venue: landmark.label,
      category: activity.category || null,
      price: activity.price || null,
    };
  }),
);

function createVoiceRelay(env) {
  return createRealtimeRelay({
    policy: VOICE_POLICY,
    budgetRepository: new D1VoiceBudgetRepository(env.RUNTIME_DB),
    apiKey: env.OPENAI_API_KEY,
    approvedCandidateIds: APPROVED_VOICE_CANDIDATE_IDS,
    approvedCandidates: APPROVED_VOICE_CANDIDATES,
    operationalLogger: (record) => console.info(JSON.stringify(record)),
  });
}
const SECURITY_HEADERS = {
  "content-security-policy":
    `default-src 'self'; img-src 'self' data: https://*.basemaps.cartocdn.com ${eventArtwork.artworkOrigins}; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://*.basemaps.cartocdn.com https://demotiles.maplibre.org; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(self), geolocation=(self)",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function withSecurityHeaders(response) {
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS))
    secured.headers.set(name, value);
  return secured;
}

function json(
  payload,
  { status = 200, cacheControl = "no-store", headers = {} } = {},
) {
  return withSecurityHeaders(
    new Response(`${JSON.stringify(payload)}\n`, {
      status,
      headers: {
        "cache-control": cacheControl,
        "content-type": "application/json; charset=utf-8",
        ...headers,
      },
    }),
  );
}

function successEnvelope(
  data,
  {
    fetchedAt = new Date().toISOString(),
    stale = false,
    warning = null,
    source = { id: "amble", costClass: "free" },
  } = {},
) {
  return { schemaVersion: "1.0", data, fetchedAt, stale, warning, source };
}

function errorEnvelope(code, message) {
  return { schemaVersion: "1.0", error: { code, message } };
}

async function voiceSessionAdmissionResponse(request, env) {
  const url = new URL(request.url);
  if (request.method !== "POST") {
    return json(
      errorEnvelope(
        "invalid_request",
        "Voice session admission requires POST.",
      ),
      { status: 405 },
    );
  }
  if (request.headers.get("origin") !== url.origin) {
    return json(
      errorEnvelope(
        "origin_rejected",
        "Voice sessions require the application origin.",
      ),
      { status: 403 },
    );
  }
  const contentType = String(request.headers.get("content-type") || "")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    return json(
      errorEnvelope(
        "invalid_request",
        "Voice session requests must use application/json.",
      ),
      { status: 415 },
    );
  }
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > 64 * 1024) {
    return json(
      errorEnvelope("invalid_request", "Voice session request is too large."),
      { status: 413 },
    );
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return json(
      errorEnvelope(
        "invalid_request",
        "Voice session request must be valid JSON.",
      ),
      { status: 400 },
    );
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    body.protocolVersion !== "1.1" ||
    body.disclosureAccepted !== true
  ) {
    return json(
      errorEnvelope(
        "invalid_request",
        "Voice disclosure and protocol acceptance are required.",
      ),
      { status: 400 },
    );
  }
  if (env.REALTIME_ENABLED !== "true") {
    return json(
      errorEnvelope(
        "voice_disabled",
        "Voice service is currently unavailable. Please try again later.",
      ),
      { status: 503 },
    );
  }
  if (!env.RUNTIME_DB || !env.OPENAI_API_KEY) {
    return json(
      errorEnvelope(
        "voice_disabled",
        "Voice service is currently unavailable. Please try again later.",
      ),
      { status: 503 },
    );
  }
  try {
    const relay = VOICE_RELAY_RUNTIME.getOrCreate(() => createVoiceRelay(env));
    const ledger =
      relay.sessions.size >= 5
        ? null
        : await new D1VoiceBudgetRepository(env.RUNTIME_DB).getLedger();
    const reservationAvailable = Boolean(
      ledger &&
      ledger.spentMicroUsd +
        ledger.reservedMicroUsd +
        VOICE_POLICY.worstCaseReservation.maxTurnReservedMicroUsd <=
        ledger.capMicroUsd,
    );
    const result = await relay.admit({
      requestUrl: request.url,
      origin: request.headers.get("origin"),
      contentType,
      bodyBytes: bytes.byteLength,
      body,
      environmentEnabled: true,
      providerPolicyValid: true,
      rateCardValid: true,
      reservationAvailable,
      rateLimited: relay.sessions.size >= 5,
    });
    return json(
      {
        ...result,
        data: { ...result.data, streamPath: DIRECT_VOICE_STREAM_PATH },
      },
      { status: 201 },
    );
  } catch (error) {
    const statuses = {
      voice_disabled: 503,
      usage_limit: 429,
      rate_limited: 429,
      policy_mismatch: 503,
      invalid_request: 400,
    };
    const code = statuses[error?.code] ? error.code : "provider_unavailable";
    return json(
      errorEnvelope(
        code,
        "Voice service is currently unavailable. Please try again later.",
      ),
      { status: statuses[code] ?? 503 },
    );
  }
}

async function directVoiceStreamResponse(request, env) {
  if (
    request.method !== "GET" ||
    request.headers.get("origin") !== new URL(request.url).origin ||
    request.headers.get("upgrade")?.toLowerCase() !== "websocket"
  ) {
    return json(
      errorEnvelope("invalid_request", "Voice stream upgrade is invalid."),
      { status: 400 },
    );
  }
  if (
    env.REALTIME_ENABLED !== "true" ||
    !env.RUNTIME_DB ||
    !env.OPENAI_API_KEY ||
    typeof globalThis.WebSocketPair !== "function"
  ) {
    return json(
      errorEnvelope("voice_disabled", "Voice session is unavailable."),
      { status: 503 },
    );
  }

  const relay = createVoiceRelay(env);
  try {
    const ledger = await new D1VoiceBudgetRepository(
      env.RUNTIME_DB,
    ).getLedger();
    const reservationAvailable = Boolean(
      ledger &&
      ledger.spentMicroUsd +
        ledger.reservedMicroUsd +
        VOICE_POLICY.worstCaseReservation.maxTurnReservedMicroUsd <=
        ledger.capMicroUsd,
    );
    const admissionBody = {
      protocolVersion: "1.1",
      disclosureAccepted: true,
      capabilities: { audioInput: true, audioOutput: true, text: true },
    };
    const result = await relay.admit({
      requestUrl: request.url,
      origin: request.headers.get("origin"),
      contentType: "application/json",
      bodyBytes: new TextEncoder().encode(JSON.stringify(admissionBody))
        .byteLength,
      body: admissionBody,
      environmentEnabled: true,
      providerPolicyValid: true,
      rateCardValid: true,
      reservationAvailable,
      rateLimited: false,
    });
    const pair = new globalThis.WebSocketPair();
    const [client, server] = Object.values(pair);
    await relay.attach(result.data.sessionId, server);
    return new Response(null, { status: 101, webSocket: client });
  } catch {
    return json(
      errorEnvelope("provider_unavailable", "Voice could not connect."),
      { status: 503 },
    );
  }
}

async function voiceStreamResponse(request, env, sessionId) {
  if (
    request.method !== "GET" ||
    request.headers.get("origin") !== new URL(request.url).origin ||
    request.headers.get("upgrade")?.toLowerCase() !== "websocket"
  ) {
    return json(
      errorEnvelope("invalid_request", "Voice stream upgrade is invalid."),
      { status: 400 },
    );
  }
  const relay = VOICE_RELAY_RUNTIME.get();
  if (
    !relay ||
    !relay.sessions.has(sessionId) ||
    typeof globalThis.WebSocketPair !== "function"
  ) {
    return json(
      errorEnvelope("provider_unavailable", "Voice session is unavailable."),
      { status: 404 },
    );
  }
  const pair = new globalThis.WebSocketPair();
  const [client, server] = Object.values(pair);
  try {
    await relay.attach(sessionId, server);
  } catch {
    return json(
      errorEnvelope("provider_unavailable", "Voice could not connect."),
      { status: 503 },
    );
  }
  return new Response(null, { status: 101, webSocket: client });
}

function publicTileset(value) {
  const copy = structuredClone(value);
  const visit = (tile) => {
    const content = tile?.content;
    if (content)
      for (const key of ["uri", "url"]) {
        if (
          typeof content[key] === "string" &&
          content[key].startsWith("/poi-tiles/")
        ) {
          content[key] = `../../../../${content[key].slice(1)}`;
        } else if (
          typeof content[key] === "string" &&
          content[key].startsWith("../")
        ) {
          content[key] = `../../../../poi-tiles/${content[key].slice(3)}`;
        }
      }
    for (const child of tile?.children ?? []) visit(child);
  };
  visit(copy.root);
  return copy;
}

function snapshotMetadata(now = new Date(), snapshot = APPROVED_SNAPSHOT) {
  const { manifest } = snapshot;
  const hasGeometry = validateSnapshotGeometryReferences(manifest);
  const stale =
    Number.isFinite(Date.parse(manifest.staleAfter)) &&
    now.getTime() > Date.parse(manifest.staleAfter);
  const sourceHealth = Object.fromEntries(
    Object.entries(manifest.sourceHealth || {}).map(([id, health]) => [
      id,
      {
        status: [
          "success",
          "failed",
          "blocked",
          "unavailable",
          "stale",
        ].includes(health?.status)
          ? health.status
          : "unavailable",
        ...(health?.lastSuccessfulAt &&
        !Number.isNaN(Date.parse(health.lastSuccessfulAt))
          ? { lastSuccessfulAt: health.lastSuccessfulAt }
          : {}),
      },
    ]),
  );
  const prefix = `/api/snapshot/assets/${encodeURIComponent(manifest.snapshotId)}`;
  return {
    stale,
    data: {
      schemaVersion: manifest.schemaVersion,
      snapshotId: manifest.snapshotId,
      publishedAt: manifest.publishedAt,
      coveredWindow: manifest.coveredWindow,
      freshness: manifest.freshness,
      staleAfter: manifest.staleAfter,
      sourceHealth,
      landmarksRef: `${prefix}/${manifest.landmarksRef}?projection=activity-ui-v1`,
      poisRef: `${prefix}/${manifest.poisRef}`,
      tilesetRef: hasGeometry
        ? `${prefix}/${manifest.tilesetRef}`
        : `/${buildingAssetRelease.overlays.tilesetUrl}`,
      ...(hasGeometry
        ? { backgroundTilesetRef: `${prefix}/${manifest.backgroundTilesetRef}` }
        : {}),
      ...(manifest.activitiesRef
        ? {
            activitiesRef: `${prefix}/${manifest.activitiesRef}?projection=activity-ui-v1`,
          }
        : {}),
      previousSnapshotId: manifest.previousSnapshotId,
      contentHash: manifest.contentHash,
    },
  };
}

export async function cloudSnapshotResponse(
  request,
  url = new URL(request.url),
  { snapshot = APPROVED_SNAPSHOT, env = {}, context = {} } = {},
) {
  const { manifest, assets } = snapshot;
  if (!["GET", "HEAD"].includes(request.method))
    return json(
      errorEnvelope("method_not_allowed", "Only GET and HEAD are supported."),
      { status: 405, headers: { allow: "GET, HEAD" } },
    );
  let metadata, geometryInventory;
  try {
    metadata = snapshotMetadata(new Date(), snapshot);
    if (snapshot === APPROVED_SNAPSHOT) {
      if (DEFAULT_SNAPSHOT_GEOMETRY.invalid)
        throw new Error("Snapshot geometry is invalid");
      geometryInventory = DEFAULT_SNAPSHOT_GEOMETRY.inventory;
    } else geometryInventory = validateCloudSnapshotGeometry(snapshot);
  } catch {
    return json(
      errorEnvelope(
        "snapshot_geometry_invalid",
        "Snapshot geometry is unavailable.",
      ),
      { status: 503 },
    );
  }
  if (url.pathname === "/api/snapshot") {
    const body = successEnvelope(metadata.data, {
      fetchedAt: manifest.publishedAt,
      stale: metadata.stale,
      warning: metadata.stale
        ? "The latest approved event snapshot may be out of date."
        : null,
      source: { id: "approved-snapshot", costClass: "free" },
    });
    return request.method === "HEAD"
      ? withSecurityHeaders(
          new Response(null, { headers: { "cache-control": "no-cache" } }),
        )
      : json(body, { cacheControl: "no-cache" });
  }
  const prefix = "/api/snapshot/assets/";
  let pieces;
  try {
    pieces = url.pathname
      .slice(prefix.length)
      .split("/")
      .map(decodeURIComponent);
  } catch {
    return json(errorEnvelope("invalid_request", "Invalid asset path."), {
      status: 400,
    });
  }
  const snapshotId = pieces.shift();
  const reference = pieces.join("/");
  const geometryAsset = geometryInventory
    ? geometryAssetForReference(geometryInventory, reference)
    : null;
  const publicReferences = new Set(
    [
      manifest.landmarksRef,
      manifest.poisRef,
      manifest.tilesetRef,
      manifest.activitiesRef,
      manifest.backgroundTilesetRef,
    ].filter(Boolean),
  );
  if (
    snapshotId !== manifest.snapshotId ||
    ((!publicReferences.has(reference) || !Object.hasOwn(assets, reference)) &&
      !geometryAsset)
  )
    return json(
      errorEnvelope(
        "snapshot_asset_not_active",
        "Snapshot asset was not found.",
      ),
      { status: 404 },
    );
  const immutable = "public, max-age=31536000, immutable";
  if (geometryAsset) {
    const target = new URL(request.url);
    target.pathname = `/poi-tiles/snapshot-geometry/${geometryAsset.sha256}.b3dm`;
    target.search = "";
    try {
      const response = await cachedR2TileResponse(
        new Request(target, {
          method: request.method,
          headers: request.headers,
        }),
        env.TILES_BUCKET,
        context,
      );
      if (!response)
        return json(
          errorEnvelope(
            "snapshot_geometry_unavailable",
            "Snapshot geometry was not found.",
          ),
          { status: 404 },
        );
      const headers = new Headers(response.headers);
      headers.set("cache-control", immutable);
      return withSecurityHeaders(
        new Response(response.body, { status: response.status, headers }),
      );
    } catch {
      return json(
        errorEnvelope(
          "snapshot_geometry_unavailable",
          "Snapshot geometry is temporarily unavailable.",
        ),
        { status: 503 },
      );
    }
  }
  if (
    reference === manifest.tilesetRef ||
    reference === manifest.backgroundTilesetRef
  ) {
    const tileset = geometryInventory
      ? assets[reference]
      : publicTileset(assets[reference]);
    const body =
      reference === manifest.backgroundTilesetRef
        ? regionalIndex.regionalBackgroundIndex(tileset, url)
        : tileset;
    if (!body)
      return json(
        errorEnvelope(
          "snapshot_asset_not_active",
          "Background index branch was not found.",
        ),
        { status: 404 },
      );
    const response = json(body, { cacheControl: immutable });
    return request.method === "HEAD"
      ? withSecurityHeaders(new Response(null, { headers: response.headers }))
      : response;
  }
  const response = json(
    successEnvelope(assets[reference], {
      fetchedAt: manifest.publishedAt,
      stale: metadata.stale,
      warning: metadata.stale
        ? "The latest approved event snapshot may be out of date."
        : null,
      source: { id: "approved-snapshot", costClass: "free" },
    }),
    { cacheControl: immutable },
  );
  return request.method === "HEAD"
    ? withSecurityHeaders(new Response(null, { headers: response.headers }))
    : response;
}

function normalizeSpace(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function tag(tags, ...keys) {
  for (const key of keys)
    if (normalizeSpace(tags?.[key])) return normalizeSpace(tags[key]);
  return null;
}

function normalizeWebsite(value) {
  if (!value) return null;
  try {
    const url = new URL(
      /^https?:\/\//i.test(value) ? value : `https://${value}`,
    );
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function normalizeRestaurant(element) {
  const tags = element.tags || {};
  const latitude = Number(element.lat ?? element.center?.lat);
  const longitude = Number(element.lon ?? element.center?.lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  const address = [
    tag(tags, "addr:housenumber"),
    tag(tags, "addr:street"),
    tag(tags, "addr:housename"),
    tag(tags, "addr:city"),
    tag(tags, "addr:postcode"),
  ]
    .filter(Boolean)
    .join(", ");
  return {
    id: `osm-${element.type}-${element.id}`,
    osm: {
      type: element.type,
      id: String(element.id),
      url: `https://www.openstreetmap.org/${element.type}/${element.id}`,
    },
    name: tag(tags, "name", "brand") || "Unnamed food venue",
    brand: tag(tags, "brand"),
    category: tag(tags, "amenity") || "restaurant",
    cuisine: tag(tags, "cuisine"),
    address: address || null,
    latitude,
    longitude,
    openingHours: tag(tags, "opening_hours"),
    phone: tag(tags, "phone", "contact:phone"),
    email: tag(tags, "email", "contact:email"),
    website: normalizeWebsite(
      tag(tags, "website", "contact:website", "brand:website"),
    ),
    wikidata: tag(tags, "wikidata"),
    brandWikidata: tag(tags, "brand:wikidata"),
    takeaway: tag(tags, "takeaway"),
    delivery: tag(tags, "delivery"),
    dietary: Object.entries(tags)
      .filter(
        ([key, value]) =>
          key.startsWith("diet:") && ["yes", "only"].includes(value),
      )
      .map(([key]) => key.slice(5).replaceAll("_", " ")),
    source: "OpenStreetMap",
    sourceUpdatedAt: null,
  };
}

export function parseBbox(
  input,
  { maxLatSpan = 0.12, maxLngSpan = 0.12 } = {},
) {
  const values = String(input || "")
    .split(",")
    .map(Number);
  if (values.length !== 4 || values.some((value) => !Number.isFinite(value)))
    throw new Error("bbox must be south,west,north,east");
  const [south, west, north, east] = values;
  if (
    south < -90 ||
    north > 90 ||
    west < -180 ||
    east > 180 ||
    south >= north ||
    west >= east
  )
    throw new Error("bbox coordinates are invalid");
  if (north - south > maxLatSpan || east - west > maxLngSpan)
    throw new Error(
      "viewport is too large; zoom in before searching restaurants",
    );
  return {
    south,
    west,
    north,
    east,
    key: values.map((value) => value.toFixed(5)).join(","),
  };
}

function overpassQuery(bbox) {
  return `[out:json][timeout:20];nwr["amenity"~"^(restaurant|fast_food|food_court|cafe)$"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});out center tags qt 500;`;
}

async function collectRestaurants(bbox) {
  const attempts = [];
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const startedAt = new Date().toISOString();
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        },
        body: new URLSearchParams({ data: overpassQuery(bbox) }),
        signal: AbortSignal.timeout(25_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (!Array.isArray(payload.elements))
        throw new Error("response has no elements array");
      const restaurants = payload.elements
        .map(normalizeRestaurant)
        .filter(Boolean);
      const unique = [
        ...new Map(
          restaurants.map((restaurant) => [restaurant.id, restaurant]),
        ).values(),
      ]
        .sort((left, right) => left.name.localeCompare(right.name))
        .slice(0, 250);
      attempts.push({
        endpoint,
        providerId: "openstreetmap-overpass",
        startedAt,
        status: "success",
        count: unique.length,
      });
      return {
        bbox: {
          south: bbox.south,
          west: bbox.west,
          north: bbox.north,
          east: bbox.east,
        },
        fetchedAt: new Date().toISOString(),
        endpoint,
        attempts,
        restaurants: unique,
      };
    } catch (error) {
      attempts.push({
        endpoint,
        providerId: "openstreetmap-overpass",
        startedAt,
        status: "failed",
        error: normalizeSpace(error.message),
      });
    }
  }
  const error = new Error("All restaurant sources are temporarily unavailable");
  error.attempts = attempts;
  throw error;
}

function restaurantEnvelope(
  result,
  { cache, stale = false, warning = null } = {},
) {
  return {
    schemaVersion: "1.0",
    status: "success",
    data: { bbox: result.bbox, restaurants: result.restaurants, cache },
    bbox: result.bbox,
    restaurants: result.restaurants,
    cache,
    fetchedAt: result.fetchedAt,
    stale,
    warning,
    source: { id: "openstreetmap-overpass", costClass: "open" },
  };
}

async function savedRestaurants(bbox, env) {
  const query = await env.RUNTIME_DB.prepare(
    `SELECT payload FROM restaurants
    WHERE latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ?
    ORDER BY id LIMIT 250`,
  )
    .bind(bbox.south, bbox.north, bbox.west, bbox.east)
    .all();
  const restaurants = (query.results || [])
    .map((row) => JSON.parse(row.payload))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (!restaurants.length) return null;
  return {
    bbox: {
      south: bbox.south,
      west: bbox.west,
      north: bbox.north,
      east: bbox.east,
    },
    fetchedAt: new Date().toISOString(),
    restaurants,
  };
}

async function restaurantResponse(request, url, env, context) {
  if (request.method !== "GET")
    return json(errorEnvelope("method_not_allowed", "Only GET is supported."), {
      status: 405,
      headers: { allow: "GET" },
    });
  let bbox;
  try {
    bbox = parseBbox(url.searchParams.get("bbox"));
  } catch (error) {
    return json(
      errorEnvelope(
        "invalid_restaurant_request",
        String(error.message).slice(0, 180),
      ),
      { status: 400 },
    );
  }

  const now = new Date();
  const row = await env.RUNTIME_DB.prepare(
    "SELECT payload,fetched_at,expires_at FROM restaurant_viewports WHERE cache_key=?",
  )
    .bind(bbox.key)
    .first();
  if (row && Date.parse(row.expires_at) > now.getTime()) {
    return json(restaurantEnvelope(JSON.parse(row.payload), { cache: "hit" }), {
      cacheControl: "public, max-age=300, stale-while-revalidate=3600",
    });
  }
  const saved = await savedRestaurants(bbox, env);
  if (saved) {
    return json(restaurantEnvelope(saved, { cache: "database" }), {
      cacheControl: "public, max-age=3600, stale-while-revalidate=86400",
    });
  }
  try {
    const result = await collectRestaurants(bbox);
    const expiresAt = new Date(now.getTime() + RESTAURANT_TTL_MS).toISOString();
    await env.RUNTIME_DB.prepare(
      `INSERT INTO restaurant_viewports(cache_key,south,west,north,east,payload,fetched_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(cache_key) DO UPDATE SET south=excluded.south,west=excluded.west,north=excluded.north,east=excluded.east,payload=excluded.payload,fetched_at=excluded.fetched_at,expires_at=excluded.expires_at`,
    )
      .bind(
        bbox.key,
        bbox.south,
        bbox.west,
        bbox.north,
        bbox.east,
        JSON.stringify(result),
        result.fetchedAt,
        expiresAt,
      )
      .run();
    context.waitUntil(
      env.RUNTIME_DB.prepare(
        "DELETE FROM restaurant_viewports WHERE expires_at<?",
      )
        .bind(new Date(now.getTime() - 7 * RESTAURANT_TTL_MS).toISOString())
        .run(),
    );
    return json(restaurantEnvelope(result, { cache: "miss" }), {
      cacheControl: "public, max-age=300, stale-while-revalidate=3600",
    });
  } catch {
    if (row)
      return json(
        restaurantEnvelope(JSON.parse(row.payload), {
          cache: "stale",
          stale: true,
          warning:
            "Live restaurant refresh failed; showing the last saved result.",
        }),
        { cacheControl: "public, max-age=60" },
      );
    return json(
      {
        ...errorEnvelope(
          "restaurant_service_unavailable",
          "Restaurant data is temporarily unavailable.",
        ),
        status: "unavailable",
        data: null,
        stale: false,
        warning: null,
        source: { id: "openstreetmap-overpass", costClass: "open" },
      },
      { status: 503 },
    );
  }
}

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    const canonicalLocation = canonicalRedirect(url);
    if (canonicalLocation) {
      return withSecurityHeaders(Response.redirect(canonicalLocation, 308));
    }
    if (PRIVATE_PATH.test(url.pathname))
      return withSecurityHeaders(new Response("Not found", { status: 404 }));

    const discovery = discoveryResponse(request);
    if (discovery) return withSecurityHeaders(discovery);

    if (tileObjectKey(request)) {
      try {
        const response = await cachedR2TileResponse(
          request,
          env.TILES_BUCKET,
          context,
        );
        return response
          ? withSecurityHeaders(response)
          : withSecurityHeaders(new Response("Not found", { status: 404 }));
      } catch {
        return withSecurityHeaders(
          new Response("Tile service unavailable", { status: 503 }),
        );
      }
    }
    if (
      url.pathname === "/api/snapshot" ||
      url.pathname.startsWith("/api/snapshot/assets/")
    )
      return cloudSnapshotResponse(request, url, { env, context });
    if (url.pathname === "/api/restaurants")
      return restaurantResponse(request, url, env, context);
    if (url.pathname === "/api/voice/sessions")
      return voiceSessionAdmissionResponse(request, env);
    if (url.pathname === DIRECT_VOICE_STREAM_PATH)
      return directVoiceStreamResponse(request, env);
    const voiceStream = url.pathname.match(
      /^\/api\/voice\/sessions\/([^/]+)\/stream$/,
    );
    if (voiceStream)
      return voiceStreamResponse(
        request,
        env,
        decodeURIComponent(voiceStream[1]),
      );
    const deals = await dealResponse(request, url, env, context, {
      json,
      errorEnvelope,
    });
    if (deals) return deals;
    if (
      [
        "/health/live",
        "/health/ready",
        "/api/health/live",
        "/api/health/ready",
      ].includes(url.pathname)
    )
      return json({ ok: true, runtime: "cloudflare" });
    if (url.pathname === "/api/game-readiness")
      return json({
        enabled: false,
        botConfigured: false,
        deliveryConfigured: false,
        adaptiveLocationVerification: false,
        photoVerification: false,
        storage: "d1",
      });
    if (url.pathname.startsWith("/api/"))
      return json(
        errorEnvelope("route_not_found", "API route was not found."),
        { status: 404 },
      );

    return withSecurityHeaders(await env.ASSETS.fetch(request));
  },
};
