import { expect, test } from "playwright/test";

test("untrusted source attribution cannot invoke MapLibre HTML rendering or replace safe attribution links", async ({
  page,
}) => {
  await page.addInitScript(() => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = {
      pois: [],
      landmarks: [],
      backgroundTilesetUrl: "poi-tiles/wisma-geylang-serai/tileset.json",
      poiTilesetUrl: "poi-tiles/event-venues/tileset.json",
    };
    globalThis.__attributionPayloadExecuted = false;
  });
  // No service requests are required to exercise the attribution boundary.
  await page.route("**/api/**", (route) => route.abort("blockedbyclient"));
  await page.goto("/?emptyApprovedSnapshot");
  await expect(page.locator("body")).toHaveAttribute(
    "data-map-initialized",
    "true",
  );
  // The product no longer mounts this retained control. Exercise its security
  // boundary in isolation rather than restoring the removed production UI.
  await page.evaluate(async () => {
    const { addMapGuidanceControls } =
      await import("/activity-scenes/map-guidance-controls.js");
    addMapGuidanceControls(window._map);
  });
  await expect(page.locator(".map-attribution-button")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Boolean(window._map?.isStyleLoaded())))
    .toBe(true);
  await page.evaluate(async () => {
    const map = window._map;
    map.addSource("malicious-attribution-fixture", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
      attribution:
        '<details open onload="window.__attributionPayloadExecuted=true" ontoggle="window.__attributionPayloadExecuted=true"><img src="/attribution-probe.invalid" onerror="window.__attributionPayloadExecuted=true">Injected attribution sentinel</details>',
    });
    map.addLayer({
      id: "malicious-attribution-fixture",
      type: "fill",
      source: "malicious-attribution-fixture",
      paint: { "fill-opacity": 0 },
    });
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  await page
    .getByRole("button", { name: "Map information and attribution" })
    .click();
  const attribution = page.locator("#map-attribution-details");
  await expect(attribution).toBeVisible();
  await expect(page.locator(".maplibregl-ctrl-attrib")).toHaveCount(0);
  await expect(
    page.getByText("Injected attribution sentinel", { exact: false }),
  ).toHaveCount(0);
  await expect(page.locator('[src="/attribution-probe.invalid"]')).toHaveCount(
    0,
  );
  expect(
    await page.evaluate(() => globalThis.__attributionPayloadExecuted),
  ).toBe(false);
  expect(
    await attribution.locator("a").evaluateAll((links) =>
      links.map((link) => ({
        text: link.textContent,
        href: link.href,
        rel: link.rel,
      })),
    ),
  ).toEqual([
    {
      text: "OpenStreetMap",
      href: "https://www.openstreetmap.org/copyright",
      rel: "noopener noreferrer",
    },
    {
      text: "CARTO",
      href: "https://carto.com/attributions",
      rel: "noopener noreferrer",
    },
    {
      text: "SLA",
      href: "https://www.sla.gov.sg/",
      rel: "noopener noreferrer",
    },
    {
      text: "OneMap",
      href: "https://www.onemap.gov.sg/legal/termsofuse.html",
      rel: "noopener noreferrer",
    },
  ]);
});
