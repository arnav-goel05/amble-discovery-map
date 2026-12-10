import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { normalizeRun } from "../scripts/event-normalizer.mjs";
import { createOccurrenceMatcher } from "../scripts/lib/event-occurrence-matching.mjs";
import { reconcileSourceAvailability } from "../scripts/reconcile-event-content.mjs";
import { projectEventActivities } from "../scripts/lib/event-pipeline/activity-projection.mjs";

function capture(performances, recordOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "occurrence-"));
  const ref = "raw/source.json";
  mkdirSync(dirname(join(dir, ref)), { recursive: true });
  writeFileSync(
    join(dir, ref),
    JSON.stringify({
      schemaVersion: "1.0",
      counts: { records: 1 },
      records: [
        {
          adapterVersion: "1.0",
          sourceId: "listing",
          title: "Festival performance",
          detailUrl: "https://example.com/event",
          mode: "physical",
          venue: "Hall",
          performances,
          ...recordOverrides,
        },
      ],
    }),
  );
  try {
    normalizeRun({
      runDir: dir,
      state: {
        sources: {
          "Time Out Singapore": {
            status: "success",
            invalidSourceRecordRefs: [],
            processedSourceRecordRefs: [`${ref}#/records/0`],
          },
        },
      },
      run: {
        runId: "test",
        window: {
          start: "2026-07-20T00:00:00+08:00",
          end: "2026-08-20T23:59:59+08:00",
        },
      },
    });
    return JSON.parse(readFileSync(join(dir, "normalized/events.json")))
      .records;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("reordered date-only performances retain their identity through reconciliation", () => {
  const sessions = [
    { dateText: "25 Jul 2026", timeText: "10:00" },
    { dateText: "25 Jul 2026", timeText: "15:00" },
  ];
  const first = capture(sessions),
    second = capture([...sessions].reverse());
  assert.equal(first.length, 2);
  const result = reconcileSourceAvailability({
    previousEvents: first,
    currentEvents: second,
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2026-07-20T00:00:00+08:00",
  });
  for (const event of result.events)
    assert.equal(
      event.id,
      first.find((old) => old.timeText === event.timeText).id,
    );
  const legacy = {
    ...first[0],
    id: "legacy:1",
    identityAnchor: "legacy:1",
    occurrenceId: "legacy:1",
    publishedEventId: "legacy:1",
    sourceOccurrenceIds: ["legacy:1"],
  };
  const collision = {
    ...second.find((e) => e.timeText !== legacy.timeText),
    id: "legacy:1",
    identityAnchor: "legacy:1",
    occurrenceId: "legacy:1",
    publishedEventId: "legacy:1",
    sourceOccurrenceIds: ["legacy:1"],
  };
  assert.equal(
    createOccurrenceMatcher([legacy], [collision]).priorFor(collision),
    null,
  );
});

test("overlapping performances retain scoped offers", () => {
  const events = capture([
    {
      startDateTime: "2026-07-25T10:00:00+08:00",
      endDateTime: "2026-07-25T12:00:00+08:00",
      detailUrl: "https://example.com/first",
    },
    {
      startDateTime: "2026-07-25T11:00:00+08:00",
      endDateTime: "2026-07-25T13:00:00+08:00",
      detailUrl: "https://example.com/second",
    },
  ]);
  assert.equal(events.length, 2);
  assert.notEqual(events[0].occurrenceId, events[1].occurrenceId);
  assert.ok(JSON.stringify(events[0]).includes("https://example.com/first"));
  assert.ok(JSON.stringify(events[1]).includes("https://example.com/second"));
});

test("performance official URLs reach their own projected session offers", () => {
  const events = capture(
    [
      {
        startDateTime: "2026-07-25T10:00:00+08:00",
        officialUrl: "https://example.com/first",
      },
      {
        startDateTime: "2026-07-25T11:00:00+08:00",
        officialUrl: "https://example.com/second",
      },
    ],
    { verifiedEventUrl: "https://example.com/verified-parent" },
  );
  assert.equal(events.length, 2);
  for (const event of events)
    assert.equal(event.sources[0].sourceUrl, event.eventUrl);
  const { activities } = projectEventActivities({
    events,
    runId: "official-urls",
  });
  assert.equal(activities.records.length, 1);
  const activity = activities.records[0];
  assert.equal(activity.sourceOffers.length, 2);
  for (const event of events) {
    const offer = activity.sourceOffers.find(
      (item) => item.url === event.eventUrl,
    );
    const session = activity.sessions.find((item) =>
      item.occurrenceIds.includes(event.occurrenceId),
    );
    assert.ok(offer);
    assert.equal(offer.scope, "sessions");
    assert.deepEqual(offer.sessionIds, [session.sessionId]);
  }
});

test("a unique provider occurrence ID retains identity when its time is corrected", () => {
  const make = (startDateTime) =>
    capture([{ sourceOccurrenceId: "show-123", startDateTime }])[0];
  const previous = make("2026-07-25T10:00:00+08:00");
  const incoming = make("2026-07-25T11:00:00+08:00");
  const result = reconcileSourceAvailability({
    previousEvents: [previous],
    currentEvents: [incoming],
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2026-07-20T00:00:00+08:00",
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].id, previous.id);
  assert.equal(result.events[0].startsAt, incoming.startsAt);
  assert.equal(result.counts.archived, 0);
  const legacyId = "Time Out Singapore:listing#provider-show-123";
  const legacy = {
    ...previous,
    id: legacyId,
    occurrenceId: legacyId,
    identityAnchor: legacyId,
    publishedEventId: legacyId,
    sourceOccurrenceIds: [legacyId],
    stableSourceOccurrenceIds: [legacyId],
  };
  assert.equal(
    createOccurrenceMatcher([legacy], [incoming]).priorFor(incoming),
    legacy,
  );
  const duplicate = { ...incoming };
  assert.equal(
    createOccurrenceMatcher([previous], [incoming, duplicate]).priorFor(
      incoming,
    ),
    null,
  );
});

test("different provider occurrence IDs at the same place and time do not inherit identity", () => {
  const make = (sourceOccurrenceId) =>
    capture([
      {
        sourceOccurrenceId,
        startDateTime: "2026-07-25T10:00:00+08:00",
      },
    ])[0];
  const previous = make("old-show");
  const incoming = make("new-show");
  assert.equal(
    createOccurrenceMatcher([previous], [incoming]).priorFor(incoming),
    null,
  );
  const result = reconcileSourceAvailability({
    previousEvents: [previous],
    currentEvents: [incoming],
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2026-07-20T00:00:00+08:00",
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].id, incoming.id);
  assert.notEqual(result.events[0].id, previous.id);
});

test("provider session IDs reused across venues remain distinct across refreshes", () => {
  const show = (venue, startDateTime = "2026-07-25T10:00:00+08:00") => ({
    sourceSessionId: "shared-session",
    venue,
    startDateTime,
    detailUrl: `https://example.com/${venue}`,
  });
  const previous = capture([show("Hall A"), show("Hall B")]);
  const incoming = capture([
    show("Hall B"),
    show("Hall A", "2026-07-25T11:00:00+08:00"),
  ]);
  assert.equal(new Set(previous.map((event) => event.id)).size, 2);
  assert.equal(new Set(incoming.map((event) => event.id)).size, 2);
  const result = reconcileSourceAvailability({
    previousEvents: previous,
    currentEvents: incoming,
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2026-07-20T00:00:00+08:00",
  });
  assert.equal(result.events.length, 2);
  for (const event of result.events) {
    assert.equal(
      event.id,
      previous.find((old) => old.venue === event.venue).id,
    );
    assert.equal(event.eventUrl, `https://example.com/${event.venue}`);
  }
  assert.equal(
    capture([show("Hall A")])[0].id,
    previous.find((event) => event.venue === "Hall A").id,
  );
});

test("a uniquely identified session retains identity after moving venue, without retaining its old mapping", async () => {
  const { publishedMappingStillValid } =
    await import("../scripts/lib/event-occurrence-matching.mjs");
  const show = (venue) =>
    capture([
      {
        sourceSessionId: "moving-show",
        venue,
        startDateTime: "2026-07-25T10:00:00+08:00",
      },
    ])[0];
  const previous = {
    ...show("Hall A"),
    mappingStatus: "approved",
    approvedLocationId: "a",
  };
  const incoming = {
    ...show("Hall B"),
    mappingStatus: "approved",
    approvedLocationId: "b",
  };
  const result = reconcileSourceAvailability({
    previousEvents: [previous],
    currentEvents: [incoming],
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2026-07-20T00:00:00+08:00",
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].id, previous.id);
  assert.equal(result.events[0].venue, "Hall B");
  assert.equal(publishedMappingStillValid(previous, incoming), false);
  const ambiguous = capture([
    {
      sourceSessionId: "moving-show",
      venue: "Hall A",
      startDateTime: "2026-07-25T10:00:00+08:00",
    },
    {
      sourceSessionId: "moving-show",
      venue: "Hall C",
      startDateTime: "2026-07-25T10:00:00+08:00",
    },
  ]);
  assert.equal(
    createOccurrenceMatcher(ambiguous, [incoming]).priorFor(incoming),
    null,
  );
});

test("same-start siblings keep distinct ends and offers while repeated observations deduplicate", () => {
  const first = {
    startDateTime: "2026-07-25T10:00:00+08:00",
    endDateTime: "2026-07-25T11:00:00+08:00",
    detailUrl: "https://example.com/first",
  };
  const second = {
    ...first,
    endDateTime: "2026-07-25T12:00:00+08:00",
    detailUrl: "https://example.com/second",
  };
  const events = capture([first, second, { ...first }]);
  assert.equal(events.length, 2);
  assert.equal(new Set(events.map((event) => event.occurrenceId)).size, 2);
  assert.deepEqual(
    new Set(events.map((event) => event.eventUrl)),
    new Set([first.detailUrl, second.detailUrl]),
  );
  const explicit = capture([
    { ...first, sourceOccurrenceId: "one" },
    { ...first, sourceOccurrenceId: "two" },
  ]);
  assert.equal(explicit.length, 2);
});

test("unique same-start correction preserves identity, while sibling ambiguity never transfers it", () => {
  const show = (end, detailUrl) => ({
    startDateTime: "2026-07-25T10:00:00+08:00",
    endDateTime: `2026-07-25T${end}:00+08:00`,
    detailUrl,
  });
  const previous = capture([show("11:00", "https://example.com/old")]);
  const incoming = capture([show("12:00", "https://example.com/new")]);
  const result = reconcileSourceAvailability({
    previousEvents: previous,
    currentEvents: incoming,
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2026-07-20T00:00:00+08:00",
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].id, previous[0].id);
  assert.equal(result.events[0].endsAt, incoming[0].endsAt);
  assert.equal(result.counts.archived, 0);
  const siblings = capture([
    show("11:00", "https://example.com/one"),
    show("13:00", "https://example.com/two"),
  ]);
  assert.equal(
    createOccurrenceMatcher(siblings, incoming).priorFor(incoming[0]),
    null,
  );
  const changedSiblings = capture([
    show("12:00", "https://example.com/three"),
    show("13:00", "https://example.com/four"),
  ]);
  assert.equal(
    createOccurrenceMatcher(previous, changedSiblings).priorFor(
      changedSiblings[0],
    ),
    null,
  );
});

test("source range end correction retains identity only when the same-start occurrence is unique", () => {
  const show = (end) => ({
    startDateTime: "2026-07-25T19:00:00+08:00",
    endDateTime: `2026-07-25T${end}:00+08:00`,
    timeText: `19:00 - ${end}`,
  });
  const previous = capture([show("20:00")]);
  const incoming = capture([show("21:00")]);
  assert.notEqual(previous[0].id, incoming[0].id);
  assert.notEqual(previous[0].timeText, incoming[0].timeText);
  const result = reconcileSourceAvailability({
    previousEvents: previous,
    currentEvents: incoming,
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2026-07-20T00:00:00+08:00",
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].id, previous[0].id);
  assert.equal(result.events[0].endsAt, incoming[0].endsAt);
  assert.equal(result.counts.archived, 0);
  const siblings = capture([show("20:00"), show("22:00")]);
  assert.equal(
    createOccurrenceMatcher(siblings, incoming).priorFor(incoming[0]),
    null,
  );
  const newSiblings = capture([show("21:00"), show("22:00")]);
  assert.equal(
    createOccurrenceMatcher(previous, newSiblings).priorFor(newSiblings[0]),
    null,
  );
});

test("provider occurrence aliases deduplicate while retaining session-scoped offers", () => {
  const performance = {
    sourceOccurrenceId: "provider-show",
    venue: "Hall A",
    startDateTime: "2026-07-25T10:00:00+08:00",
    endDateTime: "2026-07-25T11:00:00+08:00",
    detailUrl: "https://example.com/original",
  };
  const events = capture([
    performance,
    { ...performance, detailUrl: "https://example.com/redirect" },
    {
      ...performance,
      venue: "Hall B",
      detailUrl: "https://example.com/hall-b",
    },
    {
      ...performance,
      sourceOccurrenceId: "other-show",
      detailUrl: "https://example.com/other",
    },
  ]);
  assert.equal(events.length, 3);
  assert.equal(new Set(events.map((event) => event.occurrenceId)).size, 3);
  const aliasEvent = events.find((event) => event.sources.length === 2);
  assert.ok(aliasEvent);
  assert.equal(aliasEvent.sourceOccurrenceIds.length, 1);
  const { activities } = projectEventActivities({
    events,
    runId: "provider-aliases",
  });
  const activity = activities.records.find((item) =>
    item.occurrenceIds.includes(aliasEvent.occurrenceId),
  );
  const session = activity.sessions.find((item) =>
    item.occurrenceIds.includes(aliasEvent.occurrenceId),
  );
  const offers = activity.sourceOffers.filter((offer) =>
    [performance.detailUrl, "https://example.com/redirect"].includes(offer.url),
  );
  assert.equal(offers.length, 2);
  for (const offer of offers) {
    assert.equal(offer.scope, "sessions");
    assert.deepEqual(offer.sessionIds, [session.sessionId]);
  }
});

test("only matching approved location evidence permits changed venue aliases", () => {
  const previous = {
    id: "old",
    parentListingId: "parent",
    venue: "Room",
    mappingStatus: "approved",
    approvedLocationId: "building",
    schedule: { start: "2026-07-25T10:00:00+08:00" },
  };
  const incoming = { ...previous, id: "new", venue: "Building" };
  assert.equal(
    createOccurrenceMatcher([previous], [incoming]).priorFor(incoming),
    previous,
  );
  const other = { ...incoming, approvedLocationId: "other" };
  assert.equal(
    createOccurrenceMatcher([previous], [other]).priorFor(other),
    null,
  );
  const uncertain = { ...incoming, mappingStatus: "pending_review" };
  assert.equal(
    createOccurrenceMatcher([previous], [uncertain]).priorFor(uncertain),
    null,
  );
});

test("frontend reconciliation preserves an occurrence across approved room and building aliases", async () => {
  const { prepareFrontendSnapshot } =
    await import("../scripts/event-frontend-snapshot.mjs");
  const old = capture([
    {
      venue: "Room A",
      startDateTime: "2026-07-25T10:00:00+08:00",
      endDateTime: "2026-07-25T12:00:00+08:00",
    },
  ])[0];
  const incoming = capture([
    {
      venue: "Building",
      startDateTime: "2026-07-25T10:00:00+08:00",
      endDateTime: "2026-07-25T12:00:00+08:00",
    },
  ])[0];
  const dir = mkdtempSync(join(tmpdir(), "alias-frontend-"));
  mkdirSync(join(dir, "normalized"), { recursive: true });
  mkdirSync(join(dir, "stages"), { recursive: true });
  writeFileSync(
    join(dir, "normalized/events.json"),
    JSON.stringify({ records: [incoming] }),
  );
  writeFileSync(
    join(dir, "stages/resolve.json"),
    JSON.stringify({
      result: {
        resolutionStatus: "approved",
        poiId: "building",
        canonicalVenue: "Building",
        acceptedGmlNames: ["Building"],
        coordinates: { lat: 1.3, lng: 103.8 },
        sourceTiles: [],
      },
    }),
  );
  try {
    await prepareFrontendSnapshot({
      runDir: dir,
      run: {
        runId: "test",
        window: {
          start: "2026-07-20T00:00:00+08:00",
          end: "2026-08-20T23:59:59+08:00",
        },
      },
      state: {
        sources: { "Time Out Singapore": { status: "success" } },
        venues: {
          venue: {
            venue: "Building",
            eventIds: [incoming.id],
            stages: {
              resolve: { status: "success", outputRef: "stages/resolve.json" },
            },
          },
        },
      },
      currentPois: [
        {
          id: "building",
          label: "BUILDING",
          data: "poi-tiles/building/tileset.json",
          names: ["Building"],
          tiles: {},
        },
      ],
      currentLandmarks: [
        {
          id: "building",
          label: "Building",
          anchor: { lat: 1.3, lng: 103.8 },
          events: [
            {
              ...old,
              venueVerified: true,
              mappingStatus: "approved",
              publicPlacement: "mapped",
            },
          ],
        },
      ],
    });
    const catalogue = JSON.parse(
      readFileSync(join(dir, "frontend/approved-events.json")),
    );
    assert.equal(catalogue.mapped.length, 1);
    assert.equal(catalogue.mapped[0].id, old.id);
    assert.equal(catalogue.mapped[0].venue, "Building");
    assert.equal(
      JSON.stringify(catalogue).includes("_occurrenceApprovedLocationId"),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("independently identified source date survives projection and replay", () => {
  const performances = [
    { sourceOccurrenceId: "all-day", dateText: "25 Jul 2026" },
    {
      sourceOccurrenceId: "morning",
      dateText: "25 Jul 2026",
      timeText: "10:00",
    },
    {
      sourceOccurrenceId: "afternoon",
      dateText: "25 Jul 2026",
      timeText: "15:00",
    },
  ];
  const project = (rows) =>
    projectEventActivities({ runId: "coarse-replay", events: rows });
  const first = capture(performances);
  const replay = capture([...performances].reverse());
  const a = project(first),
    b = project(replay);

  assert.equal(a.activities.records[0].sessions.length, 3);
  assert.equal(
    a.reviews.records.filter((r) => r.reasonCode === "ambiguous_session_match")
      .length,
    0,
  );
  assert.deepEqual(
    a.activities.records[0].sessions,
    b.activities.records[0].sessions,
  );
  assert.deepEqual(a.reviews.records, b.reviews.records);
});

test("explicit midnight and morning remain distinct through projection while date placeholders deduplicate", () => {
  const midnight = { startDateTime: "2026-07-25T00:00:00+08:00" };
  const morning = { startDateTime: "2026-07-25T10:00:00+08:00" };
  const events = capture([midnight, morning]);
  assert.equal(events.length, 2);
  assert.deepEqual(
    new Set(events.map((event) => event.schedule.startPrecision)),
    new Set(["time"]),
  );
  const { activities } = projectEventActivities({ events, runId: "midnight" });
  assert.equal(activities.records.length, 1);
  assert.deepEqual(
    new Set(
      activities.records[0].sessions.map((session) => session.schedule.start),
    ),
    new Set([midnight.startDateTime, morning.startDateTime]),
  );
  assert.ok(
    activities.records[0].sessions.every(
      (session) => session.schedule.startPrecision === "time",
    ),
  );

  const placeholder = {
    schedule: {
      kind: "exact",
      start: midnight.startDateTime,
      startPrecision: "date",
    },
  };
  const deduplicated = capture([placeholder, morning]);
  assert.equal(deduplicated.length, 1);
  assert.equal(deduplicated[0].schedule.startPrecision, "time");
  assert.equal(deduplicated[0].startsAt, morning.startDateTime);
});

test("partial source retirement preserves provider identity and source-specific offers through refresh", () => {
  const performance = {
    sourceOccurrenceId: "show-123",
    startDateTime: "2026-07-25T10:00:00+08:00",
  };
  const original = capture([performance], {
    verifiedEventUrl: "https://example.com/verified",
  })[0];
  // This test exercises an unpinned event. A venueId is treated as a precise
  // binding and requires source-scoped approval evidence when membership changes.
  delete original.venueId;
  const surviving = JSON.parse(
    JSON.stringify(original).replaceAll("Time Out Singapore", "Survivor"),
  );
  const combined = {
    ...original,
    sources: [...original.sources, ...surviving.sources],
    sourceContributions: [
      ...original.sourceContributions,
      ...surviving.sourceContributions,
    ],
    sourceOccurrenceIds: [
      ...original.sourceOccurrenceIds,
      ...surviving.sourceOccurrenceIds,
    ],
    stableSourceOccurrenceIds: [
      ...original.stableSourceOccurrenceIds,
      ...surviving.stableSourceOccurrenceIds,
    ],
  };
  const args = {
    sourceStatuses: { "Time Out Singapore": "success", Survivor: "failed" },
    asOf: "2026-07-20T00:00:00+08:00",
  };
  const firstResult = reconcileSourceAvailability({
    ...args,
    previousEvents: [combined],
  });
  assert.equal(firstResult.events.length, 1);
  const first = firstResult.events[0];
  const alias = "Survivor:listing#provider-show-123";
  assert.ok(first.stableSourceOccurrenceIds.includes(alias));
  assert.ok(
    !first.stableSourceOccurrenceIds.some((id) =>
      id.startsWith("Time Out Singapore:"),
    ),
  );
  assert.equal(first.eventUrl, "https://example.com/verified");
  const second = reconcileSourceAvailability({
    ...args,
    previousEvents: [first],
  }).events[0];
  assert.ok(second.stableSourceOccurrenceIds.includes(alias));
  const corrected = capture(
    [{ ...performance, startDateTime: "2026-07-25T11:00:00+08:00" }],
    { verifiedEventUrl: "https://example.com/verified" },
  )[0];
  const refreshed = JSON.parse(
    JSON.stringify(corrected).replaceAll("Time Out Singapore", "Survivor"),
  );
  assert.equal(
    createOccurrenceMatcher([second], [refreshed]).priorFor(refreshed),
    second,
  );
  const projection = projectEventActivities({
    events: [second],
    runId: "partial-source",
  });
  assert.deepEqual(
    projection.activities.records[0].sourceOffers.map((offer) => offer.url),
    ["https://example.com/verified"],
  );

  const noOwnUrl = {
    ...second,
    eventUrl: "https://removed.example/event",
    officialUrl: "https://removed.example/event",
    sourceName: "Time Out Singapore",
    sources: [
      { ...second.sources[0], sourceUrl: null, verifiedEventUrl: null },
    ],
  };
  const withoutOffer = projectEventActivities({
    events: [noOwnUrl],
    runId: "no-cross-source-fallback",
  });
  assert.deepEqual(withoutOffer.activities.records[0].sourceOffers, []);
});

test("matched refresh carries unavailable provider aliases and later matches its corrected occurrence", () => {
  const performance = {
    sourceOccurrenceId: "show-123",
    startDateTime: "2026-07-25T10:00:00+08:00",
  };
  const a = capture([performance], { detailUrl: "https://a.example/show" })[0];
  const b = JSON.parse(
    JSON.stringify(
      capture([performance], { detailUrl: "https://b.example/show" })[0],
    ).replaceAll("Time Out Singapore", "Provider B"),
  );
  const previous = {
    ...a,
    sources: [...a.sources, ...b.sources],
    sourceContributions: [...a.sourceContributions, ...b.sourceContributions],
    sourceOccurrenceIds: [...a.sourceOccurrenceIds, ...b.sourceOccurrenceIds],
    stableSourceOccurrenceIds: [
      ...a.stableSourceOccurrenceIds,
      ...b.stableSourceOccurrenceIds,
    ],
  };
  const result = reconcileSourceAvailability({
    previousEvents: [previous],
    currentEvents: [a],
    sourceStatuses: { "Time Out Singapore": "success", "Provider B": "failed" },
    asOf: "2026-07-20T00:00:00+08:00",
  }).events[0];
  for (const field of ["sourceOccurrenceIds", "stableSourceOccurrenceIds"])
    for (const id of b[field])
      assert.ok(result[field].includes(id), `${field} missing ${id}`);
  assert.ok(
    projectEventActivities({
      events: [result],
      runId: "carry",
    }).activities.records[0].sourceOffers.some(
      ({ url }) => url === "https://b.example/show",
    ),
  );
  const corrected = JSON.parse(
    JSON.stringify(
      capture(
        [{ ...performance, startDateTime: "2026-07-25T11:00:00+08:00" }],
        { detailUrl: "https://b.example/show" },
      )[0],
    ).replaceAll("Time Out Singapore", "Provider B"),
  );
  assert.equal(
    createOccurrenceMatcher([result], [corrected]).priorFor(corrected),
    result,
  );
});

test("provider contradictions cannot be overridden by another shared provider ID", () => {
  const prior = {
    stableSourceOccurrenceIds: ["A:one", "B:one"],
    sourceOccurrenceIds: ["A:one", "B:one"],
  };
  const current = {
    stableSourceOccurrenceIds: ["A:two", "B:one"],
    sourceOccurrenceIds: ["A:two", "B:one"],
  };
  assert.equal(
    createOccurrenceMatcher([prior], [current]).priorFor(current),
    null,
  );
});

test("overlapping provider ID sets with extra IDs remain ambiguous", () => {
  const prior = { stableSourceOccurrenceIds: ["A:one", "A:two", "B:one"] };
  const current = { stableSourceOccurrenceIds: ["A:one", "A:three", "B:one"] };
  assert.equal(
    createOccurrenceMatcher([prior], [current]).priorFor(current),
    null,
  );
  const subset = { stableSourceOccurrenceIds: ["A:one", "B:one"] };
  assert.equal(
    createOccurrenceMatcher([prior], [subset]).priorFor(subset),
    null,
  );
});

test("a moved occurrence holds the unavailable provider's old location and offer", () => {
  const performance = {
    sourceOccurrenceId: "show-123",
    startDateTime: "2026-07-25T10:00:00+08:00",
  };
  const a = capture([performance], {
    venue: "Old Hall",
    detailUrl: "https://a.example/show",
  })[0];
  const b = JSON.parse(
    JSON.stringify(
      capture([performance], {
        venue: "Old Hall",
        detailUrl: "https://b.example/show",
      })[0],
    ).replaceAll("Time Out Singapore", "Provider B"),
  );
  const previous = {
    ...a,
    sources: [...a.sources, ...b.sources],
    sourceContributions: [...a.sourceContributions, ...b.sourceContributions],
    sourceOccurrenceIds: [...a.sourceOccurrenceIds, ...b.sourceOccurrenceIds],
    stableSourceOccurrenceIds: [
      ...a.stableSourceOccurrenceIds,
      ...b.stableSourceOccurrenceIds,
    ],
  };
  const moved = capture([performance], {
    venue: "New Hall",
    detailUrl: "https://a.example/show",
  })[0];
  const result = reconcileSourceAvailability({
    previousEvents: [previous],
    currentEvents: [moved],
    sourceStatuses: { "Time Out Singapore": "success", "Provider B": "failed" },
    asOf: "2026-07-20T00:00:00+08:00",
  });
  assert.equal(result.events.length, 1);
  assert.ok(
    !result.events[0].sources.some(({ source }) => source === "Provider B"),
  );
  assert.ok(
    !result.events[0].sourceOccurrenceIds.some((id) =>
      id.startsWith("Provider B:"),
    ),
  );
  assert.ok(
    !projectEventActivities({
      events: result.events,
      runId: "moved",
    }).activities.records[0].sourceOffers.some(
      ({ url }) => url === "https://b.example/show",
    ),
  );
  assert.ok(
    result.traces.some(
      ({ outcome, reasonCode }) =>
        outcome === "held" && reasonCode === "source_location_changed",
    ),
  );
});

test("aggregate URLs cannot be attributed to a surviving source by sourceName", () => {
  const base = capture([
    { sourceOccurrenceId: "show", startDateTime: "2026-07-25T10:00:00+08:00" },
  ])[0];
  const event = {
    ...base,
    sourceName: "Survivor",
    eventUrl: "https://removed.example/event",
    officialUrl: "https://removed.example/event",
    sources: [
      {
        source: "Survivor",
        sourceId: "one",
        sourceUrl: null,
        verifiedEventUrl: null,
      },
    ],
    sourceContributions: [{ sourceRecordId: "Survivor:one" }],
  };
  assert.deepEqual(
    projectEventActivities({ events: [event], runId: "url" }).activities
      .records[0].sourceOffers,
    [],
  );
});
