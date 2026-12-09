import assert from "node:assert/strict";
import test from "node:test";
import { Tile3DLayer } from "@deck.gl/geo-layers";
import { CompatibleTile3DLayer } from "../map-layers/compatible-tile3d-layer.js";
import { CompatibleTiles3DLoader } from "../map-layers/compatible-tiles3d-loader.js";

function owner() {
  const region = [1.812, 0.022, 1.813, 0.023, 0, 80];
  const body = JSON.stringify({
    asset: { version: "1.0" },
    geometricError: 0,
    root: {
      boundingVolume: { region },
      geometricError: 0,
      children: Array.from({ length: 1200 }, (_, i) => ({
        boundingVolume: { region },
        geometricError: 0,
        content: { uri: `${i}.b3dm` },
      })),
    },
  });
  const loaded = [];
  const layer = {
    state: { activeViewports: {}, tileFadeFrame: null },
    props: {
      data: "http://offline.invalid/first.json",
      loader: CompatibleTiles3DLoader,
      loadOptions: {
        fetch: async (url) => {
          const response = new Response(body, {
            headers: { "content-type": "application/json" },
          });
          Object.defineProperty(response, "url", { value: url });
          return response;
        },
      },
      onTilesetLoad: (t) => loaded.push(t),
      onTileError: (e) => {
        throw e;
      },
    },
    _onTileLoad() {},
    _onTileUnload() {},
    _updateTileset() {},
    setState(value) {
      Object.assign(this.state, value);
    },
  };
  Object.setPrototypeOf(layer, CompatibleTile3DLayer.prototype);
  return { layer, loaded };
}
async function pendingTileset(layer) {
  const end = Date.now() + 2000;
  while (!layer.state.pendingTilesetLoad?.tileset) {
    if (Date.now() > end) throw Error("initialization did not begin");
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return layer.state.pendingTilesetLoad.tileset;
}

test("teardown during cooperative header initialization never publishes a partial tileset", async (t) => {
  t.mock.method(Tile3DLayer.prototype, "finalizeState", () => {});
  const { layer, loaded } = owner();
  const loading = layer._loadTileset(layer.props.data);
  const tileset = await pendingTileset(layer);
  layer.finalizeState();
  await loading;
  assert.equal(loaded.length, 0);
  assert.equal(layer.state.tileset3d, undefined);
  assert.equal(tileset.root, null);
});

test("a replacement metadata request cancels the old initialization before publication", async () => {
  const { layer, loaded } = owner();
  const first = layer._loadTileset(layer.props.data);
  const old = await pendingTileset(layer);
  layer.props = { ...layer.props, data: "http://offline.invalid/second.json" };
  const second = layer._loadTileset(layer.props.data);
  await Promise.all([first, second]);
  try {
    assert.equal(loaded.length, 1);
    assert.equal(old.root, null);
    assert.equal(
      layer.state.tileset3d.url,
      "http://offline.invalid/second.json",
    );
    assert.equal(layer.state.tileset3d.root.children.length, 1200);
  } finally {
    layer.state.tileset3d?.destroy();
  }
});
