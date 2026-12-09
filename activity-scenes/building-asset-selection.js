// Offline basemap rendering must not change the geometry release being tested.
// Only the explicit checked-in geometry fixture selects its unversioned paths.
export function selectBuildingAssetUrls({
  release,
  snapshot = null,
  activeMetadata = null,
  geometryFixture = false,
}) {
  return {
    background:
      snapshot?.backgroundTilesetUrl ??
      (geometryFixture
        ? "/optimized-tiles/tileset.json"
        : (activeMetadata?.backgroundTilesetRef ??
          release.background.tilesetUrl)),
    overlays:
      snapshot?.poiTilesetUrl ??
      (geometryFixture
        ? "/poi-tiles/event-venues/tileset.json"
        : (activeMetadata?.tilesetRef ?? release.overlays.tilesetUrl)),
  };
}
