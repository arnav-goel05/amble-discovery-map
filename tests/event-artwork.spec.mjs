import { expect, test } from "playwright/test";
import { eventDiscoveryFixture } from "./helpers/event-discovery-fixture.mjs";

test("event rows and details prefer source artwork and fall back to category art", async ({
  page,
}) => {
  const fixture = structuredClone(eventDiscoveryFixture);
  const events = fixture.landmarks[0].events;
  const origin = "https://www.catch.sg/-/media/";
  events[0].artworkUrl = `${origin}first-event.jpg`;
  events[1].artworkUrl = `${origin}second-event.jpg`;
  await page.route(`${origin}*`, (route) =>
    route.request().url().endsWith("/first-event.jpg")
      ? route.fulfill({
          path: "public/event-filter-thumbnails/performances.png",
        })
      : route.fulfill({ status: 404 }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(new Date("2026-07-13T04:00:00Z"));
  await page.addInitScript((snapshot) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = snapshot;
  }, fixture);
  await page.goto("/");
  const search = page.getByRole("searchbox", { name: "Search event names" });
  const hero = page.locator(".landmark-event-panel__artwork img");
  const row = page.locator(".event-discovery__row").first();
  const thumbnail = row.locator(".event-discovery__art img");
  await search.fill("A Complete Event Title");
  await expect(thumbnail).toHaveAttribute("src", events[0].artworkUrl);
  await expect
    .poll(() => thumbnail.evaluate((image) => image.naturalWidth))
    .toBeGreaterThan(0);
  await row.click();
  await expect(hero).toHaveAttribute("src", events[0].artworkUrl);
  await expect
    .poll(() => hero.evaluate((image) => image.naturalWidth))
    .toBeGreaterThan(0);
  await page
    .getByRole("button", { name: "Back to events", exact: true })
    .click();
  await search.fill("Second Upcoming");
  await expect(thumbnail).toHaveAttribute(
    "src",
    "/event-filter-thumbnails/exhibitions.png",
  );
  await row.click();
  await expect(hero).toHaveAttribute(
    "src",
    "/event-filter-thumbnails/exhibitions.png",
  );
});
