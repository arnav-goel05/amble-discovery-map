// Offline basemap rendering must not change the geometry release being tested.
// Only the explicit checked-in geometry fixture selects its unversioned paths.
export function selectBuildingAssetUrls({
  release,
  snapshot = null,
  activeMetadata = null,
  geometryFixture = false,
  regionalBackground = false,
}) {
  const snapshotBackground = activeMetadata?.backgroundTilesetRef;
  const backgroundIndex =
    regionalBackground && snapshotBackground
      ? `${snapshotBackground}${snapshotBackground.includes("?") ? "&" : "?"}backgroundIndex=regional-v2`
      : snapshotBackground;
  return {
    background:
      snapshot?.backgroundTilesetUrl ??
      (geometryFixture
        ? "/optimized-tiles/tileset.json"
        : (backgroundIndex ?? release.background.tilesetUrl)),
    overlays:
      snapshot?.poiTilesetUrl ??
      (geometryFixture
        ? "/poi-tiles/event-venues/tileset.json"
        : (activeMetadata?.tilesetRef ?? release.overlays.tilesetUrl)),
  };
}
