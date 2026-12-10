import { expect, test } from "playwright/test";
import { createApprovedPointSnapshot } from "./helpers/approved-point-snapshot-fixture.mjs";
import publicCatalogue from "../scripts/lib/public-event-catalogue.cjs";

let snapshot;
const cleanup = [];
test.beforeAll(async () => {
  snapshot = await createApprovedPointSnapshot({
    after: (fn) => cleanup.push(fn),
  });
});
test.afterAll(() => {
  for (const fn of cleanup) fn();
});

test("public multi-venue freshness stays scoped to the selected venue", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date("2026-12-15T04:00:00Z"));
  const mixed = structuredClone(snapshot);
  const activity = mixed.activities.find(
    (item) => item.title === "Event fixed",
  );
  const second = structuredClone(
    mixed.activities.find((item) => item.title === "Event area").venueGroups[0],
  );
  const session = activity.sessions[0];
  session.freshness = "current";
  session.venueGroupIds = [
    activity.venueGroups[0].venueGroupId,
    second.venueGroupId,
  ];
  second.activityId = activity.activityId;
  second.sessionIds = [session.sessionId];
  activity.venueGroups[0].label = "Current test venue";
  activity.venueGroups[0].freshness = "current";
  second.label = "Stale test venue";
  second.freshness = "stale";
  activity.venueGroups.push(second);
  activity.freshness = "stale";
  activity.fieldFreshness = { location: "stale", title: "current" };
  mixed.activities = publicCatalogue.projectPublicActivityCatalogue({
    records: [activity],
  }).records;
  await page.addInitScript((value) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
  }, mixed);
  await page.goto("/#17/1.3203/103.8203/0/0");
  const rows = page.locator(".event-discovery__row", {
    hasText: "Event fixed",
  });
  await expect(rows).toHaveCount(2);
  const currentRow = rows.filter({ hasText: "Current test venue" });
  const staleRow = rows.filter({ hasText: "Stale test venue" });
  await expect(currentRow).toBeVisible();
  await expect(staleRow).toBeVisible();
  await expect(currentRow.locator(".event-discovery__freshness")).toBeHidden();
  await expect(staleRow).toContainText("May be outdated");
  const results = await page.evaluate(async (input) => {
    const { createSessionProjector } =
      await import("/activity-scenes/events/event-session-projection.js");
    const { projectEventDetails } =
      await import("/activity-scenes/event-detail-projection.js");
    const check = (staleIndex, titleStale) => {
      const item = structuredClone(input);
      item.venueGroups.forEach((group, index) => {
        group.freshness = index === staleIndex ? "stale" : "current";
      });
      item.fieldFreshness.title = titleStale ? "stale" : "current";
      const grouped = createSessionProjector()(item).groups.map(
        (group) => group.occurrences[0].freshness,
      );
      const details = item.venueGroups.map(
        (group) =>
          projectEventDetails({
            landmark: { id: group.approvedLocationId, label: group.label },
            sourceEvents: [item],
            preferredVenueGroupId: group.venueGroupId,
            now: Date.parse("2026-12-15T04:00:00Z"),
          })[0]?.freshness,
      );
      return { grouped, details };
    };
    return [check(1, false), check(0, false), check(1, true)];
  }, mixed.activities[0]);
  expect(results).toEqual([
    { grouped: ["current", "stale"], details: ["current", "stale"] },
    { grouped: ["stale", "current"], details: ["stale", "current"] },
    { grouped: ["stale", "stale"], details: ["stale", "stale"] },
  ]);
});

for (const [name, viewport] of [
  ["desktop", { width: 1440, height: 900 }],
  ["phone", { width: 390, height: 844 }],
]) {
  test(`${name} identifies stale activities in results and details`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date("2026-12-15T04:00:00Z"));
    const mixed = structuredClone(snapshot);
    const stale = mixed.activities.find(
      (activity) => activity.title === "Event fixed",
    );
    const current = mixed.activities.find(
      (activity) => activity.title === "Event area",
    );
    current.freshness = "current";
    current.fieldFreshness = {};
    current.sessions.forEach((session) => {
      session.freshness = "current";
    });
    current.venueGroups.forEach((group) => {
      group.freshness = "current";
    });
    stale.freshness = "stale";
    stale.sessions.forEach((session) => {
      session.freshness = "stale";
    });
    await page.addInitScript((value) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
    }, mixed);
    await page.goto("/#17/1.3203/103.8203/0/0");
    const staleRow = page.getByRole("button", {
      name: /Event fixed.*May be outdated/i,
    });
    const currentRow = page.locator(".event-discovery__row", {
      hasText: "Event area",
    });
    await expect(staleRow).toBeVisible();
    await expect(
      currentRow.locator(".event-discovery__freshness"),
    ).toBeHidden();
    await staleRow.click();
    await expect(
      page.getByRole("dialog", { name: /Event fixed/i }),
    ).toContainText("May be outdated");
    await page.getByRole("button", { name: "Back to events" }).click();
    await currentRow.click();
    await expect(
      page.getByRole("dialog", { name: /Event area/i }),
    ).not.toContainText("May be outdated");
  });
  test(`${name} labels only the stale session`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date("2026-12-15T04:00:00Z"));
    const mixed = structuredClone(snapshot);
    const activity = mixed.activities.find(
      (item) => item.title === "Event fixed",
    );
    const first = activity.sessions[0];
    first.freshness = "current";
    const second = structuredClone(first);
    second.sessionId = "session:stale-test";
    second.freshness = "stale";
    second.schedule.start = "2026-12-20T14:00:00+08:00";
    second.schedule.end = "2026-12-20T15:00:00+08:00";
    second.schedule.finalKnownOccurrence = second.schedule.end;
    activity.sessions.push(second);
    activity.venueGroups[0].sessionIds.push(second.sessionId);
    activity.freshness = "stale";
    await page.addInitScript((value) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
    }, mixed);
    await page.goto("/#17/1.3203/103.8203/0/0");
    await page
      .locator(".event-discovery__row", { hasText: "Event fixed" })
      .click();
    const choices = page.locator(".landmark-event-panel__sessions button");
    await expect(choices).toHaveCount(2);
    await expect(choices.filter({ hasText: "May be outdated" })).toHaveCount(1);
  });
  test(`${name} renders evidence-approved immutable snapshot points and areas`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date("2026-12-15T04:00:00Z"));
    await page.addInitScript((value) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
    }, snapshot);
    await page.goto("/#17/1.3203/103.8203/0/0");
    const fixed = page.locator(".event-discovery__row", {
      hasText: "Event fixed",
    });
    const area = page.locator(".event-discovery__row", {
      hasText: "Event area",
    });
    await expect(fixed).toBeVisible();
    await expect(area).toContainText("Approximate location");
    await page
      .getByRole("searchbox", { name: "Search event names" })
      .fill("Event fixed");
    await expect(area).toHaveCount(0);
    await fixed.click();
    await expect(
      page.getByRole("dialog", { name: /Event fixed/i }),
    ).toBeVisible();
    await expect(
      page.locator(".landmark-event-panel__directions"),
    ).toHaveAttribute("href", /103\.82/);
    if (name === "phone") {
      expect(await page.evaluate(() => Boolean(window._map))).toBe(false);
      await expect(
        page.getByRole("button", { name: "Map", exact: true }),
      ).toHaveCount(0);
    }
    await page.getByRole("button", { name: "Back to events" }).click();
    await page.getByRole("searchbox", { name: "Search event names" }).fill("");
    await area.click();
    await expect(
      page.getByRole("dialog", { name: /Event area/i }),
    ).toContainText("Approximate location");
    await expect(
      page.locator(".landmark-event-panel__directions"),
    ).toBeHidden();
  });
}

test("desktop immutable snapshot markers activate and follow discovery filters", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date("2026-12-15T04:00:00Z"));
  await page.addInitScript((value) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
  }, snapshot);
  await page.goto("/#17/1.3203/103.8203/0/0");
  await page.waitForFunction(() => Boolean(window._map?.loaded()));
  await page.evaluate(() =>
    window._map.jumpTo({ center: [103.8203, 1.3203], zoom: 17 }),
  );
  const point = page.locator("#fixed-event-pill"),
    area = page.locator("#area-event-pill");
  await expect(point).toHaveCount(1, { timeout: 45000 });
  await expect(area).toHaveCount(1);
  await expect(area).toContainText("Approximate location");
  const highlights = (
    (await page.locator("body").getAttribute("data-poi-full-opacity")) ?? ""
  ).split(",");
  expect(highlights).not.toContain("fixed");
  expect(highlights).not.toContain("area");
  const search = page.getByRole("searchbox", { name: "Search event names" });
  await search.fill("Event fixed");
  await expect(point).not.toHaveClass(/is-hidden/);
  await expect(area).toHaveClass(/is-hidden/);
  await search.fill("");
  const pointControl = page.getByRole("button", {
    name: "View 1 matching event at fixed",
  });
  const areaControl = page.getByRole("button", {
    name: "View 1 matching event at area",
  });
  await pointControl.click();
  await expect(
    page.locator(".event-discovery__row", { hasText: "Event fixed" }),
  ).toBeInViewport();
  await page.screenshot({
    path: test.info().outputPath("nearby-marker-cards.png"),
  });
  await areaControl.click();
  await expect(
    page.locator(".event-discovery__row", { hasText: "Event area" }),
  ).toContainText("Approximate location");
  await expect(
    page.locator(".event-discovery__row", { hasText: "Event area" }),
  ).toBeInViewport();
  await expect(page.getByRole("dialog", { name: /Event area/i })).toContainText(
    "Approximate location",
  );
  await expect(page.locator(".landmark-event-panel__directions")).toBeHidden();
  await pointControl.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: /Event fixed/i }),
  ).toBeVisible();
  await areaControl.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: /Event area/i })).toBeVisible();
});
