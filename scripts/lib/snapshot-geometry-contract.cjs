"use strict";

const HASH = /^[a-f0-9]{64}$/;
const GEOMETRY_PATH = /^geometry\/([a-f0-9]{64})\.b3dm$/;
const MAX_ASSETS = 65536;
const MAX_BYTES = 128 * 1024 * 1024;
const fail = (message) => {
  const error = new Error(message);
  error.code = "snapshot_geometry_invalid";
  throw error;
};

function safeSnapshotGeometryReference(reference) {
  return typeof reference === "string" && GEOMETRY_PATH.test(reference);
}

function validateSnapshotGeometryReferences(manifest) {
  const fields = ["backgroundTilesetRef", "geometryAssetsRef"];
  const present = fields.filter((field) => manifest[field] !== undefined);
  if (!present.length) return false;
  if (present.length !== fields.length)
    fail("Background tileset and geometry inventory must be declared together");
  for (const field of fields) {
    const value = manifest[field];
    if (
      typeof value !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*\.json$/.test(value) ||
      value.split("/").some((part) => !part || part === "." || part === "..")
    )
      fail(`Invalid ${field}`);
  }
  const metadataRefs = [
    manifest.landmarksRef,
    manifest.poisRef,
    manifest.tilesetRef,
    manifest.eventsRef,
    manifest.activitiesRef,
    manifest.internalEventsRef,
    ...fields.map((field) => manifest[field]),
  ].filter(Boolean);
  if (new Set(metadataRefs).size !== metadataRefs.length)
    fail("Snapshot geometry references must be distinct metadata artifacts");
  return true;
}

function validateSnapshotGeometryInventory(inventory, { snapshotId } = {}) {
  if (
    !inventory ||
    typeof inventory !== "object" ||
    Array.isArray(inventory) ||
    inventory.schemaVersion !== "snapshot-geometry-assets-v1" ||
    typeof inventory.snapshotId !== "string" ||
    !inventory.snapshotId ||
    (snapshotId !== undefined && inventory.snapshotId !== snapshotId) ||
    !Array.isArray(inventory.assets) ||
    inventory.assets.length > MAX_ASSETS
  )
    fail("Snapshot geometry inventory identity/schema is invalid");
  const seen = new Set();
  for (const asset of inventory.assets) {
    if (
      !asset ||
      typeof asset !== "object" ||
      Array.isArray(asset) ||
      !safeSnapshotGeometryReference(asset.path) ||
      !HASH.test(asset.sha256 ?? "") ||
      asset.path !== `geometry/${asset.sha256}.b3dm` ||
      !Number.isSafeInteger(asset.bytes) ||
      asset.bytes < 28 ||
      asset.bytes > MAX_BYTES ||
      seen.has(asset.path)
    )
      fail("Snapshot geometry inventory asset is unsafe or duplicated");
    seen.add(asset.path);
  }
  return inventory;
}

function geometryAssetForReference(inventory, reference) {
  if (!safeSnapshotGeometryReference(reference)) return null;
  return inventory?.assets?.find((asset) => asset.path === reference) ?? null;
}

function validateSnapshotGeometryTilesets(
  inventory,
  tilesets,
  { baseReleaseId } = {},
) {
  validateSnapshotGeometryInventory(inventory);
  if (
    !Array.isArray(tilesets) ||
    tilesets.length !== 2 ||
    !/^[a-f0-9]{16}$/.test(baseReleaseId ?? "")
  )
    fail(
      "Snapshot geometry requires paired descriptors and a pinned base release",
    );
  const declared = new Set(inventory.assets.map((asset) => asset.path));
  const base = new RegExp(
    `^/optimized-tiles/releases/${baseReleaseId}/(?:[0-9]+/)+[0-9]+_[0-9]+\\.b3dm$`,
  );
  const overlay = new RegExp(
    `^/poi-tiles/releases/${baseReleaseId}/content/[a-f0-9]{64}\\.b3dm$`,
  );
  const queue = tilesets.map((tileset) => tileset?.root);
  let nodes = 0;
  while (queue.length) {
    const tile = queue.pop();
    if (
      !tile ||
      typeof tile !== "object" ||
      Array.isArray(tile) ||
      ++nodes > 262144
    )
      fail("Invalid snapshot tileset graph");
    if (tile.children !== undefined && !Array.isArray(tile.children))
      fail("Invalid snapshot tileset children");
    if (tile.contents !== undefined && !Array.isArray(tile.contents))
      fail("Invalid snapshot tile contents");
    for (const content of [tile.content, ...(tile.contents ?? [])]) {
      if (!content) continue;
      const reference = content.uri ?? content.url;
      if (
        content.uri !== undefined &&
        content.url !== undefined &&
        content.uri !== content.url
      )
        fail("Snapshot tile content has conflicting references");
      if (
        typeof reference !== "string" ||
        (!declared.has(reference) &&
          !base.test(reference) &&
          !overlay.test(reference))
      )
        fail(
          "Snapshot tile content is not declared geometry or a pinned base asset",
        );
    }
    queue.push(...(tile.children ?? []));
  }
  return tilesets;
}

module.exports = {
  validateSnapshotGeometryTilesets,
  validateSnapshotGeometryReferences,
  validateSnapshotGeometryInventory,
  safeSnapshotGeometryReference,
  geometryAssetForReference,
};
