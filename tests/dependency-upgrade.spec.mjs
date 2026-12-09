import { expect, test } from "playwright/test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "vite";

const require = createRequire(import.meta.url);

test("patched MapLibre shares an antialiased WebGL2 context with both geometry layers", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/#15.3/1.285844/103.857897/-30/45");
  await expect(page.locator("body")).toHaveAttribute(
    "data-map-initialized",
    "true",
  );
  await expect(page.locator("body")).toHaveAttribute(
    "data-tileset-loaded",
    "true",
  );
  await expect(page.locator("body")).toHaveAttribute(
    "data-poi-combined-tileset-loaded",
    "true",
  );
  await expect(page.locator("body")).toHaveAttribute(
    "data-background-view-loaded",
    "true",
  );
  expect(
    await page.evaluate(() => {
      const map = window._map;
      const context = map.painter.context.gl;
      return {
        version: map.version,
        webgl2: context instanceof WebGL2RenderingContext,
        antialias: context.getContextAttributes().antialias,
        background: Boolean(map.getLayer("buildings-3d")),
        highlights: Boolean(map.getLayer("event-venues-3d")),
        backgroundDetail:
          document.body.dataset.backgroundCurrentMaximumScreenSpaceError,
        highlightDetail:
          document.body.dataset.poiCurrentMaximumScreenSpaceError,
      };
    }),
  ).toEqual({
    version: "6.4.1",
    webgl2: true,
    antialias: true,
    background: true,
    highlights: true,
    backgroundDetail: "8",
    highlightDetail: "4",
  });
  expect(errors).toEqual([]);
});

test("production MapLibre module worker parses a source using emitted assets", async ({
  page,
}) => {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "amble-map-worker-")),
  );
  const config = require("../vite.config.cjs");
  const packageDirectory = path.dirname(
    require.resolve("maplibre-gl/package.json"),
  );
  const mapModule = path.join(packageDirectory, "dist/maplibre-gl.mjs");
  const workerModule = path.join(
    packageDirectory,
    "dist/maplibre-gl-worker.mjs",
  );
  fs.writeFileSync(
    path.join(directory, "index.html"),
    '<style>body{margin:0}#map{width:400px;height:300px}</style><div id="map"></div><script type="module" src="/main.js"></script>',
  );
  fs.writeFileSync(
    path.join(directory, "main.js"),
    `
    import * as maplibre from ${JSON.stringify(mapModule)};
    import workerUrl from ${JSON.stringify(workerModule + "?worker&url")};
    import ${JSON.stringify(path.join(packageDirectory, "dist/maplibre-gl.css"))};
    maplibre.setWorkerUrl(workerUrl);
    window.workerUrl = workerUrl;
    window.mapErrors = [];
    const map = window.map = new maplibre.Map({
      container: 'map', attributionControl: false, canvasContextAttributes: {antialias: true},
      center: [103.85, 1.29], zoom: 14,
      style: {version: 8, sources: {points: {type: 'geojson', data: {
        type: 'FeatureCollection', features: [{type: 'Feature', properties: {identity: 'worker-proof'}, geometry: {type: 'Point', coordinates: [103.85, 1.29]}}]
      }}}, layers: [{id: 'points', type: 'circle', source: 'points', paint: {'circle-radius': 8}}]}
    });
    map.on('error', event => window.mapErrors.push(event.error.message));
    map.on('idle', () => {
      window.workerParsed = map.querySourceFeatures('points').some(feature => feature.properties.identity === 'worker-proof');
    });
  `,
  );
  let server;
  try {
    await build({
      root: directory,
      configFile: false,
      logLevel: "silent",
      worker: config.worker,
      build: { outDir: "dist" },
    });
    const output = path.join(directory, "dist");
    server = http.createServer((request, response) => {
      const pathname = new URL(request.url, "http://localhost").pathname;
      const filename = path.join(
        output,
        pathname === "/" ? "index.html" : pathname,
      );
      if (!filename.startsWith(output + path.sep) || !fs.existsSync(filename)) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader(
        "Content-Type",
        filename.endsWith(".js")
          ? "text/javascript"
          : filename.endsWith(".css")
            ? "text/css"
            : "text/html",
      );
      response.end(fs.readFileSync(filename));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const errors = [];
    const failedRequests = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("requestfailed", (request) => failedRequests.push(request.url()));
    await page.route(/^https?:/, (route) =>
      new URL(route.request().url()).origin === origin
        ? route.continue()
        : route.abort(),
    );
    await page.goto(origin);
    await expect
      .poll(() => page.evaluate(() => window.workerParsed === true))
      .toBe(true);
    const workerUrl = await page.evaluate(() => window.workerUrl);
    expect(workerUrl).toMatch(/^\/assets\/maplibre-gl-worker-[\w-]+\.js$/);
    expect((await page.request.get(origin + workerUrl)).status()).toBe(200);
    expect(await page.evaluate(() => window.mapErrors)).toEqual([]);
    expect(errors).toEqual([]);
    expect(failedRequests).toEqual([]);
  } finally {
    await page.goto("about:blank");
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
