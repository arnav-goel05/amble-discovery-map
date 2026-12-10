import assert from "node:assert/strict";
import test from "node:test";
import { selectBuildingAssetUrls } from "../activity-scenes/building-asset-selection.js";
const release = {
  background: {
    tilesetUrl:
      "optimized-tiles/releases/verified/tileset.json?buildingRelease=verified",
  },
  overlays: {
    tilesetUrl:
      "poi-tiles/releases/verified/tileset.json?buildingRelease=verified",
  },
};
test("offline basemap alone retains the pinned production geometry release", () => {
  assert.deepEqual(selectBuildingAssetUrls({ release, offlineBasemap: true }), {
    background: release.background.tilesetUrl,
    overlays: release.overlays.tilesetUrl,
  });
});
test("only the explicit geometry fixture selects fixture asset paths", () => {
  assert.deepEqual(
    selectBuildingAssetUrls({ release, geometryFixture: true }),
    {
      background: "/optimized-tiles/tileset.json",
      overlays: "/poi-tiles/event-venues/tileset.json",
    },
  );
});
test("staged candidate URLs override release and fixture selection", () => {
  for (const geometryFixture of [true, false])
    assert.deepEqual(
      selectBuildingAssetUrls({
        release,
        geometryFixture,
        snapshot: {
          backgroundTilesetUrl: "/staged/background.json",
          poiTilesetUrl: "/staged/pois.json",
        },
      }),
      { background: "/staged/background.json", overlays: "/staged/pois.json" },
    );
});
test("active snapshot overlay reference is retained while background release stays pinned", () => {
  assert.deepEqual(
    selectBuildingAssetUrls({
      release,
      activeMetadata: {
        tilesetRef: "/api/snapshot/assets/active/tileset.json",
      },
    }),
    {
      background: release.background.tilesetUrl,
      overlays: "/api/snapshot/assets/active/tileset.json",
    },
  );
});

test("normal active snapshot selects both immutable geometry layers", () => {
  const activeMetadata = {
    backgroundTilesetRef: "/api/snapshot/assets/new/background-tileset.json",
    tilesetRef: "/api/snapshot/assets/new/tileset.json",
  };
  assert.deepEqual(selectBuildingAssetUrls({ release, activeMetadata }), {
    background: activeMetadata.backgroundTilesetRef,
    overlays: activeMetadata.tilesetRef,
  });
  assert.deepEqual(
    selectBuildingAssetUrls({
      release,
      activeMetadata,
      regionalBackground: true,
    }),
    {
      background: `${activeMetadata.backgroundTilesetRef}?backgroundIndex=regional-v2`,
      overlays: activeMetadata.tilesetRef,
    },
  );
});
