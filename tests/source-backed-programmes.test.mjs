import test from "node:test";
import assert from "node:assert/strict";
import { reconcileSourceAvailability } from "../scripts/reconcile-event-content.mjs";
import {
  sso,
  wbas,
  mozart,
  festival,
  normalize,
  publicActivity,
} from "./helpers/source-backed-programmes.mjs";

test("SSO paired performances survive changed membership and public projection", () => {
  const capture = (sessions) =>
    normalize(
      "Mozart, Prokofiev and Brahms with François Leleux",
      sessions,
      "2027-02-01T00:00:00+08:00",
      "2027-03-01T23:59:59+08:00",
      sso,
    );
  const previous = capture([mozart[0]]);
  const current = capture([...mozart].reverse());
  assert.equal(current.length, 2);
  const reconciled = reconcileSourceAvailability({
    previousEvents: previous,
    currentEvents: current,
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2027-02-01T00:00:00+08:00",
  }).events;
  assert.equal(reconciled.length, 2);
  assert.equal(
    reconciled.find((e) => e.venue === mozart[0].venue).id,
    previous[0].id,
  );
  assert.equal(new Set(reconciled.map((e) => e.occurrenceId)).size, 2);
  const activity = publicActivity(reconciled);
  assert.equal(activity.sessions.length, 2);
  assert.equal(activity.venueGroups.length, 2);
  for (const group of activity.venueGroups) {
    assert.equal(group.sessionIds.length, 1);
    const session = activity.sessions.find(
      (s) => s.sessionId === group.sessionIds[0],
    );
    const expected = mozart.find((p) => p.venue === group.label);
    assert.ok(expected, group.label);
    assert.equal(session.schedule.start, expected.startDateTime);
    assert.ok(
      activity.sourceOffers.some(
        (o) =>
          o.url === sso &&
          (o.scope !== "sessions" || o.sessionIds.includes(session.sessionId)),
      ),
    );
  }
});
test("WBAS workshop range and public concert remain distinct venue sessions", () => {
  const events = normalize(
    "WBAS International Youth Band Festival 2026",
    festival,
    "2026-12-01T00:00:00+08:00",
    "2026-12-31T23:59:59+08:00",
    wbas,
  );
  assert.equal(events.length, 2);
  const activity = publicActivity(events);
  assert.equal(activity.sessions.length, 2);
  assert.equal(activity.venueGroups.length, 2);
  for (const group of activity.venueGroups) {
    assert.equal(group.sessionIds.length, 1);
    const session = activity.sessions.find(
      (s) => s.sessionId === group.sessionIds[0],
    );
    assert.match(
      session.schedule.start,
      group.label.startsWith("UTown") ? /^2026-12-15/ : /^2026-12-21/,
    );
  }
});
test("WBAS umbrella refresh reconciles a previously published concert without losing either activation", () => {
  const capture = (sessions) =>
    normalize(
      "WBAS International Youth Band Festival 2026",
      sessions,
      "2026-12-01T00:00:00+08:00",
      "2026-12-31T23:59:59+08:00",
      wbas,
    );
  const previous = capture([festival[1]]);
  const incoming = capture(festival);
  const result = reconcileSourceAvailability({
    previousEvents: previous,
    currentEvents: incoming,
    sourceStatuses: { "Time Out Singapore": "success" },
    asOf: "2026-12-01T00:00:00+08:00",
  });
  assert.equal(result.events.length, 2);
  assert.equal(
    result.events.find((e) => e.venue === festival[1].venue).id,
    previous[0].id,
  );
  const activity = publicActivity(result.events);
  assert.equal(activity.sessions.length, 2);
  assert.equal(activity.venueGroups.length, 2);
  const concert = activity.venueGroups.find(
    (group) => group.label === festival[1].venue,
  );
  const workshop = activity.venueGroups.find(
    (group) => group.label === festival[0].venue,
  );
  const ticket = activity.sourceOffers.find(
    (offer) => offer.url === festival[1].detailUrl,
  );
  assert.ok(ticket);
  assert.equal(ticket.scope, "sessions");
  assert.deepEqual(ticket.sessionIds, concert.sessionIds);
  assert.ok(!ticket.sessionIds.includes(workshop.sessionIds[0]));
});
