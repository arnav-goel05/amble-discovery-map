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

const filterSupportedSources = (event, supportedSources) =>
  retainSources(
    event,
    (event.sources ?? []).filter(
      ({ source }) => !source || supportedSources.has(source),
    ),
    (event.sourceContributions ?? []).filter((item) => {
      const source = contributionSource(item);
      return !source || supportedSources.has(source);
    }),
  );

// Once membership changes, aggregate metadata cannot be attributed by array
// position. Retain only IDs and links explicitly tied to a surviving source.
const retainSources = (event, sources, sourceContributions) => {
  const result = { ...event, sources, sourceContributions };
  if (
    sources.length === (event.sources ?? []).length &&
    sourceContributions.length === (event.sourceContributions ?? []).length
  )
    return result;
  // A field list says that a source supplied a field, not which value it
  // supplied. Only retain aggregate text if a surviving contribution records
  // that exact value. Older snapshots lack this evidence and must be held.
  for (const field of [
    "title",
    "description",
    "category",
    "price",
    "organizer",
  ]) {
    if (event[field] == null) continue;
    const supported = sourceContributions.some(
      (item) => item.fieldValues && item.fieldValues[field] === event[field],
    );
    if (!supported) {
      delete result[field];
      if (field === "title") result.unattributedRequiredTitle = true;
    }
  }
  // A shared name/address does not establish that a surviving source supplied
  // the approved pin. Require explicit, exact provenance for the whole binding.
  const preciseKeys = ["approvedLocationId", "coordinates", "venueId"];
  if (preciseKeys.some((key) => event[key] != null)) {
    const supported = sourceContributions.some(({ fieldValues }) => {
      const values = fieldValues?.approvedLocation;
      return (
        values &&
        preciseKeys.every(
          (key) =>
            JSON.stringify(values[key] ?? null) ===
            JSON.stringify(event[key] ?? null),
        )
      );
    });
    if (!supported) result.unattributedRequiredLocation = true;
  }
  // Exact source-scoped values are required after membership changes. A field
  // name alone cannot establish that the surviving source supplied this value.
  for (const [field, keys] of Object.entries({
    location: ["venue", "venueName", "address"],
    occurrence: [
      "startsAt",
      "endsAt",
      "startDateTime",
      "endDateTime",
      "dateText",
      "timeText",
      "allDay",
      "schedule",
    ],
  })) {
    if (!keys.some((key) => event[key] != null)) continue;
    const supported = sourceContributions.some(({ fieldValues }) => {
      const values = fieldValues?.[field];
      if (!values) return false;
      if (
        keys.every(
          (key) =>
            JSON.stringify(values[key] ?? null) ===
            JSON.stringify(event[key] ?? null),
        )
      )
        return true;
      // Projection replaces the source venue label with the approved canonical
      // label. The source's own registry binding connects those two values.
      const binding = fieldValues.approvedLocation;
      return (
        field === "location" &&
        binding &&
        JSON.stringify(binding.rawLocation) === JSON.stringify(values) &&
        binding.approvedLocationId === event.approvedLocationId &&
        normalizeVenue(binding.canonicalVenue) ===
          normalizeVenue(event.venue) &&
        (event.venueName == null ||
          normalizeVenue(values.venueName) ===
            normalizeVenue(event.venueName)) &&
        JSON.stringify(values.address ?? null) ===
          JSON.stringify(event.address ?? null)
      );
    });
    if (!supported)
      result[
        `unattributedRequired${field === "location" ? "Location" : "Occurrence"}`
      ] = true;
  }
  for (const field of ["sessions", "venueOccurrences"]) {
    if (!event[field]) continue;
    const supported = new Set(
      sourceContributions.flatMap(({ fieldValues }) =>
        (fieldValues?.[field] ?? []).map((value) => JSON.stringify(value)),
      ),
    );
    result[field] = event[field].filter(
      (value) =>
        supported.has(JSON.stringify(value)) ||
        (field === "venueOccurrences" &&
          sourceContributions.some(({ fieldValues }) => {
            const binding = fieldValues?.approvedLocation;
            if (
              !binding ||
              binding.approvedLocationId !== event.approvedLocationId ||
              value.approvedLocationId !== event.approvedLocationId ||
              normalizeVenue(value.publishedVenueName) !==
                normalizeVenue(binding.canonicalVenue)
            )
              return false;
            return (fieldValues.venueOccurrences ?? []).some((raw) => {
              const projected = {
                ...raw,
                approvedLocationId: value.approvedLocationId,
                locationKind: value.locationKind,
                publishedVenueName: binding.canonicalVenue,
                address: raw.address ?? event.address ?? null,
                publicPlacement: "mapped",
                mappingStatus: "approved",
              };
              return JSON.stringify(projected) === JSON.stringify(value);
            });
          })),
    );
    // Deduplication combines source-specific session/venue IDs, while the
    // public projection chooses one venue occurrence. If that occurrence came
    // from the removed source, rebuild it from the surviving source's own
    // single occurrence and the independently verified binding.
    if (
      field === "venueOccurrences" &&
      !result[field].length &&
      event[field].length === 1
    ) {
      const candidates = sourceContributions.flatMap(({ fieldValues }) => {
        const binding = fieldValues?.approvedLocation;
        const raw = fieldValues?.venueOccurrences;
        if (
          !binding ||
          binding.approvedLocationId !== event.approvedLocationId ||
          raw?.length !== 1
        )
          return [];
        return [
          {
            ...raw[0],
            approvedLocationId: binding.approvedLocationId,
            locationKind: event[field][0].locationKind,
            publishedVenueName: binding.canonicalVenue,
            address: raw[0].address ?? event.address ?? null,
            publicPlacement: "mapped",
            mappingStatus: "approved",
          },
        ];
      });
      if (candidates.length === 1) result[field] = candidates;
    }
    if (result[field].length !== event[field].length && !result[field].length)
      result[
        field === "sessions"
          ? "unattributedRequiredOccurrence"
          : "unattributedRequiredLocation"
      ] = true;
  }
  const ids = new Set(
    sources.map(({ source, sourceId }) => `${source}:${sourceId}`),
  );
  // The normalizer adds an unscoped provider alias beside a venue-scoped
  // source ID. Derive only that exact alias, never other listing siblings.
  const retainedProviderAliases = new Set(
    sources.flatMap(({ source, sourceId }) => {
      const id = String(sourceId ?? "");
      if (!id.includes("#provider-")) return [];
      return [`${source}:${id.replace(/#venue-[a-f0-9]{12}$/, "")}`];
    }),
  );
  const urls = new Set(
    sources
      .flatMap(({ sourceUrl, verifiedEventUrl, url }) => [
        sourceUrl,
        verifiedEventUrl,
        url,
      ])
      .filter(Boolean),
  );
  // Aggregate URLs belonged to the original primary source, which may have
  // been removed. Do not make them available to the surviving sources.
  if (!urls.has(event.eventUrl)) {
    delete result.eventUrl;
  }
  if (!urls.has(event.officialUrl)) {
    delete result.officialUrl;
  }
  for (const field of ["sourceOccurrenceIds", "stableSourceOccurrenceIds"]) {
    if (event[field])
      result[field] = event[field].filter(
        (id) => ids.has(id) || retainedProviderAliases.has(id),
      );
  }
  for (const field of ["sourceLinks", "sourceOffers"]) {
    if (event[field])
      result[field] = event[field].filter((item) =>
        urls.has(
          typeof item === "string" ? item : (item.url ?? item.sourceUrl),
        ),
      );
  }
  return result;
};

const carriedFreshness = (previous, contributions) => {
  const stale = contributions.find((item) => item.freshness === "stale");
  const hasFreshness = contributions.some((item) => item.freshness);
  const fields = [
    ...new Set(contributions.flatMap((item) => item.fields ?? [])),
  ];
  const result = {
    freshness: stale
      ? "stale"
      : hasFreshness
        ? "current"
        : (previous.freshness ?? "current"),
    ...(stale || (!hasFreshness && previous.freshness === "stale")
      ? { staleReason: stale?.staleReason ?? previous.staleReason }
      : {}),
  };
  if (fields.length)
    result.fieldFreshness = Object.fromEntries(
      fields.map((field) => [
        field,
        contributions.some(
          (item) =>
            item.freshness === "current" && item.fields?.includes(field),
        )
          ? "current"
          : "stale",
      ]),
    );
  return result;
};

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
  excludedOccurrences = [],
  heldOccurrences = [],
  previousLocationHolds = [],
  sourceStatuses = {},
  asOf = new Date().toISOString(),
}) {
  // Exclusions are occurrence decisions, not parent-listing decisions. Use
  // the same ambiguity-aware matcher as replacement so siblings survive.
  const exclusions = excludedOccurrences.map((entry) => entry.event ?? entry);
  const previousExclusions = createOccurrenceMatcher(
    previousEvents,
    exclusions,
  );
  const ambiguousPrevious = new Set();
  const excludeFrom = (events) => {
    const removed = new Map();
    const exclusionMatcher = createOccurrenceMatcher(events, exclusions, {
      allowManyToOne: true,
    });
    for (const exclusion of exclusions) {
      const matched = exclusionMatcher.priorFor(exclusion);
      if (!matched) {
        const ambiguous = createOccurrenceMatcher(events, [exclusion]).priorFor(
          exclusion,
        );
        if (ambiguous && events === previousEvents)
          ambiguousPrevious.add(ambiguous);
        continue;
      }
      const ids = new Set(
        [
          ...(exclusion.sourceContributions ?? []).map(
            (item) => item.sourceRecordId,
          ),
          ...(exclusion.sources ?? []).map(
            (source) => `${source.source}:${source.sourceId}`,
          ),
        ].filter(Boolean),
      );
      const entry = removed.get(matched) ?? {
        ids: new Set(),
        aliases: new Set(),
        whole: false,
      };
      for (const id of ids) entry.ids.add(id);
      for (const id of exclusion.sourceOccurrenceIds ?? [])
        entry.aliases.add(id);
      if (!ids.size) entry.whole = true;
      removed.set(matched, entry);
    }
    return events.flatMap((event) => {
      const entry = removed.get(event);
      if (!entry) return [event];
      if (entry.whole) return [];
      const sources = (event.sources ?? []).filter(
        (source) => !entry.ids.has(`${source.source}:${source.sourceId}`),
      );
      const sourceContributions = (event.sourceContributions ?? []).filter(
        (item) => !entry.ids.has(item.sourceRecordId),
      );
      if (!sources.length && !sourceContributions.length) return [];
      return [retainSources(event, sources, sourceContributions)];
    });
  };
  previousEvents = excludeFrom(previousEvents);
  currentEvents = excludeFrom(currentEvents);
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
  const heldByPrevious = new Map();
  const heldMatcher = createOccurrenceMatcher(
    preparedPrevious.map(({ event }) => event),
    heldOccurrences,
    { allowManyToOne: true },
  );
  for (const held of heldOccurrences) {
    // Several source occurrences may have contributed to the same published
    // event. Match each review independently, while still checking ambiguity
    // against the complete set of previous occurrences.
    const previous = heldMatcher.priorFor(held);
    if (!previous) {
      const ambiguous = createOccurrenceMatcher(
        preparedPrevious.map(({ event }) => event),
        [held],
      ).priorFor(held);
      if (ambiguous)
        heldByPrevious.set(
          ambiguous,
          new Set(
            (ambiguous.sourceContributions ?? []).map(
              ({ sourceRecordId }) => sourceRecordId,
            ),
          ),
        );
      continue;
    }
    const identities = heldByPrevious.get(previous) ?? new Set();
    for (const item of held.sourceContributions ?? [])
      if (item.sourceRecordId) identities.add(item.sourceRecordId);
    for (const source of held.sources ?? [])
      if (source.source && source.sourceId)
        identities.add(`${source.source}:${source.sourceId}`);
    heldByPrevious.set(previous, identities);
  }
  for (const { original, event } of preparedPrevious) {
    if (ambiguousPrevious.has(original))
      heldByPrevious.set(
        event,
        new Set(
          (event.sourceContributions ?? []).map(
            ({ sourceRecordId }) => sourceRecordId,
          ),
        ),
      );
  }
  const heldPrevious = new Set(heldByPrevious.keys());
  const matchedPrevious = new Set();
  const traces = excludedOccurrences.flatMap((entry) => {
    const event = previousExclusions.priorFor(entry.event ?? entry);
    return event
      ? [
          {
            eventId: stableEventKey(event),
            outcome: "excluded",
            reasonCode: entry.reasonCode ?? "source_occurrence_excluded",
          },
        ]
      : [];
  });
  const locationHolds = [];
  const heldReturns = new Map();
  const recordIds = (event) =>
    new Set(
      [
        ...(event.sourceContributions ?? []).map(
          ({ sourceRecordId }) => sourceRecordId,
        ),
        ...(event.sources ?? []).map(
          ({ source, sourceId }) =>
            source && sourceId && `${source}:${sourceId}`,
        ),
      ].filter(Boolean),
    );
  // A return must have the same source occurrence evidence, a unique claim in
  // both directions, and an approved location consistent with the held record.
  // Exclusions are applied to private holds too, so an excluded offer cannot
  // reappear after an outage.
  const holdIndex = Symbol("holdIndex");
  const holdEvents = previousLocationHolds.flatMap((hold, index) =>
    hold.event && !isExpiredEvent(hold.event, asOf)
      ? [{ ...hold.event, [holdIndex]: index }]
      : [],
  );
  // Match exclusions against all holds at once: an occurrence shared by
  // multiple undated holds is ambiguous and must not remove either one.
  const eligibleHolds = excludeFrom(holdEvents).flatMap((heldEvent) => {
    const { [holdIndex]: index, ...original } = heldEvent;
    const names = eventSourceNames(original);
    if (names.size && [...names].every((name) => !supportedSources.has(name)))
      return [];
    const event = filterSupportedSources(original, supportedSources);
    return [{ ...previousLocationHolds[index], event }];
  });
  const holdMatcher = createOccurrenceMatcher(
    eligibleHolds.map(({ event }) => event),
    currentEvents,
  );
  const candidates = new Map();
  for (const hold of eligibleHolds) {
    const ids = recordIds(hold.event);
    const matches = currentEvents.filter((event) =>
      [...recordIds(event)].some((id) => ids.has(id)),
    );
    candidates.set(hold, matches);
  }
  for (const hold of eligibleHolds) {
    const matches = candidates.get(hold);
    const incoming = matches[0];
    const fresh = [...eventSourceNames(hold.event)].every(
      (name) => sourceStatuses[name] === "success",
    );
    const approved =
      incoming &&
      Boolean(
        incoming._occurrenceApprovedLocationId ||
        (incoming.mappingStatus === "approved" && incoming.approvedLocationId),
      );
    const unique =
      matches.length === 1 &&
      eligibleHolds.filter((other) => candidates.get(other).includes(incoming))
        .length === 1;
    if (
      fresh &&
      approved &&
      unique &&
      holdMatcher.priorFor(incoming) === hold.event &&
      publishedMappingStillValid(hold.event, incoming)
    ) {
      heldReturns.set(incoming, hold.event);
    } else locationHolds.push(hold);
  }
  const events = currentEvents.map((incoming) => {
    const prior = matcher.priorFor(incoming);
    let event = reconcileActivityIdentity(prior, incoming, { matcher });
    const held = heldReturns.get(incoming);
    if (held && !prior) {
      const anchor =
        held.identityAnchor ?? held.publishedEventId ?? held.occurrenceId;
      const claimed =
        anchor &&
        previousEvents.some((item) =>
          [
            item.identityAnchor,
            item.publishedEventId,
            item.occurrenceId,
            item.id,
          ].includes(anchor),
        );
      const holdMatcher = createOccurrenceMatcher([held], [incoming]);
      if (!claimed)
        event = reconcileActivityIdentity(held, incoming, {
          matcher: holdMatcher,
        });
      // Only restore source-scoped occurrence lineage, never old offers or
      // aggregate fields. A split occurrence keeps its own ID if the former
      // shared anchor belongs to the still-published sibling.
      const incomingIds = recordIds(incoming);
      const attributableHold = retainSources(
        held,
        (held.sources ?? []).filter(({ source, sourceId }) =>
          incomingIds.has(`${source}:${sourceId}`),
        ),
        (held.sourceContributions ?? []).filter(({ sourceRecordId }) =>
          incomingIds.has(sourceRecordId),
        ),
      );
      event = {
        ...event,
        sourceOccurrenceIds: [
          ...new Set([
            ...(event.sourceOccurrenceIds ?? []),
            ...(attributableHold.sourceOccurrenceIds ?? []),
          ]),
        ],
        stableSourceOccurrenceIds: [
          ...new Set([
            ...(event.stableSourceOccurrenceIds ?? []),
            ...(attributableHold.stableSourceOccurrenceIds ?? []),
          ]),
        ],
        ...(claimed && anchor
          ? {
              previousPublishedEventIds: [
                ...new Set([
                  ...(event.previousPublishedEventIds ?? []),
                  anchor,
                ]),
              ],
            }
          : {}),
      };
    }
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
        const held =
          !isExpiredEvent(prior, asOf) &&
          heldByPrevious.get(prior)?.has(contribution.sourceRecordId);
        return (
          !currentContributionIds.has(contribution.sourceRecordId) &&
          (held || (status && status !== "success" && status !== "disabled"))
        );
      })
      .map((contribution) => ({
        ...contribution,
        ...(heldByPrevious.get(prior)?.has(contribution.sourceRecordId) &&
        !isExpiredEvent(prior, asOf)
          ? {
              freshness: "stale",
              staleSince: contribution.staleSince ?? asOf,
              staleReason: "date_needs_review",
            }
          : sourceStatuses[contributionSource(contribution)] === "retained"
            ? {}
            : {
                freshness: "stale",
                staleSince: contribution.staleSince ?? asOf,
                staleReason: "source_unavailable",
              }),
      }));
    if (!carried.length) return event;
    // A stable occurrence can move, but another provider's older offer and
    // location evidence do not move with it. Hold that contribution until it
    // can be verified, without duplicating the shared occurrence identity.
    if (!publishedMappingStillValid(prior, incoming)) {
      const carriedIds = new Set(
        carried.map(({ sourceRecordId }) => sourceRecordId),
      );
      const heldSources = (prior.sources ?? []).filter(({ source, sourceId }) =>
        carriedIds.has(`${source}:${sourceId}`),
      );
      locationHolds.push({
        reasonCode: "source_location_changed",
        event: retainSources(prior, heldSources, carried),
      });
      traces.push({
        eventId: stableEventKey(event),
        outcome: "held",
        reasonCode: "source_location_changed",
        sourceRecordIds: carried.map(({ sourceRecordId }) => sourceRecordId),
      });
      return event;
    }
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
      ...(carried.some(({ staleReason }) => staleReason === "date_needs_review")
        ? { reasonCode: "date_needs_review" }
        : {}),
    });
    const carriedIds = new Set(
      carried.map(({ sourceRecordId }) => sourceRecordId),
    );
    const sources = [...(event.sources ?? [])];
    for (const source of prior.sources ?? []) {
      const id = `${source.source}:${source.sourceId}`;
      if (
        carriedIds.has(id) &&
        !sources.some((item) => `${item.source}:${item.sourceId}` === id)
      )
        sources.push(source);
    }
    const carriedSources = (prior.sources ?? []).filter(
      ({ source, sourceId }) => carriedIds.has(`${source}:${sourceId}`),
    );
    const attributable = retainSources(prior, carriedSources, carried);
    return {
      ...event,
      sources,
      sourceContributions,
      ...Object.fromEntries(
        [
          "sourceOccurrenceIds",
          "stableSourceOccurrenceIds",
          "sourceLinks",
          "sourceOffers",
        ].map((field) => [
          field,
          [
            ...new Map(
              [...(event[field] ?? []), ...(attributable[field] ?? [])].map(
                (item) => [JSON.stringify(item), item],
              ),
            ).values(),
          ],
        ]),
      ),
      freshness:
        !carried.some(({ freshness }) => freshness === "stale") &&
        Object.values(fieldFreshness).every((value) => value === "current")
          ? "current"
          : "stale",
      staleReason: carried.some(
        ({ staleReason }) => staleReason === "date_needs_review",
      )
        ? "date_needs_review"
        : carried.some(({ freshness }) => freshness === "stale")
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
    if (!expired && heldPrevious.has(previous)) {
      const heldIds = heldByPrevious.get(previous);
      const keep = (id, source) =>
        heldIds.has(id) ||
        (sourceStatuses[source] &&
          !["success", "disabled"].includes(sourceStatuses[source]));
      const sourceContributions = (previous.sourceContributions ?? [])
        .filter((item) => keep(item.sourceRecordId, contributionSource(item)))
        .map((item) =>
          heldIds.has(item.sourceRecordId)
            ? {
                ...item,
                freshness: "stale",
                staleSince: item.staleSince ?? asOf,
                staleReason: "date_needs_review",
              }
            : sourceStatuses[contributionSource(item)] === "retained"
              ? item
              : {
                  ...item,
                  freshness: "stale",
                  staleSince: item.staleSince ?? asOf,
                  staleReason: "source_unavailable",
                },
        );
      events.push({
        ...retainSources(
          previous,
          (previous.sources ?? []).filter((source) =>
            keep(`${source.source}:${source.sourceId}`, source.source),
          ),
          sourceContributions,
        ),
        freshness: "stale",
        staleReason: "date_needs_review",
      });
      traces.push({
        eventId: stableEventKey(previous),
        outcome: "carry_forward_stale",
        reasonCode: "date_needs_review",
        sourceRecordIds: sourceContributions.map(
          ({ sourceRecordId }) => sourceRecordId,
        ),
      });
      continue;
    }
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
    if (
      contributionStatuses.some(
        (status) => status && status !== "success" && status !== "disabled",
      )
    ) {
      const keep = (id, source) =>
        sourceStatuses[source] &&
        !["success", "disabled"].includes(sourceStatuses[source]);
      const sourceContributions = (previous.sourceContributions ?? [])
        .filter((item) => keep(item.sourceRecordId, contributionSource(item)))
        .map((item) =>
          sourceStatuses[contributionSource(item)] === "retained"
            ? item
            : {
                ...item,
                freshness: "stale",
                staleSince: item.staleSince ?? asOf,
                staleReason: "source_unavailable",
              },
        );
      const retained = retainSources(
        previous,
        (previous.sources ?? []).filter((source) =>
          keep(`${source.source}:${source.sourceId}`, source.source),
        ),
        sourceContributions,
      );
      delete retained.staleReason;
      delete retained.fieldFreshness;
      events.push({
        ...retained,
        ...carriedFreshness(previous, sourceContributions),
      });
      traces.push({
        eventId: stableEventKey(previous),
        outcome: sourceContributions.some((item) => item.freshness === "stale")
          ? "carry_forward_stale"
          : "retained",
        sourceRecordIds: sourceContributions.map(
          ({ sourceRecordId }) => sourceRecordId,
        ),
      });
    }
  }
  const safeEvents = events.filter((event) => {
    const reasonCode = event.unattributedRequiredTitle
      ? "unattributed_title"
      : event.unattributedRequiredLocation
        ? "unattributed_location"
        : event.unattributedRequiredOccurrence
          ? "unattributed_occurrence"
          : null;
    if (!reasonCode) return true;
    traces.push({
      eventId: stableEventKey(event),
      outcome: "held",
      reasonCode,
    });
    locationHolds.push({ reasonCode, event });
    return false;
  });
  return {
    events: safeEvents,
    locationHolds,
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
