import assert from "node:assert/strict";
import test from "node:test";

import { projectEventDetails as projectDetails } from "../activity-scenes/event-detail-projection.js";

const projectEventDetails = (options) =>
  projectDetails({
    now: () => new Date("2026-07-25T00:00:00+08:00"),
    ...options,
  });

const landmark = {
  id: "marina-square",
  label: "MARINA SQUARE",
  anchor: { lng: 103.8577, lat: 1.2915 },
};

test("expired predecessors do not renumber implicit legacy occurrence identity", () => {
  const result = projectEventDetails({
    landmark,
    sourceEvents: [
      { title: "Past", startsAt: "2026-07-01T00:00:00Z", dateText: "1 Jul" },
      { title: "Next", startsAt: "2026-07-26T00:00:00Z", dateText: "26 Jul" },
    ],
  });
  assert.equal(result[0].occurrences[0].occurrenceId, "marina-square-event-2");
});

test("legacy search projection retains the model occurrence ID when source has no explicit ID", () => {
  const sourceEvent = { title: "Next", dateText: "Selected weekends" };
  const result = projectEventDetails({
    landmark,
    sourceEvents: [sourceEvent],
    activity: {
      occurrences: [{ eventId: "marina-square-event-2", sourceEvent }],
    },
  });
  assert.equal(result[0].occurrences[0].occurrenceId, "marina-square-event-2");
});

const canonicalActivity = {
  schemaVersion: "1.0",
  activityId: "activity:funvee",
  title: "FunVee Singapore: Day Tour by Open-Top Bus",
  description: "See Singapore from an open-top bus.",
  category: "Tours & Experiences",
  organizer: "City Tours",
  price: "SGD 22",
  lifecycleState: "active",
  freshness: "current",
  sources: ["Fever Singapore"],
  sessions: [
    {
      sessionId: "session:morning",
      schedule: {
        kind: "exact",
        start: "2026-07-26T00:00:00+08:00",
        end: "2026-07-26T02:00:00+08:00",
        displayText: "2026-07-26",
      },
      availability: "available",
      venueGroupIds: ["venue-group:marina"],
    },
    {
      sessionId: "session:evening",
      schedule: {
        kind: "exact",
        start: "2026-07-27T18:30:00+08:00",
        end: "2026-07-27T20:30:00+08:00",
        displayText: "2026-07-27",
      },
      availability: "available",
      venueGroupIds: ["venue-group:promenade"],
    },
  ],
  venueGroups: [
    {
      venueGroupId: "venue-group:marina",
      activityId: "activity:funvee",
      label: "MARINA SQUARE",
      address: "6 Raffles Boulevard",
      publicPlacement: "mapped",
      mappingStatus: "approved",
      approvedLocationId: "marina-square",
      coordinates: { lng: 103.8577, lat: 1.2915 },
      sessionIds: ["session:morning"],
    },
    {
      venueGroupId: "venue-group:promenade",
      activityId: "activity:funvee",
      label: "PROMENADE",
      address: "Temasek Avenue",
      publicPlacement: "mapped",
      mappingStatus: "approved",
      approvedLocationId: "promenade",
      coordinates: { lng: 103.861, lat: 1.293 },
      sessionIds: ["session:evening"],
    },
  ],
  sourceOffers: [
    {
      offerId: "offer:fever",
      source: "Fever Singapore",
      url: "https://feverup.com/m/137694",
      scope: "activity",
      sessionIds: [],
    },
    {
      offerId: "offer:fever",
      source: "Fever Singapore",
      url: "https://feverup.com/m/137694",
      scope: "activity",
      sessionIds: [],
    },
    {
      offerId: "offer:evening",
      source: "Evening tickets",
      url: "https://tickets.example/evening",
      scope: "sessions",
      sessionIds: ["session:evening"],
    },
    {
      offerId: "offer:unsafe",
      source: "Unsafe",
      url: "javascript:alert(1)",
      scope: "activity",
      sessionIds: [],
    },
  ],
  scheduleSummary: {
    kind: "multiple",
    label: "2 sessions",
    sessionCount: 2,
  },
};

test("canonical detail displays only verified time ranges in Singapore time", () => {
  const cases = [
    [
      {
        start: "2026-07-26T06:00:00Z",
        end: "2026-07-26T08:00:00Z",
        startPrecision: "time",
        endPrecision: "time",
      },
      "2:00 PM – 4:00 PM",
    ],
    [
      {
        start: "2026-07-26T06:00:00Z",
        end: "2026-07-26T15:59:59Z",
        startPrecision: "time",
        endInferred: true,
      },
      "2:00 PM",
    ],
    [
      {
        start: "2026-07-26T06:00:00Z",
        end: "2026-07-27T00:00:00+08:00",
        startPrecision: "time",
        endPrecision: "date",
      },
      "2:00 PM",
    ],
    [
      {
        start: "2026-07-26T00:00:00+08:00",
        end: "2026-07-26T23:59:59+08:00",
        startPrecision: "date",
        endPrecision: "date",
      },
      null,
    ],
    [
      {
        start: "2026-07-26T00:00:00+08:00",
        end: "2026-07-26T02:00:00+08:00",
        startPrecision: "time",
        endPrecision: "time",
      },
      "12:00 AM – 2:00 AM",
    ],
  ];
  for (const [schedule, expected] of cases) {
    const activity = structuredClone(canonicalActivity);
    activity.sessions = [
      { ...activity.sessions[0], schedule: { kind: "exact", ...schedule } },
    ];
    const [detail] = projectEventDetails({
      landmark,
      sourceEvents: [activity],
      activity,
    });
    assert.equal(detail.occurrences[0].time, expected);
  }
});

test("projects canonical sessions, venues, approved fields, and safe offer coverage", () => {
  const [activity] = projectEventDetails({
    landmark,
    sourceEvents: [canonicalActivity],
  });

  assert.equal(activity.activityId, "activity:funvee");
  assert.equal(activity.sessionCount, 2);
  assert.equal(activity.occurrences.length, 2);
  assert.deepEqual(
    activity.occurrences.map(({ occurrenceId }) => occurrenceId),
    ["session:morning", "session:evening"],
  );
  assert.deepEqual(
    activity.venueGroups.map(({ label }) => label),
    ["MARINA SQUARE", "PROMENADE"],
  );
  assert.equal(activity.description, "See Singapore from an open-top bus.");
  assert.equal(activity.category, "Tours & Experiences");
  assert.equal(activity.organizer, "City Tours");
  assert.equal(activity.price, "SGD 22");

  const [morning, evening] = activity.occurrences;
  assert.equal(morning.date, "26 Jul 2026");
  assert.match(morning.time, /12:00|00:00/);
  assert.equal(morning.venue, "MARINA SQUARE");
  assert.equal(morning.address, "6 Raffles Boulevard");
  assert.equal(evening.date, "27 Jul 2026");
  assert.match(evening.time, /6:30|18:30/);
  assert.equal(evening.venue, "PROMENADE");

  assert.deepEqual(
    morning.references.map(({ referenceId }) => referenceId),
    ["offer:fever"],
  );
  assert.deepEqual(
    evening.references.map(({ referenceId }) => referenceId),
    ["offer:fever", "offer:evening"],
  );
  assert.deepEqual(
    activity.sourceOffers.map(
      ({ referenceId, label, url, scope, occurrenceIds }) => ({
        referenceId,
        label,
        url,
        scope,
        occurrenceIds,
      }),
    ),
    [
      {
        referenceId: "offer:fever",
        label: "Fever Singapore",
        url: "https://feverup.com/m/137694",
        scope: "activity",
        occurrenceIds: ["session:morning", "session:evening"],
      },
      {
        referenceId: "offer:evening",
        label: "Evening tickets",
        url: "https://tickets.example/evening",
        scope: "sessions",
        occurrenceIds: ["session:evening"],
      },
    ],
  );
});

test("uses selected canonical discovery activity without changing its approved identities", () => {
  const [activity] = projectEventDetails({
    landmark,
    sourceEvents: [],
    activity: {
      ...canonicalActivity,
      identity: canonicalActivity.activityId,
      eventId: canonicalActivity.activityId,
      matchingOccurrences: [{ occurrenceId: "session:evening" }],
    },
  });

  assert.equal(activity.activityId, canonicalActivity.activityId);
  assert.equal(activity.occurrences[1].occurrenceId, "session:evening");
  assert.equal(
    activity.sourceOffers[1].referenceId,
    canonicalActivity.sourceOffers[2].offerId,
  );
});

test("keeps absent optional fields unavailable without fabricating values", () => {
  const [activity] = projectEventDetails({
    landmark,
    sourceEvents: [
      {
        ...canonicalActivity,
        activityId: "activity:missing",
        description: null,
        category: null,
        organizer: null,
        price: null,
        sessions: [],
        venueGroups: [],
        sourceOffers: [],
      },
    ],
  });

  assert.equal(activity.description, null);
  assert.equal(activity.category, null);
  assert.equal(activity.organizer, null);
  assert.equal(activity.price, null);
  assert.equal(activity.sessionCount, 1);
  assert.equal(activity.occurrences[0].date, null);
  assert.equal(activity.occurrences[0].time, null);
  assert.deepEqual(activity.sourceOffers, []);
});

test("retains validated legacy event inputs", () => {
  const [activity] = projectEventDetails({
    landmark,
    sourceEvents: [
      {
        id: "legacy",
        title: "Legacy event",
        dateText: "29 Jul 2026",
        timeText: "7pm",
        venue: "Legacy Hall",
        eventUrl: "https://example.com/legacy",
        sources: [
          {
            source: "Official",
            sourceUrl: "https://example.com/legacy",
          },
        ],
      },
    ],
  });

  assert.equal(activity.occurrences[0].date, "29 Jul 2026");
  assert.equal(activity.occurrences[0].time, "7pm");
  assert.equal(activity.occurrences[0].venue, "Legacy Hall");
  assert.deepEqual(
    activity.sourceOffers.map(({ label, url }) => ({ label, url })),
    [{ label: "Official", url: "https://example.com/legacy" }],
  );
});

test("detail projection expires known past sessions without mutating the approved activity", () => {
  const [activity] = projectDetails({
    landmark,
    sourceEvents: [canonicalActivity],
    now: () => new Date("2026-07-26T03:00:00+08:00"),
  });
  assert.deepEqual(
    activity.occurrences.map((row) => row.occurrenceId),
    ["session:evening"],
  );
  assert.equal(activity.sessionCount, 1);
  assert.equal(activity.scheduleSummary, "27 Jul 2026");
  assert.deepEqual(
    activity.venueGroups.map((row) => row.label),
    ["PROMENADE"],
  );
  assert.equal(canonicalActivity.sessions.length, 2);
  assert.deepEqual(
    projectDetails({
      landmark,
      sourceEvents: [canonicalActivity],
      now: () => new Date("2026-08-01T00:00:00+08:00"),
    }),
    [],
  );
});

test("legacy expiry requires known dates while unverified dates stay available for review", () => {
  const result = projectDetails({
    landmark,
    now: () => new Date("2026-11-14T12:00:00+08:00"),
    sourceEvents: [
      {
        id: "past",
        title: "Expired",
        startDateTime: "2026-07-26T10:00:00+08:00",
      },
      {
        id: "unknown",
        title: "Unknown date",
        dateText: "Date to be confirmed",
      },
      {
        id: "range",
        title: "Still ongoing",
        schedule: {
          kind: "range",
          start: "2026-07-26T10:00:00+08:00",
          end: "2027-01-22T18:00:00+08:00",
        },
      },
    ],
  });
  assert.deepEqual(
    result.map((row) => row.title),
    ["Still ongoing", "Unknown date"],
  );
  assert.throws(
    () => projectDetails({ landmark, now: () => NaN }),
    /valid event-detail clock/,
  );
});

test("date precision stays current all day and session-specific offer controls the primary link", () => {
  const activity = structuredClone(canonicalActivity);
  activity.sessions = [
    {
      ...activity.sessions[0],
      schedule: {
        kind: "exact",
        start: "2026-07-25T00:00:00+08:00",
        end: "2026-07-25T00:00:00+08:00",
        startPrecision: "date",
      },
    },
  ];
  activity.sourceOffers = [
    {
      offerId: "catch",
      source: "Catch.sg",
      url: "https://catch.sg/event",
      scope: "sessions",
      sessionIds: ["other"],
    },
    {
      offerId: "fever",
      source: "Fever",
      url: "https://feverup.com/event",
      scope: "sessions",
      sessionIds: ["session:morning"],
    },
  ];
  const [detail] = projectEventDetails({
    landmark,
    sourceEvents: [activity],
    activity,
    now: () => Date.parse("2026-07-25T18:00:00+08:00"),
  });
  assert.equal(detail.time, null);
  assert.equal(detail.eventUrl, "https://feverup.com/event");
  assert.deepEqual(
    detail.references.map(({ label }) => label),
    ["Fever"],
  );
  activity.sessions[0].schedule.startPrecision = "time";
  activity.sessions[0].schedule.end = "2026-07-25T02:00:00+08:00";
  const [midnight] = projectEventDetails({
    landmark,
    sourceEvents: [activity],
    activity,
    now: () => Date.parse("2026-07-25T00:00:00+08:00"),
  });
  assert.match(midnight.time, /12:00/);
});

test("normalization retains date-only precision and explicit midnight", async () => {
  const { normalizeSchedule } =
    await import("../scripts/lib/event-sources/activity-policy.mjs");
  assert.equal(
    normalizeSchedule({ start: "2026-07-25" }).startPrecision,
    "date",
  );
  assert.equal(
    normalizeSchedule({}, { dateText: "25 Jul 2026" }).startPrecision,
    "date",
  );
  assert.notEqual(
    normalizeSchedule({ start: "2026-07-25T00:00:00+08:00" }).startPrecision,
    "date",
  );
});

test("24-hour source clocks survive normalization, projection and expiry", async () => {
  const { normalizeSchedule } =
    await import("../scripts/lib/event-sources/activity-policy.mjs");
  for (const [timeText, expected] of [
    ["10:00 - 12:00", "10:00"],
    ["00:00 - 02:00", "00:00"],
    ["23:30–23:59", "23:30"],
  ]) {
    const schedule = normalizeSchedule(
      {},
      { dateText: "25 Jul 2026", timeText },
    );
    assert.equal(schedule.start, `2026-07-25T${expected}:00+08:00`);
    assert.equal(schedule.startPrecision, "time");
    assert.equal(normalizeSchedule(schedule).startPrecision, "time");
    const activity = structuredClone(canonicalActivity);
    activity.sessions = [{ ...activity.sessions[0], schedule }];
    const details = projectEventDetails({
      landmark,
      sourceEvents: [activity],
      activity,
    });
    assert.equal(details.length, 1);
    assert.ok(details[0].time, `missing clock for ${timeText}`);
    assert.equal(
      projectEventDetails({
        landmark,
        sourceEvents: [activity],
        activity,
        now: () => Date.parse("2026-07-26T00:00:00+08:00"),
      }).length,
      0,
    );
  }
  const dateOnly = normalizeSchedule({}, { dateText: "25 Jul 2026" });
  assert.equal(dateOnly.startPrecision, "date");
  assert.equal(dateOnly.finalKnownOccurrence, "2026-07-25T23:59:59.999+08:00");
  const activity = structuredClone(canonicalActivity);
  activity.sessions = [{ ...activity.sessions[0], schedule: dateOnly }];
  const [detail] = projectEventDetails({
    landmark,
    sourceEvents: [activity],
    activity,
    now: () => Date.parse("2026-07-25T18:00:00+08:00"),
  });
  assert.equal(detail.time, null);
});

test("venue selection scopes current sessions and provider-managed schedule remains source-linked", () => {
  const venueActivity = structuredClone(canonicalActivity);
  const [venue] = projectEventDetails({
    landmark,
    sourceEvents: [venueActivity],
    activity: venueActivity,
    preferredVenueGroupId: "venue-group:promenade",
  });
  assert.deepEqual(
    venue.occurrences.map(({ occurrenceId }) => occurrenceId),
    ["session:evening"],
  );
  const flexible = structuredClone(canonicalActivity);
  flexible.sessions = [
    {
      ...flexible.sessions[0],
      schedule: {
        kind: "selectable",
        start: null,
        end: null,
        displayText: "Choose a date with the provider",
      },
      availability: "unknown",
    },
  ];
  const [detail] = projectEventDetails({
    landmark,
    sourceEvents: [flexible],
    activity: flexible,
  });
  assert.equal(detail.date, "Choose a date with the provider");
  assert.equal(detail.time, null);
  assert.equal(detail.availability, "unknown");
  assert.equal(detail.eventUrl, "https://feverup.com/m/137694");
});

test("a normalized start-only session remains current through its Singapore day", async () => {
  const { normalizeSchedule } =
    await import("../scripts/lib/event-sources/activity-policy.mjs");
  const schedule = normalizeSchedule({
    kind: "exact",
    start: "2026-07-25T10:00:00+08:00",
  });
  assert.equal(schedule.endInferred, true);
  const activity = structuredClone(canonicalActivity);
  activity.sessions = [{ ...activity.sessions[0], schedule }];
  assert.equal(
    projectEventDetails({
      landmark,
      sourceEvents: [activity],
      activity,
      now: () => Date.parse("2026-07-25T18:00:00+08:00"),
    }).length,
    1,
  );
  assert.equal(
    projectEventDetails({
      landmark,
      sourceEvents: [activity],
      activity,
      now: () => Date.parse("2026-07-26T00:00:00+08:00"),
    }).length,
    0,
  );
});

test("approved areas identify approximate location and do not expose a directions anchor", () => {
  const result = projectEventDetails({
    landmark,
    sourceEvents: [
      {
        id: "area-event",
        title: "Park event",
        locationKind: "area",
        publicPlacement: "mapped",
        coordinates: landmark.anchor,
        startsAt: "2026-07-26T00:00:00Z",
      },
    ],
  });
  assert.equal(result[0].occurrences[0].locationType, "Approximate location");
  assert.equal(result[0].occurrences[0].anchor, null);
});

test("source schedules retain date precision, verified range ends and inferred midnight expiry", async () => {
  const { normalizeSchedule } =
    await import("../scripts/lib/event-sources/activity-policy.mjs");
  const { parseEnumeratedSchedule, parseClock } =
    await import("../scripts/lib/event-sources/schedule-semantics.mjs");
  const dates = parseEnumeratedSchedule("27 & 30 Aug 2026").performances;
  assert.deepEqual(
    dates.map((entry) => entry.startDateTime),
    ["2026-08-27", "2026-08-30"],
  );
  for (const entry of dates) {
    const schedule = normalizeSchedule(entry.schedule, entry);
    assert.equal(schedule.startPrecision, "date");
    const activity = structuredClone(canonicalActivity);
    activity.sessions = [{ ...activity.sessions[0], schedule }];
    const [detail] = projectEventDetails({
      landmark,
      sourceEvents: [activity],
      activity,
      now: () => Date.parse(`${entry.dateText}T18:00:00+08:00`),
    });
    assert.equal(detail.time, null);
  }
  assert.equal(parseClock("7:00 - 8:00 pm"), null);
  assert.equal(parseClock("7.30 - 9.30pm"), null);
  for (const clock of ["100pm", "7:999", "7:999pm"]) {
    assert.equal(parseClock(clock), null);
    const text = `10 Dec 2026 ${clock} & 11 Dec 2026 8pm`;
    const parsed = parseEnumeratedSchedule(text);
    assert.equal(parsed.reasonCode, "enumeration_invalid_time");
    assert.deepEqual(parsed.performances, []);
  }
  assert.deepEqual(
    parseEnumeratedSchedule("10 Dec 2026 7pm & 11 Dec 2026").performances.map(
      (entry) => entry.startDateTime,
    ),
    ["2026-12-10T19:00:00+08:00", "2026-12-11"],
  );
  assert.deepEqual(
    parseEnumeratedSchedule("10 Dec 2026 & 11 Dec 2026 7pm").performances.map(
      (entry) => entry.startDateTime,
    ),
    ["2026-12-10", "2026-12-11"],
  );
  for (const [text, expected] of [
    [
      "10 Dec 2026 7pm, 9pm & 11 Dec 2026 8pm",
      [
        ["2026-12-10T19:00:00+08:00", null],
        ["2026-12-10T21:00:00+08:00", null],
        ["2026-12-11T20:00:00+08:00", null],
      ],
    ],
    [
      "10 Dec 2026 7pm - 9pm & 11 Dec 2026 8pm-10pm",
      [
        ["2026-12-10T19:00:00+08:00", "2026-12-10T21:00:00+08:00"],
        ["2026-12-11T20:00:00+08:00", "2026-12-11T22:00:00+08:00"],
      ],
    ],
    [
      "10 Dec 2026 7 - 9pm & 11 Dec 2026 8pm",
      [
        ["2026-12-10", null],
        ["2026-12-11T20:00:00+08:00", null],
      ],
    ],
  ]) {
    const entries = parseEnumeratedSchedule(text).performances;
    assert.deepEqual(
      entries.map(({ startDateTime, endDateTime }) => [
        startDateTime,
        endDateTime,
      ]),
      expected,
    );
    for (const entry of entries) {
      const normalized = normalizeSchedule(entry.schedule, entry);
      assert.equal(normalized.startPrecision, entry.schedule.startPrecision);
      if (entry.endDateTime) assert.equal(normalized.end, entry.endDateTime);
    }
  }
  const overnight = normalizeSchedule(
    {},
    { dateText: "2026-12-10", timeText: "23:00 - 01:00" },
  );
  assert.equal(overnight.end, "2026-12-11T01:00:00+08:00");
  assert.equal(overnight.finalKnownOccurrence, "2026-12-11T01:00:00+08:00");
  assert.equal(overnight.endInferred, undefined);
  for (const [timeText, start, end] of [
    ["19:00 - 21:00", "19:00", "21:00"],
    ["7:00 pm - 8:00 pm", "19:00", "20:00"],
  ]) {
    const schedule = normalizeSchedule(
      {},
      { dateText: "2026-12-10", timeText },
    );
    assert.equal(schedule.start, `2026-12-10T${start}:00+08:00`);
    assert.equal(schedule.end, `2026-12-10T${end}:00+08:00`);
    assert.equal(schedule.endInferred, undefined);
  }
  const midnight = normalizeSchedule(
    {},
    { dateText: "2026-12-10", timeText: "12:00 am" },
  );
  assert.equal(midnight.startPrecision, "time");
  assert.equal(midnight.endInferred, true);
  assert.equal(midnight.finalKnownOccurrence, "2026-12-10T23:59:59.999+08:00");
  const activity = structuredClone(canonicalActivity);
  activity.sessions = [{ ...activity.sessions[0], schedule: midnight }];
  assert.equal(
    projectEventDetails({
      landmark,
      sourceEvents: [activity],
      activity,
      now: () => Date.parse("2026-12-10T18:00:00+08:00"),
    }).length,
    1,
  );
});

test("selected session combines shared and venue freshness without marking fresh siblings", () => {
  const activity = structuredClone(canonicalActivity);
  activity.freshness = "stale";
  activity.fieldFreshness = { title: "current", description: "current" };
  activity.sessions.forEach((session) => {
    session.freshness = "current";
  });
  activity.venueGroups[0].freshness = "stale";
  activity.venueGroups[1].freshness = "current";
  let [details] = projectEventDetails({ landmark, sourceEvents: [activity] });
  assert.deepEqual(
    details.occurrences.map((item) => item.freshness),
    ["stale", "current"],
  );
  assert.deepEqual(
    details.occurrences.map((item) => item.scheduleFreshness),
    ["current", "current"],
  );
  activity.fieldFreshness.description = "stale";
  [details] = projectEventDetails({ landmark, sourceEvents: [activity] });
  assert.deepEqual(
    details.occurrences.map((item) => item.freshness),
    ["stale", "stale"],
  );
});
