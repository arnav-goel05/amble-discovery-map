import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeRun } from "../scripts/event-normalizer.mjs";
import {
  prepareFrontendSnapshot as prepareSnapshot,
  projectEventCatalogue,
  hydrateInternalLandmarks,
  writeVerifiedStageHandoffs,
} from "../scripts/event-frontend-snapshot.mjs";
const pin = { lng: 103.9046, lat: 1.3048 };
const fixtureAliases = ["Original Hall", "Katong Square"].map((rawVenue) => ({
  status: "approved",
  rawVenue,
  poiId: "katong-square",
  coordinates: pin,
  gmlId: "fixture-gml",
  sourceTiles: [{ path: "fixture.b3dm", batchIds: [1] }],
}));
const prepareFrontendSnapshot = (options) =>
  prepareSnapshot({ approvedAliases: fixtureAliases, ...options });
function event(id, extra = {}) {
  return {
    id,
    occurrenceId: id,
    identityAnchor: id,
    publishedEventId: id,
    parentActivityId: `parent:${id}`,
    parentListingId: `SISTIC:${id}`,
    title: `Performance ${id}`,
    venue: "Original Hall",
    venueName: "Original Hall",
    dateText: "16 Nov 2026",
    schedule: {
      kind: "exact",
      start: "2026-11-16T10:00:00+08:00",
      end: "2026-11-16T11:00:00+08:00",
    },
    lifecycleState: "active",
    publicPlacement: "off_map",
    mappingStatus: "pending_review",
    sources: [
      {
        source: "SISTIC",
        sourceId: id,
        sourceUrl: `https://www.sistic.com.sg/event-details/${id}`,
      },
    ],
    ...extra,
  };
}
function previous(eventValue) {
  const catalogue = projectEventCatalogue(
    [eventValue],
    { venues: {} },
    new Set([eventValue.id]),
    [],
    new Map([
      [
        eventValue.id,
        {
          approvedLocationId: "katong-square",
          coordinates: pin,
          label: "Katong Square",
        },
      ],
    ]),
  );
  return {
    catalogue,
    landmarks: [
      {
        id: "katong-square",
        label: "Katong Square",
        anchor: pin,
        events: [
          {
            ...catalogue.mapped[0],
            activityId: catalogue.activities.records[0].activityId,
          },
        ],
      },
    ],
  };
}
// These scenarios model independently corroborated source records. Legacy
// field-name-only contributions deliberately remain insufficient evidence.
function corroboratedPrevious(value) {
  const prior = previous(value);
  for (const event of prior.catalogue.mapped) {
    for (const contribution of event.sourceContributions ?? []) {
      contribution.fieldValues = {
        ...contribution.fieldValues,
        location: Object.fromEntries(
          ["venue", "venueName", "address"].map((key) => [
            key,
            event[key] ?? null,
          ]),
        ),
        occurrence: Object.fromEntries(
          [
            "startsAt",
            "endsAt",
            "startDateTime",
            "endDateTime",
            "dateText",
            "timeText",
            "allDay",
            "schedule",
          ].map((key) => [key, event[key] ?? null]),
        ),
        approvedLocation: Object.fromEntries(
          ["approvedLocationId", "coordinates", "venueId"].map((key) => [
            key,
            event[key] ?? null,
          ]),
        ),
        ...(event.sessions ? { sessions: event.sessions } : {}),
        ...(event.venueOccurrences
          ? { venueOccurrences: event.venueOccurrences }
          : {}),
      };
    }
  }
  return prior;
}
function runDirectory(t, events) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "frontend-carry-forward-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "normalized"));
  fs.writeFileSync(
    path.join(root, "normalized/events.json"),
    JSON.stringify({ records: events }),
  );
  return root;
}
const stateFor = (events) => ({
  runId: "fixture",
  sources: { SISTIC: { status: "success" } },
  venues: Object.fromEntries(
    events
      .filter((e) => e.lifecycleState === "active")
      .map((e) => [
        e.id,
        {
          venue: e.venue,
          eventIds: [e.id],
          stages: {
            resolve: { status: "unresolved", resolutionStatus: "needs_review" },
          },
        },
      ]),
  ),
});
const run = {
  runId: "fixture",
  window: {
    start: "2026-11-15T00:00:00+08:00",
    end: "2026-11-22T23:59:59+08:00",
  },
};
const read = (root, ref) =>
  JSON.parse(fs.readFileSync(path.join(root, "frontend", ref)));
test("approved points project to discovery without creating geometry", async (t) => {
  const incoming = event("point"),
    runDir = runDirectory(t, [incoming]);
  const state = stateFor([incoming]);
  fs.mkdirSync(path.join(runDir, "stages"), { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "stages/point.json"),
    JSON.stringify({
      result: {
        approvedLocationId: "outdoor-site",
        locationKind: "fixed_point",
        coordinates: pin,
        canonicalVenue: "Outdoor site",
      },
    }),
  );
  state.venues.point.stages.resolve = {
    status: "success",
    outputRef: "stages/point.json",
  };
  const plan = await prepareFrontendSnapshot({
    runDir,
    run,
    state,
    currentPois: [],
    currentLandmarks: [],
  });
  assert.deepEqual(read(runDir, "approved-pois.json").records, []);
  assert.equal(plan.geometryChanged, false);
  assert.equal(
    read(runDir, "approved-landmarks.json").records[0].locationKind,
    "fixed_point",
  );
  const groups = read(runDir, "approved-activities.json").records.flatMap(
    (item) => item.venueGroups,
  );
  assert.equal(groups[0].approvedLocationId, "outdoor-site");
  assert.equal(groups[0].locationKind, "fixed_point");
  writeVerifiedStageHandoffs({
    runDir,
    state,
    plan,
    verification: {
      status: "success",
      poiSeparation: { status: "success" },
      eventUi: { status: "success" },
      browser: {},
    },
  });
  const highlight = JSON.parse(
    fs.readFileSync(path.join(runDir, "stages/point/highlight.json")),
  );
  assert.equal(highlight.result.geometry, "not_applicable");
  assert.equal(highlight.result.poiTilesetUrl, undefined);
});
test("snapshot rejects incompatible approvals sharing a location identity", async (t) => {
  for (const conflict of [
    {
      locationKind: "fixed_point",
      coordinates: { ...pin, lng: pin.lng + 0.01 },
    },
    { locationKind: "area", coordinates: pin },
  ]) {
    const events = [event("first"), event("second")];
    const runDir = runDirectory(t, events),
      state = stateFor(events);
    fs.mkdirSync(path.join(runDir, "stages"), { recursive: true });
    for (const [id, override] of [
      ["first", {}],
      ["second", conflict],
    ]) {
      fs.writeFileSync(
        path.join(runDir, `stages/${id}.json`),
        JSON.stringify({
          result: {
            approvedLocationId: "shared",
            locationKind: "fixed_point",
            coordinates: pin,
            canonicalVenue: "Venue",
            ...override,
          },
        }),
      );
      state.venues[id].stages.resolve = {
        status: "success",
        outputRef: `stages/${id}.json`,
      };
    }
    await assert.rejects(
      prepareFrontendSnapshot({
        runDir,
        run,
        state,
        currentPois: [],
        currentLandmarks: [],
      }),
      /Conflicting approved location evidence/,
    );
  }
});
test("approved building supersedes the same occurrence's former point", async (t) => {
  const incoming = event("moved"),
    runDir = runDirectory(t, [incoming]);
  const state = stateFor([incoming]);
  fs.mkdirSync(path.join(runDir, "stages"), { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "stages/moved.json"),
    JSON.stringify({
      result: {
        poiId: "verified-building",
        coordinates: pin,
        canonicalVenue: "Verified Building",
        acceptedGmlNames: ["Verified Building"],
        sourceTiles: [],
      },
    }),
  );
  state.venues.moved.stages.resolve = {
    status: "success",
    outputRef: "stages/moved.json",
  };
  const previousLandmark = {
    id: "former-point",
    label: "Former point",
    locationKind: "fixed_point",
    anchor: pin,
    events: [incoming],
  };
  await prepareFrontendSnapshot({
    runDir,
    run,
    state,
    currentPois: [],
    currentLandmarks: [previousLandmark],
  });
  const landmarks = read(runDir, "approved-landmarks.json").records;
  assert.deepEqual(
    landmarks.map(({ id }) => id),
    ["verified-building"],
  );
  assert.equal(landmarks[0].events[0].id, "moved");
});
test("moving a building occurrence to a point or area preserves siblings and removes empty building POIs", async (t) => {
  for (const locationKind of ["fixed_point", "area"]) {
    for (const hasSibling of [false, true]) {
      const moved = event("moved"),
        sibling = event("sibling");
      const incoming = hasSibling ? [moved, sibling] : [moved];
      const runDir = runDirectory(t, incoming),
        state = stateFor(incoming);
      fs.mkdirSync(path.join(runDir, "stages"), { recursive: true });
      fs.writeFileSync(
        path.join(runDir, "stages/moved.json"),
        JSON.stringify({
          result: {
            approvedLocationId: "new-location",
            locationKind,
            coordinates: pin,
            canonicalVenue: "New location",
          },
        }),
      );
      state.venues.moved.stages.resolve = {
        status: "success",
        outputRef: "stages/moved.json",
      };
      const prior = {
        id: "old-building",
        label: "Old building",
        anchor: pin,
        events: incoming,
      };
      const poi = { id: "old-building", sourceTiles: [] };
      const plan = await prepareFrontendSnapshot({
        runDir,
        run,
        state,
        currentPois: [poi],
        currentLandmarks: [prior],
      });
      const landmarks = read(runDir, "approved-landmarks.json").records;
      assert.deepEqual(
        landmarks
          .find(({ id }) => id === "new-location")
          .events.map(({ id }) => id),
        ["moved"],
      );
      const old = landmarks.find(({ id }) => id === "old-building");
      assert.deepEqual(
        old?.events.map(({ id }) => id) ?? [],
        hasSibling ? ["sibling"] : [],
      );
      assert.equal(
        read(runDir, "approved-pois.json").records.some(
          ({ id }) => id === "old-building",
        ),
        hasSibling,
      );
      if (!hasSibling) assert.equal(plan.geometryChanged, true);
    }
  }
});
test("unresolved current venue preserves only the previous approved occurrence binding with stale location status", async (t) => {
  const prior = previous(event("known")),
    incoming = event("known", { title: "Updated performance" }),
    unknown = event("unknown", { venue: "New Unapproved Hall" }),
    runDir = runDirectory(t, [incoming, unknown]);
  await prepareFrontendSnapshot({
    runDir,
    run,
    state: stateFor([incoming, unknown]),
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const catalogue = read(runDir, "approved-events.json"),
    mapped = catalogue.mapped.find((e) => e.id === "known"),
    unmapped = catalogue.offMap.find((e) => e.id === "unknown");
  assert.equal(mapped.title, "Updated performance");
  assert.deepEqual(mapped.coordinates, pin);
  assert.equal(mapped.approvedLocationId, "katong-square");
  assert.equal(mapped.freshness, "stale");
  assert.equal(mapped.fieldFreshness.location, "stale");
  assert.equal(unmapped.mappingStatus, "pending_review");
  assert.equal(unmapped.coordinates, null);
  const publicLandmarks = read(
      runDir,
      "approved-public-landmarks.json",
    ).records,
    activities = read(runDir, "approved-activities.json").records;
  assert.equal(publicLandmarks.length, 1);
  for (const ref of publicLandmarks[0].activityRefs) {
    const activity = activities.find((a) => a.activityId === ref.activityId);
    assert.ok(activity);
    assert.ok(
      ref.venueGroupIds.every((id) =>
        activity.venueGroups.some(
          (group) =>
            group.venueGroupId === id &&
            group.publicPlacement === "mapped" &&
            group.approvedLocationId === "katong-square",
        ),
      ),
    );
  }
});
test("a held occurrence cannot regain its prior approved map binding", async (t) => {
  const prior = previous(event("known")),
    held = event("known", { lifecycleState: "held", publicPlacement: "none" }),
    runDir = runDirectory(t, [held]);
  await prepareFrontendSnapshot({
    runDir,
    run,
    state: stateFor([held]),
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  assert.deepEqual(read(runDir, "approved-public-landmarks.json").records, []);
  assert.equal(read(runDir, "approved-events.json").counts.active, 0);
  const direct = projectEventCatalogue(
    [held],
    stateFor([held]),
    new Set([held.id]),
    [],
    new Map([
      [
        held.id,
        {
          approvedLocationId: "katong-square",
          coordinates: pin,
          label: "Katong Square",
        },
      ],
    ]),
  );
  assert.equal(direct.counts.active, 0);
});
test("expired approved occurrences are pruned without granting their mapping to a new venue", async (t) => {
  const expired = event("expired", {
      dateText: "1 Jan 2020",
      schedule: {
        kind: "exact",
        start: "2020-01-01T10:00:00+08:00",
        end: "2020-01-01T11:00:00+08:00",
      },
    }),
    prior = previous(expired),
    unknown = event("unknown"),
    runDir = runDirectory(t, [unknown]);
  await prepareFrontendSnapshot({
    runDir,
    run,
    state: stateFor([unknown]),
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  assert.deepEqual(read(runDir, "approved-public-landmarks.json").records, []);
  assert.equal(read(runDir, "approved-events.json").mapped.length, 0);
  assert.equal(read(runDir, "approved-events.json").offMap.length, 1);
});
test("public landmark references use the current projected activity rather than a stale embedded activity ID", async (t) => {
  const prior = previous(event("known"));
  prior.landmarks[0].events[0].activityId = "obsolete-grouping-id";
  const incoming = event("known"),
    runDir = runDirectory(t, [incoming]);
  await prepareFrontendSnapshot({
    runDir,
    run,
    state: stateFor([incoming]),
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const landmark = read(runDir, "approved-public-landmarks.json").records[0];
  assert.notEqual(landmark.activityRefs[0].activityId, "obsolete-grouping-id");
  assert.ok(
    read(runDir, "approved-activities.json").records.some(
      (activity) => activity.activityId === landmark.activityRefs[0].activityId,
    ),
  );
});
test("hydrating an approved merged activity preserves exact referenced occurrences across distinct source parents", () => {
  const a = event("a"),
    b = event("b"),
    unrelated = event("unrelated");
  const catalogue = {
    mapped: [a, b, unrelated],
    activities: {
      records: [
        {
          activityId: "merged-activity",
          occurrenceIds: ["a", "b"],
          sessions: [
            { sessionId: "s-a", occurrenceIds: ["a"] },
            { sessionId: "s-b", occurrenceIds: ["b"] },
          ],
          venueGroups: [
            { venueGroupId: "approved-group", sessionIds: ["s-a", "s-b"] },
          ],
        },
      ],
    },
  };
  const landmarks = hydrateInternalLandmarks(
    [
      {
        id: "katong-square",
        anchor: pin,
        activityRefs: [
          { activityId: "merged-activity", venueGroupIds: ["approved-group"] },
        ],
      },
    ],
    catalogue,
  );
  assert.deepEqual(
    landmarks[0].events.map((e) => e.id),
    ["a", "b"],
  );
  assert.ok(
    landmarks[0].events.every((e) => e.approvedLocationId === "katong-square"),
  );
});
test("an unchanged occurrence ID with a changed physical venue cannot inherit an old approved location", async (t) => {
  const prior = previous(event("moved"));
  const incoming = event("moved", {
    venue: "Different Hall",
    venueName: "Different Hall",
  });
  const runDir = runDirectory(t, [incoming]);
  await prepareFrontendSnapshot({
    runDir,
    run,
    state: stateFor([incoming]),
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  assert.deepEqual(read(runDir, "approved-public-landmarks.json").records, []);
  const catalogue = read(runDir, "approved-events.json");
  assert.equal(catalogue.mapped.length, 0);
  assert.equal(
    catalogue.offMap.find((event) => event.id === "moved").mappingStatus,
    "pending_review",
  );
});
test("a unique undated-to-dated identity migration keeps its raw branch alias and marks carried placement stale", async (t) => {
  const prior = previous(
    event("legacy-undated", {
      parentActivityId: "same-parent",
      parentListingId: "SISTIC:product",
      dateText: null,
      schedule: { kind: "unverified", start: null, end: null },
    }),
  );
  const incoming = event("current-dated", {
    parentActivityId: "same-parent",
    parentListingId: "SISTIC:product",
  });
  const runDir = runDirectory(t, [incoming]);
  await prepareFrontendSnapshot({
    runDir,
    run,
    state: stateFor([incoming]),
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const mapped = read(runDir, "approved-events.json").mapped;
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].id, "legacy-undated");
  assert.ok(mapped[0].sourceOccurrenceIds.includes("current-dated"));
  assert.equal(mapped[0].freshness, "stale");
  assert.equal(mapped[0].fieldFreshness.location, "stale");
  assert.deepEqual(mapped[0].coordinates, pin);
});

test("occurrence exclusions survive publication and a retained-source replay", async (t) => {
  const rejected = event("rejected"),
    sibling = event("sibling");
  const prior = previous(rejected);
  const first = runDirectory(t, [sibling]);
  fs.writeFileSync(
    path.join(first, "normalized/excluded.json"),
    JSON.stringify({
      records: [{ reasonCode: "mobile_route", event: rejected }],
    }),
  );
  const unavailable = {
    runId: "fixture",
    sources: { SISTIC: { status: "failed" } },
    venues: {},
  };
  await prepareFrontendSnapshot({
    runDir: first,
    run,
    state: unavailable,
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const catalogue = read(first, "approved-events.json");
  assert.equal(catalogue.excludedOccurrences[0].reasonCode, "mobile_route");
  assert.ok(!catalogue.mapped.some(({ id }) => id === rejected.id));
  const second = runDirectory(t, [rejected, sibling]);
  await prepareFrontendSnapshot({
    runDir: second,
    run,
    state: unavailable,
    currentPois: [],
    currentLandmarks: [],
    currentEventsCatalogue: catalogue,
  });
  const replay = read(second, "approved-events.json");
  assert.ok(
    ![...replay.mapped, ...replay.offMap].some(({ id }) => id === rejected.id),
  );
  assert.ok(
    [...replay.mapped, ...replay.offMap].some(({ id }) => id === sibling.id),
  );
});

test("two verified room aliases share the approved parent while unresolved siblings stay pending", async (t) => {
  const first = event("room-one", {
    venue: "Foochow Hall Room A",
    address: "397 Beach Road, #02-01",
  });
  const second = event("room-two", {
    venue: "Foochow Hall Room B",
    address: "397 Beach Road, #03-01",
  });
  const pending = event("ambiguous", {
    venue: "Complex Hall",
    address: "397 Beach Road",
  });
  const dir = runDirectory(t, [first, second, pending]);
  fs.mkdirSync(path.join(dir, "stages"));
  const resolution = {
    poiId: "stable-foochow",
    canonicalVenue: "Foochow Building",
    coordinates: pin,
    acceptedGmlNames: ["FOOCHOW BUILDING"],
    sourceTiles: [{ path: "tiles/1/2/3_4.b3dm", batchIds: [1] }],
  };
  const venues = {};
  for (const item of [first, second]) {
    const ref = `stages/${item.id}.json`;
    fs.writeFileSync(
      path.join(dir, ref),
      JSON.stringify({ result: resolution }),
    );
    venues[item.id] = {
      venue: item.venue,
      eventIds: [item.id],
      stages: { resolve: { status: "success", outputRef: ref } },
    };
  }
  venues[pending.id] = {
    venue: pending.venue,
    eventIds: [pending.id],
    stages: {
      resolve: { status: "unresolved", resolutionStatus: "needs_review" },
    },
  };
  await prepareFrontendSnapshot({
    runDir: dir,
    run,
    state: {
      runId: "fixture",
      sources: { SISTIC: { status: "success" } },
      venues,
    },
    currentPois: [],
    currentLandmarks: [],
  });
  const landmarks = read(dir, "approved-landmarks.json").records;
  assert.equal(landmarks.length, 1);
  assert.equal(landmarks[0].id, "stable-foochow");
  assert.deepEqual(
    landmarks[0].events.map(({ venue }) => venue).sort(),
    [first.venue, second.venue].sort(),
  );
  assert.deepEqual(
    landmarks[0].events.map(({ address }) => address).sort(),
    [first.address, second.address].sort(),
  );
  const catalogue = read(dir, "approved-events.json");
  assert.ok(catalogue.offMap.some(({ id }) => id === pending.id));
});

test("date review carries only the previously approved held occurrence forward", async (t) => {
  const held = event("held");
  const sibling = event("sibling", { parentListingId: held.parentListingId });
  const removed = event("removed", { parentListingId: held.parentListingId });
  const expired = event("expired", {
    schedule: {
      kind: "exact",
      start: "2026-11-01T10:00:00+08:00",
      end: "2026-11-01T11:00:00+08:00",
    },
  });
  const prior = previous(held);
  prior.catalogue.mapped.push(sibling, removed, expired);
  prior.landmarks[0].events.push(sibling, removed, expired);
  const runDir = runDirectory(t, [sibling]);
  fs.writeFileSync(
    path.join(runDir, "normalized/date-reviews.json"),
    JSON.stringify({
      records: [{ event: held }, { event: expired }, { event: event("new") }],
    }),
  );
  await prepareFrontendSnapshot({
    runDir,
    run,
    state: stateFor([sibling]),
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const records = read(runDir, "approved-landmarks.json").records.flatMap(
    (landmark) => landmark.events,
  );
  assert.equal(
    records.find((item) => item.id === "held")?.staleReason,
    "date_needs_review",
  );
  assert.ok(records.some((item) => item.id === "sibling"));
  assert.ok(
    !records.some((item) => ["removed", "expired", "new"].includes(item.id)),
  );
});

test("source date review preserves the previously approved occurrence in the snapshot", async (t) => {
  const runDir = runDirectory(t, []);
  fs.mkdirSync(path.join(runDir, "raw"));
  const ref = "raw/source.json";
  const record = {
    adapterVersion: "1.0",
    sourceId: "listing",
    title: "Festival performance",
    detailUrl: "https://example.com/event",
    mode: "physical",
    venue: "Hall",
    performances: [
      {
        sourceSessionId: "session",
        dateText: "16 Nov 2026",
        timeText: "10:00",
      },
    ],
  };
  const writeSource = () =>
    fs.writeFileSync(
      path.join(runDir, ref),
      JSON.stringify({
        schemaVersion: "1.0",
        counts: { records: 1 },
        records: [record],
      }),
    );
  const state = {
    sources: {
      "Time Out Singapore": {
        status: "success",
        invalidSourceRecordRefs: [],
        processedSourceRecordRefs: [`${ref}#/records/0`],
      },
    },
    venues: {},
  };
  writeSource();
  normalizeRun({ runDir, state, run });
  const original = JSON.parse(
    fs.readFileSync(path.join(runDir, "normalized/events.json")),
  ).records[0];
  assert.ok(original);
  const prior = previous(original);
  record.performances[0].dateText = "date to be announced";
  writeSource();
  normalizeRun({ runDir, state, run });
  const reviews = JSON.parse(
    fs.readFileSync(path.join(runDir, "normalized/date-reviews.json")),
  ).records;
  assert.equal(reviews.length, 1);
  await prepareFrontendSnapshot({
    runDir,
    run,
    state,
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const events = read(runDir, "approved-landmarks.json").records.flatMap(
    (landmark) => landmark.events,
  );
  assert.equal(
    events.find((item) => item.id === original.id)?.staleReason,
    "date_needs_review",
  );
});

test("merged source date hold retains its prior offer while the other source stays fresh", async (t) => {
  const a = {
    source: "SISTIC",
    sourceId: "show-a",
    sourceUrl: "https://www.sistic.com.sg/event-details/show-a",
  };
  const b = {
    source: "Time Out Singapore",
    sourceId: "show-b",
    sourceUrl: "https://example.com/show-b",
  };
  const contribution = (source) => ({
    sourceRecordId: `${source.source}:${source.sourceId}`,
    freshness: "current",
    fields: ["title", "schedule", "location"],
  });
  const merged = event("merged", {
    sources: [a, b],
    sourceContributions: [contribution(a), contribution(b)],
    sourceOccurrenceIds: ["a-occurrence", "b-occurrence"],
  });
  const current = {
    ...merged,
    id: "b-occurrence",
    occurrenceId: "b-occurrence",
    identityAnchor: "b-occurrence",
    sources: [b],
    sourceContributions: [contribution(b)],
    sourceOccurrenceIds: ["b-occurrence"],
  };
  const held = {
    ...merged,
    id: "a-occurrence",
    occurrenceId: "a-occurrence",
    identityAnchor: "a-occurrence",
    sources: [a],
    sourceContributions: [contribution(a)],
    sourceOccurrenceIds: ["a-occurrence"],
  };
  const prior = previous(merged);
  const runDir = runDirectory(t, [current]);
  fs.writeFileSync(
    path.join(runDir, "normalized/date-reviews.json"),
    JSON.stringify({ records: [{ event: held }] }),
  );
  const state = stateFor([current]);
  state.sources["Time Out Singapore"] = { status: "success" };
  await prepareFrontendSnapshot({
    runDir,
    run,
    state,
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const catalogue = read(runDir, "approved-events.json");
  const result = [...catalogue.mapped, ...catalogue.offMap].find(
    (item) => item.id === merged.id,
  );
  assert.ok(result);
  assert.equal(
    result.sourceContributions.find(
      (item) => item.sourceRecordId === "SISTIC:show-a",
    ).staleReason,
    "date_needs_review",
  );
  assert.equal(
    result.sourceContributions.find(
      (item) => item.sourceRecordId === "Time Out Singapore:show-b",
    ).freshness,
    "current",
  );
  const offers = catalogue.activities.records.flatMap(
    (activity) => activity.sourceOffers,
  );
  assert.ok(offers.some((offer) => offer.url === a.sourceUrl));
  assert.ok(offers.some((offer) => offer.url === b.sourceUrl));
});

for (const scenario of [
  "both held",
  "one held, one removed",
  "one held, one unavailable",
]) {
  test(`merged event reconciliation: ${scenario}`, async (t) => {
    const a = {
      source: "SISTIC",
      sourceId: "show-a",
      sourceUrl: "https://www.sistic.com.sg/event-details/show-a",
    };
    const b = {
      source: "Time Out Singapore",
      sourceId: "show-b",
      sourceUrl: "https://example.com/show-b",
    };
    const contribution = (source) => ({
      sourceRecordId: `${source.source}:${source.sourceId}`,
      freshness: "current",
      fields: ["title", "schedule", "location"],
      fieldValues: { title: "Performance merged" },
    });
    const merged = event("merged", {
      sources: [a, b],
      sourceContributions: [contribution(a), contribution(b)],
      sourceOccurrenceIds: ["a-occurrence", "b-occurrence"],
    });
    const occurrence = (source, id) => ({
      ...merged,
      id,
      occurrenceId: id,
      identityAnchor: id,
      sources: [source],
      sourceContributions: [contribution(source)],
      sourceOccurrenceIds: [id],
    });
    const prior = corroboratedPrevious(merged);
    const runDir = runDirectory(t, []);
    const reviews = [occurrence(a, "a-occurrence")];
    if (scenario === "both held") reviews.push(occurrence(b, "b-occurrence"));
    fs.writeFileSync(
      path.join(runDir, "normalized/date-reviews.json"),
      JSON.stringify({ records: reviews.map((event) => ({ event })) }),
    );
    const state = stateFor([]);
    state.sources["Time Out Singapore"] = {
      status: scenario === "one held, one unavailable" ? "failed" : "success",
    };
    await prepareFrontendSnapshot({
      runDir,
      run,
      state,
      currentPois: [],
      currentLandmarks: prior.landmarks,
      currentEventsCatalogue: prior.catalogue,
    });
    const catalogue = read(runDir, "approved-events.json");
    const result = [...catalogue.mapped, ...catalogue.offMap].find(
      (item) => item.id === merged.id,
    );
    assert.ok(result);
    assert.equal(
      result.sourceContributions.find(
        (item) => item.sourceRecordId === "SISTIC:show-a",
      )?.staleReason,
      "date_needs_review",
    );
    const other = result.sourceContributions.find(
      (item) => item.sourceRecordId === "Time Out Singapore:show-b",
    );
    assert.equal(
      other?.staleReason,
      scenario === "both held"
        ? "date_needs_review"
        : scenario === "one held, one unavailable"
          ? "source_unavailable"
          : undefined,
    );
    const offers = catalogue.activities.records.flatMap(
      (activity) => activity.sourceOffers,
    );
    assert.ok(offers.some((offer) => offer.url === a.sourceUrl));
    assert.equal(
      offers.some((offer) => offer.url === b.sourceUrl),
      scenario !== "one held, one removed",
    );
  });
}

test("merged outage retains only unavailable source and its projected offer", async (t) => {
  const a = {
    source: "SISTIC",
    sourceId: "removed",
    sourceUrl: "https://example.com/removed",
  };
  const b = {
    source: "Time Out Singapore",
    sourceId: "outage",
    sourceUrl: "https://example.com/outage",
  };
  const contribution = (source) => ({
    sourceRecordId: `${source.source}:${source.sourceId}`,
    freshness: "current",
    fields: ["title", "schedule", "location"],
    fieldValues: { title: "Performance merged-outage" },
  });
  const merged = event("merged-outage", {
    sources: [a, b],
    sourceContributions: [contribution(a), contribution(b)],
    sourceOccurrenceIds: ["occ-a", "occ-b"],
  });
  const prior = corroboratedPrevious(merged),
    runDir = runDirectory(t, []),
    state = stateFor([]);
  state.sources.SISTIC = { status: "success" };
  state.sources["Time Out Singapore"] = { status: "failed" };
  await prepareFrontendSnapshot({
    runDir,
    run,
    state,
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const catalogue = read(runDir, "approved-events.json");
  const result = [...catalogue.mapped, ...catalogue.offMap].find(
    (item) => item.id === merged.id,
  );
  assert.deepEqual(
    result.sources.map((item) => item.sourceId),
    ["outage"],
  );
  assert.deepEqual(
    result.sourceContributions.map((item) => item.sourceRecordId),
    ["Time Out Singapore:outage"],
  );
  const urls = catalogue.activities.records.flatMap((activity) =>
    activity.sourceOffers.map((offer) => offer.url),
  );
  assert.ok(urls.includes(b.sourceUrl));
  assert.ok(!urls.includes(a.sourceUrl));
});

test("retained merged contribution stays current in the snapshot and its projected offer", async (t) => {
  const a = {
    source: "SISTIC",
    sourceId: "retained",
    sourceUrl: "https://example.com/retained",
  };
  const b = {
    source: "Time Out Singapore",
    sourceId: "removed",
    sourceUrl: "https://example.com/removed",
  };
  const merged = event("merged-retained", {
    sources: [a, b],
    sourceContributions: [a, b].map((source) => ({
      sourceRecordId: `${source.source}:${source.sourceId}`,
      freshness: "current",
      fields: ["title", "schedule", "location"],
      fieldValues: { title: "Performance merged-retained" },
    })),
    sourceOccurrenceIds: ["SISTIC:retained", "Time Out Singapore:removed"],
  });
  const prior = corroboratedPrevious(merged),
    runDir = runDirectory(t, []),
    state = stateFor([]);
  state.sources.SISTIC = { status: "retained" };
  state.sources["Time Out Singapore"] = { status: "success" };
  await prepareFrontendSnapshot({
    runDir,
    run,
    state,
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const catalogue = read(runDir, "approved-events.json");
  const result = [...catalogue.mapped, ...catalogue.offMap].find(
    (item) => item.id === merged.id,
  );
  assert.equal(result.freshness, "current");
  assert.equal(result.staleReason, undefined);
  assert.deepEqual(
    result.sourceContributions.map(({ sourceRecordId, freshness }) => [
      sourceRecordId,
      freshness,
    ]),
    [["SISTIC:retained", "current"]],
  );
  const urls = catalogue.activities.records.flatMap((activity) =>
    activity.sourceOffers.map((offer) => offer.url),
  );
  assert.ok(urls.includes(a.sourceUrl));
  assert.ok(!urls.includes(b.sourceUrl));
});

test("excluding one merged contribution preserves the other projected offer", async (t) => {
  const a = {
    source: "SISTIC",
    sourceId: "safe",
    sourceUrl: "https://example.com/safe",
  };
  const b = {
    source: "Time Out Singapore",
    sourceId: "excluded",
    sourceUrl: "https://example.com/excluded",
  };
  const contribution = (source) => ({
    sourceRecordId: `${source.source}:${source.sourceId}`,
    freshness: "current",
    fields: ["title", "schedule", "location"],
    fieldValues: { title: "Performance merged-exclusion" },
  });
  const merged = event("merged-exclusion", {
    sources: [a, b],
    sourceContributions: [contribution(a), contribution(b)],
    sourceOccurrenceIds: ["safe-occ", "excluded-occ"],
  });
  const excluded = {
    ...merged,
    id: "excluded-occ",
    occurrenceId: "excluded-occ",
    identityAnchor: "excluded-occ",
    sources: [b],
    sourceContributions: [contribution(b)],
    sourceOccurrenceIds: ["excluded-occ"],
  };
  const prior = corroboratedPrevious(merged),
    runDir = runDirectory(t, []),
    state = stateFor([]);
  state.sources.SISTIC = { status: "retained" };
  state.sources["Time Out Singapore"] = { status: "failed" };
  fs.writeFileSync(
    path.join(runDir, "normalized/excluded.json"),
    JSON.stringify({
      records: [{ reasonCode: "mobile_route", event: excluded }],
    }),
  );
  await prepareFrontendSnapshot({
    runDir,
    run,
    state,
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  const catalogue = read(runDir, "approved-events.json");
  const result = [...catalogue.mapped, ...catalogue.offMap].find(
    (item) => item.id === merged.id,
  );
  assert.deepEqual(
    result.sources.map((item) => item.sourceId),
    ["safe"],
  );
  const urls = catalogue.activities.records.flatMap((activity) =>
    activity.sourceOffers.map((offer) => offer.url),
  );
  assert.ok(urls.includes(a.sourceUrl));
  assert.ok(!urls.includes(b.sourceUrl));
});

test("moved merged occurrence keeps private source evidence through two outages and resolves only an unambiguous located return", async (t) => {
  const a = {
    source: "SISTIC",
    sourceId: "move",
    sourceUrl: "https://example.com/move",
  };
  const b = {
    source: "Time Out Singapore",
    sourceId: "old",
    sourceUrl: "https://example.com/old",
  };
  const contribution = (source) => ({
    sourceRecordId: `${source.source}:${source.sourceId}`,
    freshness: "current",
    fields: ["location", "schedule"],
  });
  const merged = event("merged-move", {
    sources: [a, b],
    sourceContributions: [contribution(a), contribution(b)],
    stableSourceOccurrenceIds: ["SISTIC:move", "Time Out Singapore:old"],
    sourceOccurrenceIds: ["SISTIC:move", "Time Out Singapore:old"],
  });
  let prior = previous(merged);
  const moved = event("SISTIC:move", {
    venue: "New Hall",
    venueName: "New Hall",
    sources: [a],
    sourceContributions: [contribution(a)],
    stableSourceOccurrenceIds: ["SISTIC:move"],
    sourceOccurrenceIds: ["SISTIC:move"],
  });
  for (let i = 0; i < 2; i++) {
    const dir = runDirectory(t, [moved]);
    const state = stateFor([moved]);
    state.sources["Time Out Singapore"] = { status: "failed" };
    await prepareFrontendSnapshot({
      runDir: dir,
      run,
      state,
      currentPois: [],
      currentLandmarks: prior.landmarks,
      currentEventsCatalogue: prior.catalogue,
    });
    const catalogue = read(dir, "approved-events.json");
    assert.equal(catalogue.locationHolds.length, 1);
    assert.equal(
      catalogue.locationHolds[0].event.sources[0].sourceUrl,
      b.sourceUrl,
    );
    assert.equal(
      catalogue.locationHolds[0].event.approvedLocationId,
      "katong-square",
    );
    assert.ok(
      !JSON.stringify(read(dir, "approved-activities.json")).includes(
        b.sourceUrl,
      ),
    );
    prior = {
      catalogue,
      landmarks: read(dir, "approved-landmarks.json").records,
    };
  }
  const returned = event("Time Out Singapore:old", {
    sources: [b],
    sourceContributions: [contribution(b)],
    stableSourceOccurrenceIds: ["Time Out Singapore:old"],
  });
  const dir = runDirectory(t, [moved, returned]);
  const state = stateFor([moved, returned]);
  state.sources["Time Out Singapore"] = { status: "success" };
  await prepareFrontendSnapshot({
    runDir: dir,
    run,
    state,
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: prior.catalogue,
  });
  assert.equal(
    read(dir, "approved-events.json").locationHolds.length,
    1,
    "unresolved location retains private evidence",
  );
  const approvedReturn = {
    ...returned,
    sources: [{ ...b, sourceUrl: "https://example.com/new-offer" }],
  };
  const finalDir = runDirectory(t, [moved, approvedReturn]);
  const finalState = stateFor([moved, approvedReturn]);
  finalState.sources["Time Out Singapore"] = { status: "success" };
  fs.mkdirSync(path.join(finalDir, "stages"), { recursive: true });
  fs.writeFileSync(
    path.join(finalDir, "stages/return.json"),
    JSON.stringify({
      result: {
        approvedLocationId: "katong-square",
        locationKind: "fixed_point",
        coordinates: pin,
        canonicalVenue: "Katong Square",
      },
    }),
  );
  finalState.venues[approvedReturn.id].stages.resolve = {
    status: "success",
    outputRef: "stages/return.json",
  };
  await prepareFrontendSnapshot({
    runDir: finalDir,
    run,
    state: finalState,
    currentPois: [],
    currentLandmarks: prior.landmarks,
    currentEventsCatalogue: read(dir, "approved-events.json"),
  });
  const finalCatalogue = read(finalDir, "approved-events.json");
  assert.equal(finalCatalogue.locationHolds.length, 0);
  const finalPublic = JSON.stringify(
    read(finalDir, "approved-activities.json"),
  );
  assert.ok(finalPublic.includes("https://example.com/new-offer"));
  assert.ok(!finalPublic.includes(b.sourceUrl));
});

test("normalized merged evidence withholds removed-only text through snapshot projection", async (t) => {
  const runDir = runDirectory(t, []);
  fs.mkdirSync(path.join(runDir, "raw"));
  const records = [
    {
      source: "SISTIC",
      id: "a",
      title: "A-only title",
      description: "A-only description",
    },
    {
      source: "Time Out Singapore",
      id: "b",
      title: "B title",
      description: "B description",
    },
    {
      source: "Time Out Singapore",
      id: "sibling",
      title: "Sibling",
      description: "Sibling description",
    },
  ];
  const state = { sources: {}, venues: {} };
  for (const source of ["SISTIC", "Time Out Singapore"]) {
    const entries = records.filter((item) => item.source === source);
    const ref = `raw/${source === "SISTIC" ? "a" : "b"}.json`;
    fs.writeFileSync(
      path.join(runDir, ref),
      JSON.stringify({
        schemaVersion: "1.0",
        records: entries.map((item) => ({
          adapterVersion: "1.0",
          sourceId: item.id,
          title: item.title,
          description: item.description,
          detailUrl: `https://example.com/${item.id}`,
          mode: "physical",
          venue: "Hall",
          performances: [
            {
              sourceSessionId: item.id,
              dateText: "16 Nov 2026",
              timeText: "10:00",
            },
          ],
        })),
      }),
    );
    state.sources[source] = {
      status: "success",
      invalidSourceRecordRefs: [],
      processedSourceRecordRefs: entries.map((_, i) => `${ref}#/records/${i}`),
    };
  }
  normalizeRun({ runDir, state, run });
  const normalized = JSON.parse(
    fs.readFileSync(path.join(runDir, "normalized/events.json")),
  ).records;
  const a = normalized.find((item) => item.sourceName === "SISTIC");
  const b = normalized.find((item) => item.title === "B title");
  const sibling = normalized.find((item) => item.title === "Sibling");
  assert.ok(a && b && sibling);
  const merged = {
    ...a,
    sources: [...a.sources, ...b.sources],
    sourceContributions: [...a.sourceContributions, ...b.sourceContributions],
    sourceOccurrenceIds: [...a.sourceOccurrenceIds, ...b.sourceOccurrenceIds],
  };
  const priorMerged = previous(merged);
  const priorSibling = previous(sibling);
  fs.writeFileSync(
    path.join(runDir, "normalized/events.json"),
    JSON.stringify({ records: [] }),
  );
  state.sources.SISTIC.status = "success";
  state.sources["Time Out Singapore"].status = "failed";
  await prepareFrontendSnapshot({
    runDir,
    run,
    state,
    currentPois: [],
    currentLandmarks: [...priorMerged.landmarks, ...priorSibling.landmarks],
    currentEventsCatalogue: {
      mapped: [
        ...priorMerged.catalogue.mapped,
        ...priorSibling.catalogue.mapped,
      ],
      offMap: [],
    },
  });
  const catalogue = read(runDir, "approved-events.json");
  const projected = JSON.stringify([
    catalogue,
    read(runDir, "approved-activities.json"),
  ]);
  assert.doesNotMatch(projected, /A-only title|A-only description/);
  assert.match(projected, /Sibling/);
});
