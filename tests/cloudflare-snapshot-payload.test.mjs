import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  buildCloudflareSnapshotPayload,
  assertCloudflareSnapshotPointer,
  parseVerifiedCloudflareJson,
} from "../scripts/lib/cloudflare-snapshot-payload.mjs";

test("Cloudflare generation rejects a pointer swap and JSON tampering after validation", () => {
  const bytes = Buffer.from('{"verified":true}');
  const hash = createHash("sha256").update(bytes).digest("hex");
  const active = { snapshotId: "verified-snapshot", manifestHash: hash };
  assert.doesNotThrow(() =>
    assertCloudflareSnapshotPointer(active, {
      schemaVersion: "1.0",
      ...active,
    }),
  );
  assert.throws(
    () =>
      assertCloudflareSnapshotPointer(active, {
        schemaVersion: "1.0",
        snapshotId: "new-zero-geometry-snapshot",
        manifestHash: "0".repeat(64),
      }),
    /pointer changed/,
  );
  assert.deepEqual(parseVerifiedCloudflareJson(bytes, hash), {
    verified: true,
  });
  assert.throws(
    () => parseVerifiedCloudflareJson(Buffer.from('{"verified":false}'), hash),
    /JSON changed/,
  );
});

test("cloud snapshot build preserves geometry JSON and plans R2 bytes without bundling them", () => {
  const sha256 = "a".repeat(64);
  const manifest = {
    snapshotId: "snapshot-new",
    landmarksRef: "landmarks.json",
    poisRef: "pois.json",
    tilesetRef: "tileset.json",
    backgroundTilesetRef: "background-tileset.json",
    geometryAssetsRef: "geometry-assets.json",
  };
  const assets = {
    "landmarks.json": [],
    "pois.json": [],
    "tileset.json": { root: {} },
    "background-tileset.json": { root: {} },
    "geometry-assets.json": {
      schemaVersion: "snapshot-geometry-assets-v1",
      snapshotId: manifest.snapshotId,
      assets: [{ path: `geometry/${sha256}.b3dm`, sha256, bytes: 100 }],
    },
  };
  const reads = [];
  const result = buildCloudflareSnapshotPayload({
    pointer: { snapshotId: manifest.snapshotId },
    manifest,
    readAsset(ref) {
      reads.push(ref);
      return assets[ref];
    },
  });
  assert.deepEqual(result.payload.assets, assets);
  assert.ok(reads.every((ref) => ref.endsWith(".json")));
  assert.deepEqual(result.geometryObjects, [
    {
      reference: `geometry/${sha256}.b3dm`,
      objectKey: `poi-tiles/snapshot-geometry/${sha256}.b3dm`,
      sha256,
      byteLength: 100,
    },
  ]);
  assets["geometry-assets.json"].snapshotId = "different-snapshot";
  assert.throws(
    () =>
      buildCloudflareSnapshotPayload({
        pointer: { snapshotId: manifest.snapshotId },
        manifest,
        readAsset: (ref) => assets[ref],
      }),
    /identity\/schema/,
  );
});
