import { expect, test } from "playwright/test";
import { eventDiscoveryFixture } from "./helpers/event-discovery-fixture.mjs";

test.skip(
  process.env.PLAYWRIGHT_ENABLE_INTRO !== "1" ||
    process.env.PLAYWRIGHT_GEOMETRY_FIXTURE !== "1",
  "Discovery startup requires the intro-enabled geometry fixture server.",
);

const isBackgroundTile = (url) =>
  url.pathname.startsWith("/optimized-tiles/") &&
  url.pathname.endsWith(".b3dm");

const isHighlightedTile = (url) =>
  url.pathname.startsWith("/poi-tiles/") && url.pathname.endsWith(".b3dm");

const entryButton = (page) =>
  page.getByRole("button", { name: "Let's explore" });

async function injectCatalogue(page) {
  const fixture = structuredClone(eventDiscoveryFixture);
  delete fixture.backgroundTilesetUrl;
  delete fixture.poiTilesetUrl;
  fixture.pois.push({
    id: "fixture",
    label: "Fixture Venue",
    data: "poi-tiles/fixture/tileset.json",
  });
  await page.clock.install({ time: new Date("2026-07-13T04:00:00Z") });
  await page.addInitScript((snapshot) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = snapshot;
  }, fixture);
}

test("desktop stays on the intro until opening geometry renders", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await injectCatalogue(page);
  let releaseBackground;
  let releaseHighlight;
  const heldBackground = new Promise((resolve) => {
    releaseBackground = resolve;
  });
  const heldHighlight = new Promise((resolve) => {
    releaseHighlight = resolve;
  });
  let backgroundRequested = false;
  let highlightRequested = false;
  await page.route(isBackgroundTile, async (route) => {
    backgroundRequested = true;
    await heldBackground;
    await route.continue();
  });
  await page.route(isHighlightedTile, async (route) => {
    highlightRequested = true;
    await heldHighlight;
    await route.continue();
  });

  try {
    await page.goto("/");
    await expect(page.locator("#experience-intro")).toBeVisible();
    await expect(page.locator("#map-brand")).toBeHidden();
    await expect(page.locator(".event-discovery__row")).toHaveCount(4);
    await expect(page.locator("body")).toHaveAttribute(
      "data-map-loaded",
      "true",
    );
    await expect
      .poll(() => backgroundRequested && highlightRequested)
      .toBe(true);
    await expect(entryButton(page)).toBeHidden();
    await expect(page.getByText("Bringing Singapore into view")).toBeVisible();

    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.clock.fastForward(120_000);
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(page.locator("body")).toHaveAttribute(
      "data-experience-intro",
      "loading",
    );

    await page.clock.fastForward(30_000);
    releaseBackground();
    await expect(page.locator("body")).toHaveAttribute(
      "data-tile-load-count",
      /[1-9]/,
    );
    await page.clock.fastForward(12_000);
    await expect(page.locator("body")).toHaveAttribute(
      "data-experience-intro",
      "loading",
    );
    await expect(entryButton(page)).toBeHidden();
  } finally {
    releaseBackground();
    releaseHighlight();
  }

  const enter = entryButton(page);
  await expect(enter).toBeEnabled({ timeout: 12_000 });
  await page.evaluate(() => {
    const map = window._map;
    const { lng, lat } = map.getCenter();
    map.jumpTo({ center: [lng + 0.0001, lat] });
  });
  await expect(enter).toBeHidden();
  await expect(enter).toBeEnabled({ timeout: 12_000 });
  await enter.evaluate((button) => {
    button.click();
    const map = window._map;
    const { lng, lat } = map.getCenter();
    map.jumpTo({ center: [lng - 0.0001, lat] });
  });
  await expect(page.locator("#experience-intro")).toBeVisible();
  await expect(enter).toBeHidden();
  await expect(enter).toBeEnabled({ timeout: 12_000 });

  const openingCamera = await page.evaluate(() => window.location.hash);
  await enter.click();
  await expect(page.locator("#experience-intro")).toHaveCount(0);
  await expect(page.locator("#map-brand")).toBeHidden();
  await expect(page.locator(".maplibregl-canvas")).toBeVisible();
  await expect(page.locator(".event-discovery__row").first()).toBeVisible();
  expect(await page.evaluate(() => window.location.hash)).toBe(openingCamera);
});

test("phone enters a populated event list without requesting map geometry", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await injectCatalogue(page);
  const mapRequests = [];
  page.on("request", (request) => {
    if (/\/(?:optimized-tiles|poi-tiles)\//.test(request.url())) {
      mapRequests.push(request.url());
    }
  });

  await page.goto("/");
  await expect(entryButton(page)).toBeEnabled();
  const rows = page.locator(".event-discovery__row");
  await expect(rows).toHaveCount(4);
  await entryButton(page).click();
  await expect(page.locator("#experience-intro")).toHaveCount(0);
  await expect(rows.filter({ hasText: "Second Upcoming Event" })).toBeVisible();
  await expect(
    page.getByRole("searchbox", { name: "Search event names" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Filters" })).toBeEnabled();
  await expect(page.locator(".maplibregl-canvas")).toHaveCount(0);
  expect(mapRequests).toEqual([]);
});

test("phone catalogue failure offers retry while entry stays gated", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/snapshot", (route) =>
    route.fulfill({ status: 503, json: { error: "service_unavailable" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(entryButton(page)).toBeHidden();
  await expect(page.locator("#experience-intro")).toBeVisible();
  await expect(page.locator(".maplibregl-canvas")).toHaveCount(0);
});

test("compact opens the list and holds the Map view while geometry is pending", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await injectCatalogue(page);
  let release;
  const heldTiles = new Promise((resolve) => {
    release = resolve;
  });
  let tileRequested = false;
  await page.route(isBackgroundTile, async (route) => {
    tileRequested = true;
    await heldTiles;
    await route.continue();
  });

  const loadingMap = page.getByText("Loading the 3D map…");
  try {
    await page.goto("/");
    await expect(entryButton(page)).toBeEnabled();
    await entryButton(page).click();
    await expect(page.locator(".event-discovery__row").first()).toBeVisible();
    expect(tileRequested).toBe(false);

    await page.getByRole("button", { name: "Map", exact: true }).click();
    await expect(loadingMap).toBeVisible();
    await expect.poll(() => tileRequested).toBe(true);
    await expect(loadingMap).toBeVisible();
  } finally {
    release();
  }

  await expect(loadingMap).toBeHidden({ timeout: 12_000 });
  await expect(page.locator(".maplibregl-canvas")).toBeVisible();
});

test("desktop tile failure gates entry but a resized phone can open its list", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await injectCatalogue(page);
  await page.route(isBackgroundTile, (route) =>
    route.fulfill({ status: 503, body: "Temporary tile failure" }),
  );

  await page.goto("/");
  await expect(page.locator("#experience-intro")).toBeVisible();
  await expect(
    page
      .locator("#experience-intro")
      .getByRole("button", { name: "Try again", exact: true }),
  ).toBeVisible();
  await expect(entryButton(page)).toBeHidden();
  await expect(page.locator("#map-brand")).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(entryButton(page)).toBeEnabled();
  await entryButton(page).click();
  await expect(page.locator(".event-discovery__row").first()).toBeVisible();
  await expect(page.locator(".maplibregl-canvas")).toHaveCount(0);
});

test("compact map retries after a WebGL initialization failure", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await injectCatalogue(page);
  await page.addInitScript(() => {
    window.blockWebglForStartupTest = true;
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, ...options) {
      if (kind === "webgl2" && window.blockWebglForStartupTest) return null;
      return getContext.call(this, kind, ...options);
    };
  });

  await page.goto("/");
  await entryButton(page).click();
  await page.getByRole("button", { name: "Map", exact: true }).click();
  const map = page.locator("#event-discovery-map");
  await expect(map.getByRole("alert")).toContainText("WebGL2");
  await expect(page.locator(".maplibregl-canvas")).toHaveCount(0);

  await page.evaluate(() => {
    window.blockWebglForStartupTest = false;
  });
  await map.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-map-state",
    "available",
    { timeout: 15_000 },
  );
  await expect(page.locator(".maplibregl-canvas")).toBeVisible();
});
