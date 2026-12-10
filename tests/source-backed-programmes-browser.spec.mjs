import { expect, test } from "playwright/test";
import {
  sso,
  mozart,
  normalize,
  publicActivity,
} from "./helpers/source-backed-programmes.mjs";

const events = normalize(
  "Mozart, Prokofiev and Brahms with François Leleux",
  mozart,
  "2027-02-01T00:00:00+08:00",
  "2027-03-01T23:59:59+08:00",
  sso,
);
const activity = publicActivity(events);
const snapshot = {
  snapshotId: "source-backed-browser-fixture",
  pois: [],
  activities: [activity],
  landmarks: activity.venueGroups.map((group) => ({
    id: group.approvedLocationId,
    label: group.label,
    anchor: group.coordinates,
    locationKind: "fixed_point",
    activityRefs: [
      { activityId: activity.activityId, venueGroupIds: [group.venueGroupId] },
    ],
  })),
};
for (const [name, viewport] of [
  ["desktop", { width: 1440, height: 900 }],
  ["phone", { width: 390, height: 844 }],
]) {
  test(`${name}: filtered venue details keep SSO sessions separate`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date("2027-02-20T04:00:00Z"));
    await page.addInitScript((value) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
    }, snapshot);
    await page.goto("/#17/1.2858/103.8579/0/45");
    const rows = page.locator(".event-discovery__row");
    await page
      .getByRole("searchbox", { name: "Search event names" })
      .fill("Mozart");
    await expect(rows).toHaveCount(2);
    for (const [venue, expected, other] of [
      [mozart[0].venue, /27 Feb/i, /28 Feb/i],
      [mozart[1].venue, /28 Feb/i, /27 Feb/i],
    ]) {
      await rows.filter({ hasText: venue }).click();
      const dialog = page.getByRole("dialog", { name: /Mozart/i });
      await expect(dialog).toContainText(expected);
      await expect(dialog).not.toContainText(other);
      await expect(dialog.locator(`a[href="${sso}"]`).first()).toBeVisible();
      await page.getByRole("button", { name: "Back to events" }).click();
    }
  });
}

test("public canonical event details show the verified start and end", async ({
  page,
}) => {
  const fixture = structuredClone(snapshot);
  const event = fixture.activities[0];
  event.sessions = [event.sessions[0]];
  event.sessions[0].schedule = {
    kind: "exact",
    start: "2027-02-27T06:00:00Z",
    end: "2027-02-27T08:00:00Z",
    startPrecision: "time",
    endPrecision: "time",
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(new Date("2027-02-20T04:00:00Z"));
  await page.addInitScript((value) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
  }, fixture);
  await page.goto("/#17/1.2858/103.8579/0/45");
  await page
    .getByRole("searchbox", { name: "Search event names" })
    .fill("Mozart");
  await page.locator(".event-discovery__row").first().click();
  await expect(page.getByRole("dialog", { name: /Mozart/i })).toContainText(
    /2:00\s*PM\s*–\s*4:00\s*PM/i,
  );
});

for (const [name, end, inferred, expected, absent] of [
  [
    "overnight",
    "2027-02-27T17:00:00Z",
    false,
    /27 Feb 2027[\s\S]*10:00\s*PM\s*–\s*28 Feb 2027,\s*1:00\s*AM/i,
    null,
  ],
  [
    "multi-day",
    "2027-03-02T01:00:00Z",
    false,
    /27 Feb 2027[\s\S]*10:00\s*PM\s*–\s*2 Mar 2027,\s*9:00\s*AM/i,
    null,
  ],
  [
    "inferred end",
    "2027-02-27T17:00:00Z",
    true,
    /27 Feb 2027[\s\S]*10:00\s*PM/i,
    /28 Feb|1:00\s*AM/i,
  ],
]) {
  test(`public canonical ${name} displays precise Singapore endpoints`, async ({
    page,
  }) => {
    const fixture = structuredClone(snapshot);
    fixture.activities[0].sessions = [fixture.activities[0].sessions[0]];
    fixture.activities[0].sessions[0].schedule = {
      kind: "range",
      start: "2027-02-27T14:00:00Z",
      end,
      startPrecision: "time",
      endPrecision: "time",
      ...(inferred ? { endInferred: true } : {}),
    };
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(new Date("2027-02-20T04:00:00Z"));
    await page.addInitScript((value) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
    }, fixture);
    await page.goto("/#17/1.2858/103.8579/0/45");
    await page
      .getByRole("searchbox", { name: "Search event names" })
      .fill("Mozart");
    await page.locator(".event-discovery__row").first().click();
    const dialog = page.getByRole("dialog", { name: /Mozart/i });
    await expect(dialog).toContainText(expected);
    if (absent) await expect(dialog).not.toContainText(absent);
  });
}

for (const mode of ["grouped", "calendar"]) {
  test(`public ${mode} sessions retain their own date endpoints`, async ({
    page,
  }) => {
    const fixture = structuredClone(snapshot);
    const event = fixture.activities[0];
    const group = event.venueGroups[0];
    const original = event.sessions[0];
    const schedules = [
      [
        "2027-02-27T00:00:00+08:00",
        "2027-02-28T00:00:00+08:00",
        "date",
        "date",
      ],
      [
        "2027-02-27T00:00:00+08:00",
        "2027-03-02T00:00:00+08:00",
        "date",
        "date",
      ],
      [
        "2027-02-27T00:00:00+08:00",
        "2027-02-27T18:00:00+08:00",
        "date",
        "time",
      ],
    ];
    if (mode === "calendar")
      for (const day of ["28", "29", "30"])
        schedules.push([
          `2027-03-${day}T10:00:00+08:00`,
          `2027-03-${day}T11:00:00+08:00`,
          "time",
          "time",
        ]);
    event.sessions = schedules.map(
      ([start, end, startPrecision, endPrecision], index) => ({
        ...original,
        sessionId: `endpoint-${index}`,
        venueGroupIds: [group.venueGroupId],
        schedule: { kind: "range", start, end, startPrecision, endPrecision },
      }),
    );
    group.sessionIds = event.sessions.map((session) => session.sessionId);
    event.venueGroups = [group];
    fixture.landmarks = fixture.landmarks.slice(0, 1);
    await page.clock.setFixedTime(new Date("2027-02-20T04:00:00Z"));
    await page.addInitScript((value) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
    }, fixture);
    await page.goto("/#17/1.2858/103.8579/0/45");
    await page
      .getByRole("searchbox", { name: "Search event names" })
      .fill("Mozart");
    await page.locator(".event-discovery__row").first().click();
    const dialog = page.getByRole("dialog", { name: /Mozart/i });
    const groupNode = dialog
      .locator(".landmark-event-panel__date-group")
      .first();
    await expect(groupNode.locator("strong")).toHaveText("27 Feb 2027");
    await expect(
      groupNode.getByRole("button", { name: /27 Feb 2027\s*–\s*28 Feb 2027/ }),
    ).toBeVisible();
    await expect(
      groupNode.getByRole("button", { name: /27 Feb 2027\s*–\s*2 Mar 2027/ }),
    ).toBeVisible();
    await expect(
      groupNode.getByRole("button", { name: /Ends at 6:00\s*PM/i }),
    ).toBeVisible();
    await expect(groupNode).not.toContainText(/12:00\s*AM/i);
  });
}

test("public catalogue discovery rows show only verified endpoints", async ({
  page,
}) => {
  const fixture = structuredClone(snapshot);
  const original = fixture.activities[0];
  const group = original.venueGroups[0];
  const base = original.sessions[0];
  const schedules = [
    {
      kind: "exact",
      start: "2027-02-27T14:00:00+08:00",
      end: "2027-02-27T16:00:00+08:00",
      startPrecision: "time",
      endPrecision: "time",
    },
    {
      kind: "range",
      start: "2027-02-27T22:00:00+08:00",
      end: "2027-02-28T01:00:00+08:00",
      startPrecision: "time",
      endPrecision: "time",
    },
    {
      kind: "exact",
      start: "2027-02-27T14:00:00+08:00",
      end: "2027-03-05T23:59:00+08:00",
      startPrecision: "time",
      endPrecision: "time",
      endInferred: true,
    },
    {
      kind: "range",
      start: "2027-02-27T00:00:00+08:00",
      end: "2027-03-02T00:00:00+08:00",
      startPrecision: "date",
      endPrecision: "date",
    },
  ];
  fixture.activities = schedules.map((schedule, i) => {
    const session = {
      ...base,
      sessionId: `row-${i}`,
      venueGroupIds: [group.venueGroupId],
      schedule,
    };
    const second = {
      ...session,
      sessionId: `row-${i}-second`,
      schedule: {
        ...schedule,
        start: "2027-02-28T14:00:00+08:00",
        end: "2027-03-09T23:59:00+08:00",
        startPrecision: "time",
        endPrecision: "time",
        endInferred: true,
      },
    };
    const sessions = i === 2 ? [session, second] : [session];
    return {
      ...original,
      activityId: `row-activity-${i}`,
      title: `Endpoint fixture ${i}`,
      sessions,
      venueGroups: [{ ...group, sessionIds: sessions.map((s) => s.sessionId) }],
    };
  });
  fixture.landmarks = [
    {
      ...fixture.landmarks[0],
      activityRefs: fixture.activities.map((activity) => ({
        activityId: activity.activityId,
        venueGroupIds: [group.venueGroupId],
      })),
    },
  ];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(new Date("2027-02-20T04:00:00Z"));
  await page.addInitScript((value) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
  }, fixture);
  await page.goto("/#17/1.2858/103.8579/0/45");
  await page
    .getByRole("searchbox", { name: "Search event names" })
    .fill("Endpoint fixture");
  const rows = page.locator(".event-discovery__row");
  await expect(rows).toHaveCount(4);
  await expect(rows.filter({ hasText: "Endpoint fixture 0" })).toContainText(
    /27 Feb 2027.*2:00\s*PM\s*–\s*4:00\s*PM/i,
  );
  await expect(rows.filter({ hasText: "Endpoint fixture 1" })).toContainText(
    /27 Feb 2027.*10:00\s*PM\s*–\s*28 Feb 2027,\s*1:00\s*AM/i,
  );
  const inferred = rows.filter({ hasText: "Endpoint fixture 2" });
  await expect(inferred).toContainText(/27 Feb 2027\s*–\s*28 Feb 2027/);
  await expect(inferred).not.toContainText(/5 Mar|9 Mar|11:59/i);
  const dateOnly = rows.filter({ hasText: "Endpoint fixture 3" });
  await expect(dateOnly).toContainText(/27 Feb 2027\s*–\s*2 Mar 2027/);
  await expect(dateOnly).not.toContainText(/12:00\s*AM/i);
});
