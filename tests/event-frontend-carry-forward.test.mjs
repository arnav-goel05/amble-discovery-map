import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  prepareFrontendSnapshot,
  projectEventCatalogue,
  hydrateInternalLandmarks,
} from "../scripts/event-frontend-snapshot.mjs";
const pin = { lng: 103.9046, lat: 1.3048 };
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
