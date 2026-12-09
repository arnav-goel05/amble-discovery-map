import assert from "node:assert/strict";
import test from "node:test";
import { Tile3DLayer } from "@deck.gl/geo-layers";
import { WebMercatorViewport } from "@deck.gl/core";
import { CompatibleTile3DLayer } from "../map-layers/compatible-tile3d-layer.js";
import { CompatibleTiles3DLoader } from "../map-layers/compatible-tiles3d-loader.js";

async function orderedLoad(update, tilesetOptions = {}) {
  let release, fetched;
  const fetching = new Promise((resolve) => {
    fetched = resolve;
  });
  const response = new Promise((resolve) => {
    release = resolve;
  });
  const viewport = new WebMercatorViewport({
    id: "map",
    width: 1440,
    height: 900,
    longitude: 103.8515235,
    latitude: 1.2902844,
    zoom: 17.2,
    pitch: 45,
  });
  const state = {
    tileset3d: null,
    layerMap: {},
    activeViewports: { map: viewport },
    lastUpdatedViewports: null,
  };
  const layer = {
    state,
    context: { timeline: {} },
    internalState: {},
    props: {
      data: "http://offline.invalid/tileset.json",
      opacity: 0.001,
      loader: CompatibleTiles3DLoader,
      loadOptions: {
        tileset: tilesetOptions,
        fetch: async () => {
          fetched();
          return response;
        },
      },
      onTilesetLoad: (t) => {
        t._loadTiles = () => {
          t.__firstTraversal ??= {
            requests: t._requestScheduler.props.maxRequests,
            memory: t.maximumMemoryUsage,
            screenSpaceError: t.options.maximumScreenSpaceError,
          };
        };
      },
      onTileLoad: () => {},
    },
    setState(value) {
      Object.assign(state, value);
    },
    setChangeFlags() {
      throw Error("Equal camera must not reflag");
    },
    setNeedsUpdate() {
      throw Error("Equal camera must not reflag");
    },
    _onTileLoad() {},
    _onTileUnload() {},
    _updateTileset: update,
  };
  const loading = CompatibleTile3DLayer.prototype._loadTileset.call(
    layer,
    layer.props.data,
  );
  await fetching;
  Tile3DLayer.prototype.updateState.call(layer, {
    props: layer.props,
    oldProps: layer.props,
    changeFlags: { viewportChanged: true },
  });
  assert.deepEqual(state.activeViewports, {});
  assert.equal(state.lastUpdatedViewports.map, viewport);
  const res = new Response(
    JSON.stringify({
      asset: { version: "1.0" },
      root: {
        boundingVolume: {
          region: [
            1.812527695762618, 0.0224929789008368, 1.812575008481753,
            0.022568345862037, 0, 115.4761186895448,
          ],
        },
        geometricError: 0,
        refine: "REPLACE",
        content: { uri: "never-loaded.b3dm" },
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
  Object.defineProperty(res, "url", { value: layer.props.data });
  release(res);
  await loading;
  await state.tileset3d.tilesetInitializationPromise;
  await Promise.resolve();
  Tile3DLayer.prototype.activateViewport.call(layer, viewport);
  return state.tileset3d;
}

test("installed SDK stalls with consumed initial viewport; compatible layer traverses without camera movement", async () => {
  const original = await orderedLoad(Tile3DLayer.prototype._updateTileset);
  const fixed = await orderedLoad(
    CompatibleTile3DLayer.prototype._updateTileset,
  );
  try {
    assert.equal(original.frameNumber, 0);
    assert.equal(original._requestedTiles.length, 0);
    assert.equal(fixed.frameNumber, 1);
    assert.equal(fixed._requestedTiles.length, 1);
  } finally {
    original.destroy();
    fixed.destroy();
  }
});

test("ordinary and already-traversed calls preserve the exact viewport input", () => {
  const previous = { old: { id: "old" } },
    current = { new: { id: "new" } };
  for (const [frame, input, expected] of [
    [0, current, current],
    [1, {}, null],
    [0, {}, previous],
  ]) {
    const actual = [];
    const layer = {
      props: { opacity: 0.001 },
      state: {
        tileset3d: { frameNumber: frame, update: (v) => actual.push(v) },
        lastUpdatedViewports: previous,
      },
      context: { timeline: {} },
      setState() {},
    };
    CompatibleTile3DLayer.prototype._updateTileset.call(layer, input);
    if (expected === null) assert.equal(actual.length, 0);
    else assert.deepEqual(actual, [Object.values(expected)]);
  }
});

test("bootstrap never activates hidden, transparent, paused or unremembered views", () => {
  for (const overrides of [
    { props: { visible: false, opacity: 1 } },
    { props: { opacity: 0 } },
    { options: { loadTiles: false } },
    { previous: null },
    { previous: {} },
    { context: {} },
  ]) {
    let updates = 0;
    const layer = {
      props: overrides.props ?? { opacity: 0.001 },
      state: {
        tileset3d: {
          frameNumber: 0,
          options: overrides.options ?? {},
          update: () => {
            updates++;
          },
        },
        lastUpdatedViewports: Object.hasOwn(overrides, "previous")
          ? overrides.previous
          : { map: { id: "map" } },
      },
      context: overrides.context ?? { timeline: {} },
      setState() {},
    };
    CompatibleTile3DLayer.prototype._updateTileset.call(layer, {});
    assert.equal(updates, 0);
  }
});

test("actual first scheduler enforces 12 requests and actual cache uses configured 256MiB", async () => {
  const tileset = await orderedLoad(
    CompatibleTile3DLayer.prototype._updateTileset,
    {
      throttleRequests: true,
      maxRequests: 12,
      maximumMemoryUsage: 256,
      maximumScreenSpaceError: 4,
      viewDistanceScale: 1,
      updateTransforms: true,
    },
  );
  try {
    assert.equal(tileset.frameNumber, 1);
    assert.deepEqual(tileset.__firstTraversal, {
      requests: 12,
      memory: 256,
      screenSpaceError: 4,
    });
    assert.equal(tileset._requestScheduler.props.maxRequests, 12);
    assert.equal(tileset.options.maximumScreenSpaceError, 4);
    assert.equal(tileset.maximumMemoryUsage, 256);
    const scheduler = tileset._requestScheduler,
      started = [];
    const requests = Array.from({ length: 13 }, (_, id) =>
      scheduler.scheduleRequest({ id }).then((handle) => {
        started.push(handle);
        return handle;
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(started.length, 12);
    assert.equal(scheduler.activeRequestCount, 12);
    assert.equal(scheduler.requestQueue.length, 1);
    for (const handle of [...started]) handle.done();
    const handles = await Promise.all(requests);
    for (const handle of handles) handle.done();
    const tile = {};
    tileset._cache.add(tileset, tile);
    tileset._cache.reset();
    tileset.gpuMemoryUsageInBytes = 64 * 1024 ** 2;
    let evictions = 0;
    tileset._cache.unloadTiles(tileset, () => {
      evictions++;
    });
    assert.equal(evictions, 0, "64MiB must fit the configured 256MiB cache");
    tileset.gpuMemoryUsageInBytes = 300 * 1024 ** 2;
    tileset._cache.unloadTiles(tileset, () => {
      evictions++;
      tileset.gpuMemoryUsageInBytes -= 64 * 1024 ** 2;
    });
    assert.equal(
      evictions,
      1,
      "cache evicts above its actual configured bound",
    );
  } finally {
    tileset.destroy();
  }
});

test("undefined background memory retains installed default 32MiB", async () => {
  const tileset = await orderedLoad(
    CompatibleTile3DLayer.prototype._updateTileset,
    { maximumMemoryUsage: undefined },
  );
  try {
    assert.equal(tileset._requestScheduler.props.maxRequests, 64);
    assert.equal(tileset.options.maximumMemoryUsage, 32);
    assert.equal(tileset.maximumMemoryUsage, 32);
  } finally {
    tileset.destroy();
  }
});
