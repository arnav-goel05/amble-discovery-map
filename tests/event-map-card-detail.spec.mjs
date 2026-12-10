import { expect, test } from "playwright/test";
import { eventDiscoveryFixture } from "./helpers/event-discovery-fixture.mjs";

test("map cards show event titles and open scoped results or detail", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install({ time: new Date("2026-07-13T04:00:00Z") });
  const fixture = structuredClone(eventDiscoveryFixture);
  fixture.landmarks = fixture.landmarks.filter(
    (landmark) => landmark.id === "fixture-hall",
  );
  await page.addInitScript((fixture) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = fixture;
  }, fixture);
  await page.goto("/#17/1.2858/103.8579/0/45");
  const card = page.locator(
    "#fixture-hall-event-pill .landmark-event-pill__card",
  );
  await expect(card).toBeVisible();
  await expect(card).toHaveAccessibleName(
    "View 2 matching events at Fixture Hall",
  );
  const title = card.locator(".landmark-event-pill__title");
  await expect(title).toHaveCSS("font-size", "10px");
  await expect(title).toHaveText(
    /^(A Complete Event Title That Must Never Be Truncated|Second Upcoming Event)$/,
  );
  await expect(card.locator(".landmark-event-pill__count")).toHaveCount(0);
  await card.focus();
  await card.press("Enter");
  await expect(page.locator(".event-discovery__row")).toHaveCount(2);
  await expect(
    page.getByRole("button", { name: "Back to events list" }),
  ).toBeVisible();
  await page.locator(".event-discovery__row").first().click();
  const detail = page.locator("#landmark-event-panel");
  await expect(detail).toBeVisible();
  const artwork = detail.locator(".landmark-event-panel__artwork");
  await expect(artwork).toBeVisible();
  await expect(artwork).toHaveAttribute("aria-hidden", "true");
  await expect(artwork.locator("img")).toHaveAttribute(
    "src",
    /event-filter-thumbnails\/performances.png/,
  );
  await expect(detail.getByText("Also at this venue")).toHaveCount(0);
  await detail.getByRole("button", { name: "Next event" }).click();
  await expect(
    page.getByRole("dialog", { name: "Second Upcoming Event" }),
  ).toBeVisible();
  await expect(detail.getByText("15 Jul 2026")).toBeVisible();
  await detail.getByRole("button", { name: "Previous event" }).click();
  await detail.getByRole("button", { name: "Next event" }).click();
  await expect(
    page.getByRole("dialog", { name: "Second Upcoming Event" }),
  ).toBeVisible();
  await page.getByRole("checkbox", { name: "Exhibitions" }).check();
  await expect(
    page.getByRole("dialog", { name: "Second Upcoming Event" }),
  ).toBeVisible();
  await expect(
    detail.getByRole("button", { name: "Previous event" }),
  ).toBeHidden();
  await page.getByRole("checkbox", { name: "Exhibitions" }).uncheck();
  await expect(
    detail.getByRole("button", { name: "Previous event" }),
  ).toBeEnabled();
  // The selected second event is filtered out while the originally opened
  // first event remains. Never apply the first event's sessions to the second.
  await page.getByRole("checkbox", { name: "Performances" }).check();
  await expect(detail).toBeHidden();
  await page.getByRole("checkbox", { name: "Performances" }).uncheck();
  await card.click();
  await page.locator(".event-discovery__row").first().click();
  await detail.getByRole("button", { name: "Next event" }).click();
  const boxes = await Promise.all([
    detail.boundingBox(),
    page.locator(".event-discovery__list-panel").boundingBox(),
    page.locator("#map").boundingBox(),
  ]);
  expect(boxes[0].x).toBeGreaterThanOrEqual(boxes[1].x);
  expect(boxes[0].x + boxes[0].width).toBeLessThanOrEqual(boxes[2].x + 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(detail).toBeVisible();
  await expect(artwork).toBeVisible();
  await expect
    .poll(async () => (await artwork.boundingBox())?.width ?? Infinity)
    .toBeLessThanOrEqual(390);
  await expect
    .poll(() =>
      detail.evaluate((element) => element.parentElement === document.body),
    )
    .toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect
    .poll(() =>
      detail.evaluate((element) =>
        element.parentElement?.classList.contains(
          "event-discovery__list-panel",
        ),
      ),
    )
    .toBe(true);
  await page
    .getByRole("button", { name: "Back to events", exact: true })
    .click();
  await expect(page.locator(".event-discovery__row")).toHaveCount(2);
  await page.getByRole("button", { name: "Back to events list" }).click();
  const search = page.getByRole("searchbox", { name: "Search event names" });
  await search.fill("Second Upcoming");
  await expect(card).toHaveAccessibleName(
    "View 1 matching event at Fixture Hall",
  );
  await expect(title).toHaveText("Second Upcoming Event");
  await expect(card.locator(".landmark-event-pill__count")).toHaveCount(0);
  await card.click();
  await expect(
    page.getByRole("dialog", { name: "Second Upcoming Event" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Back to events", exact: true })
    .click();
  await search.fill("does not exist");
  await expect(card).toBeHidden();
});
