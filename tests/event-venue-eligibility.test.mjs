import assert from "node:assert/strict";
import test from "node:test";
import { assessActivityInclusion } from "../scripts/lib/event-sources/activity-policy.mjs";
import { reconcileSourceAvailability } from "../scripts/reconcile-event-content.mjs";
import { discoveryRows } from "../activity-scenes/events/event-discovery-rows.js";
import { assessDirectSourceRecord } from "../scripts/event-normalizer.mjs";

const base = { title: "Programme", schedule: { kind: "anytime" } };
test("only affirmative evidence excludes mobile and undisclosed locations", () => {
  assert.equal(
    assessActivityInclusion({
      ...base,
      address: "1 Road",
      mobileRouteConfirmed: true,
    }).reasonCode,
    "mobile_route",
  );
  assert.equal(
    assessActivityInclusion({
      ...base,
      description: "The venue will be revealed only after booking.",
    }).reasonCode,
    "undisclosed_venue",
  );
  assert.equal(
    assessDirectSourceRecord("Fixture", {
      ...base,
      sourceId: "route",
      venue: "Pickup point",
      address: "1 Road",
      mobileRouteConfirmed: true,
    }).reason,
    "mobile_route",
  );
  for (const value of [
    { venue: "" },
    { title: "Walking tour", address: "1 Road" },
    { venue: "TBA" },
  ])
    assert.equal(assessActivityInclusion({ ...base, ...value }).eligible, true);
});
test("excluded occurrence is not restored by a partial source outage and siblings remain", () => {
  const event = (id) => ({
    id,
    occurrenceId: id,
    parentListingId: "parent",
    sources: [{ source: "A", sourceId: "parent" }],
    sourceContributions: [{ sourceName: "A", sourceRecordId: id }],
  });
  const excluded = event("one"),
    sibling = event("two"),
    other = event("three");
  const result = reconcileSourceAvailability({
    previousEvents: [excluded, sibling, other],
    currentEvents: [excluded],
    excludedOccurrences: [{ event: excluded }],
    sourceStatuses: { A: "failed" },
  });
  assert.deepEqual(
    result.events.map(({ id }) => id),
    ["two", "three"],
  );
  assert.ok(result.traces.some((trace) => trace.outcome === "excluded"));
});
test("phone discovery does not admit unresolved off-map rows", () => {
  const unresolved = {
    publicPlacement: "off_map",
    matchingSessionIds: [],
    sessions: [],
  };
  assert.deepEqual(discoveryRows([unresolved], { includeOffMap: true }), []);
});
test("discovery distinguishes a date-only value from an exact midnight", () => {
  const event = {
    identity: "activity",
    landmarkId: "venue",
    publicPlacement: "mapped",
    mappingStatus: "approved",
    anchor: { lng: 103.8, lat: 1.3 },
    matchingSessionIds: ["session"],
    sessions: [
      {
        sessionId: "session",
        schedule: {
          kind: "exact",
          start: "2026-12-10T00:00:00+08:00",
          startPrecision: "date",
        },
      },
    ],
  };
  assert.doesNotMatch(discoveryRows([event])[0].schedule, /12:00/);
  const timed = {
    ...event,
    sessions: [
      {
        ...event.sessions[0],
        schedule: { ...event.sessions[0].schedule, startPrecision: "time" },
      },
    ],
  };
  assert.match(discoveryRows([timed])[0].schedule, /12:00\s*am/i);
});
