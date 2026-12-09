import assert from "node:assert/strict";
import test from "node:test";
import { parse } from "@loaders.gl/core";
import { Tiles3DLoader } from "@loaders.gl/3d-tiles";
import {
  createCompatibleTiles3DLoader,
  CompatibleTiles3DLoader,
  bridgeTilesetError,
} from "../map-layers/compatible-tiles3d-loader.js";
const bytes = (root) =>
  new TextEncoder().encode(
    JSON.stringify({
      asset: { version: "1.0" },
      root: {
        boundingVolume: { region: [0, 0, 1, 1, 0, 1] },
        geometricError: 0,
        refine: "ADD",
        ...root,
      },
    }),
  ).buffer;
const url =
  "https://local.example/api/snapshot/assets/current/tileset.json?metadata=1";
const options = { "3d-tiles": { isTileset: true } };

test("real pinned parser resolves relative, root absolute, absolute HTTP and queried tile references by standard URL rules", async () => {
  for (const [uri, expected] of [
    [
      "geometry/tile.b3dm",
      "https://local.example/api/snapshot/assets/current/geometry/tile.b3dm",
    ],
    [
      "/optimized-tiles/releases/f78fec19bcb1956c/1/2/3_0.b3dm",
      "https://local.example/optimized-tiles/releases/f78fec19bcb1956c/1/2/3_0.b3dm",
    ],
    [
      "https://local.example/geometry/tile.b3dm?release=x",
      "https://local.example/geometry/tile.b3dm?release=x",
    ],
    [
      "geometry/tile.b3dm?release=x#fragment",
      "https://local.example/api/snapshot/assets/current/geometry/tile.b3dm?release=x#fragment",
    ],
  ]) {
    const result = await CompatibleTiles3DLoader.parse(
      bytes({ content: { uri } }),
      options,
      { url },
    );
    assert.equal(result.root.contentUrl, expected);
    assert.equal(result.root.id, expected);
    assert.equal(result.root.type, "scenegraph");
    assert.equal(result.root.content.uri, uri);
    assert.equal(result.loader, CompatibleTiles3DLoader);
  }
});

test("external nested tilesets retain the compatible loader and resolve from their own JSON URL", async () => {
  const first = await CompatibleTiles3DLoader.parse(
    bytes({
      children: [
        {
          geometricError: 0,
          content: { uri: "nested/tileset.json?version=2" },
        },
      ],
    }),
    options,
    { url },
  );
  const nested = first.root.children[0];
  assert.equal(nested.type, "json");
  assert.equal(
    nested.contentUrl,
    "https://local.example/api/snapshot/assets/current/nested/tileset.json?version=2",
  );
  const second = await first.loader.parse(
    bytes({ content: { uri: "../geometry/tile.b3dm?x=2" } }),
    options,
    { url: nested.contentUrl },
  );
  assert.equal(
    second.root.contentUrl,
    "https://local.example/api/snapshot/assets/current/geometry/tile.b3dm?x=2",
  );
  assert.equal(second.loader, CompatibleTiles3DLoader);
});

test("JSON normalization actually executes through core worker-enabled dispatch", async () => {
  let calls = 0;
  const loader = createCompatibleTiles3DLoader({
    ...Tiles3DLoader,
    worker: true,
    parse: async (...args) => {
      calls++;
      return Tiles3DLoader.parse(...args);
    },
  });
  const response = new Response(
    bytes({ content: { uri: "/geometry/tile.b3dm?q=1" } }),
    { headers: { "content-type": "application/json" } },
  );
  Object.defineProperty(response, "url", { value: url });
  const result = await parse(response, loader, { worker: true, ...options });
  assert.equal(loader.worker, false);
  assert.equal(calls, 1);
  assert.equal(
    result.root.contentUrl,
    "https://local.example/geometry/tile.b3dm?q=1",
  );
  assert.equal(result.loader, loader);
});

test("binary parsing delegates original bytes, options, context and result unchanged", async () => {
  const input = new Uint8Array([1, 2, 3]).buffer,
    settings = { draco: { workerUrl: "/draco-worker.js" } },
    context = { url: "https://local.example/tile.b3dm?x=1" },
    opaque = { type: "scenegraph", geometryBytes: input };
  const loader = createCompatibleTiles3DLoader({
    parse: async (data, options, ctx) => {
      assert.equal(data, input);
      assert.equal(options, settings);
      assert.equal(ctx, context);
      return opaque;
    },
  });
  assert.equal(await loader.parse(input, settings, context), opaque);
});

test("actual Tileset3D error signature reaches the existing error handler", () => {
  const errors = [];
  const callback = bridgeTilesetError((error) => errors.push(error));
  callback({ id: "tile" }, "malformed B3DM", "https://local.example/tile.b3dm");
  assert.equal(errors[0].message, "malformed B3DM");
  const original = new Error("codec failed");
  callback({}, original);
  assert.equal(errors[1], original);
});

test("binary query text cannot select JSON parsing and codec settings stay intact", async () => {
  const data = new Uint8Array([1, 2, 3]).buffer;
  const draco = { workerUrl: "/draco-worker.js" };
  const options = { "3d-tiles": { isTileset: "auto", loadGLTF: true }, draco };
  const context = {
    url: "https://local.example/tile.b3dm?receipt=source.json",
  };
  const result = {};
  const loader = createCompatibleTiles3DLoader({
    parse: async (actual, settings, ctx) => {
      assert.equal(actual, data);
      assert.equal(ctx, context);
      assert.equal(settings.draco, draco);
      assert.deepEqual(settings["3d-tiles"], {
        isTileset: false,
        loadGLTF: true,
      });
      return result;
    },
  });
  assert.equal(await loader.parse(data, options, context), result);
  assert.equal(options["3d-tiles"].isTileset, "auto");
});

test("preload forwards only valid configured constructor fields and preserves inherited headers", async () => {
  const headers = { authorization: "offline-test-only" },
    draco = { workerUrl: "/draco-worker.js" };
  const config = {
    tileset: {
      maxRequests: 12,
      throttleRequests: true,
      maximumMemoryUsage: undefined,
      viewDistanceScale: 1,
      updateTransforms: true,
      maximumScreenSpaceError: 4,
      onTileLoad: () => {},
    },
    draco,
  };
  let calls = 0;
  const loader = createCompatibleTiles3DLoader({
    preload: async (url, options) => {
      assert.equal(url, "/tileset.json");
      assert.equal(options, config);
      calls++;
      return { headers, customDefault: "retained" };
    },
  });
  const result = await loader.preload("/tileset.json", config);
  assert.equal(calls, 1);
  assert.equal(result.headers, headers);
  assert.equal(result.customDefault, "retained");
  assert.deepEqual(
    Object.keys(result).sort(),
    [
      "customDefault",
      "headers",
      "maxRequests",
      "maximumScreenSpaceError",
      "throttleRequests",
      "updateTransforms",
      "viewDistanceScale",
    ].sort(),
  );
  assert.equal(result.maxRequests, 12);
  assert.equal(config.draco, draco);
  assert.deepEqual(
    await CompatibleTiles3DLoader.preload("/tileset.json", {
      tileset: {
        maxRequests: 1.5,
        maximumMemoryUsage: NaN,
        viewDistanceScale: 0,
        maximumScreenSpaceError: -1,
        throttleRequests: "true",
        updateTransforms: null,
      },
    }),
    {},
  );
});
