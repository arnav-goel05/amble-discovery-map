import assert from "node:assert/strict";
import test from "node:test";
import {
  reconcileActivityIdentity,
  reconcileLandmark,
  reconcilePublishedLandmarks,
  reconcileSourceAvailability,
  stableEventKey,
} from "../scripts/reconcile-event-content.mjs";
import { buildActivityHierarchy } from "../scripts/event-normalizer.mjs";
import { createOccurrenceMatcher } from "../scripts/lib/event-occurrence-matching.mjs";

test("reconciliation prefers a persisted identity anchor over current source membership", () => {
  assert.equal(
    stableEventKey({
      identityAnchor: "persisted",
      sources: [{ source: "SISTIC", sourceId: "new" }],
      occurrenceId: "new",
    }),
    "persisted",
  );
});

test("prior anchors survive evidence, source membership, schedule, and location-state changes", () => {
  const current = {
    id: "published:one",
    identityAnchor: "published:one",
    publishedEventId: "published:one",
    parentActivityId: "activity:one",
    evidenceLevel: "editorial_authoritative",
    schedule: { kind: "anytime" },
    publicPlacement: "off_map",
    sources: [{ source: "Time Out Singapore", sourceId: "guide" }],
  };
  const incoming = {
    id: "catch:new",
    identityAnchor: "catch:new",
    publishedEventId: "catch:new",
    parentActivityId: "activity:one",
    evidenceLevel: "direct_corroborated",
    schedule: { kind: "exact", start: "2026-08-01T20:00:00+08:00" },
    publicPlacement: "mapped",
    mappingStatus: "approved",
    sources: [
      { source: "Catch.sg", sourceId: "new" },
      { source: "Time Out Singapore", sourceId: "guide" },
    ],
  };
  const result = reconcileActivityIdentity(current, incoming);
  assert.deepEqual(
    [
      result.id,
      result.occurrenceId,
      result.identityAnchor,
      result.publishedEventId,
    ],
    ["published:one", "published:one", "published:one", "published:one"],
  );
  assert.equal(result.evidenceLevel, "direct_corroborated");
  assert.equal(result.schedule.kind, "exact");
  assert.equal(result.publicPlacement, "mapped");
  assert.equal(result.sources.length, 2);
  assert.ok(result.sourceOccurrenceIds.includes("catch:new"));
});

test("retired-only events are archived with traceable source evidence", () => {
  const result = reconcileSourceAvailability({
    previousEvents: [
      {
        id: "retired:event",
        sources: [{ source: "Retired Guide", sourceId: "guide" }],
        sourceContributions: [
          {
            sourceName: "Retired Guide",
            sourceRecordId: "retired:guide",
          },
        ],
      },
    ],
    currentEvents: [],
    sourceStatuses: { "Catch.sg": "success" },
    asOf: "2026-07-23T00:00:00+08:00",
  });

  assert.deepEqual(result.events, []);
  assert.equal(result.counts.retired, 1);
  assert.deepEqual(result.traces, [
    {
      eventId: "retired:event",
      outcome: "archived",
      reasonCode: "source_retired",
      sourceNames: ["Retired Guide"],
      sourceRecordIds: ["retired:guide"],
    },
  ]);
});

test("mixed events preserve supported identity and remove retired contributions", () => {
  const previous = {
    id: "published:shared",
    identityAnchor: "published:shared",
    parentActivityId: "activity:shared",
    sources: [
      { source: "Catch.sg", sourceId: "official" },
      { source: "Retired Guide", sourceId: "guide" },
    ],
    sourceContributions: [
      { sourceName: "Catch.sg", sourceRecordId: "Catch.sg:official" },
      { sourceName: "Retired Guide", sourceRecordId: "retired:guide" },
    ],
  };
  const incoming = {
    id: "Catch.sg:official:new",
    parentActivityId: "activity:shared",
    sources: [{ source: "Catch.sg", sourceId: "official" }],
    sourceContributions: [
      { sourceName: "Catch.sg", sourceRecordId: "Catch.sg:official" },
    ],
  };
  const result = reconcileSourceAvailability({
    previousEvents: [previous],
    currentEvents: [incoming],
    sourceStatuses: { "Catch.sg": "success" },
  });

  assert.equal(result.events[0].id, "published:shared");
  assert.deepEqual(result.events[0].sources, [
    { source: "Catch.sg", sourceId: "official" },
  ]);
  assert.deepEqual(result.events[0].sourceContributions, [
    { sourceName: "Catch.sg", sourceRecordId: "Catch.sg:official" },
  ]);
  assert.equal(result.counts.retired, 0);
});

test("landmark reconciliation removes retired copies and preserves supported placement", () => {
  const supported = {
    id: "supported",
    title: "Updated title",
    sources: [{ source: "Catch.sg", sourceId: "one" }],
  };
  const result = reconcilePublishedLandmarks({
    landmarks: [
      {
        id: "place",
        events: [
          {
            id: "retired",
            sources: [{ source: "Retired Guide", sourceId: "old" }],
          },
          {
            id: "supported",
            title: "Old title",
            coordinates: { lat: 1.3, lng: 103.8 },
            publicPlacement: "mapped",
            mappingStatus: "approved",
            lifecycleState: "active",
            sources: [{ source: "Catch.sg", sourceId: "one" }],
          },
        ],
      },
    ],
    events: [supported],
  });

  assert.deepEqual(result.removedEventIds, ["Retired Guide:old"]);
  assert.equal(result.records[0].events.length, 1);
  assert.equal(result.records[0].events[0].title, "Updated title");
  assert.equal(result.records[0].events[0].publicPlacement, "mapped");
  assert.deepEqual(result.records[0].events[0].coordinates, {
    lat: 1.3,
    lng: 103.8,
  });
});

test("landmark reconciliation does not move sibling sessions between venues", () => {
  const parentActivityId = "activity:festival";
  const result = reconcilePublishedLandmarks({
    landmarks: [
      {
        id: "venue-a",
        events: [
          {
            id: "session-a-old",
            parentActivityId,
            venue: "Venue A",
            schedule: { start: "2026-07-24T19:30:00+08:00" },
            coordinates: { lat: 1.3, lng: 103.8 },
            publicPlacement: "mapped",
            mappingStatus: "approved",
            lifecycleState: "active",
            sources: [{ source: "SISTIC", sourceId: "festival" }],
          },
        ],
      },
    ],
    events: [
      {
        id: "session-b",
        parentActivityId,
        venue: "Venue B",
        schedule: { start: "2026-07-26T17:00:00+08:00" },
        sources: [{ source: "SISTIC", sourceId: "festival" }],
      },
    ],
  });

  assert.deepEqual(result.records[0].events, []);
  assert.deepEqual(result.removedEventIds, ["SISTIC:festival"]);
});

test("held current occurrences are removed from previously published landmarks", () => {
  const result = reconcilePublishedLandmarks({
    landmarks: [
      {
        id: "venue",
        events: [
          {
            id: "published:event",
            identityAnchor: "published:event",
            venue: "Venue",
            lifecycleState: "active",
          },
        ],
      },
    ],
    events: [
      {
        id: "incoming:event",
        identityAnchor: "published:event",
        venue: "Venue",
        lifecycleState: "held",
      },
    ],
  });

  assert.deepEqual(result.records[0].events, []);
  assert.deepEqual(result.removedEventIds, ["published:event"]);
});

test("landmark updates do not reuse one prior identity for sibling sessions", () => {
  const parentActivityId = "activity:show";
  const source = [{ source: "SISTIC", sourceId: "show" }];
  const result = reconcileLandmark(
    {
      id: "theatre",
      events: [
        {
          id: "published:first",
          identityAnchor: "published:first",
          parentActivityId,
          venue: "Theatre",
          schedule: { start: "2026-08-01T14:00:00+08:00" },
          sources: source,
        },
      ],
    },
    {
      id: "theatre",
      events: [
        {
          id: "incoming:first",
          parentActivityId,
          venue: "Theatre",
          schedule: { start: "2026-08-01T14:00:00+08:00" },
          sources: source,
        },
        {
          id: "incoming:second",
          parentActivityId,
          venue: "Theatre",
          schedule: { start: "2026-08-01T19:00:00+08:00" },
          sources: source,
        },
      ],
    },
    ["Theatre"],
  );

  assert.deepEqual(result.landmark.events.map(({ id }) => id).sort(), [
    "incoming:second",
    "published:first",
  ]);
});

test("one stable parent preserves sibling sessions and splits only reliable venue-session pairs", () => {
  const reliable = buildActivityHierarchy({
    sourceName: "SFS",
    sourceRecordId: "film:1",
    title: "Island Film",
    schedule: { kind: "selectable" },
    sessions: [
      { sourceSessionId: "one", venueKey: "gv" },
      { sourceSessionId: "two", venueKey: "projector" },
    ],
    venues: [
      { venueKey: "gv", name: "GV Cineleisure" },
      { venueKey: "projector", name: "The Projector" },
    ],
  });
  assert.equal(reliable.sessions.length, 2);
  assert.equal(reliable.venueOccurrences.length, 2);
  assert.equal(
    new Set(reliable.sessions.map(({ sessionId }) => sessionId)).size,
    2,
  );
  assert.ok(
    reliable.venueOccurrences.every(
      ({ sessionIds }) => sessionIds.length === 1,
    ),
  );

  const unresolved = buildActivityHierarchy({
    sourceName: "Guide",
    sourceRecordId: "tour:1",
    title: "Pop-up Tour",
    schedule: { kind: "recurring" },
    venues: [{ name: "Various venues" }, { name: "Several studios" }],
  });
  assert.equal(unresolved.venueOccurrences.length, 1);
  assert.deepEqual(
    [
      unresolved.venueOccurrences[0].publicPlacement,
      unresolved.venueOccurrences[0].offMapSubtype,
    ],
    ["off_map", "multiple_locations"],
  );
});

test("authoritative activity evidence classifies mobile occurrences before venue resolution", () => {
  const cyclingTour = buildActivityHierarchy({
    sourceName: "Fever Singapore",
    sourceRecordId: "/m/100539",
    title: "Historical Singapore Bike Tour Tickets",
    venue: "Let's Go Tour Singapore",
    schedule: { kind: "selectable" },
  });
  assert.deepEqual(
    [
      cyclingTour.venueOccurrences[0].publicPlacement,
      cyclingTour.venueOccurrences[0].mappingStatus,
      cyclingTour.venueOccurrences[0].offMapSubtype,
    ],
    ["none", "pending_review", "mobile_route"],
  );

  const walkingTour = buildActivityHierarchy({
    sourceName: "Fixture",
    sourceRecordId: "walking",
    title: "Chinatown Walking Tour",
    venue: "Local Walking Tours",
    schedule: { kind: "selectable" },
  });
  assert.equal(walkingTour.venueOccurrences[0].offMapSubtype, "mobile_route");

  const multiStopSpeedboat = buildActivityHierarchy({
    sourceName: "SISTIC",
    sourceRecordId: "Speedboat",
    title: "Albatross Hop-On Hop-Off Speedboat Pass",
    venue: "Royal Albatross in Resorts World Sentosa",
    sourceCoordinates: { lat: 1.2569835, lng: 103.8202676 },
    description:
      "Unlimited rides between Sentosa, Lazarus, Kusu and Sisters' Islands. Boats operate on a continuous loop from either boarding point.",
  });
  assert.deepEqual(
    [
      multiStopSpeedboat.venueOccurrences[0].publicPlacement,
      multiStopSpeedboat.venueOccurrences[0].offMapSubtype,
    ],
    ["none", "mobile_route"],
  );
});

test("mobile inference preserves a usable fixed meeting point and remains occurrence-specific", () => {
  const fixedTour = buildActivityHierarchy({
    sourceName: "Fixture",
    sourceRecordId: "fixed-tour",
    title: "Backstage Walking Tour",
    venue: "Esplanade Concert Hall",
    address: "1 Esplanade Drive, Singapore 038981",
  });
  assert.deepEqual(
    [
      fixedTour.venueOccurrences[0].publicPlacement,
      fixedTour.venueOccurrences[0].mappingStatus,
      fixedTour.venueOccurrences[0].offMapSubtype,
    ],
    ["none", "pending_review", null],
    "a source-backed meeting building remains eligible for OneMap resolution",
  );

  const fixedCruiseMeetingPoint = buildActivityHierarchy({
    sourceName: "SISTIC",
    sourceRecordId: "dinner",
    title: "Dinner Cruise - Romance Under Sail",
    venue: "Royal Albatross in Resorts World Sentosa",
    address: "8 Sentosa Gateway, Singapore 098269",
    description:
      "The experience begins at Resorts World Sentosa before the ship sails into port waters.",
  });
  assert.deepEqual(
    [
      fixedCruiseMeetingPoint.venueOccurrences[0].publicPlacement,
      fixedCruiseMeetingPoint.venueOccurrences[0].offMapSubtype,
    ],
    ["none", null],
  );
});

test("source reconciliation preserves distinct sibling identities when merged membership changes", () => {
  const occurrence = (id, hour, sourceOccurrenceIds = [id]) => ({
    id,
    occurrenceId: id,
    identityAnchor: id,
    publishedEventId: id,
    parentActivityId: "parent:show",
    venue: "Theatre",
    sourceOccurrenceIds,
    schedule: { start: `2026-11-16T${hour}:00:00+08:00` },
    sources: [{ source: "SISTIC", sourceId: "shared-listing" }],
  });
  const previous = [
    occurrence("old:first", "14", ["old:first", "Catch:first"]),
    occurrence("old:second", "19"),
  ];
  const incoming = [
    occurrence("Catch:first", "14"),
    occurrence("new:third", "21"),
    occurrence("old:second", "19"),
  ];
  const result = reconcileSourceAvailability({
    previousEvents: previous,
    currentEvents: incoming,
    sourceStatuses: { SISTIC: "success" },
  });
  assert.deepEqual(
    result.events.map(({ id }) => id),
    ["old:first", "new:third", "old:second"],
  );
  assert.equal(
    new Set(result.events.map(({ occurrenceId }) => occurrenceId)).size,
    3,
  );
});

test("a shared legacy occurrence alias cannot transfer identity between conflicting venues", () => {
  const prior = {
    id: "legacy",
    occurrenceId: "legacy",
    identityAnchor: "legacy",
    venue: "Hall A",
    parentActivityId: "parent:show",
    schedule: { start: "2026-11-16T14:00:00+08:00" },
  };
  const incoming = { ...prior, venue: "Hall B" };
  // Inspect the matcher directly: the colliding legacy alias must not match.
  assert.equal(
    createOccurrenceMatcher([prior], [incoming]).priorFor(incoming),
    null,
  );
});

test("an undated prior cannot donate its anchor to one arbitrary new sibling", () => {
  const previous = {
    id: "old",
    identityAnchor: "old",
    parentActivityId: "parent",
    venue: "Theatre",
    sources: [{ source: "SISTIC", sourceId: "listing" }],
  };
  const incoming = ["14", "19"].map((hour) => ({
    ...previous,
    id: `new:${hour}`,
    identityAnchor: `new:${hour}`,
    schedule: { start: `2026-11-16T${hour}:00:00+08:00` },
  }));
  const result = reconcileSourceAvailability({
    previousEvents: [previous],
    currentEvents: incoming,
    sourceStatuses: { SISTIC: "success" },
  });
  assert.deepEqual(
    result.events.map(({ id }) => id),
    ["new:14", "new:19"],
  );
  const singleton = reconcileSourceAvailability({
    previousEvents: [previous],
    currentEvents: [incoming[0]],
    sourceStatuses: { SISTIC: "success" },
  });
  assert.equal(singleton.events[0].id, "old");
});

test("finite sibling dates sharing a source listing never reuse one another's identities", () => {
  const previous = {
    id: "old",
    identityAnchor: "old",
    parentActivityId: "parent",
    venue: "Theatre",
    sources: [{ source: "SISTIC", sourceId: "listing" }],
    schedule: { start: "2026-11-16T14:00:00+08:00" },
  };
  const incoming = {
    ...previous,
    id: "new",
    identityAnchor: "new",
    schedule: { start: "2026-11-17T14:00:00+08:00" },
  };
  assert.equal(reconcileActivityIdentity(previous, incoming).id, "new");
});

test("published mapping validity uses physical raw venue rather than the approved building label", () => {
  const published = {
    id: "one",
    venue: "Approved Building",
    rawVenueName: "Tenant Hall",
    coordinates: { lat: 1.3, lng: 103.8 },
  };
  const incoming = {
    id: "one",
    venue: "Tenant Hall",
    rawVenueName: "Tenant Hall",
    mappingStatus: "pending_review",
  };
  const preserved = reconcilePublishedLandmarks({
    landmarks: [{ id: "building", events: [published] }],
    events: [incoming],
  });
  assert.equal(preserved.records[0].events.length, 1);
  const moved = reconcilePublishedLandmarks({
    landmarks: [{ id: "building", events: [published] }],
    events: [{ ...incoming, rawVenueName: "Other Hall" }],
  });
  assert.equal(moved.records[0].events.length, 0);
});

test("legacy date-only evidence is not treated as an undated migration anchor", () => {
  const previous = {
    id: "old",
    identityAnchor: "old",
    parentActivityId: "parent",
    venue: "Theatre",
    dateText: "16 Nov 2026",
  };
  const incoming = {
    id: "new",
    identityAnchor: "new",
    parentActivityId: "parent",
    venue: "Theatre",
    schedule: { start: "2026-11-17T14:00:00+08:00" },
  };
  assert.equal(reconcileActivityIdentity(previous, incoming).id, "new");
});

test("weak date-midnight matching cannot collapse explicitly different session times", () => {
  const previous = {
    id: "old",
    identityAnchor: "old",
    parentActivityId: "parent",
    venue: "Theatre",
    schedule: { start: "2026-11-16T00:00:00+08:00" },
    timeText: "10 AM",
  };
  const incoming = {
    ...previous,
    id: "new",
    identityAnchor: "new",
    timeText: "8 PM",
  };
  assert.equal(reconcileActivityIdentity(previous, incoming).id, "new");
  assert.equal(
    reconcileActivityIdentity(previous, {
      ...incoming,
      id: "old",
      identityAnchor: "old",
    }).id,
    "old",
  );
});

test("updating one activity preserves an accounted stale sibling sharing the same physical venue", () => {
  const carried = {
    id: "blocked-source:future",
    identityAnchor: "blocked-source:future",
    parentActivityId: "parent:blocked",
    venue: "Stadium",
    freshness: "stale",
    schedule: { start: "2026-11-25T00:00:00+08:00" },
    sources: [{ source: "Time Out Singapore", sourceId: "article" }],
  };
  const current = {
    id: "stadium",
    events: [
      carried,
      {
        id: "visit:one",
        identityAnchor: "visit:one",
        parentActivityId: "parent:visit",
        venue: "Stadium",
        title: "Before",
      },
    ],
  };
  const updated = reconcileLandmark(
    current,
    { id: "stadium", events: [{ ...current.events[1], title: "After" }] },
    ["Stadium"],
  );
  assert.deepEqual(
    updated.landmark.events.map(({ id }) => id),
    ["blocked-source:future", "visit:one"],
  );
  assert.equal(updated.landmark.events[0].freshness, "stale");
  assert.equal(updated.landmark.events[1].title, "After");
});

test("ambiguous excluded or held siblings preserve the undated prior for review", () => {
  const previous = {
    id: "old",
    occurrenceId: "old",
    parentListingId: "listing",
    venue: "Hall",
    sources: [{ source: "A", sourceId: "listing" }],
    sourceContributions: [{ sourceRecordId: "A:listing" }],
  };
  const siblings = [1, 2].map((n) => ({
    id: `new-${n}`,
    parentListingId: "listing",
    venue: "Hall",
    startsAt: `2027-01-0${n}T10:00:00Z`,
    sources: [{ source: "A", sourceId: "listing" }],
  }));
  for (const key of ["excludedOccurrences", "heldOccurrences"]) {
    const result = reconcileSourceAvailability({
      previousEvents: [previous],
      [key]: siblings,
      sourceStatuses: { A: "success" },
      asOf: "2026-12-10T00:00:00Z",
    });
    assert.equal(result.events.length, 1, key);
    assert.equal(result.events[0].staleReason, "date_needs_review");
  }
});

test("partial carry removes unattributed aliases and source links across refreshes", () => {
  const previous = {
    id: "anchor",
    identityAnchor: "anchor",
    sources: [
      { source: "A", sourceId: "one", sourceUrl: "https://a.test" },
      { source: "B", sourceId: "two", sourceUrl: "https://b.test" },
    ],
    sourceContributions: [
      { sourceRecordId: "A:one" },
      { sourceRecordId: "B:two" },
    ],
    sourceOccurrenceIds: ["A:one", "B:two"],
    stableSourceOccurrenceIds: ["A:one", "B:two"],
    sourceLinks: ["https://a.test", "https://b.test"],
    sourceOffers: [{ url: "https://a.test" }, { url: "https://b.test" }],
  };
  const args = {
    sourceStatuses: { A: "success", B: "failed" },
    asOf: "2026-12-10T00:00:00Z",
  };
  const first = reconcileSourceAvailability({
    ...args,
    previousEvents: [previous],
  }).events[0];
  assert.deepEqual(first.sourceOccurrenceIds, ["B:two"]);
  assert.deepEqual(first.stableSourceOccurrenceIds, ["B:two"]);
  assert.deepEqual(first.sourceLinks, ["https://b.test"]);
  assert.deepEqual(first.sourceOffers, [{ url: "https://b.test" }]);
  const next = reconcileSourceAvailability({ ...args, previousEvents: [first] })
    .events[0];
  assert.deepEqual(next.sourceOccurrenceIds, ["B:two"]);
  assert.deepEqual(next.sourceOffers, [{ url: "https://b.test" }]);
});

test("private location holds restore only a uniquely approved matching occurrence", () => {
  const source = {
    source: "B",
    sourceId: "one",
    sourceUrl: "https://example.com/old-offer",
  };
  const held = {
    id: "shared",
    occurrenceId: "shared",
    identityAnchor: "shared",
    publishedEventId: "shared",
    venue: "Hall",
    mappingStatus: "approved",
    approvedLocationId: "hall",
    sources: [source],
    sourceContributions: [{ sourceRecordId: "B:one" }],
    stableSourceOccurrenceIds: ["B:one"],
    sourceOccurrenceIds: ["B:one"],
  };
  const incoming = {
    id: "B:one",
    occurrenceId: "B:one",
    venue: "Hall",
    mappingStatus: "approved",
    approvedLocationId: "hall",
    sources: [{ ...source, sourceUrl: "https://example.com/new-offer" }],
    sourceContributions: [{ sourceRecordId: "B:one" }],
    stableSourceOccurrenceIds: ["B:one"],
  };
  const run = (currentEvents, extra = {}) =>
    reconcileSourceAvailability({
      previousLocationHolds: [{ event: held }],
      currentEvents,
      sourceStatuses: { B: "success" },
      asOf: "2026-11-15",
      ...extra,
    });
  const resolved = run([incoming]);
  assert.equal(resolved.locationHolds.length, 0);
  assert.equal(resolved.events[0].identityAnchor, "shared");
  assert.equal(
    JSON.stringify(resolved.events).includes(source.sourceUrl),
    false,
  );
  const split = run([incoming], {
    previousEvents: [
      {
        ...held,
        sources: [{ source: "A", sourceId: "one" }],
        sourceContributions: [{ sourceRecordId: "A:one" }],
        stableSourceOccurrenceIds: ["A:one"],
        sourceOccurrenceIds: ["A:one"],
      },
    ],
    sourceStatuses: { A: "success", B: "success" },
  });
  assert.notEqual(split.events[0].identityAnchor, "shared");
  assert.deepEqual(split.events[0].previousPublishedEventIds, ["shared"]);
  assert.equal(
    run([{ ...incoming, approvedLocationId: "other" }]).locationHolds.length,
    1,
  );
  assert.equal(
    run([incoming, { ...incoming, id: "second" }]).locationHolds.length,
    1,
  );
  assert.equal(
    run([], {
      excludedOccurrences: [{ event: incoming, reasonCode: "mobile_route" }],
    }).locationHolds.length,
    0,
  );
  assert.equal(
    run([], {
      previousLocationHolds: [
        {
          event: { ...held, schedule: { finalKnownOccurrence: "2026-11-01" } },
        },
      ],
    }).locationHolds.length,
    0,
  );
});

test("private holds retain ambiguous siblings and retire only unsupported contributions", () => {
  const event = (id, sources, extra = {}) => ({
    id,
    occurrenceId: id,
    parentListingId: "listing",
    venue: "Hall",
    sources: sources.map((source) => ({
      source,
      sourceId: "listing",
      sourceUrl: `https://${source}.test`,
    })),
    sourceContributions: sources.map((source) => ({
      sourceRecordId: `${source}:listing`,
    })),
    sourceOccurrenceIds: sources.map((source) => `${source}:listing`),
    ...extra,
  });
  const run = (previousLocationHolds, extra = {}) =>
    reconcileSourceAvailability({
      previousLocationHolds: previousLocationHolds.map((item) => ({
        event: item,
      })),
      sourceStatuses: { A: "success", B: "disabled" },
      asOf: "2026-12-10T00:00:00Z",
      ...extra,
    }).locationHolds;
  const siblings = [event("one", ["A"]), event("two", ["A"])];
  const exclusion = event("excluded", ["A"], {
    startsAt: "2027-01-01T10:00:00Z",
  });
  assert.deepEqual(
    run(siblings, { excludedOccurrences: [exclusion] }).map(
      ({ event }) => event.id,
    ),
    ["one", "two"],
  );
  const holds = run([
    event("mixed", ["A", "Retired"]),
    event("disabled", ["B"]),
    event("retired", ["Retired"]),
    event("expired", ["A"], {
      schedule: { finalKnownOccurrence: "2026-12-01" },
    }),
  ]);
  assert.deepEqual(
    holds.map(({ event }) => event.id),
    ["mixed", "disabled"],
  );
  assert.deepEqual(holds[0].event.sourceOccurrenceIds, ["A:listing"]);
  assert.deepEqual(
    holds[0].event.sourceContributions.map(
      ({ sourceRecordId }) => sourceRecordId,
    ),
    ["A:listing"],
  );
});

test("returning private hold restores aliases only for the current source occurrence", () => {
  const source = (name) => ({
    source: name,
    sourceId: "listing#provider-show",
    sourceUrl: `https://${name}.test/show`,
  });
  const held = {
    id: "shared",
    occurrenceId: "shared",
    identityAnchor: "shared",
    venue: "Hall",
    mappingStatus: "approved",
    approvedLocationId: "hall",
    sources: [source("A"), source("B")],
    sourceContributions: ["A", "B"].map((name) => ({
      sourceRecordId: `${name}:listing#provider-show`,
    })),
    sourceOccurrenceIds: ["A:listing#provider-show", "B:listing#provider-show"],
    stableSourceOccurrenceIds: [
      "A:listing#provider-show",
      "B:listing#provider-show",
    ],
  };
  const incoming = {
    ...held,
    id: "A:listing#provider-show",
    occurrenceId: "A:listing#provider-show",
    identityAnchor: undefined,
    sources: [source("A")],
    sourceContributions: [held.sourceContributions[0]],
    sourceOccurrenceIds: [held.sourceOccurrenceIds[0]],
    stableSourceOccurrenceIds: [held.stableSourceOccurrenceIds[0]],
  };
  const result = reconcileSourceAvailability({
    previousLocationHolds: [{ event: held }],
    currentEvents: [incoming],
    sourceStatuses: { A: "success", B: "success" },
    asOf: "2026-12-10",
  });
  assert.equal(result.locationHolds.length, 0);
  for (const field of ["sourceOccurrenceIds", "stableSourceOccurrenceIds"])
    assert.ok(result.events[0][field].every((id) => !id.startsWith("B:")));
});

test("matched current occurrence retains only owned stale links and offers with truthful freshness", () => {
  const a = { source: "A", sourceId: "show", sourceUrl: "https://a.test/show" };
  const b = { source: "B", sourceId: "show", sourceUrl: "https://b.test/show" };
  const previous = {
    id: "shared",
    occurrenceId: "shared",
    identityAnchor: "shared",
    venue: "Hall",
    sources: [a, b],
    sourceContributions: [
      { sourceRecordId: "A:show" },
      { sourceRecordId: "B:show" },
    ],
    sourceOccurrenceIds: ["A:show", "B:show"],
    stableSourceOccurrenceIds: ["A:show", "B:show"],
    sourceLinks: [a.sourceUrl, b.sourceUrl, "https://other.test/show"],
    sourceOffers: [
      { url: a.sourceUrl },
      { url: b.sourceUrl },
      { url: "https://other.test/show" },
    ],
  };
  const current = {
    ...previous,
    sources: [a],
    sourceContributions: [{ sourceRecordId: "A:show" }],
    sourceOccurrenceIds: ["A:show"],
    stableSourceOccurrenceIds: ["A:show"],
    sourceLinks: [a.sourceUrl],
    sourceOffers: [{ url: a.sourceUrl }],
  };
  const run = (incoming) =>
    reconcileSourceAvailability({
      previousEvents: [previous],
      currentEvents: [incoming],
      sourceStatuses: { A: "success", B: "failed" },
      asOf: "2026-12-10",
    });
  const result = run(current).events[0];
  assert.deepEqual(result.sourceLinks, [a.sourceUrl, b.sourceUrl]);
  assert.deepEqual(result.sourceOffers, [
    { url: a.sourceUrl },
    { url: b.sourceUrl },
  ]);
  assert.equal(result.freshness, "stale");
  assert.equal(result.staleReason, "source_unavailable");
  const moved = run({ ...current, venue: "Other Hall" });
  assert.deepEqual(moved.events[0].sourceLinks, [a.sourceUrl]);
  assert.deepEqual(moved.events[0].sourceOffers, [{ url: a.sourceUrl }]);
  assert.equal(moved.locationHolds.length, 1);
});

test("unmatched merged occurrences preserve retained freshness and discard removed sources", () => {
  const sources = ["A", "B"].map((source) => ({
    source,
    sourceId: "show",
    sourceUrl: `https://${source}.test/show`,
  }));
  for (const freshness of ["current", "stale"]) {
    for (const otherStatus of ["success", "disabled", "failed"]) {
      const previous = {
        id: "merged",
        sources,
        sourceContributions: sources.map(({ source }) => ({
          sourceRecordId: `${source}:show`,
          freshness: source === "A" ? freshness : "current",
          fields: ["title"],
          ...(source === "A" && freshness === "stale"
            ? { staleReason: "date_needs_review" }
            : {}),
        })),
        sourceOccurrenceIds: ["A:show", "B:show"],
        sourceLinks: sources.map(({ sourceUrl }) => sourceUrl),
        sourceOffers: sources.map(({ sourceUrl }) => ({ url: sourceUrl })),
      };
      const result = reconcileSourceAvailability({
        previousEvents: [previous],
        sourceStatuses: { A: "retained", B: otherStatus },
        asOf: "2026-12-10",
      }).events[0];
      assert.equal(result.sourceContributions[0].freshness, freshness);
      assert.equal(
        result.sourceContributions[0].staleReason,
        freshness === "stale" ? "date_needs_review" : undefined,
      );
      assert.equal(
        result.freshness,
        freshness === "stale" || otherStatus === "failed" ? "stale" : "current",
      );
      assert.deepEqual(
        result.sources.map(({ source }) => source),
        otherStatus === "failed" ? ["A", "B"] : ["A"],
      );
      assert.deepEqual(
        result.sourceOffers.map(({ url }) => url),
        otherStatus === "failed"
          ? sources.map(({ sourceUrl }) => sourceUrl)
          : [sources[0].sourceUrl],
      );
      if (otherStatus === "failed")
        assert.equal(
          result.sourceContributions[1].staleReason,
          "source_unavailable",
        );
    }
  }
});

test("removed source text cannot survive an outage without matching value evidence", () => {
  const prior = {
    id: "merged",
    title: "A-only title",
    description: "A-only description",
    sources: [
      { source: "A", sourceId: "one" },
      { source: "B", sourceId: "one" },
    ],
    sourceContributions: [
      {
        sourceRecordId: "A:one",
        fields: ["title", "description"],
        fieldValues: {
          title: "A-only title",
          description: "A-only description",
        },
      },
      {
        sourceRecordId: "B:one",
        fields: ["title"],
        fieldValues: { title: "B title" },
      },
    ],
  };
  const sibling = {
    id: "sibling",
    title: "Sibling",
    sources: [{ source: "B", sourceId: "two" }],
    sourceContributions: [
      {
        sourceRecordId: "B:two",
        fields: ["title"],
        fieldValues: { title: "Sibling" },
      },
    ],
  };
  const result = reconcileSourceAvailability({
    previousEvents: [prior, sibling],
    sourceStatuses: { A: "success", B: "failed" },
    asOf: "2026-12-10T00:00:00Z",
  });
  assert.deepEqual(
    result.events.map(({ id }) => id),
    ["sibling"],
  );
  assert.ok(
    result.traces.some(({ reasonCode }) => reasonCode === "unattributed_title"),
  );
});

test("unattributed titles remain private holds until an attributable occurrence returns, is excluded, or expires", () => {
  const previous = {
    id: "published:one",
    identityAnchor: "published:one",
    publishedEventId: "published:one",
    title: "Removed title",
    approvedLocationId: "poi:one",
    mappingStatus: "approved",
    schedule: {
      kind: "exact",
      start: "2026-12-20T20:00:00+08:00",
      finalKnownOccurrence: "2026-12-20T20:00:00+08:00",
    },
    sources: [
      { source: "A", sourceId: "one" },
      { source: "B", sourceId: "one" },
    ],
    sourceContributions: [
      {
        sourceRecordId: "A:one",
        fields: ["title"],
        fieldValues: { title: "Removed title" },
      },
      {
        sourceRecordId: "B:one",
        fields: ["title"],
        fieldValues: { title: "Different title" },
      },
    ],
  };
  const held = reconcileSourceAvailability({
    previousEvents: [previous],
    sourceStatuses: { A: "success", B: "failed" },
    asOf: "2026-12-10T00:00:00Z",
  });
  assert.equal(held.events.length, 0);
  assert.equal(held.locationHolds.length, 1);
  assert.equal(held.locationHolds[0].reasonCode, "unattributed_title");
  assert.deepEqual(
    held.locationHolds[0].event.sources.map(({ source }) => source),
    ["B"],
  );
  const pending = reconcileSourceAvailability({
    previousLocationHolds: held.locationHolds,
    sourceStatuses: { A: "retained", B: "failed" },
    asOf: "2026-12-11T00:00:00Z",
  });
  assert.equal(pending.events.length, 0);
  assert.equal(pending.locationHolds.length, 1);
  const incoming = {
    id: "new",
    title: "Confirmed title",
    approvedLocationId: "poi:one",
    mappingStatus: "approved",
    schedule: previous.schedule,
    sources: [{ source: "B", sourceId: "one" }],
    sourceContributions: [
      {
        sourceRecordId: "B:one",
        fields: ["title"],
        fieldValues: { title: "Confirmed title" },
      },
    ],
  };
  const returned = reconcileSourceAvailability({
    previousLocationHolds: pending.locationHolds,
    currentEvents: [incoming],
    sourceStatuses: { A: "retained", B: "success" },
    asOf: "2026-12-12T00:00:00Z",
  });
  assert.equal(returned.locationHolds.length, 0);
  assert.equal(returned.events[0].identityAnchor, "published:one");
  assert.equal(returned.events[0].title, "Confirmed title");
  const excluded = reconcileSourceAvailability({
    previousLocationHolds: pending.locationHolds,
    excludedOccurrences: [incoming],
    sourceStatuses: { A: "retained", B: "success" },
    asOf: "2026-12-12T00:00:00Z",
  });
  assert.equal(excluded.locationHolds.length, 0);
  const expired = reconcileSourceAvailability({
    previousLocationHolds: pending.locationHolds,
    sourceStatuses: { A: "retained", B: "failed" },
    asOf: "2026-12-22T00:00:00Z",
  });
  assert.equal(expired.locationHolds.length, 0);
});

test("removing the only venue and occurrence evidence holds the merged event through an outage", () => {
  const schedule = { kind: "exact", start: "2026-12-20T20:00:00+08:00" };
  const previous = {
    id: "merged",
    identityAnchor: "merged",
    title: "Shared title",
    venue: "Hall",
    venueName: "Hall",
    address: "1 Road",
    schedule,
    approvedLocationId: "poi:one",
    mappingStatus: "approved",
    sources: [
      { source: "A", sourceId: "one" },
      { source: "B", sourceId: "one" },
    ],
    sourceContributions: [
      {
        sourceRecordId: "A:one",
        fieldValues: {
          location: { venue: "Hall", venueName: "Hall", address: "1 Road" },
          occurrence: { schedule },
        },
      },
      { sourceRecordId: "B:one", fieldValues: { title: "Shared title" } },
    ],
  };
  const sibling = {
    id: "sibling",
    title: "Sibling",
    sources: [{ source: "B", sourceId: "two" }],
    sourceContributions: [{ sourceRecordId: "B:two" }],
  };
  const held = reconcileSourceAvailability({
    previousEvents: [previous, sibling],
    sourceStatuses: { A: "success", B: "failed" },
    asOf: "2026-12-10",
  });
  assert.deepEqual(
    held.events.map(({ id }) => id),
    ["sibling"],
  );
  assert.equal(held.locationHolds[0].reasonCode, "unattributed_location");
  const pending = reconcileSourceAvailability({
    previousLocationHolds: held.locationHolds,
    sourceStatuses: { A: "success", B: "failed" },
    asOf: "2026-12-11",
  });
  assert.equal(pending.locationHolds.length, 1);
  const incoming = {
    ...previous,
    id: "B:one",
    identityAnchor: "B:one",
    sources: [previous.sources[1]],
    sourceContributions: [previous.sourceContributions[1]],
  };
  const returned = reconcileSourceAvailability({
    previousLocationHolds: pending.locationHolds,
    currentEvents: [incoming],
    sourceStatuses: { A: "success", B: "success" },
    asOf: "2026-12-12",
  });
  assert.equal(returned.locationHolds.length, 0);
  assert.equal(returned.events[0].id, "merged");
});

test("shared coarse address does not carry a removed source's precise location or optional fields", () => {
  const location = { venue: "Hall", venueName: "Hall", address: "1 Road" };
  const occurrence = {
    schedule: { kind: "exact", start: "2026-12-20T20:00:00+08:00" },
  };
  const precise = {
    approvedLocationId: "poi:a",
    coordinates: { lat: 1.3, lng: 103.8 },
    venueId: null,
  };
  const previous = {
    id: "merged-precise",
    title: "Shared title",
    ...location,
    ...occurrence,
    ...precise,
    mappingStatus: "approved",
    category: "A category",
    price: "A price",
    organizer: "A organizer",
    sources: [
      { source: "A", sourceId: "one" },
      { source: "B", sourceId: "one" },
    ],
    sourceContributions: [
      {
        sourceRecordId: "A:one",
        fieldValues: {
          title: "Shared title",
          location,
          occurrence,
          approvedLocation: precise,
          category: "A category",
          price: "A price",
          organizer: "A organizer",
        },
      },
      {
        sourceRecordId: "B:one",
        fieldValues: { title: "Shared title", location, occurrence },
      },
    ],
  };
  const run = (event) =>
    reconcileSourceAvailability({
      previousEvents: [event],
      sourceStatuses: { A: "success", B: "failed" },
      asOf: "2026-12-10",
    });
  const held = run(previous);
  assert.equal(held.events.length, 0);
  assert.equal(held.locationHolds[0].reasonCode, "unattributed_location");
  for (const field of ["category", "price", "organizer"])
    assert.equal(held.locationHolds[0].event[field], undefined);
  const corroborated = structuredClone(previous);
  corroborated.sourceContributions[1].fieldValues.approvedLocation = precise;
  corroborated.sourceContributions[1].fieldValues.category = "A category";
  const safe = run(corroborated);
  assert.equal(safe.events[0].approvedLocationId, "poi:a");
  assert.equal(safe.events[0].category, "A category");
  assert.equal(safe.events[0].price, undefined);
  assert.equal(safe.events[0].organizer, undefined);
});
