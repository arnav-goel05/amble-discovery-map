import {
  loadCatalogueRecoveryData,
  assertCatalogueRecoverySources,
} from "./lib/event-pipeline/catalogue-recovery.mjs";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { loadPreparedSnapshotGeometry } from "./lib/event-pipeline/snapshot-geometry-producer.mjs";
import { copyGeometryFile } from "./lib/geometry-file-copy.mjs";
import { dirname, join } from "node:path";
import { APPROVED_POIS } from "../data/approved-pois.js";
import { APPROVED_LANDMARKS } from "../data/approved-landmarks.js";
import {
  contentHash,
  pruneExpiredContent,
  reconcileLandmark,
  reconcilePublishedLandmarks,
  reconcilePoi,
  reconcileSourceAvailability,
  normalizeVenue,
} from "./reconcile-event-content.mjs";
import {
  restorePoiBackgrounds,
  restorationTiles,
} from "./restore-poi-backgrounds.mjs";
import {
  activateStagedSnapshot,
  loadApprovedSnapshot,
  stageImmutableSnapshot,
} from "./lib/approved-snapshot.mjs";
import { projectEventActivities } from "./lib/event-pipeline/activity-projection.mjs";
import { createOccurrenceMatcher } from "./lib/event-occurrence-matching.mjs";
import {
  approvedPointLocation,
  pointApprovalEvidenceValid,
} from "./lib/event-pipeline/approved-point.mjs";
import {
  computePointLocationEvidenceHash,
  computeVenueEvidenceHash,
} from "./lib/event-pipeline/evidence-hash.mjs";
import { fileURLToPath } from "node:url";

const approvalAssetRoot = () =>
  process.env.EVENT_PIPELINE_ASSET_ROOT ??
  fileURLToPath(new URL("..", import.meta.url));

const require = createRequire(import.meta.url);
const {
  projectPublicActivityCatalogue,
  projectPublicLandmarks,
} = require("./lib/public-event-catalogue.cjs");

const atomicWrite = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, value);
  renameSync(temporary, path);
};
const writeJson = (path, value) =>
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
const moduleText = (name, records) =>
  `export const ${name} = ${JSON.stringify(records, null, 2)};\n`;

export function snapshotFreshness(current, sources, publishedAt) {
  const required = Object.values(sources ?? {}).filter(
    (source) =>
      (source.operatingMode ?? "required") === "required" &&
      (source.sourceRole ?? "authoritative") === "authoritative",
  );
  const refreshed = required.some(({ status }) => status === "success");
  if (!refreshed && current)
    return {
      freshness:
        required.some(({ status }) => status === "failed") ||
        Date.parse(current.staleAfter) <= Date.parse(publishedAt)
          ? "potentially_outdated"
          : current.freshness,
      staleAfter: current.staleAfter,
    };
  return {
    freshness:
      !refreshed && required.some(({ status }) => status === "failed")
        ? "potentially_outdated"
        : "fresh",
    staleAfter: new Date(Date.parse(publishedAt) + 7 * 86400000).toISOString(),
  };
}

export function makeTilesetUrisDurable(tileset) {
  const rewrite = (tile) => {
    const content = tile?.content;
    if (content)
      for (const key of ["uri", "url"])
        if (typeof content[key] === "string") {
          content[key] = content[key].replace(
            /^\/.*?\/frontend\/assets\/public\//,
            "/",
          );
          if (content[key].startsWith("/poi-tiles/"))
            content[key] = `../../../../${content[key].slice(1)}`;
        }
    for (const child of tile?.children ?? []) rewrite(child);
  };
  rewrite(tileset?.root);
  return tileset;
}

function catalogueEvents(catalogue) {
  if (Array.isArray(catalogue)) return catalogue;
  return [...(catalogue?.mapped ?? []), ...(catalogue?.offMap ?? [])];
}

export function hydrateInternalLandmarks(landmarks, catalogue) {
  if (landmarks.some(({ events }) => Array.isArray(events))) return landmarks;
  const events = catalogueEvents(catalogue);
  if (!events.length) return landmarks;
  const activityRecords = catalogue?.activities?.records ?? [];
  const activityByOccurrence = new Map(
    activityRecords.flatMap((activity) =>
      (activity.occurrenceIds ?? []).map((occurrenceId) => [
        occurrenceId,
        activity.activityId,
      ]),
    ),
  );
  const activityById = new Map(
    activityRecords.map((activity) => [activity.activityId, activity]),
  );
  const eventsByActivity = new Map();
  for (const event of events) {
    const occurrenceId = event.occurrenceId ?? event.id;
    const activityId =
      activityByOccurrence.get(occurrenceId) ??
      event.activityId ??
      event.parentActivityId;
    if (!activityId) continue;
    const rows = eventsByActivity.get(activityId) ?? [];
    rows.push(event);
    eventsByActivity.set(activityId, rows);
  }
  return landmarks.map((landmark) => {
    const landmarkEvents = new Map();
    for (const reference of landmark.activityRefs ?? []) {
      const activity = activityById.get(reference.activityId);
      const venueGroupIds = new Set(reference.venueGroupIds ?? []);
      const sessionIds = new Set(
        (activity?.venueGroups ?? [])
          .filter(({ venueGroupId }) => venueGroupIds.has(venueGroupId))
          .flatMap(({ sessionIds = [] }) => sessionIds),
      );
      const occurrenceIds = new Set(
        (activity?.sessions ?? [])
          .filter(({ sessionId }) => sessionIds.has(sessionId))
          .flatMap(({ occurrenceIds = [] }) => occurrenceIds),
      );
      for (const event of eventsByActivity.get(reference.activityId) ?? []) {
        const occurrenceId = event.occurrenceId ?? event.id;
        if (occurrenceIds.size && !occurrenceIds.has(occurrenceId)) continue;
        landmarkEvents.set(event.id, {
          ...event,
          approvedLocationId: landmark.id,
          coordinates: landmark.anchor,
          publicPlacement: "mapped",
          mappingStatus: "approved",
          lifecycleState: "active",
        });
      }
    }
    return { ...landmark, events: [...landmarkEvents.values()] };
  });
}

export function loadCurrentApprovedData(root, catalogueRecovery = null) {
  if (catalogueRecovery)
    return loadCatalogueRecoveryData(root, catalogueRecovery);
  try {
    const active = loadApprovedSnapshot({ root });
    const landmarks = JSON.parse(
      readFileSync(join(active.directory, active.landmarksRef), "utf8"),
    );
    const events = active.internalEventsRef
      ? JSON.parse(
          readFileSync(
            join(active.directory, active.internalEventsRef),
            "utf8",
          ),
        )
      : active.eventsRef
        ? JSON.parse(
            readFileSync(join(active.directory, active.eventsRef), "utf8"),
          )
        : [];
    return {
      snapshot: active,
      pois: JSON.parse(
        readFileSync(join(active.directory, active.poisRef), "utf8"),
      ),
      landmarks: hydrateInternalLandmarks(landmarks, events),
      publicLandmarks: landmarks,
      events,
      activities: active.activitiesRef
        ? JSON.parse(
            readFileSync(join(active.directory, active.activitiesRef), "utf8"),
          )
        : null,
    };
  } catch (error) {
    if (error?.code === "snapshot_pointer_missing")
      return {
        snapshot: null,
        pois: APPROVED_POIS,
        landmarks: APPROVED_LANDMARKS,
        events: [],
        activities: null,
      };
    throw error;
  }
}

export function projectEventCatalogue(
  events,
  state,
  mappedEventIds = new Set(),
  previousActivities = [],
  mappedLocations = new Map(),
  approvedAliases = [],
) {
  const byId = new Map(
    events.map((event) => [event.id, structuredClone(event)]),
  );
  const aliases = new Map();
  for (const event of byId.values())
    for (const alias of [
      event.id,
      event.occurrenceId,
      event.identityAnchor,
      event.publishedEventId,
      ...(event.sourceOccurrenceIds ?? []),
    ]) {
      if (!alias) continue;
      if (!aliases.has(alias)) aliases.set(alias, new Set());
      aliases.get(alias).add(event);
    }
  const eventFor = (id) => {
    if (byId.has(id)) return byId.get(id);
    const candidates = aliases.get(id);
    return candidates?.size === 1 ? [...candidates][0] : null;
  };
  // Reconciled, still-valid approved landmarks provide bindings even when the
  // current local resolver cannot independently re-establish their venue.
  for (const eventId of new Set([
    ...mappedEventIds,
    ...mappedLocations.keys(),
  ])) {
    const event = eventFor(eventId);
    const location = mappedLocations.get(eventId);
    if (event && event.lifecycleState !== "held")
      Object.assign(event, {
        publicPlacement: "mapped",
        mappingStatus: "approved",
        lifecycleState: "active",
        ...(location
          ? {
              approvedLocationId: location.approvedLocationId,
              coordinates: location.coordinates,
              locationKind: location.locationKind ?? "building",
              venue: location.label ?? event.venue,
              venueOccurrences: [
                {
                  ...(event.venueOccurrences?.[0] ?? {}),
                  approvedLocationId: location.approvedLocationId,
                  locationKind: location.locationKind ?? "building",
                  publishedVenueName: location.label ?? event.venue,
                  address:
                    event.venueOccurrences?.[0]?.address ??
                    event.address ??
                    null,
                  publicPlacement: "mapped",
                  mappingStatus: "approved",
                },
              ],
            }
          : {}),
      });
    if (event && location)
      bindApprovedSourceLocations(event, location, approvedAliases);
  }
  for (const venue of Object.values(state.venues ?? {})) {
    const resolution = venue.stages?.resolve;
    if (resolution?.resolutionStatus !== "needs_review") continue;
    for (const eventId of venue.eventIds ?? []) {
      const event = eventFor(eventId);
      if (
        event &&
        mappedLocations.has(eventId) &&
        event.publicPlacement === "mapped" &&
        event.mappingStatus === "approved"
      ) {
        event.freshness = "stale";
        event.staleReason = "venue_resolution_pending_review";
        event.fieldFreshness = { ...event.fieldFreshness, location: "stale" };
        continue;
      }
      if (event && event.lifecycleState !== "held")
        Object.assign(event, {
          publicPlacement: "off_map",
          mappingStatus: "pending_review",
          offMapSubtype: event.offMapSubtype ?? "geometry_unavailable",
          lifecycleState: "active",
        });
    }
  }
  const active = [...byId.values()].filter(
    (event) =>
      event.lifecycleState === "active" &&
      ["mapped", "off_map"].includes(event.publicPlacement),
  );
  const mapped = active.filter((event) => event.publicPlacement === "mapped");
  const offMap = active
    .filter((event) => event.publicPlacement === "off_map")
    .map((event) => ({ ...event, coordinates: null, venueVerified: false }));
  const activityProjection = projectEventActivities({
    events: active,
    previousActivities,
    runId: state.runId ?? null,
    generatedAt: state.completedAt ?? state.updatedAt ?? null,
  });
  return {
    schemaVersion: "3.1",
    mapped,
    offMap,
    activities: activityProjection.activities,
    activityGroupingReviews: activityProjection.reviews,
    activityGroupingDecisions: activityProjection.decisions,
    parentActivityGrouping: activityProjection.parentGrouping,
    counts: {
      active: active.length,
      mapped: mapped.length,
      offMap: offMap.length,
      activities: activityProjection.activities.counts.activities,
      sessions: activityProjection.activities.counts.sessions,
      venueGroups: activityProjection.activities.counts.venueGroups,
      sourceOffers: activityProjection.activities.counts.sourceOffers,
      groupingReviews: activityProjection.reviews.counts.records,
      parentCandidates: activityProjection.parentGrouping.counts.candidates,
      parentMerges: activityProjection.parentGrouping.counts.mergedParents,
      parentGroupingReviews: activityProjection.parentGrouping.counts.reviews,
    },
  };
}

// Bind each source independently. A branch's aggregated evidence alone does
// not establish which of its constituent sources supports its selected pin.
export function bindApprovedSourceLocations(event, location, aliases) {
  const coordinates = (value) => {
    const lng = Array.isArray(value) ? value[0] : value?.lng;
    const lat = Array.isArray(value) ? value[1] : value?.lat;
    return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
  };
  event.sourceContributions = (event.sourceContributions ?? []).map((item) => {
    const fieldValues = { ...item.fieldValues };
    delete fieldValues.approvedLocation;
    const unbound = { ...item, fieldValues };
    const raw = item.fieldValues?.location;
    const name = normalizeVenue(raw?.venue ?? raw?.venueName ?? "");
    if (!name) return unbound;
    const matches = aliases.filter((entry) => {
      const prior = item.fieldValues?.approvedLocation;
      const priorEvidence = prior?.registryEvidence;
      const priorBound =
        prior?.approvedLocationId === location.approvedLocationId &&
        JSON.stringify(prior.rawLocation) === JSON.stringify(raw) &&
        priorEvidence?.registryHash === contentHash(entry);
      const branchBound = (location.sourceEvidence ?? []).some(
        (proof) =>
          proof.registryHash === contentHash(entry) &&
          normalizeVenue(proof.venue) === name &&
          normalizeVenue(proof.address ?? "") ===
            normalizeVenue(raw.address ?? ""),
      );
      if (["fixed_point", "area"].includes(entry.locationKind)) {
        const point = approvedPointLocation({
          ...entry,
          approvalStatus: entry.status,
        });
        const evidenceHash = computePointLocationEvidenceHash({
          venue: raw.venue ?? raw.venueName,
          eventIds: ["source"],
          events: [
            {
              id: "source",
              address: raw.address ?? null,
              coordinates: raw.coordinates ?? null,
            },
          ],
        });
        return Boolean(
          point &&
          pointApprovalEvidenceValid(entry, approvalAssetRoot()) &&
          (entry.locationEvidenceHash === evidenceHash ||
            priorBound ||
            branchBound) &&
          normalizeVenue(entry.rawVenue) === name,
        );
      }
      if (
        entry.status !== "approved" ||
        !(entry.gmlId || entry.gmlIds?.length) ||
        !entry.sourceTiles?.length ||
        !entry.sourceTiles.every(
          (tile) => tile.path && tile.batchIds?.length,
        ) ||
        !entry.coordinates ||
        !entry.poiId
      )
        return false;
      if (
        ![entry.rawVenue, entry.normalizedVenue].some(
          (value) => value && normalizeVenue(value) === name,
        )
      )
        return false;
      if (
        raw.address &&
        entry.verifiedAddress &&
        normalizeVenue(raw.address) !== normalizeVenue(entry.verifiedAddress)
      )
        return false;
      return true;
    });
    const identities = new Set(
      matches.map((entry) =>
        JSON.stringify([
          entry.poiId ?? entry.approvedLocationId,
          coordinates(
            entry.locationKind === "area"
              ? approvedPointLocation({
                  ...entry,
                  approvalStatus: entry.status,
                }).coordinates
              : entry.coordinates,
          ),
        ]),
      ),
    );
    if (identities.size !== 1) return unbound;
    const entry = matches[0];
    if (
      !["fixed_point", "area"].includes(entry.locationKind) &&
      raw.address &&
      !entry.verifiedAddress
    ) {
      const prior = item.fieldValues?.approvedLocation;
      const priorBound =
        prior?.approvedLocationId === location.approvedLocationId &&
        JSON.stringify(prior.rawLocation) === JSON.stringify(raw) &&
        prior.registryEvidence?.registryHash === contentHash(entry);
      const branchBound = (location.sourceEvidence ?? []).some(
        (proof) =>
          proof.registryHash === contentHash(entry) &&
          normalizeVenue(proof.venue) === name &&
          normalizeVenue(proof.address ?? "") ===
            normalizeVenue(raw.address ?? ""),
      );
      if (!priorBound && !branchBound) return unbound;
    }
    const point = ["fixed_point", "area"].includes(entry.locationKind)
      ? approvedPointLocation({ ...entry, approvalStatus: entry.status })
      : null;
    const entryCoordinates = coordinates(
      point?.coordinates ?? entry.coordinates,
    );
    const locationCoordinates = coordinates(location.coordinates);
    if (
      (point?.approvedLocationId ?? entry.poiId) !==
        location.approvedLocationId ||
      !entryCoordinates ||
      !locationCoordinates ||
      entryCoordinates[0] !== locationCoordinates[0] ||
      entryCoordinates[1] !== locationCoordinates[1]
    )
      return unbound;
    return {
      ...item,
      fieldValues: {
        ...item.fieldValues,
        approvedLocation: {
          approvedLocationId: location.approvedLocationId,
          coordinates: location.coordinates,
          venueId: event.venueId ?? null,
          rawLocation: raw,
          canonicalVenue: location.label ?? event.venue,
          registryEvidence: {
            poiId: entry.poiId,
            gmlId: entry.gmlId,
            gmlIds: entry.gmlIds,
            sourceTiles: entry.sourceTiles,
            evidenceSha256: entry.evidenceSha256,
            locationEvidenceHash: entry.locationEvidenceHash,
            registryHash: contentHash(entry),
          },
        },
      },
    };
  });
}

function readResolve(runDir, venueId, stage) {
  if (stage.status !== "success" || !stage.outputRef) return null;
  return JSON.parse(readFileSync(join(runDir, stage.outputRef), "utf8")).result;
}

// Annotate only uniquely bound occurrences. These temporary values support
// continuity matching; placement still follows the normal resolution gates.
function annotateOccurrenceLocations(events, bindings) {
  const byId = new Map();
  for (const [ids, location] of bindings) {
    if (!location) continue;
    for (const id of ids.filter(Boolean)) {
      if (!byId.has(id)) byId.set(id, new Set());
      byId.get(id).add(location);
    }
  }
  return events.map((event) => {
    const ids = [
      event.id,
      event.occurrenceId,
      event.identityAnchor,
      event.publishedEventId,
      ...(event.sourceOccurrenceIds ?? []),
    ].filter(Boolean);
    const locations = new Set(ids.flatMap((id) => [...(byId.get(id) ?? [])]));
    return locations.size === 1
      ? { ...event, _occurrenceApprovedLocationId: [...locations][0] }
      : event;
  });
}

function poiFromResolution(resolution) {
  const tiles = {};
  for (const tile of resolution.sourceTiles ?? []) {
    const path = tile.path ?? tile.tilePath;
    if (path) tiles[path] = [...new Set(tile.batchIds ?? [])];
  }
  return {
    id: resolution.poiId,
    label: resolution.canonicalVenue.toUpperCase(),
    data: `poi-tiles/${resolution.poiId}/tileset.json`,
    names: resolution.acceptedGmlNames,
    tiles,
  };
}

function referenceLandmarkActivities(landmarks, internalCatalogue) {
  const activityByOccurrence = new Map(
    (internalCatalogue.activities?.records ?? []).flatMap((activity) =>
      (activity.occurrenceIds ?? []).map((occurrenceId) => [
        occurrenceId,
        activity.activityId,
      ]),
    ),
  );
  return landmarks.map((landmark) => ({
    ...landmark,
    events: (landmark.events ?? [])
      .map((event) => ({
        ...event,
        activityId:
          activityByOccurrence.get(event.occurrenceId ?? event.id) ??
          event.activityId,
      }))
      .filter((event) => event.activityId),
  }));
}

export function selectChangedPoiRecords(plan, records) {
  const changedPoiIds = new Set(
    (plan?.classifications ?? [])
      .filter(({ highlightAction }) => highlightAction !== "noop")
      .map(({ poiId }) => poiId),
  );
  return (records ?? []).filter(({ id }) => changedPoiIds.has(id));
}

export async function prepareFrontendSnapshot({
  runDir,
  state,
  run,
  currentPois = APPROVED_POIS,
  currentLandmarks = APPROVED_LANDMARKS,
  currentEventsCatalogue = null,
  approvedAliases = JSON.parse(
    readFileSync(
      new URL("../data/venue-alias-registry.json", import.meta.url),
      "utf8",
    ),
  ).entries ?? [],
}) {
  assertCatalogueRecoverySources(state);
  const currentEvents = JSON.parse(
    readFileSync(join(runDir, "normalized/events.json"), "utf8"),
  ).records;
  const excludedPath = join(runDir, "normalized/excluded.json");
  const newlyExcluded = existsSync(excludedPath)
    ? (JSON.parse(readFileSync(excludedPath, "utf8")).records ?? [])
    : [];
  const dateReviewsPath = join(runDir, "normalized/date-reviews.json");
  const dateReviews = existsSync(dateReviewsPath)
    ? (JSON.parse(readFileSync(dateReviewsPath, "utf8")).records ?? [])
    : [];
  const sourceStatuses = Object.fromEntries(
    Object.entries(state.sources ?? {}).map(([name, source]) => [
      name,
      source.status,
    ]),
  );
  // Keep decisions across runs, including retained-source replay. A fresh
  // successful observation of the same occurrence can supersede an old hold.
  const historicalExclusions =
    currentEventsCatalogue?.excludedOccurrences ?? [];
  const freshEvents = currentEvents.filter((event) =>
    (event.sources ?? []).some(
      ({ source }) => sourceStatuses[source] === "success",
    ),
  );
  const exclusions = [
    ...historicalExclusions.filter((entry) => {
      const excluded = entry.event ?? entry;
      const names = new Set(
        (excluded.sources ?? []).map(({ source }) => source),
      );
      const sameSource = freshEvents.filter((event) =>
        (event.sources ?? []).some(
          ({ source }) =>
            names.has(source) && sourceStatuses[source] === "success",
        ),
      );
      return !createOccurrenceMatcher(sameSource, [excluded]).priorFor(
        excluded,
      );
    }),
    ...newlyExcluded,
  ];
  const excludedOccurrences = [
    ...new Map(
      exclusions.map((entry, index) => {
        const event = entry.event ?? entry;
        return [
          event.sourceOccurrenceIds?.[0] ??
            event.occurrenceId ??
            event.id ??
            `unknown:${index}`,
          entry,
        ];
      }),
    ).values(),
  ];
  const previousEvents = (
    catalogueEvents(currentEventsCatalogue).length
      ? catalogueEvents(currentEventsCatalogue)
      : currentLandmarks.flatMap(({ events = [] }) => events)
  ).map((event) => {
    const copy = structuredClone(event);
    if (
      copy.mappingStatus === "approved" &&
      copy.approvedLocationId &&
      copy.coordinates
    )
      bindApprovedSourceLocations(
        copy,
        {
          approvedLocationId: copy.approvedLocationId,
          coordinates: copy.coordinates,
          label: copy.venue,
        },
        approvedAliases,
      );
    return copy;
  });
  const priorBindings = currentLandmarks.flatMap((landmark) =>
    (landmark.events ?? []).map((event) => [
      [
        event.id,
        event.occurrenceId,
        event.identityAnchor,
        event.publishedEventId,
        ...(event.sourceOccurrenceIds ?? []),
      ],
      landmark.id,
    ]),
  );
  const currentBindings = Object.entries(state.venues ?? {}).flatMap(
    ([venueId, venue]) => {
      const resolution = readResolve(runDir, venueId, venue.stages.resolve);
      if (
        !resolution ||
        (resolution.resolutionStatus &&
          resolution.resolutionStatus !== "approved")
      )
        return [];
      const location = ["fixed_point", "area"].includes(resolution.locationKind)
        ? resolution.approvedLocationId
        : resolution.poiId;
      return [[venue.eventIds ?? [], location]];
    },
  );
  const sourceReconciliation = reconcileSourceAvailability({
    previousEvents: annotateOccurrenceLocations(previousEvents, priorBindings),
    currentEvents: annotateOccurrenceLocations(currentEvents, currentBindings),
    excludedOccurrences,
    heldOccurrences: dateReviews.map(({ event }) => event).filter(Boolean),
    previousLocationHolds: currentEventsCatalogue?.locationHolds ?? [],
    sourceStatuses,
    asOf: run.window.start,
  });
  const events = sourceReconciliation.events.map(
    ({ _occurrenceApprovedLocationId, ...event }) => event,
  );
  const landmarkReconciliation = reconcilePublishedLandmarks({
    landmarks: currentLandmarks,
    events,
  });
  // Reconciliation may intentionally preserve a previously published identity
  // when a source occurrence gains a date (and therefore a more specific raw
  // occurrence ID). Index both the stable identity and the source occurrence
  // aliases so venue branches produced by the current normalization pass still
  // resolve to the reconciled event instead of creating an empty placeholder.
  const eventMap = new Map();
  for (const event of events) {
    const aliases = [
      event.id,
      event.occurrenceId,
      event.identityAnchor,
      event.publishedEventId,
      ...(event.sourceOccurrenceIds ?? []),
    ];
    for (const alias of aliases)
      if (alias && !eventMap.has(alias)) eventMap.set(alias, event);
  }
  const pruned = pruneExpiredContent({
    landmarks: landmarkReconciliation.records,
    pois: currentPois,
    asOf: run.window.start,
  });
  const pois = new Map(pruned.pois.map((poi) => [poi.id, poi]));
  const landmarks = new Map(
    pruned.landmarks.map((landmark) => [landmark.id, landmark]),
  );
  const groups = new Map();
  const optionalRecords = (name) => {
    const path = join(runDir, name);
    return existsSync(path)
      ? (JSON.parse(readFileSync(path, "utf8")).records ?? [])
      : [];
  };
  const localReportPath = join(runDir, "local-venue-resolution.json");
  const localRows = existsSync(localReportPath)
    ? (JSON.parse(readFileSync(localReportPath, "utf8")).results ?? [])
    : [];
  for (const [venueId, venue] of Object.entries(state.venues)) {
    const resolution = readResolve(runDir, venueId, venue.stages.resolve);
    if (!resolution) continue;
    const locationId =
      resolution.locationKind === "fixed_point" ||
      resolution.locationKind === "area"
        ? resolution.approvedLocationId
        : resolution.poiId;
    if (!locationId)
      throw new Error("Approved resolution has no location identity");
    const group = groups.get(locationId) ?? {
      resolution,
      venueIds: [],
      sourceVenues: [],
      eventIds: [],
      sourceEvidence: [],
    };
    const row = localRows.find((item) => item.venueId === venueId);
    const input = {
      venue: venue.venue,
      eventIds: venue.eventIds,
      events: currentEvents,
      enrichmentRecords: optionalRecords("normalized/location-enrichment.json"),
      recoveryRecords: optionalRecords(
        "normalized/venue-recovery-evidence.json",
      ),
      deterministicRecoveryRecords: optionalRecords(
        "normalized/deterministic-location-recovery.json",
      ),
    };
    const registryEntry = approvedAliases.find(
      (entry) => JSON.stringify(entry) === JSON.stringify(row?.alias),
    );
    if (
      row?.status === "candidate_matched" &&
      registryEntry &&
      row.branchEvidenceHash === computeVenueEvidenceHash(input) &&
      JSON.stringify(row.eventIds) === JSON.stringify(venue.eventIds) &&
      (!["fixed_point", "area"].includes(registryEntry.locationKind) ||
        (row.reasonCode === "approved_point_revalidated" &&
          registryEntry.locationEvidenceHash ===
            computePointLocationEvidenceHash(input) &&
          JSON.stringify(resolution.approvalRecord) ===
            JSON.stringify(registryEntry)))
    ) {
      for (const id of venue.eventIds) {
        const sourceEvent = currentEvents.find((event) => event.id === id);
        if (
          sourceEvent &&
          normalizeVenue(sourceEvent.venue) === normalizeVenue(venue.venue)
        )
          group.sourceEvidence.push({
            venue: venue.venue,
            address: sourceEvent.address,
            eventId: id,
            registryHash: contentHash(registryEntry),
          });
      }
    }
    if (groups.has(locationId)) {
      const existing = group.resolution;
      const kind = (value) => value.locationKind ?? "building";
      if (
        kind(existing) !== kind(resolution) ||
        existing.coordinates?.lng !== resolution.coordinates?.lng ||
        existing.coordinates?.lat !== resolution.coordinates?.lat ||
        (kind(existing) === "area" &&
          JSON.stringify(existing.approvalRecord?.boundary ?? null) !==
            JSON.stringify(resolution.approvalRecord?.boundary ?? null))
      ) {
        throw new Error(
          `Conflicting approved location evidence for ${locationId}`,
        );
      }
    }
    group.venueIds.push(venueId);
    group.sourceVenues.push(venue.venue);
    group.eventIds.push(
      ...venue.eventIds.filter(
        (eventId) => eventMap.get(eventId)?.lifecycleState === "active",
      ),
    );
    groups.set(locationId, group);
  }

  const classifications = [];
  const mappedEventIds = new Set();
  const mappedLocations = new Map();
  const movedFromLandmarkIds = new Set();
  for (const [poiId, group] of groups) {
    group.eventIds = [...new Set(group.eventIds)];
    if (!group.eventIds.length) continue;
    const resolution = group.resolution;
    const location = {
      approvedLocationId: poiId,
      coordinates: resolution.coordinates,
      label: resolution.canonicalVenue,
      locationKind: resolution.locationKind ?? "building",
    };
    for (const eventId of group.eventIds) {
      const event = eventMap.get(eventId);
      mappedEventIds.add(event.id);
      for (const alias of [
        eventId,
        event.id,
        event.occurrenceId,
        event.identityAnchor,
        event.publishedEventId,
        ...(event.sourceOccurrenceIds ?? []),
      ])
        if (alias && !mappedLocations.has(alias))
          mappedLocations.set(alias, {
            ...location,
            sourceEvidence: group.sourceEvidence.filter(
              (proof) => proof.eventId === eventId,
            ),
          });
    }
    const isPoint = ["fixed_point", "area"].includes(resolution.locationKind);
    const poiResult = isPoint
      ? { action: "noop" }
      : reconcilePoi(pois.get(poiId), poiFromResolution(resolution));
    if (!isPoint) pois.set(poiId, poiResult.poi);
    // A newly approved destination supersedes the same source occurrence at
    // its former location. Never move unrelated sibling occurrences.
    const incoming = group.eventIds.map((id) => eventMap.get(id));
    for (const [oldId, old] of landmarks) {
      if (oldId === poiId) continue;
      const matcher = createOccurrenceMatcher(old.events ?? [], incoming);
      const moved = new Set(
        incoming.map((event) => matcher.priorFor(event)).filter(Boolean),
      );
      if (!moved.size) continue;
      const remaining = old.events.filter((event) => !moved.has(event));
      if (remaining.length) landmarks.set(oldId, { ...old, events: remaining });
      else {
        landmarks.delete(oldId);
        movedFromLandmarkIds.add(oldId);
        // Building POIs belong to their landmark and must be removed when
        // its last occurrence moves, allowing geometry reconciliation to
        // restore the former building to the background.
        pois.delete(oldId);
      }
    }
    const nextLandmark = {
      id: poiId,
      label: resolution.canonicalVenue,
      anchor: resolution.coordinates,
      locationKind: resolution.locationKind ?? "building",
      events: group.eventIds.map((id) => ({
        ...eventMap.get(id),
        coordinates: resolution.coordinates,
        locationKind: resolution.locationKind ?? "building",
        venueVerified: true,
        publicPlacement: "mapped",
        mappingStatus: "approved",
        lifecycleState: "active",
      })),
    };
    const landmarkResult = reconcileLandmark(
      landmarks.get(poiId),
      nextLandmark,
      group.sourceVenues,
    );
    landmarks.set(poiId, landmarkResult.landmark);
    classifications.push({
      poiId,
      venueIds: group.venueIds,
      eventIds: group.eventIds,
      highlightAction: poiResult.action,
      pillAction: landmarkResult.action,
      panelAction: landmarkResult.action,
      canonicalVenue: resolution.canonicalVenue,
      anchor: resolution.coordinates,
      locationKind: resolution.locationKind ?? "building",
    });
  }

  const frontendDir = join(runDir, "frontend"),
    assetsDir = join(frontendDir, "assets");
  const preservedAssets = join(runDir, ".frontend-assets-preserved");
  if (existsSync(preservedAssets) && !existsSync(assetsDir)) {
    mkdirSync(frontendDir, { recursive: true });
    renameSync(preservedAssets, assetsDir);
  }
  rmSync(preservedAssets, { recursive: true, force: true });
  if (existsSync(assetsDir)) renameSync(assetsDir, preservedAssets);
  rmSync(frontendDir, { recursive: true, force: true });
  mkdirSync(frontendDir, { recursive: true });
  if (existsSync(preservedAssets)) renameSync(preservedAssets, assetsDir);
  else mkdirSync(assetsDir, { recursive: true });
  const nextPois = [...pois.values()],
    nextLandmarks = [...landmarks.values()];
  for (const landmark of nextLandmarks)
    for (const event of landmark.events ?? []) {
      const location = {
        approvedLocationId: landmark.id,
        coordinates: landmark.anchor,
        label: landmark.label,
        locationKind: landmark.locationKind ?? "building",
      };
      for (const alias of [
        event?.id,
        event?.occurrenceId,
        event?.identityAnchor,
        event?.publishedEventId,
        ...(event?.sourceOccurrenceIds ?? []),
      ])
        if (alias && !mappedLocations.has(alias))
          mappedLocations.set(alias, location);
    }
  const projectedEvents = projectEventCatalogue(
    events,
    state,
    mappedEventIds,
    currentEventsCatalogue?.activities?.records ?? [],
    mappedLocations,
    approvedAliases,
  );
  projectedEvents.excludedOccurrences = excludedOccurrences;
  projectedEvents.locationHolds = sourceReconciliation.locationHolds;
  // Unrecoverable prior occurrence evidence is kept as a separate review queue,
  // never merged into fresh occurrences or silently discarded on later runs.
  if (currentEventsCatalogue?.recoveryHolds)
    projectedEvents.recoveryHolds = structuredClone(
      currentEventsCatalogue.recoveryHolds,
    );
  const projectedActivities = projectPublicActivityCatalogue(
    projectedEvents.activities,
    { snapshotId: run.runId },
  );
  writeJson(join(frontendDir, "approved-pois.json"), {
    schemaVersion: "1.0",
    records: nextPois,
  });
  writeJson(join(frontendDir, "approved-landmarks.json"), {
    schemaVersion: "1.0",
    records: nextLandmarks,
  });
  writeJson(join(frontendDir, "approved-events.json"), projectedEvents);
  writeJson(join(frontendDir, "approved-activities.json"), projectedActivities);
  const projectedLandmarks = projectPublicLandmarks(
    referenceLandmarkActivities(nextLandmarks, projectedEvents),
    projectedActivities,
  );
  writeJson(join(frontendDir, "approved-public-landmarks.json"), {
    schemaVersion: "1.0",
    records: projectedLandmarks,
  });
  atomicWrite(
    join(frontendDir, "approved-pois.js"),
    moduleText("APPROVED_POIS", nextPois),
  );
  atomicWrite(
    join(frontendDir, "approved-landmarks.js"),
    moduleText("APPROVED_LANDMARKS", nextLandmarks),
  );

  const removedLandmarkIds = [
    ...new Set([...pruned.removedLandmarkIds, ...movedFromLandmarkIds]),
  ].filter((id) => !landmarks.has(id));
  const removedPois = currentPois.filter(
    (poi) => removedLandmarkIds.includes(poi.id) && !pois.has(poi.id),
  );
  const restoredSourceUris = removedPois.length
    ? restorationTiles(removedPois, removedLandmarkIds)
    : [];
  const activeSourceUris = restorationTiles(nextPois);
  const restoration = removedPois.length
    ? await restorePoiBackgrounds({
        pois: removedPois,
        poiIds: removedLandmarkIds,
        outputRoot: assetsDir,
        skipSourceUris: activeSourceUris,
      })
    : {
        sourceTiles: [],
        copiedSourceUris: [],
        skippedSourceUris: [],
        restored: 0,
        downloaded: 0,
      };
  const plan = {
    schemaVersion: "1.0",
    runId: run.runId,
    status: "staged",
    classifications,
    restoredSourceUris,
    restoration: {
      copiedSourceUris: restoration.copiedSourceUris,
      deferredSourceUris: restoration.skippedSourceUris,
    },
    expiry: {
      asOf: run.window.start,
      expiredEventIds: pruned.expiredEventIds,
      removedLandmarkIds: pruned.removedLandmarkIds,
      undatedReviewEventIds: pruned.undatedReviewEventIds,
    },
    sourceReconciliation: {
      counts: sourceReconciliation.counts,
      traces: sourceReconciliation.traces,
      removedLandmarkEventIds: landmarkReconciliation.removedEventIds,
    },
    geometryChanged:
      removedPois.length > 0 ||
      classifications.some((item) => item.highlightAction !== "noop"),
    hashes: {
      pois: contentHash(nextPois),
      landmarks: contentHash(nextLandmarks),
      events: contentHash(projectedEvents),
      activities: contentHash(projectedActivities),
      publicLandmarks: contentHash(projectedLandmarks),
    },
    eventCounts: projectedEvents.counts,
    recoveryHoldCount: projectedEvents.recoveryHolds?.records?.length ?? 0,
  };
  writeJson(join(frontendDir, "plan.json"), plan);
  return plan;
}

export function writeVerifiedStageHandoffs({
  runDir,
  state,
  plan,
  verification,
}) {
  if (verification.status !== "success")
    throw new Error(
      "Cannot create successful frontend handoffs without successful executable verification",
    );
  const timestamp = new Date().toISOString(),
    written = [];
  for (const item of plan.classifications)
    for (const venueId of item.venueIds) {
      const eventIds = state.venues[venueId].eventIds;
      const definitions = {
        highlight: {
          changeAction: item.highlightAction,
          ...(item.locationKind === "fixed_point" ||
          item.locationKind === "area"
            ? {
                locationKind: item.locationKind,
                approvedLocationId: item.poiId,
                geometry: "not_applicable",
              }
            : {}),
          ...(["fixed_point", "area"].includes(item.locationKind)
            ? {}
            : { poiId: item.poiId }),
          canonicalVenue: item.canonicalVenue,
          anchor: item.anchor,
          ...(item.locationKind === "fixed_point" ||
          item.locationKind === "area"
            ? {}
            : {
                poiTilesetUrl: `public/poi-tiles/${item.poiId}/tileset.json`,
                extractionManifestUrl: `public/poi-tiles/${item.poiId}/extraction-manifest.json`,
              }),
          backgroundTileRefs: ["optimized-tiles/tileset.json"],
          frontendLayerId: "event-venues-3d",
          eventIds,
          verification: {
            command: "npm run test:poi-separation",
            status: verification.poiSeparation.status,
            browser: verification.browser,
            evidenceRef: "verification.json",
          },
          inputEventIds: eventIds,
        },
        pill: {
          changeAction: item.pillAction,
          poiId: item.poiId,
          rootId: `${item.poiId}-event-pill`,
          component: "activity-scenes/landmark-event-pill.js",
          updateMode: "successful-snapshot-reconcile",
          eventIds,
          selectedEventId: eventIds[0],
          verification: {
            command: "npm run test:event-ui",
            status: verification.eventUi.status,
            evidenceRef: "verification.json",
          },
          inputEventIds: eventIds,
        },
        panel: {
          changeAction: item.panelAction,
          poiId: item.poiId,
          component: "activity-scenes/landmark-event-panel.js",
          eventIds,
          fieldContractVersion: "1.0",
          refreshMode: "replace-active-landmark-events",
          verification: {
            command: "npm run test:event-ui",
            status: verification.eventUi.status,
            evidenceRef: "verification.json",
          },
          inputEventIds: eventIds,
        },
      };
      for (const [stage, result] of Object.entries(definitions)) {
        const outputRef = `stages/${venueId}/${stage}.json`;
        const envelope = {
          schemaVersion: "1.0",
          runId: state.runId,
          stage,
          status: "success",
          startedAt: timestamp,
          endedAt: timestamp,
          inputRefs:
            stage === "highlight"
              ? [`stages/${venueId}/resolve.json`]
              : [
                  `stages/${venueId}/${stage === "pill" ? "highlight" : "pill"}.json`,
                ],
          outputRefs: result.changeAction === "noop" ? [] : [outputRef],
          error: null,
          nextStep: null,
          result,
        };
        writeJson(join(runDir, outputRef), envelope);
        written.push(outputRef);
        state.venues[venueId].stages[stage] = {
          status: "success",
          outputRef,
          error: null,
        };
      }
    }
  return written;
}

export function commitFrontendSnapshot({
  runDir,
  root,
  run = null,
  state = null,
  commitEligibility = { eligible: true },
  preparePublication = null,
}) {
  assertCatalogueRecoverySources(state);
  const frontendDir = join(runDir, "frontend");
  const plan = JSON.parse(readFileSync(join(frontendDir, "plan.json"), "utf8"));
  if (plan.status !== "verified")
    throw new Error("Refusing to commit an unverified frontend snapshot");
  if (commitEligibility?.eligible !== true)
    throw new Error(
      `Refusing to commit an ineligible frontend snapshot: ${(commitEligibility?.reasons ?? []).join(", ")}`,
    );
  run ??= existsSync(join(runDir, "run.json"))
    ? JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"))
    : {
        runId: plan.runId,
        window: {
          start: new Date().toISOString(),
          end: new Date(Date.now() + 7 * 86400000).toISOString(),
        },
      };
  const assets = join(frontendDir, "assets"),
    backupRoot = join(frontendDir, "commit-backup");
  rmSync(backupRoot, { recursive: true, force: true });
  const files = [];
  const walk = (directory, prefix = "") => {
    if (!existsSync(directory)) return;
    for (const name of readdirSync(directory)) {
      const absolute = join(directory, name),
        relative = join(prefix, name);
      if (statSync(absolute).isDirectory()) walk(absolute, relative);
      else files.push({ source: absolute, relative });
    }
  };
  walk(assets);
  const immutableGeometry = loadPreparedSnapshotGeometry(runDir);
  const mutableFiles = immutableGeometry
    ? files.filter(
        (file) =>
          !file.relative.startsWith(
            `optimized-tiles${process.platform === "win32" ? "\\" : "/"}`,
          ),
      )
    : files;
  const journal = [];
  const pointerPath = join(root, "data/approved-snapshot.json");
  const previousPointer = existsSync(pointerPath)
    ? readFileSync(pointerPath)
    : null;
  let activated = false;
  let publicationGuard = null;
  try {
    publicationGuard = preparePublication?.({ assets, files: mutableFiles });
    for (const file of mutableFiles) {
      const destination = join(root, file.relative),
        backup = join(backupRoot, file.relative),
        existed = existsSync(destination);
      if (existed) {
        mkdirSync(dirname(backup), { recursive: true });
        copyGeometryFile(destination, backup);
      }
      mkdirSync(dirname(destination), { recursive: true });
      const temporary = `${destination}.pipeline-next-${process.pid}`;
      copyGeometryFile(file.source, temporary);
      renameSync(temporary, destination);
      journal.push({ destination, backup, existed });
    }
    const publishedAt = new Date().toISOString();
    const current = loadCurrentApprovedData(
      root,
      state?.catalogueRecovery,
    ).snapshot;
    const candidateTileset = join(
      assets,
      "public/poi-tiles/event-venues/tileset.json",
    );
    const tileset = existsSync(candidateTileset)
      ? JSON.parse(readFileSync(candidateTileset, "utf8"))
      : current
        ? JSON.parse(
            readFileSync(join(current.directory, current.tilesetRef), "utf8"),
          )
        : { asset: { version: "1.0" }, geometricError: 0, root: {} };
    const preparedGeometry = loadPreparedSnapshotGeometry(runDir);
    if (!preparedGeometry) makeTilesetUrisDurable(tileset);
    const records = (name) =>
      JSON.parse(readFileSync(join(frontendDir, name), "utf8")).records;
    const activities = JSON.parse(
      readFileSync(join(frontendDir, "approved-activities.json"), "utf8"),
    );
    const internalCatalogue = JSON.parse(
      readFileSync(join(frontendDir, "approved-events.json"), "utf8"),
    );
    const referencedLandmarks = referenceLandmarkActivities(
      records("approved-landmarks.json"),
      internalCatalogue,
    );
    const publicLandmarks = projectPublicLandmarks(
      referencedLandmarks,
      activities,
    );
    const sourceHealth = Object.fromEntries(
      Object.entries(state?.sources ?? {}).map(([name, source]) => [
        name,
        (source.status === "retained" && run.retainedSourceHealth?.[name]) || {
          status: source.status,
          role: source.sourceRole ?? "authoritative",
          mode: source.operatingMode ?? "required",
          lastSuccessfulAt:
            source.status === "success"
              ? (source.completedAt ?? publishedAt)
              : null,
          reasonCode: source.blockerReasonCode ?? null,
          counts: source.counts ?? {},
        },
      ]),
    );
    const snapshot = {
      schemaVersion: "1.0",
      snapshotId: run.runId,
      publishedAt,
      coveredWindow: {
        start: run.window.start.slice(0, 10),
        end: run.window.end.slice(0, 10),
        timezone: run.timezone ?? "Asia/Singapore",
      },
      ...snapshotFreshness(current, state?.sources, publishedAt),
      sourceHealth,
      landmarksRef: "landmarks.json",
      poisRef: "pois.json",
      tilesetRef: "tileset.json",
      ...(preparedGeometry
        ? {
            backgroundTilesetRef: "background-tileset.json",
            geometryAssetsRef: "geometry-assets.json",
          }
        : {}),
      activitiesRef: "activities.json",
      internalEventsRef: "internal-events.json",
      eventPipelineProvenance: {
        ...(state?.catalogueRecovery
          ? { catalogueRecovery: state.catalogueRecovery }
          : {}),
        normalizationArtifacts: state?.normalization?.artifactRefs ?? [],
        deduplicationArtifacts: state?.deduplication?.artifactRefs ?? [],
        deduplicationCounts: state?.deduplication?.counts ?? null,
        supportingDiscoveryRefs: Object.values(state?.sources ?? {}).flatMap(
          (source) => source.confirmationRefs ?? [],
        ),
      },
      previousSnapshotId: current?.snapshotId ?? null,
      contentHash: "0".repeat(64),
    };
    const staged = stageImmutableSnapshot({
      root,
      snapshot,
      commitEligibility,
      geometryAssets: preparedGeometry?.geometryAssets ?? [],
      artifacts: {
        ...preparedGeometry?.extractionProofArtifacts(),
        ...(preparedGeometry
          ? { "background-tileset.json": preparedGeometry.background }
          : {}),
        "landmarks.json": `${JSON.stringify(publicLandmarks, null, 2)}\n`,
        "pois.json": `${JSON.stringify(records("approved-pois.json"), null, 2)}\n`,
        "activities.json": `${JSON.stringify(activities, null, 2)}\n`,
        "internal-events.json": `${JSON.stringify(internalCatalogue, null, 2)}\n`,
        "tileset.json":
          preparedGeometry?.overlay ?? `${JSON.stringify(tileset, null, 2)}\n`,
      },
    });
    publicationGuard?.beforeActivate?.();
    activateStagedSnapshot({ root, staged });
    activated = true;
    plan.status = "committed";
    plan.committedAt = publishedAt;
    plan.snapshotId = run.runId;
    plan.previousSnapshotId = current?.snapshotId ?? null;
    writeJson(join(frontendDir, "plan.json"), plan);
    rmSync(backupRoot, { recursive: true, force: true });
    return plan;
  } catch (error) {
    if (activated) {
      if (previousPointer === null) rmSync(pointerPath, { force: true });
      else atomicWrite(pointerPath, previousPointer);
    }
    for (const item of journal.reverse()) {
      if (item.existed) copyGeometryFile(item.backup, item.destination);
      else rmSync(item.destination, { force: true });
    }
    publicationGuard?.rollback?.();
    throw new Error(
      `Frontend snapshot commit rolled back before activation: ${error.message}`,
    );
  }
}
