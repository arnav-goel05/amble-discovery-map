import { expect, test } from "playwright/test";
import { eventDiscoveryFixture } from "./helpers/event-discovery-fixture.mjs";

test("dense map keeps venue pins and never shows the Nearby venues popup", async ({
  page,
}) => {
  const fixture = structuredClone(eventDiscoveryFixture);
  fixture.offMapEvents = [];
  fixture.landmarks = Array.from({ length: 18 }, (_, index) => ({
    id: `dense-${index}`,
    label: `Dense venue ${index}`,
    anchor: { lng: 103.8579 + index * 0.000005, lat: 1.2858 },
    events: [
      {
        id: `dense-event-${index}`,
        title: `Dense event ${index}`,
        dateText: "14 Jul 2026",
        venue: `Dense venue ${index}`,
        category: "Performances",
      },
    ],
  }));
  fixture.landmarks[0].events.push({
    id: "second-dense",
    title: "Second dense event",
    dateText: "15 Jul 2026",
    venue: "Dense venue 0",
    category: "Performances",
  });
  fixture.landmarks.push({
    id: "distant",
    label: "Distant venue",
    anchor: { lng: 103.8566, lat: 1.2858 },
    events: [
      {
        id: "distant-event",
        title: "Distant event",
        dateText: "14 Jul 2026",
        venue: "Distant venue",
        category: "Performances",
      },
    ],
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install({ time: new Date("2026-07-13T04:00:00Z") });
  await page.addInitScript((data) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = data;
  }, fixture);
  await page.goto("/#17/1.2858/103.8579/0/45");
  const popup = page.getByRole("region", { name: "Events at nearby venues" });
  const pins = page.locator(".landmark-event-pill__compact-pin:visible");
  const rows = page.locator(".event-discovery__row");
  const first = page.getByRole("button", {
    name: "View 2 matching events at Dense venue 0",
  });
  await expect(pins).toHaveCount(18);
  await expect(popup).toHaveCount(0);
  await expect(
    page.locator("#distant-event-pill .landmark-event-pill__card"),
  ).toBeVisible();
  await expect(rows).toHaveCount(20);
  await first.focus();
  await first.press("Enter");
  await expect(rows.filter({ hasText: "Second dense event" })).toBeVisible();
  await page.getByRole("button", { name: "Back to events list" }).click();
  await expect(first).toBeFocused();
  await page
    .getByRole("searchbox", { name: "Search event names" })
    .fill("Dense event 17");
  await expect(pins).toHaveCount(0);
  await expect(popup).toHaveCount(0);
  const card = page.getByRole("button", {
    name: "View 1 matching event at Dense venue 17",
  });
  await card.click();
  await expect(
    page.getByRole("dialog", { name: "Dense event 17" }),
  ).toBeVisible();
  await expect(page.locator("#dense-0-event-pill")).toBeHidden();
});
