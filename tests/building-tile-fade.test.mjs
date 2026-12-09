import assert from "node:assert/strict";
import test from "node:test";
import { Tile3DLayer } from "@deck.gl/geo-layers";
import { Tile3D, TILE_TYPE } from "@loaders.gl/tiles";
import { CompatibleTile3DLayer } from "../map-layers/compatible-tile3d-layer.js";

function harness(t, duration = 250) {
  let now = 0;
  let frame = null;
  const cancelled = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "requestAnimationFrame", (callback) => {
    frame = callback;
    return 42;
  });
  t.mock.method(globalThis, "cancelAnimationFrame", (id) => cancelled.push(id));
  const makeLayer = (props) => ({
    props,
    state: { scenegraph: {} },
    clone: (update) => makeLayer({ ...props, ...update }),
  });
  const owner = {
    props: { tileFadeDuration: duration, visible: true, onTileUnload() {} },
    state: {},
    _getSubLayer: (tile) => makeLayer({ tile, opacity: 0.3 }),
    getSubLayers: () =>
      owner.live ??
      Object.values(owner.state.layerMap)
        .map(({ layer }) => layer)
        .filter(Boolean),
    getCurrentLayer: () => owner.current ?? owner,
    setState() {},
    setNeedsUpdate() {},
  };
  Object.setPrototypeOf(owner, CompatibleTile3DLayer.prototype);
  CompatibleTile3DLayer.prototype.initializeState.call(owner);
  owner.state.tileset3d = { tiles: [], destroy() {} };
  return {
    owner,
    cancelled,
    tile(id, parent = null) {
      const tile = {
        id,
        selected: true,
        content: {},
        parent,
        viewportIds: ["test"],
      };
      owner.state.tileset3d.tiles.push(tile);
      return tile;
    },
    render: () => CompatibleTile3DLayer.prototype.renderLayers.call(owner),
    time: (value) => {
      while (now + 50 < value) {
        now += 50;
        CompatibleTile3DLayer.prototype.renderLayers.call(owner);
      }
      now = value;
    },
    jump: (value) => {
      now = value;
    },
    tick: () => {
      const callback = frame;
      frame = null;
      callback();
    },
  };
}

// Node has no browser animation API. Supply test-local placeholders for mocks.
globalThis.requestAnimationFrame ??= () => {};
globalThis.cancelAnimationFrame ??= () => {};

test("new tiles fade independently; camera reselection preserves cached opacity", (t) => {
  const h = harness(t);
  const first = h.tile("cached");
  assert.equal(h.render()[0].props.opacity, 0);
  h.time(125);
  assert.equal(h.render()[0].props.opacity, 0.3 * 0.875);
  h.time(250);
  assert.equal(h.render()[0].props.opacity, 0.3);
  const fresh = h.tile("new");
  assert.deepEqual(
    h.render().map((layer) => layer.props.opacity),
    [0.3, 0],
  );
  first.selected = false;
  h.render();
  first.selected = true;
  h.time(500);
  assert.deepEqual(
    h.render().map((layer) => layer.props.opacity),
    [0.3, 0.3],
  );
  // The immutable tile identity has already been displayed, even after eviction.
  fresh.content = {};
  delete h.owner.state.layerMap.new;
  assert.equal(h.render()[1].props.opacity, 0.3);
});

test("REPLACE children hand off from a previously displayed parent without a transparent gap", (t) => {
  const h = harness(t);
  const parent = h.tile("parent");
  h.render();
  h.time(500);
  h.render();
  parent.selected = false;
  h.tile("child", parent);
  assert.equal(h.render()[1].props.opacity, 0.3);
});

test("an evicted REPLACE parent still prevents its replacement fading through an empty frame", (t) => {
  const h = harness(t);
  const parent = h.tile("parent");
  h.render();
  h.time(500);
  h.render();
  parent.selected = false;
  // Tileset3D unloads unselected cache entries before Deck renders the new set.
  parent.content = null;
  h.tile("child", parent);
  assert.equal(h.render()[1].props.opacity, 0.3);
});

test("zooming out to an unseen coarse model preserves coverage from evicted fine models", (t) => {
  const h = harness(t);
  const coarse = h.tile("coarse");
  coarse.selected = false;
  const fine = h.tile("fine", coarse);
  h.render();
  h.time(500);
  h.render();
  fine.selected = false;
  fine.content = null;
  coarse.selected = true;
  assert.equal(h.render()[0].props.opacity, 0.3);
});

test("evicted displayed geometry remains drawn until its replacement is GPU-ready, then hands off atomically", (t) => {
  const h = harness(t);
  const parent = h.tile("displayed-parent");
  h.owner.live = h.render();
  h.time(500);
  h.owner.live = h.render();
  h.render();
  parent.selected = false;
  parent.content = null;
  Tile3DLayer.prototype._onTileUnload.call(h.owner, parent);
  h.tile("staged-child", parent);
  const drawn = (layers) =>
    layers
      .filter((layer) =>
        h.owner.filterSubLayer({ layer, viewport: { id: "test" } }),
      )
      .map((layer) => layer.props.tile.id);
  const staged = h.render();
  assert.deepEqual(drawn(staged), ["displayed-parent"]);
  h.owner.live = staged;
  assert.deepEqual(drawn(h.render()), ["staged-child"]);
  h.owner.live = h.render();
  h.render();
  assert.equal(h.owner.state.presentedLayers.size, 1);
});

test("a new SDK traversal frame cannot hide the last published selection", (t) => {
  const h = harness(t);
  const tile = h.tile("published");
  const tileset = h.owner.state.tileset3d;
  tileset._frameNumber = 1;
  tile.tileset = tileset;
  tile._selectedFrame = 1;
  Object.defineProperty(
    tile,
    "selected",
    Object.getOwnPropertyDescriptor(Tile3D.prototype, "selected"),
  );
  tileset.selectedTiles = [tile];
  h.render();
  h.time(500);
  const drawn = () =>
    h
      .render()
      .filter((layer) =>
        h.owner.filterSubLayer({ layer, viewport: { id: "test" } }),
      );
  assert.equal(drawn().length, 1);
  tileset._frameNumber = 2;
  assert.equal(
    tile.selected,
    false,
    "actual SDK getter changes before publication",
  );
  assert.equal(drawn().length, 1, "committed coverage must remain visible");
  tileset.selectedTiles = [];
  assert.equal(
    drawn().length,
    0,
    "a completed empty selection releases coverage",
  );
});

test("new GPU tile creation is spread across frames without rebuilding resident layers", (t) => {
  const h = harness(t);
  delete h.owner._getSubLayer;
  let builds = 0;
  h.owner._make3DModelLayer = (tile) => {
    builds++;
    const make = (props) => ({
      props,
      clone: (update) => make({ ...props, ...update }),
    });
    return make({ tile, opacity: 0.3 });
  };
  for (let i = 0; i < 5; i++) h.tile(`new-${i}`).type = TILE_TYPE.SCENEGRAPH;
  assert.equal(h.render().length, 2);
  assert.equal(builds, 2);
  h.tick();
  assert.equal(h.render().length, 4);
  assert.equal(builds, 4);
  h.tick();
  assert.equal(h.render().length, 5);
  assert.equal(builds, 5);
});

test("a whole sibling replacement group stays behind its old coverage while GPU work is spread over frames", (t) => {
  const h = harness(t);
  const parent = h.tile("coarse");
  h.owner.live = h.render();
  h.time(500);
  h.owner.live = h.render();
  h.render();
  parent.selected = false;
  parent.content = null;
  Tile3DLayer.prototype._onTileUnload.call(h.owner, parent);
  delete h.owner._getSubLayer;
  let builds = 0;
  h.owner._make3DModelLayer = (tile) => {
    builds++;
    const make = (props) => ({
      props,
      state: { scenegraph: {} },
      clone: (update) => make({ ...props, ...update }),
    });
    return make({ tile, opacity: 0.3 });
  };
  for (let i = 0; i < 3; i++)
    h.tile(`fine-${i}`, parent).type = TILE_TYPE.SCENEGRAPH;
  const drawn = (layers) =>
    layers
      .filter((layer) =>
        h.owner.filterSubLayer({ layer, viewport: { id: "test" } }),
      )
      .map((layer) => layer.props.tile.id);
  let staged = h.render();
  assert.equal(builds, 2);
  assert.deepEqual(drawn(staged), ["coarse"]);
  h.owner.live = staged;
  h.tick();
  staged = h.render();
  assert.equal(builds, 3);
  assert.deepEqual(drawn(staged), ["coarse"]);
  h.owner.live = staged;
  h.tick();
  assert.deepEqual(drawn(h.render()), ["fine-0", "fine-1", "fine-2"]);
  assert.equal(h.owner.state.fallbackTiles.size, 0);
});

test("a slow GPU frame cannot skip a new tile's entire fade", (t) => {
  const h = harness(t);
  h.tile("cold-upload");
  h.render();
  h.jump(1500);
  const opacity = h.render()[0].props.opacity;
  assert.ok(opacity > 0 && opacity < 0.3);
});

test("leaving during a fade does not restart it when cached content returns", (t) => {
  const h = harness(t);
  const tile = h.tile("quick-revisit");
  h.render();
  h.time(50);
  h.render();
  tile.selected = false;
  h.render();
  tile.selected = true;
  assert.equal(h.render()[0].props.opacity, 0.3);
});

test("reduced motion skips fades; pending frames follow Deck's current owner and are cancelled on teardown", (t) => {
  const h = harness(t, 0);
  h.tile("reduced-motion");
  assert.equal(h.render()[0].props.opacity, 0.3);
  assert.equal(h.owner.state.tileFadeFrame, null);
  h.owner.props.tileFadeDuration = 250;
  h.tile("animated");
  h.render();
  let updates = 0;
  h.owner.current = {
    state: h.owner.state,
    setState() {},
    setNeedsUpdate() {
      updates++;
    },
  };
  h.tick();
  assert.equal(updates, 1);
  assert.equal(h.owner.state.tileFadeFrame, null);
  h.render();
  t.mock.method(Tile3DLayer.prototype, "finalizeState", () => {});
  CompatibleTile3DLayer.prototype.finalizeState.call(h.owner);
  assert.deepEqual(h.cancelled, [42]);
});
