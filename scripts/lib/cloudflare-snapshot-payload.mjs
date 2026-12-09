import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import buildingAssetRelease from "../../data/building-asset-release.json" with { type: "json" };
const require = createRequire(import.meta.url);
const {
  validatePublicActivityCatalogue,
} = require("./public-event-catalogue.cjs");
const {
  validateSnapshotGeometryReferences,
  validateSnapshotGeometryInventory,
  validateSnapshotGeometryTilesets,
} = require("./snapshot-geometry-contract.cjs");

export function assertCloudflareSnapshotPointer(active, pointer) {
  if (
    pointer.schemaVersion !== "1.0" ||
    pointer.snapshotId !== active.snapshotId ||
    pointer.manifestHash !== active.manifestHash
  )
    throw new Error(
      "Approved snapshot pointer changed during Cloudflare generation",
    );
}

export function parseVerifiedCloudflareJson(bytes, expectedHash) {
  if (
    !/^[a-f0-9]{64}$/.test(expectedHash ?? "") ||
    createHash("sha256").update(bytes).digest("hex") !== expectedHash
  )
    throw new Error(
      "Approved snapshot JSON changed during Cloudflare generation",
    );
  return JSON.parse(bytes.toString("utf8"));
}

// Keep binary geometry in R2; the Worker bundle contains only approved JSON.
export function buildCloudflareSnapshotPayload({
  pointer,
  manifest,
  readAsset,
}) {
  if (manifest.snapshotId !== pointer.snapshotId)
    throw new Error("Approved snapshot pointer and manifest do not match");
  const hasGeometry = validateSnapshotGeometryReferences(manifest);
  const references = [
    manifest.landmarksRef,
    manifest.poisRef,
    manifest.tilesetRef,
    ...(manifest.activitiesRef ? [manifest.activitiesRef] : []),
    ...(hasGeometry
      ? [manifest.backgroundTilesetRef, manifest.geometryAssetsRef]
      : []),
  ];
  const assets = Object.fromEntries(
    references.map((ref) => [ref, readAsset(ref)]),
  );
  if (manifest.activitiesRef)
    assets[manifest.activitiesRef] = validatePublicActivityCatalogue(
      assets[manifest.activitiesRef],
    );
  const inventory = hasGeometry
    ? validateSnapshotGeometryInventory(assets[manifest.geometryAssetsRef], {
        snapshotId: manifest.snapshotId,
      })
    : { assets: [] };
  if (
    hasGeometry &&
    (!assets[manifest.backgroundTilesetRef]?.root ||
      !assets[manifest.tilesetRef]?.root)
  )
    throw new Error("Snapshot geometry manifests are missing");
  if (hasGeometry)
    validateSnapshotGeometryTilesets(
      inventory,
      [assets[manifest.tilesetRef], assets[manifest.backgroundTilesetRef]],
      { baseReleaseId: buildingAssetRelease.releaseId },
    );
  return {
    payload: { pointer, manifest, assets },
    geometryObjects: inventory.assets.map((asset) => ({
      reference: asset.path,
      objectKey: `poi-tiles/snapshot-geometry/${asset.sha256}.b3dm`,
      sha256: asset.sha256,
      byteLength: asset.bytes,
    })),
  };
}
