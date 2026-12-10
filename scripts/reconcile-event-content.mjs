import { createHash } from "node:crypto";
import {
  createOccurrenceMatcher,
  publishedMappingStillValid,
} from "./lib/event-occurrence-matching.mjs";

export const normalizeVenue = (value = "") =>
  String(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");

const sourceIdentity = (event) =>
  (event.sources || [])
    .map((source) => `${source.source || ""}:${source.sourceId || ""}`)
    .filter((value) => !value.endsWith(":"))
    .sort()[0];

export const stableEventKey = (event) =>
  String(
    event.identityAnchor ||
      sourceIdentity(event) ||
      event.occurrenceId ||
      event.id ||
      event.parentEventId,
  );

const eventSourceNames = (event) =>
  new Set(
    [
      ...(event.sources ?? []).map(({ source }) => source),
      ...(event.sourceContributions ?? []).map(contributionSource),
    ].filter(Boolean),
  );

const filterSupportedSources = (event, supportedSources) => ({
  ...event,
  sources: (event.sources ?? []).filter(
    ({ source }) => !source || supportedSources.has(source),
  ),
  sourceContributions: (event.sourceContributions ?? []).filter((item) => {
    const source = contributionSource(item);
    return !source || supportedSources.has(source);
  }),
});

export function reconcileActivityIdentity(current, incoming, { matcher } = {}) {
  if (!current) return incoming;
  const identityMatcher =
    matcher ?? createOccurrenceMatcher([current], [incoming]);
  if (identityMatcher.priorFor(incoming) !== current) return incoming;
  if (
    !current.identityAnchor &&
    !current.publishedEventId &&
    !current.occurrenceId
  )
    return incoming;
  const identityAnchor =
    current.identityAnchor ??
    current.publishedEventId ??
    stableEventKey(current);
  return {
    ...incoming,
    sourceOccurrenceIds: [
      ...new Set(
        [
          ...(incoming.sourceOccurrenceIds ?? []),
          incoming.occurrenceId,
          incoming.id,
        ].filter(Boolean),
      ),
    ],
    id: identityAnchor,
    occurrenceId: identityAnchor,
    identityAnchor,
    publishedEventId: current.publishedEventId ?? identityAnchor,
  };
}

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
};

export const contentHash = (value) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");

export function reconcileLandmark(current, next) {
  if (!current) return { action: "create", landmark: next };
  const landmarkEventKey = (event) =>
    String(
      event.identityAnchor ??
        event.occurrenceId ??
        event.id ??
        stableEventKey(event),
    );
  // Current events have already passed source availability, placement and expiry
  // reconciliation. A venue update must not erase another accounted activity
  // that happens to share its physical building (including stale source carry).
  const events = new Map(
    (current.events ?? []).map((event) => [landmarkEventKey(event), event]),
  );
  const matcher = createOccurrenceMatcher(
    current.events ?? [],
    next.events ?? [],
  );
  for (const event of next.events || []) {
    const prior = matcher.priorFor(event);
    const reconciled = reconcileActivityIdentity(prior, event, { matcher });
    if (prior) events.delete(landmarkEventKey(prior));
    events.set(landmarkEventKey(reconciled), reconciled);
  }
  const landmark = { ...current, ...next, events: [...events.values()] };
  return contentHash(current) === contentHash(landmark)
    ? { action: "noop", landmark: current }
    : { action: "update", landmark };
}

export function reconcilePoi(current, next) {
  if (!current) return { action: "create", poi: next };
  return contentHash(current) === contentHash(next)
    ? { action: "noop", poi: current }
    : { action: "update", poi: next };
}

const contributionSource = (contribution) =>
  contribution.sourceName ??
  String(contribution.sourceRecordId ?? "").split(":")[0] ??
  null;

export function reconcileSourceAvailability({
  previousEvents = [],
  currentEvents = [],
  sourceStatuses = {},
  asOf = new Date().toISOString(),
}) {
  const supportedSources = new Set(Object.keys(sourceStatuses));
  const preparedPrevious = previousEvents.map((original) => {
    const sourceNames = eventSourceNames(original);
    const retiredSourceNames = [...sourceNames].filter(
      (source) => !supportedSources.has(source),
    );
    return {
      original,
      event: filterSupportedSources(original, supportedSources),
      retiredSourceNames,
      retiredOnly:
        sourceNames.size > 0 && retiredSourceNames.length === sourceNames.size,
    };
  });
  const matcher = createOccurrenceMatcher(
    preparedPrevious.map(({ event }) => event),
    currentEvents,
  );
  const matchedPrevious = new Set();
  const traces = [];
  const events = currentEvents.map((incoming) => {
    const prior = matcher.priorFor(incoming);
    const event = reconcileActivityIdentity(prior, incoming, { matcher });
    if (prior) matchedPrevious.add(prior);
    if (!prior) return event;
    const currentContributionIds = new Set(
      (event.sourceContributions ?? []).map(
        ({ sourceRecordId }) => sourceRecordId,
      ),
    );
    const carried = (prior.sourceContributions ?? [])
      .filter((contribution) => {
        const status = sourceStatuses[contributionSource(contribution)];
        return (
          !currentContributionIds.has(contribution.sourceRecordId) &&
          status &&
          status !== "success" &&
          status !== "disabled"
        );
      })
      .map((contribution) => ({
        ...contribution,
        ...(sourceStatuses[contributionSource(contribution)] === "retained"
          ? {}
          : {
              freshness: "stale",
              staleSince: contribution.staleSince ?? asOf,
              staleReason: "source_unavailable",
            }),
      }));
    if (!carried.length) return event;
    const sourceContributions = [
      ...(event.sourceContributions ?? []),
      ...carried,
    ];
    const fields = [
      ...new Set(sourceContributions.flatMap(({ fields = [] }) => fields)),
    ];
    const fieldFreshness = Object.fromEntries(
      fields.map((field) => [
        field,
        sourceContributions.some(
          (item) =>
            item.freshness === "current" && item.fields?.includes(field),
        )
          ? "current"
          : "stale",
      ]),
    );
    traces.push({
      eventId: stableEventKey(event),
      outcome: "carry_forward_stale",
      sourceRecordIds: carried.map(({ sourceRecordId }) => sourceRecordId),
    });
    return {
      ...event,
      sourceContributions,
      freshness: Object.values(fieldFreshness).every(
        (value) => value === "current",
      )
        ? "current"
        : "stale",
      staleReason: carried.some(({ freshness }) => freshness === "stale")
        ? "source_unavailable"
        : event.staleReason,
      fieldFreshness,
    };
  });
  for (const {
    original,
    event: previous,
    retiredOnly,
    retiredSourceNames,
  } of preparedPrevious) {
    if (matchedPrevious.has(previous)) continue;
    if (retiredOnly) {
      traces.push({
        eventId: stableEventKey(previous),
        outcome: "archived",
        reasonCode: "source_retired",
        sourceNames: retiredSourceNames,
        sourceRecordIds: (original.sourceContributions ?? [])
          .map(({ sourceRecordId }) => sourceRecordId)
          .filter(Boolean),
      });
      continue;
    }
    const contributionStatuses = [...eventSourceNames(previous)]
      .map((source) => sourceStatuses[source])
      .filter(Boolean);
    const expired = isExpiredEvent(previous, asOf);
    if (
      expired ||
      (contributionStatuses.length &&
        contributionStatuses.every((status) => status === "success"))
    ) {
      traces.push({
        eventId: stableEventKey(previous),
        outcome: "archived",
        reasonCode: expired ? "expired" : "source_record_removed",
      });
      continue;
    }
    if (contributionStatuses.includes("retained") &&
        contributionStatuses.every((status) => status === "retained" || status === "disabled")) {
      events.push(previous);
      continue;
    }
    if (
      contributionStatuses.some(
        (status) => status && status !== "success" && status !== "disabled",
      )
    ) {
      const sourceContributions = (previous.sourceContributions ?? []).map(
        (item) => ({
          ...item,
          freshness: "stale",
          staleSince: item.staleSince ?? asOf,
          staleReason: "source_unavailable",
        }),
      );
      events.push({
        ...previous,
        sourceContributions,
        freshness: "stale",
        staleReason: "source_unavailable",
      });
      traces.push({
        eventId: stableEventKey(previous),
        outcome: "carry_forward_stale",
        sourceRecordIds: sourceContributions.map(
          ({ sourceRecordId }) => sourceRecordId,
        ),
      });
    }
  }
  return {
    events,
    traces,
    counts: {
      current: currentEvents.length,
      carriedForwardStale: traces.filter(
        ({ outcome }) => outcome === "carry_forward_stale",
      ).length,
      archived: traces.filter(({ outcome }) => outcome === "archived").length,
      retired: traces.filter(
        ({ reasonCode }) => reasonCode === "source_retired",
      ).length,
    },
  };
}

export function reconcilePublishedLandmarks({ landmarks = [], events = [] }) {
  const removedEventIds = [];
  const records = landmarks.map((landmark) => {
    const matcher = createOccurrenceMatcher(landmark.events ?? [], events);
    return {
      ...landmark,
      events: (landmark.events ?? []).flatMap((published) => {
        const current = matcher.currentFor(published);
        if (!current || !publishedMappingStillValid(published, current)) {
          removedEventIds.push(stableEventKey(published));
          return [];
        }
        if (current.lifecycleState && current.lifecycleState !== "active") {
          removedEventIds.push(stableEventKey(published));
          return [];
        }
        return [
          {
            ...published,
            ...current,
            coordinates: published.coordinates,
            venueVerified: published.venueVerified,
            publicPlacement: published.publicPlacement,
            mappingStatus: published.mappingStatus,
            lifecycleState:
              current.lifecycleState ?? published.lifecycleState ?? "active",
          },
        ];
      }),
    };
  });
  return { records, removedEventIds };
}

const parseEnd = (event) => {
  for (const value of [
    event.schedule?.finalKnownOccurrence,
    event.schedule?.end,
    event.endDateTime,
    event.startDateTime,
  ]) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  const dates =
    String(event.dateText || "").match(
      /(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}|\d{1,2}\s+[A-Za-z]{3}\s+\d{4}/g,
    ) || [];
  if (!dates.length) return null;
  const parsed = Date.parse(`${dates.at(-1)} 23:59:59 GMT+0800`);
  return Number.isFinite(parsed) ? parsed : null;
};

export const isExpiredEvent = (event, asOf) => {
  const end = parseEnd(event);
  return end === null ? false : end < new Date(asOf).valueOf();
};

export function pruneExpiredContent({ landmarks, pois, asOf }) {
  const nextLandmarks = [];
  const removedLandmarkIds = [];
  const expiredEventIds = [];
  const undatedReviewEventIds = [];
  for (const landmark of landmarks) {
    const events = (landmark.events || []).filter((event) => {
      if (parseEnd(event) === null) undatedReviewEventIds.push(event.id);
      const expired = isExpiredEvent(event, asOf);
      if (expired) expiredEventIds.push(event.id);
      return !expired;
    });
    if (!events.length) removedLandmarkIds.push(landmark.id);
    else nextLandmarks.push({ ...landmark, events });
  }
  const removed = new Set(removedLandmarkIds);
  return {
    landmarks: nextLandmarks,
    pois: pois.filter((poi) => !removed.has(poi.id)),
    expiredEventIds,
    removedLandmarkIds,
    undatedReviewEventIds,
  };
}
