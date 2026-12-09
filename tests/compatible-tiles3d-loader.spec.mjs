import { expect, test } from "playwright/test";
import fs from "node:fs";

const fixture = JSON.parse(
  fs.readFileSync(
    new URL("./fixtures/geometry-release/manifest.json", import.meta.url),
  ),
);
const background = Buffer.from(fixture.objects[0].base64, "base64");
const overlay = Buffer.from(fixture.objects[2].base64, "base64");
const bounds = {
  region: [
    (103.853 * Math.PI) / 180,
    (1.285 * Math.PI) / 180,
    (103.859 * Math.PI) / 180,
    (1.289 * Math.PI) / 180,
    0,
    80,
  ],
};
const tileset = (uri) => ({
  asset: { version: "1.0" },
  geometricError: 0,
  root: {
    boundingVolume: bounds,
    geometricError: 0,
    refine: "ADD",
    content: { uri },
  },
});

async function geometryRoutes(page, { corrupt = false, gate = null } = {}) {
  const requested = [];
  await page.route(/^https?:/, async (route) => {
    const url = new URL(route.request().url());
    if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
      await route.abort();
      return;
    }
    const json = async (data) => {
      if (gate) await gate;
      return route.fulfill({ json: data });
    };
    if (url.pathname === "/optimized-tiles/tileset.json")
      return json(tileset("/loader-fixture/background.b3dm?revision=approved"));
    if (url.pathname === "/poi-tiles/event-venues/tileset.json")
      return json(
        tileset(`${url.origin}/loader-fixture/nested.json?revision=approved`),
      );
    if (url.pathname === "/loader-fixture/nested.json")
      return json(tileset("overlay.b3dm?revision=approved"));
    if (url.pathname.startsWith("/loader-fixture/")) {
      requested.push(
        url.pathname + "?revision=" + url.searchParams.get("revision"),
      );
      return route.fulfill({
        contentType: "application/octet-stream",
        body: corrupt
          ? Buffer.from("invalid tile")
          : url.pathname.includes("background")
            ? background
            : overlay,
      });
    }
    return route.continue();
  });
  return requested;
}

test("both real geometry layers load root-absolute and nested absolute queried content", async ({
  page,
}) => {
  const requested = await geometryRoutes(page);
  await page.goto("/#15.3/1.285844/103.857897/-30/45");
  await expect
    .poll(() =>
      page.evaluate(() => Number(document.body.dataset.tileLoadCount || 0)),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.evaluate(() => Number(document.body.dataset.poiTileLoadCount || 0)),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Number(document.body.dataset.backgroundViewReadyTileCount || 0),
      ),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Number(document.body.dataset.poiViewReadyTileCount || 0),
      ),
    )
    .toBeGreaterThan(0);
  expect(
    await page.evaluate(() =>
      window._map.__deck.layerManager
        .getLayers()
        .filter((layer) =>
          ["buildings-3d", "event-venues-3d"].includes(layer.id),
        )
        .map((layer) => ({
          id: layer.id,
          requests: layer.state.tileset3d._requestScheduler.props.maxRequests,
          memory: layer.state.tileset3d.maximumMemoryUsage,
          configuredMemory: layer.state.tileset3d.options.maximumMemoryUsage,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ),
  ).toEqual([
    { id: "buildings-3d", requests: 12, memory: 192, configuredMemory: 192 },
    { id: "event-venues-3d", requests: 12, memory: 256, configuredMemory: 256 },
  ]);
  expect(requested).toContain(
    "/loader-fixture/background.b3dm?revision=approved",
  );
  expect(requested).toContain("/loader-fixture/overlay.b3dm?revision=approved");
  expect(
    await page.evaluate(
      () =>
        Number(document.body.dataset.tileErrorCount || 0) +
        Number(document.body.dataset.poiTileErrorCount || 0),
    ),
  ).toBe(0);
});

test("malformed binary content reaches existing background and POI error counters", async ({
  page,
}) => {
  await geometryRoutes(page, { corrupt: true });
  await page.goto("/#15.3/1.285844/103.857897/-30/45");
  await expect
    .poll(() =>
      page.evaluate(() => Number(document.body.dataset.tileErrorCount || 0)),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.evaluate(() => Number(document.body.dataset.poiTileErrorCount || 0)),
    )
    .toBeGreaterThan(0);
});

test("metadata arriving after viewport consumption bootstraps both layers without moving camera", async ({
  page,
}) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await geometryRoutes(page, { gate });
  await page.goto("/#15.3/1.285844/103.857897/-30/45", {
    waitUntil: "domcontentloaded",
  });
  await expect(page.locator("body")).toHaveAttribute(
    "data-map-initialized",
    "true",
  );
  await page.evaluate(async () => {
    const { CompatibleTiles3DLoader } =
      await import("/map-layers/compatible-tiles3d-loader.js");
    const original = CompatibleTiles3DLoader.parse;
    globalThis.__consumedMetadataViewports = [];
    CompatibleTiles3DLoader.parse = async function (...args) {
      const result = await original.apply(this, args);
      if (result?.root) {
        for (const layer of window._map.__deck.layerManager.getLayers()) {
          if (
            !["buildings-3d", "event-venues-3d"].includes(layer.id) ||
            layer.state.tileset3d
          )
            continue;
          const viewport = layer.context.viewport;
          if (!viewport) throw Error("Missing real initial viewport");
          layer.state.activeViewports = { [viewport.id]: viewport };
          // Force the installed lifecycle order at the metadata promise boundary.
          layer.updateState({
            props: layer.props,
            oldProps: layer.props,
            changeFlags: { viewportChanged: true },
          });
          if (Object.keys(layer.state.activeViewports).length)
            throw Error("Viewport was not consumed");
          globalThis.__consumedMetadataViewports.push(layer.id);
        }
      }
      return result;
    };
  });
  release();
  await expect
    .poll(() =>
      page.evaluate(() => Number(document.body.dataset.tileLoadCount || 0)),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.evaluate(() => Number(document.body.dataset.poiTileLoadCount || 0)),
    )
    .toBeGreaterThan(0);
  expect(
    await page.evaluate(() =>
      [...new Set(globalThis.__consumedMetadataViewports)].sort(),
    ),
  ).toEqual(["buildings-3d", "event-venues-3d"]);
  expect(await page.evaluate(() => location.hash)).toBe(
    "#15.3/1.285844/103.857897/-30/45",
  );
});
