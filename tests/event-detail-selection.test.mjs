import assert from "node:assert/strict";
import test from "node:test";
import { resolveEventDetailSelection } from "../activity-scenes/events/event-detail-selection.js";

test("legacy search activity IDs resolve through their stable occurrence rather than a canonical parent", () => {
  const selected = resolveEventDetailSelection({
    landmarkId: "hall",
    selectedSource: { id: "show" },
    activity: { activityId: "activity:hall::show" },
    events: [
      {
        activityId: "activity:hall:show",
        occurrences: [{ occurrenceId: "show" }],
      },
    ],
  });
  assert.deepEqual(selected, { index: 0, occurrenceId: "show" });
});

const events = [
  {
    activityId: "activity:first",
    occurrences: [{ occurrenceId: "session:first", landmarkId: "hall" }],
  },
  {
    activityId: "activity:selected",
    occurrences: [
      { occurrenceId: "session:other", landmarkId: "other" },
      { occurrenceId: "session:selected", landmarkId: "hall" },
    ],
  },
];

test("a rotating canonical pill selects its activity after parent IDs expand into session IDs", () => {
  assert.deepEqual(
    resolveEventDetailSelection({
      events,
      selectedSource: {
        id: "activity:selected",
        activityId: "activity:selected",
        projectedSessionIds: ["session:selected"],
      },
      landmarkId: "hall",
      selectedEventIndex: 1,
    }),
    { index: 1, occurrenceId: "session:selected" },
  );
});

test("filtered matching sessions win over a parent source or another venue", () => {
  assert.deepEqual(
    resolveEventDetailSelection({
      events,
      selectedSource: {
        id: "activity:selected",
        activityId: "activity:selected",
      },
      activity: {
        activityId: "activity:selected",
        matchingSessions: [{ sessionId: "session:selected" }],
      },
      landmarkId: "hall",
    }),
    { index: 1, occurrenceId: "session:selected" },
  );
});

test("missing or expired selected activities fail instead of opening the first event", () => {
  assert.equal(
    resolveEventDetailSelection({
      events,
      selectedSource: {
        id: "activity:removed",
        activityId: "activity:removed",
      },
      landmarkId: "hall",
    }),
    null,
  );
  assert.equal(
    resolveEventDetailSelection({ events, landmarkId: "hall" }),
    null,
  );
});

test("legacy occurrence identities and missing source IDs retain exact selection", () => {
  assert.deepEqual(
    resolveEventDetailSelection({
      events,
      selectedSource: { id: "session:first" },
      landmarkId: "hall",
    }),
    { index: 0, occurrenceId: "session:first" },
  );
  assert.deepEqual(
    resolveEventDetailSelection({
      events: [
        {
          activityId: "legacy",
          occurrences: [{ occurrenceId: "hall-event-2" }],
        },
      ],
      selectedSource: { title: "Legacy" },
      landmarkId: "hall",
      selectedEventIndex: 1,
    }),
    { index: 0, occurrenceId: "hall-event-2" },
  );
});
