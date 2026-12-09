import { expect, test } from "playwright/test";
import { installBrowserRenderGuard } from "./helpers/browser-render-guard.mjs";

const CAMERA = "#16.7/1.2864/103.858/0/45";

async function buildingState(page) {
  return page.evaluate(() => {
    const map = window._map;
    const layers = map?.__deck?.layerManager?.getLayers() ?? [];
    return ["buildings-3d", "event-venues-3d"].map((id) => {
      const layer = layers.find((entry) => entry.id === id);
      const selected =
        layer?.getSubLayers().filter((entry) => {
          const tile = entry.props.tile;
          return (
            tile &&
            layer.filterSubLayer({
              layer: entry,
              viewport: { id: tile.viewportIds[0] },
            })
          );
        }) ?? [];
      return {
        id,
        visible: layer?.props.visible,
        layout: map?.getLayer(id)
          ? (map.getLayoutProperty(id, "visibility") ?? "visible")
          : "missing",
        selected: selected.length,
        rendered: selected.filter((entry) => entry.props.opacity > 0).length,
      };
    });
  });
}

async function expectContinuous(page) {
  for (const layer of await buildingState(page)) {
    expect(layer.visible, layer.id).toBe(true);
    expect(layer.layout, layer.id).toBe("visible");
    expect(layer.rendered, layer.id).toBeGreaterThan(0);
  }
}

test("dragging, rotating, zooming and returning retain visible loaded buildings", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const guard = installBrowserRenderGuard(page);
  await page.addInitScript(() => {
    const samples = new Map();
    window.__buildingFadeSamples = samples;
    window.__invalidBuildingOpacities = [];
    const started = performance.now();
    const sample = () => {
      const layers = window._map?.__deck?.layerManager?.getLayers() ?? [];
      for (const layer of layers) {
        if (!["buildings-3d", "event-venues-3d"].includes(layer.id)) continue;
        if (layer.props.opacity < 0 || layer.props.opacity > 1)
          window.__invalidBuildingOpacities.push(layer.props.opacity);
        for (const child of layer.getSubLayers()) {
          const tile = child.props.tile;
          if (!tile?.selected || !tile.content || !layer.props.opacity)
            continue;
          const values = samples.get(tile.content) ?? [];
          const ratio = child.props.opacity / layer.props.opacity;
          if (values.length < 100 && values.at(-1) !== ratio)
            values.push(ratio);
          samples.set(tile.content, values);
        }
      }
      if (performance.now() - started < 30_000) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.goto(`/?performanceDiagnostics=1${CAMERA}`);
  await expect
    .poll(() => page.evaluate(() => document.body.dataset.experienceIntro), {
      timeout: 30_000,
    })
    .toMatch(/^(ready|skipped|complete)$/);
  const intro = page.getByRole("button", {
    name: "Let's explore",
    exact: true,
  });
  if (await intro.isVisible()) await intro.click();
  await expect
    .poll(() => page.evaluate(() => document.body.dataset.experienceIntro), {
      timeout: 20_000,
    })
    .toMatch(/^(skipped|complete)$/);
  await expect
    .poll(
      async () =>
        (await buildingState(page)).every((layer) => layer.rendered > 0),
      { timeout: 30_000 },
    )
    .toBe(true);
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            window._map?.__deck?.layerManager
              ?.getLayers()
              .find((layer) => layer.id === "buildings-3d")?.props.opacity,
        ),
      { timeout: 30_000 },
    )
    .toBeCloseTo(0.3, 3);
  const before = await page.evaluate(() => ({
    center: window._map.getCenter().toArray(),
    bearing: window._map.getBearing(),
    zoom: window._map.getZoom(),
  }));

  await page.mouse.move(640, 360);
  await page.mouse.down();
  for (let step = 1; step <= 6; step++) {
    await page.mouse.move(640 + step * 10, 360 + step * 3);
    await expectContinuous(page);
  }
  await page.mouse.up();
  expect(
    await page.evaluate(() => window._map.getCenter().toArray()),
  ).not.toEqual(before.center);

  await page.evaluate(() => {
    window._map.easeTo({
      bearing: window._map.getBearing() + 45,
      duration: 450,
    });
  });
  for (let frame = 0; frame < 12; frame++) {
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expectContinuous(page);
  }
  expect(await page.evaluate(() => window._map.getBearing())).not.toBe(
    before.bearing,
  );

  for (const name of ["Zoom in", "Zoom out"]) {
    const zoomBefore = await page.evaluate(() => window._map.getZoom());
    await page.evaluate((direction) => {
      if (direction === "Zoom in") window._map.zoomIn({ duration: 300 });
      else window._map.zoomOut({ duration: 300 });
    }, name);
    for (let frame = 0; frame < 8; frame++) {
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await expectContinuous(page);
    }
    const zoomAfter = await page.evaluate(() => window._map.getZoom());
    if (name === "Zoom in") expect(zoomAfter).toBeGreaterThan(zoomBefore);
    else expect(zoomAfter).toBeLessThan(zoomBefore);
  }
  // Revisit the original view: resident tile content must not fade a second time.
  const resident = await page.evaluate(() => {
    const layers = window._map.__deck.layerManager.getLayers();
    window.__continuityResidentTiles = layers
      .filter((layer) => ["buildings-3d", "event-venues-3d"].includes(layer.id))
      .flatMap((layer) => layer.getSubLayers())
      .filter((layer) => layer.props.tile?.selected)
      .map((layer) => layer.props.tile.content);
    return window.__continuityResidentTiles.length;
  });
  expect(resident).toBeGreaterThan(0);
  await page.evaluate((center) => {
    window._map.panTo(center, { duration: 300 });
  }, before.center);
  for (let frame = 0; frame < 12; frame++) {
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await expectContinuous(page);
  }
  expect(
    await page.evaluate(() => {
      const layers = window._map.__deck.layerManager.getLayers();
      const reused = layers
        .filter((layer) =>
          ["buildings-3d", "event-venues-3d"].includes(layer.id),
        )
        .flatMap((layer) =>
          layer
            .getSubLayers()
            .filter(
              (child) =>
                child.props.tile?.selected &&
                window.__continuityResidentTiles.includes(
                  child.props.tile.content,
                ),
            )
            .map((child) =>
              Math.abs(child.props.opacity - layer.props.opacity),
            ),
        );
      return reused.length > 0 && reused.every((delta) => delta < 0.00001);
    }),
  ).toBe(true);
  const fadeEvidence = await page.evaluate(() => ({
    samples: [...window.__buildingFadeSamples.values()],
    layers: window._map.__deck.layerManager
      .getLayers()
      .filter((layer) => ["buildings-3d", "event-venues-3d"].includes(layer.id))
      .map((layer) => ({
        id: layer.id,
        duration: layer.props.tileFadeDuration,
        frame: layer.state.tileFadeFrame,
      })),
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
  }));
  expect(
    fadeEvidence.samples.some(
      (values) =>
        values.some((ratio) => ratio > 0 && ratio < 0.99) &&
        values.some((ratio) => Math.abs(ratio - 1) < 0.00001),
    ),
    JSON.stringify(fadeEvidence),
  ).toBe(true);
  expect(await page.evaluate(() => window.__invalidBuildingOpacities)).toEqual(
    [],
  );
  guard.assertClean();
});
