import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { approvedSnapshot } from "./helpers/baseline-fixtures.mjs";
import {
  stageImmutableSnapshot,
  activateStagedSnapshot,
  resolveActiveSnapshotAsset,
} from "../scripts/lib/approved-snapshot.mjs";
import {
  prepareSnapshotGeometry,
  loadPreparedSnapshotGeometry,
} from "../scripts/lib/event-pipeline/snapshot-geometry-producer.mjs";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof value === "object" && !Buffer.isBuffer(value)
      ? JSON.stringify(value)
      : value,
  );
  return file;
};
const tile = (tag) => {
  const text = JSON.stringify({
    asset: { version: "2.0" },
    extras: { fixtureTag: tag },
  });
  const json = Buffer.from(text + " ".repeat((4 - (text.length % 4)) % 4));
  const glb = Buffer.alloc(20 + json.length);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(json.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  json.copy(glb, 20);
  const header = Buffer.alloc(28);
  header.write("b3dm");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + glb.length, 8);
  return Buffer.concat([header, glb]);
};
const node = (uri) => ({
  boundingVolume: { region: [0, 0, 1, 1, 0, 1] },
  geometricError: 0,
  content: { uri },
});
function fixture(t) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "snapshot-geometry-producer-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runDir = path.join(root, "outputs/run-fixture"),
    assetsRoot = path.join(runDir, "frontend/assets"),
    releaseId = "1111111111111111";
  const background = {
    asset: { version: "1.0" },
    root: {
      boundingVolume: { region: [0, 0, 1, 1, 0, 1] },
      geometricError: 1,
      children: [node("5/18/3_0.b3dm"), node("6/38/5_0.b3dm")],
    },
  };
  const manifest = write(
    path.join(root, `optimized-tiles/releases/${releaseId}/tileset.json`),
    background,
  );
  const releasePath = write(
    path.join(root, "outputs/fixture-render-release.json"),
    {
      releaseId,
      background: {
        tilesetUrl: `optimized-tiles/releases/${releaseId}/tileset.json`,
        manifestSha256: sha(fs.readFileSync(manifest)),
      },
    },
  );
  // Legacy mutable hierarchy omits restored source nodes. It must never be used.
  write(path.join(root, "optimized-tiles/tileset.json"), {
    asset: { version: "1.0" },
    root: node("9/9/9_0.b3dm"),
  });
  write(path.join(assetsRoot, "optimized-tiles/5/18/3_0.b3dm"), tile(1));
  const overlayPath = path.join(
    assetsRoot,
    "public/poi-tiles/event-venues/tileset.json",
  );
  write(overlayPath, {
    asset: { version: "1.0" },
    root: node("../fixture/tileset.json"),
  });
  const transform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1];
  write(path.join(root, "public/poi-tiles/fixture/tileset.json"), {
    asset: { version: "1.0" },
    root: { ...node("fragment.b3dm"), transform, refine: "ADD" },
  });
  write(path.join(root, "public/poi-tiles/fixture/fragment.b3dm"), tile(2));
  return { root, runDir, assetsRoot, releasePath, manifest, transform };
}

test("pinned render hierarchy restores omitted legacy nodes and leaves unchanged nodes on the exact immutable release", async (t) => {
  const f = fixture(t),
    result = await prepareSnapshotGeometry(f),
    prepared = loadPreparedSnapshotGeometry(f.runDir);
  assert.deepEqual(result.overriddenBackgroundUris, ["5/18/3_0.b3dm"]);
  const background = JSON.parse(prepared.background);
  assert.match(
    background.root.children[0].content.uri,
    /^geometry\/[a-f0-9]{64}\.b3dm$/,
  );
  assert.equal(
    background.root.children[1].content.uri,
    "/optimized-tiles/releases/1111111111111111/6/38/5_0.b3dm",
  );
  assert.equal(
    background.root.children.some((n) => n.content.uri.includes("9/9/9_0")),
    false,
  );
  assert.equal(prepared.geometryAssets.length, 2);
  for (const entry of prepared.geometryAssets) {
    assert.equal(sha(fs.readFileSync(entry.sourcePath)), entry.sha256);
    assert.equal(path.basename(entry.sourcePath), `${entry.sha256}.b3dm`);
  }
});

test("external POI JSON is inlined with transforms and refinement preserved and every binary inventory-addressed", async (t) => {
  const f = fixture(t);
  await prepareSnapshotGeometry(f);
  const prepared = loadPreparedSnapshotGeometry(f.runDir),
    overlay = JSON.parse(prepared.overlay);
  assert.equal(overlay.root.content, undefined);
  assert.deepEqual(overlay.root.children[0].transform, f.transform);
  assert.equal(overlay.root.children[0].refine, "ADD");
  assert.match(
    overlay.root.children[0].content.uri,
    /^geometry\/[a-f0-9]{64}\.b3dm$/,
  );
  const inventory = JSON.parse(
    fs.readFileSync(
      path.join(f.runDir, "frontend/snapshot-geometry/geometry-assets.json"),
    ),
  );
  assert.equal(inventory.snapshotId, "run-fixture");
  assert.equal(inventory.assets.length, 2);
});

test("unbound staged background, altered pinned inputs, and metadata tampering fail closed", async (t) => {
  const f = fixture(t);
  write(path.join(f.assetsRoot, "optimized-tiles/9/9/9_0.b3dm"), tile(3));
  await assert.rejects(() => prepareSnapshotGeometry(f), /absent from pinned/);
  fs.rmSync(path.join(f.assetsRoot, "optimized-tiles/9"), { recursive: true });
  await prepareSnapshotGeometry(f);
  fs.appendFileSync(
    path.join(f.runDir, "frontend/snapshot-geometry/tileset.json"),
    " ",
  );
  assert.throws(
    () => loadPreparedSnapshotGeometry(f.runDir),
    /metadata changed/,
  );
  await prepareSnapshotGeometry(f);
  fs.appendFileSync(f.manifest, " ");
  assert.throws(
    () => loadPreparedSnapshotGeometry(f.runDir),
    /Pinned render inputs changed/,
  );
  await assert.rejects(
    () => prepareSnapshotGeometry(f),
    /manifest hash mismatch/,
  );
});

test("produced graph stages into a real immutable snapshot with independent verified binary files", async (t) => {
  const f = fixture(t);
  write(path.join(f.assetsRoot, "optimized-tiles/6/38/5_0.b3dm"), tile(3));
  await prepareSnapshotGeometry(f);
  const prepared = loadPreparedSnapshotGeometry(f.runDir);
  const snapshot = approvedSnapshot({
    snapshotId: path.basename(f.runDir),
    landmarksRef: "landmarks.json",
    poisRef: "pois.json",
    tilesetRef: "tileset.json",
    eventsRef: "events.json",
    backgroundTilesetRef: "background-tileset.json",
    geometryAssetsRef: "geometry-assets.json",
  });
  const staged = stageImmutableSnapshot({
    root: f.root,
    snapshot,
    artifacts: {
      "landmarks.json": "[]",
      "pois.json": "[]",
      "events.json": "[]",
      "tileset.json": prepared.overlay,
      "background-tileset.json": prepared.background,
    },
    geometryAssets: prepared.geometryAssets,
    commitEligibility: { eligible: true },
  });
  const { active } = activateStagedSnapshot({ root: f.root, staged });
  assert.equal(active.geometryInventory.assets.length, 3);
  for (const asset of prepared.geometryAssets) {
    const publicFile = resolveActiveSnapshotAsset({
      root: f.root,
      snapshotId: active.snapshotId,
      reference: asset.path,
      active,
    });
    assert.notEqual(
      fs.statSync(publicFile).ino,
      fs.statSync(asset.sourcePath).ino,
    );
    assert.equal(sha(fs.readFileSync(publicFile)), asset.sha256);
  }
  const source = prepared.geometryAssets[0];
  fs.writeFileSync(source.sourcePath, "mutated private stage bytes");
  assert.equal(
    sha(fs.readFileSync(path.join(active.directory, source.path))),
    source.sha256,
  );
});

test("overlay resolution cannot traverse or fall back to background/data files", async (t) => {
  const f = fixture(t),
    file = path.join(
      f.assetsRoot,
      "public/poi-tiles/event-venues/tileset.json",
    );
  write(file, {
    asset: { version: "1.0" },
    root: node("../../../optimized-tiles/5/18/3_0.b3dm"),
  });
  await assert.rejects(
    () => prepareSnapshotGeometry(f),
    /escapes approved POI assets/,
  );
  write(path.join(f.root, "data/unrelated.json"), {
    asset: { version: "1.0" },
    root: node("anything.b3dm"),
  });
  write(file, {
    asset: { version: "1.0" },
    root: node("../../../data/unrelated.json"),
  });
  await assert.rejects(
    () => prepareSnapshotGeometry(f),
    /escapes approved POI assets/,
  );
});
