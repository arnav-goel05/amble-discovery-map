import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import {
  approvedSnapshot,
  temporaryState,
} from "./helpers/baseline-fixtures.mjs";
import {
  computeSnapshotContentHash,
  hashBuffer,
  writeActiveSnapshotPointer,
} from "../scripts/lib/approved-snapshot.mjs";
const require = createRequire(import.meta.url);
const {
  approvedSnapshotApiPlugin,
} = require("../scripts/approved-snapshot-api-plugin.cjs");

export function writeGeometrySnapshot(root, id) {
  const padJson = (value, offset = 0, alignment = 8) => {
    const json = Buffer.from(JSON.stringify(value));
    return Buffer.concat([
      json,
      Buffer.alloc(
        (alignment - ((offset + json.length) % alignment)) % alignment,
        32,
      ),
    ]);
  };
  const feature = padJson({ BATCH_LENGTH: 0 }, 28);
  const gltf = padJson(
    { asset: { version: "2.0" }, extras: { fixture: id } },
    0,
    4,
  );
  const glb = Buffer.alloc(20 + gltf.length);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(gltf.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  gltf.copy(glb, 20);
  const header = Buffer.alloc(28);
  header.write("b3dm");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + feature.length + glb.length, 8);
  header.writeUInt32LE(feature.length, 12);
  const bytes = Buffer.concat([header, feature, glb]);
  const sha256 = hashBuffer(bytes);
  const geometryPath = `geometry/${sha256}.b3dm`;
  const tile = {
    asset: { version: "1.0" },
    geometricError: 0,
    root: {
      boundingVolume: { region: [1.8, 0.02, 1.81, 0.03, 0, 20] },
      geometricError: 0,
      content: { uri: geometryPath },
    },
  };
  const activities = {
    schemaVersion: "1.0",
    snapshotId: id,
    generatedAt: "2026-07-14T00:00:00.000Z",
    counts: {
      activities: 0,
      sessions: 0,
      venueGroups: 0,
      sourceOffers: 0,
      mappedActivities: 0,
      offMapActivities: 0,
    },
    records: [],
  };
  const artifacts = {
    "activities.json": JSON.stringify(activities),
    "landmarks.json": "[]",
    "pois.json": "[]",
    "tileset.json": JSON.stringify(tile),
    "background-tileset.json": JSON.stringify(tile),
    "geometry-assets.json": JSON.stringify({
      schemaVersion: "snapshot-geometry-assets-v1",
      snapshotId: id,
      assets: [{ path: geometryPath, sha256, bytes: bytes.length }],
    }),
    [geometryPath]: bytes,
  };
  const directory = path.join(root, "data/snapshots", id);
  const hashes = {};
  for (const [reference, content] of Object.entries(artifacts)) {
    const file = path.join(directory, reference);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    if (!reference.endsWith(".b3dm")) hashes[reference] = hashBuffer(content);
  }
  const base = approvedSnapshot({
    snapshotId: id,
    activitiesRef: "activities.json",
    landmarksRef: "landmarks.json",
    poisRef: "pois.json",
    tilesetRef: "tileset.json",
    backgroundTilesetRef: "background-tileset.json",
    geometryAssetsRef: "geometry-assets.json",
    artifactHashes: hashes,
  });
  const manifest = { ...base, contentHash: computeSnapshotContentHash(base) };
  const manifestPath = path.join(directory, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return { manifestPath, manifest, geometryPath, bytes };
}

test("active snapshot API exposes exact immutable geometry and switches only with pointer", async () => {
  const state = temporaryState();
  const first = writeGeometrySnapshot(state.root, "geometry-first");
  const second = writeGeometrySnapshot(state.root, "geometry-second");
  const activate = (fixture) =>
    writeActiveSnapshotPointer({
      root: state.root,
      snapshotId: fixture.manifest.snapshotId,
      manifestPath: fixture.manifestPath,
    });
  activate(first);
  const plugin = approvedSnapshotApiPlugin({ root: state.root });
  const server = http.createServer((request, response) =>
    plugin.middleware(request, response, () => {
      response.statusCode = 404;
      response.end();
    }),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const metadata = (await (await fetch(`${origin}/api/snapshot`)).json())
      .data;
    const prefix = "/api/snapshot/assets/geometry-first/";
    assert.equal(
      metadata.backgroundTilesetRef,
      `${prefix}background-tileset.json`,
    );
    assert.equal(metadata.tilesetRef, `${prefix}tileset.json`);
    for (const ref of [metadata.backgroundTilesetRef, metadata.tilesetRef]) {
      const result = await fetch(origin + ref);
      assert.equal(result.status, 200);
      assert.equal((await result.json()).root.content.uri, first.geometryPath);
    }
    const url = origin + prefix + first.geometryPath;
    const full = await fetch(url);
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), first.bytes);
    const etag = full.headers.get("etag");
    assert.equal(
      full.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    const suffix = await fetch(url, { headers: { range: "bytes=-4" } });
    assert.equal(suffix.status, 206);
    assert.deepEqual(
      Buffer.from(await suffix.arrayBuffer()),
      first.bytes.subarray(-4),
    );
    const ignored = await fetch(url, {
      headers: { range: "bytes=2-5", "if-range": '"different"' },
    });
    assert.equal(ignored.status, 200);
    assert.deepEqual(Buffer.from(await ignored.arrayBuffer()), first.bytes);
    const partial = await fetch(url, { headers: { range: "bytes=2-5" } });
    assert.equal(partial.status, 206);
    assert.deepEqual(
      Buffer.from(await partial.arrayBuffer()),
      first.bytes.subarray(2, 6),
    );
    assert.equal(
      (await fetch(url, { headers: { range: "bytes=999999-" } })).status,
      416,
    );
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(
      (await fetch(url, { headers: { "if-none-match": etag } })).status,
      304,
    );
    assert.equal(
      (await fetch(origin + prefix + "geometry/" + "0".repeat(64) + ".b3dm"))
        .status,
      404,
    );
    assert.equal(
      (await fetch(origin + prefix + "geometry-assets.json")).status,
      404,
    );
    // Geometry admission verifies its own immutable manifest/inventory only;
    // unrelated large internal/catalogue payloads are not rehashed per tile.
    const catalogueFile = path.join(
      path.dirname(first.manifestPath),
      "activities.json",
    );
    const catalogueBytes = fs.readFileSync(catalogueFile);
    fs.writeFileSync(catalogueFile, "tampered catalogue");
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(`${origin}/api/snapshot`)).status, 500);
    fs.writeFileSync(catalogueFile, catalogueBytes);
    activate(second);
    const next = (await (await fetch(`${origin}/api/snapshot`)).json()).data;
    assert.match(next.backgroundTilesetRef, /geometry-second/);
    assert.match(next.tilesetRef, /geometry-second/);
    assert.equal((await fetch(url)).status, 404);
    // Reverting an activation restores the complete previous geometry pair.
    activate(first);
    const restored = (await (await fetch(`${origin}/api/snapshot`)).json())
      .data;
    assert.equal(restored.backgroundTilesetRef, metadata.backgroundTilesetRef);
    assert.equal(restored.tilesetRef, metadata.tilesetRef);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    state.cleanup();
  }
});

test(
  "normal app loads and refreshes both active geometry layers without injected snapshot",
  {
    skip: process.env.SKIP_EVENT_PIPELINE_BROWSER_TESTS === "1",
    timeout: 60000,
  },
  async () => {
    const { createServer } = await import("vite");
    const { chromium } = await import("playwright");
    const { fileURLToPath } = await import("node:url");
    const state = temporaryState();
    const first = writeGeometrySnapshot(state.root, "normal-first"),
      second = writeGeometrySnapshot(state.root, "normal-second");
    // Both descriptors are legitimate empty regional tilesets. Binary delivery is
    // exercised independently above; no production tile/cache/provider is needed.
    for (const fixture of [first, second]) {
      const directory = path.dirname(fixture.manifestPath);
      for (const reference of ["tileset.json", "background-tileset.json"]) {
        const tile = JSON.parse(
          fs.readFileSync(path.join(directory, reference), "utf8"),
        );
        delete tile.root.content;
        tile.root.children = [];
        const bytes = JSON.stringify(tile);
        fs.writeFileSync(path.join(directory, reference), bytes);
        fixture.manifest.artifactHashes[reference] = hashBuffer(bytes);
      }
      fixture.manifest.contentHash = computeSnapshotContentHash(
        fixture.manifest,
      );
      fs.writeFileSync(fixture.manifestPath, JSON.stringify(fixture.manifest));
    }
    const activate = (fixture) =>
      writeActiveSnapshotPointer({
        root: state.root,
        snapshotId: fixture.manifest.snapshotId,
        manifestPath: fixture.manifestPath,
      });
    activate(first);
    const {
      compactMapContextPlugin,
    } = require("../scripts/lib/compact-map-context.cjs");
    const server = await createServer({
      configFile: false,
      root: fileURLToPath(new URL("../", import.meta.url)),
      plugins: [
        approvedSnapshotApiPlugin({ root: state.root }),
        compactMapContextPlugin(),
      ],
      define: {
        "import.meta.env.VITE_AMBLE_E2E_OFFLINE_MAP": JSON.stringify("1"),
        "import.meta.env.VITE_AMBLE_E2E_GEOMETRY_FIXTURE": JSON.stringify("0"),
        "import.meta.env.VITE_AMBLE_E2E_BYPASS_INTRO": JSON.stringify("1"),
        "import.meta.env.VITE_LOCAL_BUILDING_ASSETS": JSON.stringify("0"),
      },
      server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
      logLevel: "error",
    });
    let browser;
    try {
      await server.listen();
      const origin = server.resolvedUrls.local[0];
      browser = await chromium.launch({
        headless: true,
        args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
      });
      const page = await browser.newPage();
      const errors = [];
      const requests = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", (route) =>
        route.request().url().startsWith(origin)
          ? route.continue()
          : route.abort(),
      );
      page.on("request", (request) => requests.push(request.url()));
      await page.goto(origin + "?rawTiles");
      await page.waitForFunction(() =>
        document.body.dataset.backgroundTilesetUrl?.includes("normal-first"),
      );
      assert.match(
        await page
          .locator("body")
          .getAttribute("data-poi-combined-tileset-url"),
        /normal-first/,
      );
      assert.equal(
        await page.evaluate(
          () => globalThis.__EVENT_PIPELINE_SNAPSHOT__ === undefined,
        ),
        true,
      );
      activate(second);
      await page.evaluate(() =>
        window.dispatchEvent(new Event("whats-here:snapshot-refresh")),
      );
      await page.waitForFunction(() =>
        document.body.dataset.backgroundTilesetUrl?.includes("normal-second"),
      );
      assert.match(
        await page
          .locator("body")
          .getAttribute("data-poi-combined-tileset-url"),
        /normal-second/,
      );
      assert.equal(
        await page.locator("body").getAttribute("data-snapshot-id"),
        "normal-second",
      );
      assert.ok(
        requests.some((url) =>
          url.includes("normal-first/background-tileset.json"),
        ),
      );
      assert.ok(
        requests.some((url) =>
          url.includes("normal-second/background-tileset.json"),
        ),
      );
      // An unavailable newly selected pointer cannot replace the visible geometry.
      fs.writeFileSync(
        path.join(state.root, "data/approved-snapshot.json"),
        JSON.stringify({
          schemaVersion: "1.0",
          snapshotId: "missing",
          manifestHash: "0".repeat(64),
        }),
      );
      await page.evaluate(() =>
        window.dispatchEvent(new Event("whats-here:snapshot-refresh")),
      );
      await page.waitForFunction(() => document.body.dataset.snapshotError);
      assert.match(
        await page.locator("body").getAttribute("data-background-tileset-url"),
        /normal-second/,
      );
      assert.match(
        await page
          .locator("body")
          .getAttribute("data-poi-combined-tileset-url"),
        /normal-second/,
      );
      activate(first);
      await page.evaluate(() =>
        window.dispatchEvent(new Event("whats-here:snapshot-refresh")),
      );
      await page.waitForFunction(() =>
        document.body.dataset.backgroundTilesetUrl?.includes("normal-first"),
      );
      assert.match(
        await page
          .locator("body")
          .getAttribute("data-poi-combined-tileset-url"),
        /normal-first/,
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      await server.close();
      state.cleanup();
    }
  },
);
