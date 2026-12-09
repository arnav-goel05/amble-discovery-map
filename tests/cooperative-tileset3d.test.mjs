import assert from "node:assert/strict";
import test from "node:test";
import { Tileset3D } from "@loaders.gl/tiles";
import { CompatibleTiles3DLoader } from "../map-layers/compatible-tiles3d-loader.js";
import { CooperativeTileset3D } from "../map-layers/cooperative-tileset3d.js";

async function metadata(count) {
  const tile = (i) => ({
    boundingVolume: { region: [1.812, 0.022, 1.813, 0.023, 0, 80] },
    geometricError: 0,
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    content: { uri: `geometry/${i}.b3dm` },
  });
  return CompatibleTiles3DLoader.parse(
    new TextEncoder().encode(
      JSON.stringify({
        asset: { version: "1.0" },
        geometricError: 10,
        root: {
          ...tile("root"),
          geometricError: 10,
          refine: "REPLACE",
          children: Array.from({ length: count }, (_, i) => tile(i)),
        },
      }),
    ).buffer,
    { "3d-tiles": { isTileset: true } },
    { url: "https://offline.invalid/tileset.json" },
  );
}

function describe(root) {
  const records = [];
  const pending = [root];
  while (pending.length) {
    const tile = pending.pop();
    records.push({
      id: tile.id,
      url: tile.contentUrl,
      depth: tile.depth,
      parent: tile.parent?.id,
      transform: Array.from(tile.computedTransform),
      refine: tile.refine,
      center: Array.from(tile.boundingVolume.center),
    });
    pending.push(...tile.children);
  }
  return records;
}

test("large header trees yield actual browser task opportunities during construction", async () => {
  const json = await metadata(1200);
  let heartbeat = 0;
  const timer = setInterval(() => heartbeat++, 0);
  const tileset = new CooperativeTileset3D(json);
  try {
    await tileset.tilesetInitializationPromise;
    assert.ok(
      heartbeat > 0,
      "metadata initialization must not monopolize one task",
    );
    assert.equal(describe(tileset.root).length, 1201);
  } finally {
    clearInterval(timer);
    tileset.destroy();
  }
});

test("cooperative initialization preserves SDK hierarchy, transforms, bounds, URLs and statistics", async () => {
  const json = await metadata(4);
  const expected = new Tileset3D(json);
  const actual = new CooperativeTileset3D(json);
  try {
    await Promise.all([
      expected.tilesetInitializationPromise,
      actual.tilesetInitializationPromise,
    ]);
    assert.deepEqual(describe(actual.root), describe(expected.root));
    assert.deepEqual(
      Array.from(actual.cartographicCenter),
      Array.from(expected.cartographicCenter),
    );
    assert.equal(
      actual.stats.get("Tiles In Tileset(s)").count,
      expected.stats.get("Tiles In Tileset(s)").count,
    );
  } finally {
    expected.destroy();
    actual.destroy();
  }
});

test("destroying during initialization cancels remaining work without publishing a partial root", async () => {
  const tileset = new CooperativeTileset3D(await metadata(1200));
  tileset.destroy();
  await tileset.tilesetInitializationPromise;
  assert.equal(tileset.root, null);
});
