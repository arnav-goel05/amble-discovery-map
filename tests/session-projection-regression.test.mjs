import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createSessionProjector,
  effectiveSchedule,
  isCurrentSession,
  sessionDateLabel,
  sessionTimeLabel,
  summarizeSessions,
} from "../activity-scenes/events/event-session-projection.js";

test("cross-day summaries retain confirmed dates while detail pairs the end date and time", () => {
  const session = {
    schedule: {
      kind: "range",
      start: "2027-08-09T14:00:00+08:00",
      end: "2027-08-10T16:00:00+08:00",
      startPrecision: "time",
      endPrecision: "time",
    },
  };
  assert.equal(summarizeSessions([session]), "9 Aug 2027 – 10 Aug 2027");
  assert.equal(sessionDateLabel(session), "9 Aug 2027");
  assert.match(sessionTimeLabel(session), /2:00 PM – 10 Aug 2027, 4:00 PM/);
  const inferred = { schedule: { ...session.schedule, endInferred: true } };
  assert.equal(summarizeSessions([inferred]), "9 Aug 2027");
  assert.match(summarizeSessions([session, inferred]), /2 upcoming sessions/);
});

test("an exact end time controls expiry even with a date-only start", () => {
  const session = {
    schedule: {
      kind: "exact",
      start: "2027-08-09T00:00:00+08:00",
      end: "2027-08-09T18:00:00+08:00",
      startPrecision: "date",
      endPrecision: "time",
    },
  };
  assert.equal(
    isCurrentSession(session, Date.parse("2027-08-09T17:59:00+08:00")),
    true,
  );
  assert.equal(
    isCurrentSession(session, Date.parse("2027-08-09T18:01:00+08:00")),
    false,
  );
});

test("each venue membership receives its own location and freshness", () => {
  const activity = {
    activityId: "a",
    title: "Event",
    freshness: "stale",
    fieldFreshness: { location: "stale", title: "current" },
    sessions: [
      {
        sessionId: "s",
        freshness: "current",
        venueGroupIds: ["one", "two"],
        schedule: { kind: "exact", start: "2027-08-09T10:00:00+08:00" },
      },
    ],
    venueGroups: [
      {
        venueGroupId: "one",
        label: "First",
        sessionIds: ["s"],
        freshness: "current",
      },
      {
        venueGroupId: "two",
        label: "Second",
        sessionIds: ["s"],
        freshness: "stale",
        approvedLocationId: "second",
        coordinates: { lng: 1, lat: 2 },
      },
    ],
  };
  const { groups } = createSessionProjector()(activity);
  assert.equal(groups[0].occurrences[0].venue, "First");
  assert.equal(groups[0].occurrences[0].freshness, "current");
  assert.equal(groups[1].occurrences[0].venue, "Second");
  assert.equal(groups[1].occurrences[0].landmarkId, "second");
  assert.equal(groups[1].occurrences[0].freshness, "stale");
  assert.equal(
    groups[1].occurrences[0].sourceEvent.projectedVenueGroupId,
    "two",
  );
  activity.venueGroups[0].freshness = "stale";
  activity.venueGroups[1].freshness = "current";
  const reversed = createSessionProjector()(activity);
  assert.deepEqual(
    reversed.groups.map((group) => group.occurrences[0].freshness),
    ["stale", "current"],
  );
  activity.fieldFreshness.title = "stale";
  assert.deepEqual(
    createSessionProjector()(activity).groups.map(
      (group) => group.occurrences[0].freshness,
    ),
    ["stale", "stale"],
  );
});

test("active December snapshot date-only source label does not create midnight", () => {
  const pointer = JSON.parse(
    readFileSync(new URL("../data/approved-snapshot.json", import.meta.url)),
  );
  const catalogue = JSON.parse(
    readFileSync(
      new URL(
        `../data/snapshots/${pointer.snapshotId}/activities.json`,
        import.meta.url,
      ),
    ),
  );
  const activity = catalogue.records.find(
    (record) => record.title === "Singapore National Day 2027",
  );
  assert.ok(activity, "expected the actual active snapshot example");
  const session = activity.sessions[0];
  assert.equal(effectiveSchedule(session.schedule).startPrecision, "date");
  assert.equal(
    isCurrentSession(session, Date.parse("2027-08-09T20:00:00+08:00")),
    true,
  );
  assert.equal(
    isCurrentSession(session, Date.parse("2027-08-10T00:00:00+08:00")),
    false,
  );
  assert.equal(createSessionProjector()(activity).sessions[0].time, null);
  assert.equal(
    effectiveSchedule({ ...session.schedule, displayText: "09 AUG ’27, 12am" })
      .startPrecision,
    undefined,
  );
  assert.equal(
    effectiveSchedule({ ...session.schedule, startPrecision: "time" })
      .startPrecision,
    "time",
  );
});

test("active snapshot ISO date-only sessions remain current through their Singapore date", () => {
  const pointer = JSON.parse(
    readFileSync(new URL("../data/approved-snapshot.json", import.meta.url)),
  );
  const catalogue = JSON.parse(
    readFileSync(
      new URL(
        `../data/snapshots/${pointer.snapshotId}/activities.json`,
        import.meta.url,
      ),
    ),
  );
  const activity = catalogue.records.find(
    (record) =>
      record.title === "Beauty and the Beast" &&
      record.sessions.some(
        (session) => session.schedule?.displayText === "2027-08-28",
      ),
  );
  assert.ok(activity, "expected actual ISO date-only snapshot fixture");
  const session = activity.sessions.find(
    (item) => item.schedule.displayText === "2027-08-28",
  );
  assert.equal(effectiveSchedule(session.schedule).startPrecision, "date");
  assert.equal(
    isCurrentSession(session, Date.parse("2027-08-28T23:59:59+08:00")),
    true,
  );
  assert.equal(
    isCurrentSession(session, Date.parse("2027-08-29T00:00:00+08:00")),
    false,
  );
  assert.equal(
    createSessionProjector()(activity).sessions.find(
      (item) => item.sessionId === session.sessionId,
    ).time,
    null,
  );
});

test("ISO date inference requires matching valid midnight and respects time evidence", () => {
  for (const date of ["2024-02-29", "2027-01-01", "2027-12-31"]) {
    const schedule = {
      start: `${date}T00:00:00+08:00`,
      end: `${date}T00:00:00+08:00`,
      displayText: date,
    };
    assert.equal(effectiveSchedule(schedule).startPrecision, "date");
    for (const change of [
      { displayText: `${date} 12am` },
      { displayText: "2027-02-30" },
      { displayText: "2027-08-28" },
      { startPrecision: "time" },
      { endPrecision: "time" },
      { end: `${date}T01:00:00+08:00` },
    ]) {
      const input = { ...schedule, ...change };
      assert.strictEqual(effectiveSchedule(input), input);
    }
  }
});

test("session labels retain confirmed end times but omit inferred ends", () => {
  const activity = {
    activityId: "time-range",
    title: "Event",
    venueGroups: [],
    sessions: [
      {
        sessionId: "confirmed",
        schedule: {
          kind: "exact",
          start: "2027-08-09T14:00:00+08:00",
          end: "2027-08-09T16:00:00+08:00",
          startPrecision: "time",
          endPrecision: "time",
        },
      },
      {
        sessionId: "inferred",
        schedule: {
          kind: "exact",
          start: "2027-08-09T14:00:00+08:00",
          end: "2027-08-09T23:59:00+08:00",
          endInferred: true,
        },
      },
    ],
  };
  const sessions = createSessionProjector()(activity).sessions;
  assert.match(sessions[0].time, /2:00.*4:00/);
  assert.doesNotMatch(sessions[1].time, /11:59/);
});
