import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import contract from "../scripts/lib/snapshot-geometry-contract.cjs";
import {
  approvedSnapshot,
  temporaryState,
} from "./helpers/baseline-fixtures.mjs";
import {
  activateStagedSnapshot,
  computeSnapshotContentHash,
  hashBuffer,
  loadApprovedSnapshot,
  resolveActiveSnapshotAsset,
  stageImmutableSnapshot,
  writeActiveSnapshotPointer,
} from "../scripts/lib/approved-snapshot.mjs";

function fixture(t) {
  const state = temporaryState("snapshot-geometry-");
  t.after(state.cleanup);
  const binary = Buffer.alloc(52);
  binary.write("b3dm");
  binary.writeUInt32LE(1, 4);
  binary.writeUInt32LE(binary.length, 8);
  binary.write("glTF", 28);
  binary.writeUInt32LE(2, 32);
  binary.writeUInt32LE(24, 36);
  binary.writeUInt32LE(4, 40);
  binary.writeUInt32LE(0x4e4f534a, 44);
  binary.write("{}  ", 48);
  const sha256 = hashBuffer(binary),
    assetPath = `geometry/${sha256}.b3dm`,
    sourcePath = path.join(state.root, "source.b3dm");
  fs.writeFileSync(sourcePath, binary);
  const snapshot = approvedSnapshot({
    snapshotId: "geometry-one",
    landmarksRef: "landmarks.json",
    poisRef: "pois.json",
    tilesetRef: "tileset.json",
    eventsRef: "events.json",
    backgroundTilesetRef: "background-tileset.json",
    geometryAssetsRef: "geometry-assets.json",
  });
  const descriptor = JSON.stringify({
    asset: { version: "1.0" },
    root: { children: [] },
  });
  const args = {
    root: state.root,
    snapshot,
    artifacts: {
      "landmarks.json": "[]",
      "pois.json": "[]",
      "events.json": "[]",
      "tileset.json": descriptor,
      "background-tileset.json": descriptor,
    },
    geometryAssets: [
      { path: assetPath, sourcePath, sha256, bytes: binary.length },
    ],
    commitEligibility: { eligible: true },
  };
  return { ...state, args, binary, assetPath, sha256 };
}

test("new geometry is verified at publication and serves only its pinned inventory entries", (t) => {
  const f = fixture(t),
    staged = stageImmutableSnapshot(f.args);
  const { active } = activateStagedSnapshot({ root: f.root, staged });
  assert.ok(
    active.publicRefs.backgroundTileset.endsWith("/background-tileset.json"),
  );
  assert.equal(active.geometryInventory.assets.length, 1);
  assert.deepEqual(
    fs.readFileSync(
      resolveActiveSnapshotAsset({
        root: f.root,
        snapshotId: active.snapshotId,
        reference: f.assetPath,
        active,
      }),
    ),
    f.binary,
  );
  for (const reference of [
    "geometry/unknown.b3dm",
    `geometry/${"a".repeat(64)}.b3dm`,
    "../source.b3dm",
    "geometry-assets.json",
    "source.b3dm",
  ])
    assert.throws(() =>
      resolveActiveSnapshotAsset({
        root: f.root,
        snapshotId: active.snapshotId,
        reference,
        active,
      }),
    );
  assert.throws(
    () =>
      resolveActiveSnapshotAsset({
        root: f.root,
        snapshotId: active.snapshotId,
        reference: f.assetPath,
        active: { ...active },
      }),
    /not verified/,
  );
});

test("metadata loading and asset resolution never read geometry bytes again", (t) => {
  const f = fixture(t),
    staged = stageImmutableSnapshot(f.args);
  activateStagedSnapshot({ root: f.root, staged });
  const original = fs.readFileSync;
  let binaryReads = 0;
  fs.readFileSync = function (file, ...args) {
    if (String(file).endsWith(".b3dm")) {
      binaryReads++;
      throw new Error("Unexpected binary read");
    }
    return original.call(this, file, ...args);
  };
  try {
    const active = loadApprovedSnapshot({ root: f.root });
    resolveActiveSnapshotAsset({
      root: f.root,
      snapshotId: active.snapshotId,
      reference: f.assetPath,
      active,
    });
    assert.equal(binaryReads, 0);
  } finally {
    fs.readFileSync = original;
  }
});

test("same-length post-verification binary drift cannot activate", (t) => {
  const f = fixture(t),
    staged = stageImmutableSnapshot(f.args),
    file = path.join(staged.snapshotDirectory, f.assetPath);
  const changed = Buffer.from(f.binary);
  changed[changed.length - 1] ^= 1;
  fs.writeFileSync(file, changed);
  assert.throws(
    () => activateStagedSnapshot({ root: f.root, staged }),
    /changed after publication/,
  );
  assert.equal(
    fs.existsSync(path.join(f.root, "data/approved-snapshot.json")),
    false,
  );
});

test("a missing or changed inventory fails normal loading", (t) => {
  const f = fixture(t),
    staged = stageImmutableSnapshot(f.args);
  activateStagedSnapshot({ root: f.root, staged });
  const inventoryPath = path.join(
      staged.snapshotDirectory,
      "geometry-assets.json",
    ),
    original = fs.readFileSync(inventoryPath);
  fs.writeFileSync(inventoryPath, "{}");
  assert.throws(() => loadApprovedSnapshot({ root: f.root }), /hash mismatch/);
  fs.rmSync(inventoryPath);
  assert.throws(
    () => loadApprovedSnapshot({ root: f.root }),
    /artifact is missing/,
  );
  fs.writeFileSync(inventoryPath, original);
  const active = loadApprovedSnapshot({ root: f.root });
  fs.rmSync(path.join(staged.snapshotDirectory, f.assetPath));
  assert.throws(() =>
    resolveActiveSnapshotAsset({
      root: f.root,
      snapshotId: active.snapshotId,
      reference: f.assetPath,
      active,
    }),
  );
});

test("malicious inventory paths, mismatched hashes, duplicate entries and partial contract are rejected", (t) => {
  const f = fixture(t),
    asset = { path: f.assetPath, sha256: f.sha256, bytes: f.binary.length };
  const inventory = (assets) => ({
    schemaVersion: "snapshot-geometry-assets-v1",
    snapshotId: "geometry-one",
    assets,
  });
  for (const candidate of [
    "../private.b3dm",
    "/geometry/a.b3dm",
    `geometry/%2e%2e/${f.sha256}.b3dm`,
    `geometry\\${f.sha256}.b3dm`,
    `geometry/${f.sha256}.b3dm?x=1`,
  ])
    assert.throws(() =>
      contract.validateSnapshotGeometryInventory(
        inventory([{ ...asset, path: candidate }]),
      ),
    );
  assert.throws(() =>
    contract.validateSnapshotGeometryInventory(
      inventory([{ ...asset, sha256: "a".repeat(64) }]),
    ),
  );
  assert.throws(() =>
    contract.validateSnapshotGeometryInventory(inventory([asset, asset])),
  );
  assert.throws(() =>
    contract.validateSnapshotGeometryReferences({
      backgroundTilesetRef: "background.json",
    }),
  );
  assert.throws(() =>
    stageImmutableSnapshot({
      ...f.args,
      geometryAssets: [{ ...f.args.geometryAssets[0], sha256: "a".repeat(64) }],
    }),
  );
});

test("requested binary symlinks and stale trusted handles cannot expose other files", (t) => {
  const f = fixture(t),
    staged = stageImmutableSnapshot(f.args);
  activateStagedSnapshot({ root: f.root, staged });
  const active = loadApprovedSnapshot({ root: f.root }),
    file = path.join(staged.snapshotDirectory, f.assetPath);
  fs.rmSync(file);
  fs.symlinkSync(path.join(f.root, "source.b3dm"), file);
  assert.throws(
    () =>
      resolveActiveSnapshotAsset({
        root: f.root,
        snapshotId: active.snapshotId,
        reference: f.assetPath,
        active,
      }),
    /symlink/,
  );
  const manifestPath = path.join(staged.snapshotDirectory, "manifest.json"),
    manifest = JSON.parse(fs.readFileSync(manifestPath));
  manifest.publishedAt = "2026-07-15T00:00:00.000Z";
  manifest.contentHash = computeSnapshotContentHash(manifest);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  writeActiveSnapshotPointer({
    root: f.root,
    snapshotId: active.snapshotId,
    manifestPath,
  });
  assert.throws(
    () =>
      resolveActiveSnapshotAsset({
        root: f.root,
        snapshotId: active.snapshotId,
        reference: "tileset.json",
        active,
      }),
    /no longer selects/,
  );
});

test("paired descriptors admit only declared geometry and exact pinned base paths", (t) => {
  const f = fixture(t),
    inventory = {
      schemaVersion: "snapshot-geometry-assets-v1",
      snapshotId: "geometry-one",
      assets: [{ path: f.assetPath, sha256: f.sha256, bytes: f.binary.length }],
    };
  const releaseId = "f78fec19bcb1956c",
    descriptor = (uri) => ({ root: { content: { uri } } }),
    empty = { root: { children: [] } };
  for (const uri of [
    f.assetPath,
    `/optimized-tiles/releases/${releaseId}/4/0/0_5.b3dm`,
    `/poi-tiles/releases/${releaseId}/content/${f.sha256}.b3dm`,
  ])
    assert.doesNotThrow(() =>
      contract.validateSnapshotGeometryTilesets(
        inventory,
        [descriptor(uri), empty],
        { baseReleaseId: releaseId },
      ),
    );
  for (const uri of [
    `geometry/${"a".repeat(64)}.b3dm`,
    `/optimized-tiles/releases/${releaseId}/../private.b3dm`,
    `/optimized-tiles/releases/0000000000000000/4/0/0_5.b3dm`,
    `https://amblefinds.com/optimized-tiles/releases/${releaseId}/4/0/0_5.b3dm`,
    "/optimized-tiles/tileset.json",
    `${f.assetPath}?x=1`,
    "../private.json",
  ])
    assert.throws(() =>
      contract.validateSnapshotGeometryTilesets(
        inventory,
        [descriptor(uri), empty],
        { baseReleaseId: releaseId },
      ),
    );
  const bad = {
    ...f.args,
    artifacts: {
      ...f.args.artifacts,
      "tileset.json": JSON.stringify(
        descriptor("https://example.test/bad.b3dm"),
      ),
    },
  };
  assert.throws(() => stageImmutableSnapshot(bad), /not declared geometry/);
});
