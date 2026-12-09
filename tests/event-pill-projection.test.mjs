import test from "node:test";
import assert from "node:assert/strict";
import { projectPillEvent } from "../activity-scenes/events/event-pill-projection.js";

const now = Date.parse("2026-11-14T04:00:00Z");
const session = (sessionId, start, end) => ({
  sessionId,
  schedule: { kind: "exact", start, end },
});

test("initial canonical pill projects current venue sessions and does not mutate raw identity", () => {
  const activity = {
    id: "activity:show",
    activityId: "activity:show",
    projectedSessionIds: ["expired", "next"],
    sessions: [
      session("expired", "2026-07-01T01:00:00Z", "2026-07-01T02:00:00Z"),
      session("next", "2026-11-15T01:00:00Z", "2026-11-15T02:00:00Z"),
      session("other-venue", "2026-11-16T01:00:00Z", "2026-11-16T02:00:00Z"),
    ],
    dateText: "3 sessions from July",
  };
  const before = structuredClone(activity);
  const projected = projectPillEvent(activity, now);
  assert.equal(projected.current, true);
  assert.equal(projected.date, "15 Nov 2026");
  assert.deepEqual(activity, before);
  assert.equal(
    projectPillEvent({ ...activity, projectedSessionIds: ["expired"] }, now)
      .current,
    false,
  );
});

test("initial past legacy pills expire, ongoing ranges and unknown schedules remain", () => {
  assert.equal(
    projectPillEvent({ startsAt: "2026-07-01T01:00:00Z" }, now).current,
    false,
  );
  assert.equal(
    projectPillEvent(
      {
        schedule: {
          kind: "range",
          start: "2026-11-01T00:00:00Z",
          end: "2026-11-30T00:00:00Z",
        },
      },
      now,
    ).current,
    true,
  );
  assert.equal(
    projectPillEvent({ dateText: "Selected weekends" }, now).current,
    true,
  );
  assert.equal(
    projectPillEvent({ schedule: { kind: "anytime" } }, now).current,
    true,
  );
  assert.equal(
    projectPillEvent(
      { lifecycleState: "expired", schedule: { kind: "anytime" } },
      now,
    ).current,
    false,
  );
});

test("visibility projection preserves original event indexes", () => {
  const events = [
    { id: "past", startsAt: "2026-07-01T01:00:00Z" },
    { id: "future", startsAt: "2026-11-15T01:00:00Z" },
  ];
  const visible = events.flatMap((event, index) =>
    projectPillEvent(event, now).current ? [index] : [],
  );
  assert.deepEqual(visible, [1]);
  assert.equal(events[visible[0]].id, "future");
});
