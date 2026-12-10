import { expect, test } from "playwright/test";
import { eventDiscoveryFixture } from "./helpers/event-discovery-fixture.mjs";

const cameraRoute = "/#17/1.2858/103.8579/0/45";

function rows(page) {
  return page.locator(".event-discovery__row");
}

function search(page) {
  return page.getByRole("searchbox", { name: "Search event names" });
}

function camera(page) {
  return page.evaluate(() => {
    const map = window._map;
    return { center: map.getCenter().toArray(), zoom: map.getZoom() };
  });
}

async function loadDiscovery(page, { viewport, extraRows = false } = {}) {
  if (viewport) await page.setViewportSize(viewport);
  const snapshot = structuredClone(eventDiscoveryFixture);
  snapshot.landmarks[0].events[0].description = "Moonstone description";
  if (extraRows) {
    snapshot.landmarks[0].events.push(
      ...Array.from({ length: 19 }, (_, index) => ({
        ...snapshot.landmarks[0].events[0],
        title: `Fixture Gathering ${String(index + 1).padStart(2, "0")}`,
        id: `fixture-gathering-${index + 1}`,
      })),
    );
  }
  await page.clock.install({ time: new Date("2026-07-13T04:00:00Z") });
  await page.addInitScript((fixture) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = fixture;
  }, snapshot);
  await page.goto(cameraRoute);
  await expect(rows(page).first()).toBeVisible();
}

test.describe("Desktop discovery", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("cross-day event rows show both confirmed dates", async ({ page }) => {
    const snapshot = structuredClone(eventDiscoveryFixture);
    snapshot.landmarks[0].events[0].schedule = {
      kind: "range",
      start: "2026-07-14T14:00:00+08:00",
      end: "2026-07-16T16:00:00+08:00",
      startPrecision: "time",
      endPrecision: "time",
    };
    await page.clock.install({ time: new Date("2026-07-13T04:00:00Z") });
    await page.addInitScript((fixture) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = fixture;
    }, snapshot);
    await page.goto(cameraRoute);
    await expect(
      rows(page).filter({ hasText: "A Complete Event Title" }),
    ).toContainText(/14 Jul 2026.*16 Jul 2026/);
  });

  test("date filters exclude inferred later dates and retain confirmed date-only ranges", async ({
    page,
  }) => {
    const snapshot = structuredClone(eventDiscoveryFixture);
    const original = snapshot.landmarks[0].events[0];
    snapshot.landmarks[0].events = [
      {
        ...original,
        id: "inferred-date",
        title: "Inferred date fixture",
        schedule: {
          kind: "exact",
          start: "2026-07-14T10:00:00+08:00",
          end: "2026-07-20T23:59:00+08:00",
          startPrecision: "time",
          endInferred: true,
        },
      },
      {
        ...original,
        id: "confirmed-date",
        title: "Confirmed date fixture",
        schedule: {
          kind: "range",
          start: "2026-07-14T00:00:00+08:00",
          end: "2026-07-20T00:00:00+08:00",
          startPrecision: "date",
          endPrecision: "date",
        },
      },
    ];
    await page.clock.install({ time: new Date("2026-07-13T04:00:00Z") });
    await page.addInitScript((fixture) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = fixture;
    }, snapshot);
    await page.goto(cameraRoute);
    await expect(
      rows(page).filter({ hasText: "Inferred date fixture" }),
    ).toBeVisible();
    await page.getByRole("radio", { name: "Choose dates" }).click();
    await page.getByLabel("Start date").fill("2026-07-20");
    await page.getByLabel("End date").fill("2026-07-20");
    await page.getByRole("button", { name: "Apply dates" }).click();
    await expect(
      rows(page).filter({ hasText: "Inferred date fixture" }),
    ).toHaveCount(0);
    await expect(
      rows(page).filter({ hasText: "Confirmed date fixture" }),
    ).toBeVisible();
  });

  test("live title matching and four groups update only matching map targets", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "geolocation", {
        configurable: true,
        value: {
          getCurrentPosition: (_resolve, reject) => reject({ code: 1 }),
        },
      });
    });
    await loadDiscovery(page);
    await expect(
      page.locator(".event-sidebar-filters fieldset legend"),
    ).toHaveText(["What", "When", "Price", "Where"]);
    await expect(
      page.getByRole("radio", { name: "Current map area" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("radio", { name: "Mystery Location" }),
    ).toHaveCount(0);
    await expect(rows(page)).toHaveCount(4);
    await expect(rows(page).filter({ hasText: "Secret Supper" })).toHaveCount(
      0,
    );
    const columns = await page.evaluate(() =>
      [".event-discovery__sidebar", ".event-discovery__list-panel", "#map"].map(
        (selector) =>
          Math.round(
            document.querySelector(selector).getBoundingClientRect().width,
          ),
      ),
    );
    expect(columns).toEqual([272, 416, 752]);
    await page.waitForFunction(() => Boolean(window._map?.loaded()));
    const before = await camera(page);

    for (const onlyMetadata of ["Fixture Hall", "Moonstone"]) {
      await search(page).fill(onlyMetadata);
      await expect(rows(page)).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Clear search" }),
      ).toBeVisible();
    }
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(rows(page)).toHaveCount(4);
    await search(page).fill("sECoNd uP");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText("Second Upcoming Event");
    await expect(page.locator("#fixture-hall-event-pill")).toBeVisible();
    await expect(page.locator("#trail-east-event-pill")).toBeHidden();

    await page.getByRole("checkbox", { name: "Performances" }).check();
    await expect(rows(page)).toHaveCount(0);
    await page.getByRole("checkbox", { name: "Exhibitions" }).check();
    await expect(rows(page)).toHaveCount(1);
    const venue = page.getByRole("combobox", { name: "Find a venue or area" });
    await venue.fill("Trail East");
    await page.getByRole("option", { name: "Trail East", exact: true }).click();
    await expect(rows(page)).toHaveCount(0);
    await page.getByRole("radio", { name: "Near me" }).click();
    await expect(
      page.getByText(/location access|location permission/i),
    ).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Clear Where" }).click();
    await expect(rows(page)).toHaveCount(1);
    await page.getByRole("button", { name: "Clear What" }).click();
    await expect(search(page)).toHaveValue("sECoNd uP");
    await expect(rows(page)).toHaveCount(1);
    expect(await camera(page)).toEqual(before);

    await page.getByRole("radio", { name: "Choose dates" }).click();
    await page.getByLabel("Start date").fill("2026-07-18");
    await expect(rows(page)).toHaveCount(1);
    await page.getByLabel("End date").fill("2026-07-21");
    await page.getByRole("button", { name: "Apply dates" }).click();
    await expect(rows(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Clear When" }).click();
    await expect(rows(page)).toHaveCount(1);
  });

  test("map startup failure leaves desktop discovery usable with recovery", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, ...options) {
        if (kind === "webgl2") return null;
        return getContext.call(this, kind, ...options);
      };
    });
    await loadDiscovery(page);
    await expect(page.getByRole("button", { name: "Retry map" })).toBeVisible();
    await expect(
      page.getByText(/the event map needs WebGL\s*2/i),
    ).toBeVisible();
    await search(page).fill("Island");
    await expect(rows(page)).toHaveCount(2);
  });

  test("row and pin selection work alongside the map zoom controls", async ({
    page,
  }) => {
    await loadDiscovery(page);
    await page.waitForFunction(() => Boolean(window._map?.loaded()));
    const sort = page.getByRole("combobox", { name: "Sort events" });
    await expect(sort.locator("option:checked")).toHaveText("Earliest");
    await expect(rows(page).nth(1)).toContainText("Second Upcoming Event");
    await sort.selectOption({ label: "Alphabetically" });
    await expect(rows(page).nth(1)).toContainText("Island Art Trail");
    await sort.selectOption({ label: "Earliest" });
    await expect(rows(page).nth(1)).toContainText("Second Upcoming Event");
    const west = rows(page).filter({ hasText: "Trail West" });
    await west.focus();
    await west.press("Enter");
    const details = page.getByRole("dialog", { name: "Island Art Trail" });
    await expect(details).toBeVisible();
    await expect(details).toContainText("Trail West");
    await expect
      .poll(async () => (await camera(page)).center[0])
      .toBeCloseTo(103.8568, 4);
    await page.getByRole("button", { name: "Close event details" }).click();
    await expect(details).toBeHidden();
    await expect(west).toBeFocused();

    await page.evaluate(() => {
      window._map.jumpTo({ center: [103.8579, 1.2858], zoom: 17 });
    });
    await page.mouse.move(0, 0);
    const hallControl = page.getByRole("button", {
      name: /View 2 matching events at Fixture Hall/i,
    });
    await hallControl.focus();
    await hallControl.press("Enter");
    await expect(rows(page).filter({ hasText: "Fixture Hall" })).toHaveCount(2);
    await expect(
      rows(page).filter({ hasText: "Fixture Hall" }).first(),
    ).toBeInViewport();
    const detailsClose = page.getByRole("button", {
      name: "Close event details",
    });
    if (await detailsClose.isVisible()) await detailsClose.click();

    await expect(page.getByRole("button", { name: "Fit results" })).toHaveCount(
      0,
    );
    const beforeZoom = (await camera(page)).zoom;
    await page.getByRole("button", { name: "Zoom in" }).click();
    await expect
      .poll(async () => (await camera(page)).zoom)
      .toBeGreaterThan(beforeZoom);
    await page.waitForFunction(() => !window._map.isMoving());
    const zoomedIn = (await camera(page)).zoom;
    await page.getByRole("button", { name: "Zoom out" }).click();
    await expect
      .poll(async () => (await camera(page)).zoom)
      .toBeLessThan(zoomedIn);
    await page.waitForFunction(() => !window._map.isMoving());
    await page.evaluate(() => window._map.jumpTo({ zoom: 10.5 }));
    await expect(page.locator("body")).toHaveAttribute(
      "data-tile-refinement-state",
      "full-detail",
    );
  });

  test("compact List and Map views retain query and row context", async ({
    page,
  }) => {
    await loadDiscovery(page);
    await search(page).fill("Island");
    await expect(rows(page)).toHaveCount(2);
    await page.setViewportSize({ width: 1100, height: 760 });
    await expect(
      page.getByRole("button", { name: "Map", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Map", exact: true }).click();
    await expect(page.locator("#map")).toBeVisible();
    await page.getByRole("button", { name: "List", exact: true }).click();
    await expect(search(page)).toHaveValue("Island");
    await rows(page).filter({ hasText: "Trail East" }).click();
    await expect(page.locator("#map")).toBeVisible();
    await expect(
      page.getByRole("dialog", { name: "Island Art Trail" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Close event details" }).click();
    await page.getByRole("button", { name: "List", exact: true }).click();
    await expect(rows(page)).toHaveCount(2);
    await expect(search(page)).toHaveValue("Island");
  });
});

test.describe("Phone discovery", () => {
  test.use({
    viewport: { width: 320, height: 700 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });

  test("touch filters update the live count and return to the same list context", async ({
    page,
  }) => {
    await loadDiscovery(page, { extraRows: true });
    await expect(
      page.getByRole("button", { name: "Map", exact: true }),
    ).toHaveCount(0);
    const filters = page.getByRole("button", { name: "Filters", exact: true });
    await expect(
      page.getByRole("combobox", { name: "Sort events" }),
    ).toBeHidden();
    const header = page.locator(".event-discovery__list-header");
    expect((await header.boundingBox()).height).toBeLessThan(2);
    await search(page).fill("fixture gathering");
    await expect(rows(page)).toHaveCount(19);
    const scroll = page.locator(".event-discovery__results");
    await scroll.evaluate((el) => {
      el.scrollTop = 260;
    });
    const restoredScroll = await scroll.evaluate((el) => el.scrollTop);
    expect(restoredScroll).toBeGreaterThan(0);
    await filters.tap();
    const panel = page.getByRole("dialog", { name: "Filters" });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("searchbox")).toHaveCount(0);
    await expect(panel.getByText("19 matching events")).toBeVisible();
    await panel
      .getByRole("radio", { name: "Near me" })
      .scrollIntoViewIfNeeded();
    await expect(
      panel.getByRole("radio", { name: "Current map area" }),
    ).toHaveCount(0);
    await expect(
      panel.getByRole("radio", { name: "Mystery Location" }),
    ).toHaveCount(0);
    await panel.getByRole("checkbox", { name: "Exhibitions" }).tap();
    await expect(panel.getByText("0 matching events")).toBeVisible();
    await panel.getByRole("button", { name: "Clear What" }).tap();
    await expect(panel.getByText("19 matching events")).toBeVisible();
    await panel
      .getByRole("combobox", { name: "Find a venue or area" })
      .fill("Trail West");
    await panel.getByRole("option", { name: "Trail West", exact: true }).tap();
    await expect(panel.getByText("0 matching events")).toBeVisible();
    await panel.getByRole("button", { name: "Clear Where" }).tap();
    await expect(panel.getByText("19 matching events")).toBeVisible();
    await expect(
      panel.getByRole("button", { name: "Close", exact: true }),
    ).toBeInViewport();
    await panel.getByRole("button", { name: "Close", exact: true }).tap();
    await expect(panel).toBeHidden();
    await expect(filters).toBeFocused();
    expect(await scroll.evaluate((el) => el.scrollTop)).toBe(restoredScroll);
    await expect(search(page)).toHaveValue("fixture gathering");
    expect(await page.evaluate(() => Boolean(window._map))).toBe(false);
    await expect(page.locator("#map canvas")).toHaveCount(0);
  });

  test("a landscape touch phone keeps the list and skips map startup", async ({
    page,
  }) => {
    await loadDiscovery(page, { viewport: { width: 844, height: 390 } });
    await expect(
      page.getByRole("button", { name: "Filters", exact: true }),
    ).toBeVisible();
    await expect(rows(page).filter({ hasText: "Secret Supper" })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("button", { name: "Map", exact: true }),
    ).toHaveCount(0);
    expect(await page.evaluate(() => Boolean(window._map))).toBe(false);
  });

  test("approved venue results open details and recover through the list and empty state", async ({
    page,
  }) => {
    await page.route("**/event-filter-thumbnails/*.png", (route) =>
      route.abort(),
    );
    await loadDiscovery(page);
    await search(page).fill("Second Upcoming");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText("15 Jul 2026");
    await expect(rows(page)).toContainText("Fixture Hall");
    const artwork = rows(page).locator(".event-discovery__art");
    await expect(artwork).toBeVisible();
    await expect(artwork.locator("img")).toHaveCount(0);
    const box = await artwork.boundingBox();
    expect(box.width).toBeGreaterThan(40);
    expect(box.width).toBe(box.height);
    await rows(page).tap();
    const details = page.getByRole("dialog", { name: "Second Upcoming Event" });
    await expect(details).toBeVisible();
    await expect(
      details.getByRole("link", { name: "Get directions to venue" }),
    ).toHaveCount(1);
    const closeDetails = details.getByRole("button", {
      name: "Close event details",
    });
    await closeDetails.focus();
    await page.keyboard.press("Tab");
    expect(
      await details.evaluate((element) =>
        element.contains(document.activeElement),
      ),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await expect(rows(page)).toBeFocused();
    await expect(search(page)).toHaveValue("Second Upcoming");
    await search(page).fill("gives no results");
    await expect(rows(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Clear search" }).tap();
    await expect(
      rows(page).filter({ hasText: "Second Upcoming Event" }),
    ).toBeVisible();
    expect(await page.evaluate(() => Boolean(window._map))).toBe(false);
  });
});
