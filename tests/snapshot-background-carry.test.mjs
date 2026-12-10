import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { syntheticTile } from "./fixtures/background-lite-local/fixture.mjs";
import { fixtureRenderRelease } from "./helpers/render-base-fixture.mjs";
import { approvedSnapshot } from "./helpers/baseline-fixtures.mjs";
import {
  stageImmutableSnapshot,
  activateStagedSnapshot,
} from "../scripts/lib/approved-snapshot.mjs";
import { optimizeStagedBackgrounds } from "../scripts/lib/event-pipeline/optimize-staged-backgrounds.mjs";
import {
  prepareSnapshotGeometry,
  loadPreparedSnapshotGeometry,
} from "../scripts/lib/event-pipeline/snapshot-geometry-producer.mjs";
import { verifySnapshotGeometry } from "../scripts/lib/event-pipeline/verify-snapshot-geometry.mjs";
import { parseB3dmGmlIds } from "../scripts/lib/poi-source-identity-evidence.mjs";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    Buffer.isBuffer(value) ? value : JSON.stringify(value),
  );
};
const uri = "1/1/1_0.b3dm",
  region = [0, 0, 1, 1, 0, 1];
async function fixture(t) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "snapshot-background-carry-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = await syntheticTile({
    ids: ["old-expired", "unrelated"],
    names: ["Expired", "Other"],
  });
  write(path.join(root, "public/poi-tiles/source", uri), raw);
  const releasePath = fixtureRenderRelease(root, {
    asset: { version: "1.0" },
    root: { boundingVolume: { region }, geometricError: 0, content: { uri } },
  });
  return {
    root,
    raw,
    releasePath,
    sourceEvidence: {
      records: [
        {
          sourceTile: `tiles/${uri}`,
          sourceSha256: hash(raw),
          gmlIds: ["old-expired", "unrelated"],
        },
      ],
    },
  };
}
function run(f, name) {
  const runDir = path.join(f.root, "outputs", name),
    assetsRoot = path.join(runDir, "frontend/assets");
  write(path.join(assetsRoot, "public/poi-tiles/event-venues/tileset.json"), {
    asset: { version: "1.0" },
    root: { boundingVolume: { region }, geometricError: 0, children: [] },
  });
  return { ...f, runDir, assetsRoot, pois: [] };
}
function activate(f, backgroundOverride = null) {
  const prepared = loadPreparedSnapshotGeometry(f.runDir),
    snapshot = approvedSnapshot({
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
      "pois.json": JSON.stringify(f.pois),
      "events.json": "[]",
      "tileset.json": prepared.overlay,
      "background-tileset.json": backgroundOverride
        ? JSON.stringify(backgroundOverride)
        : prepared.background,
    },
    geometryAssets: prepared.geometryAssets,
    commitEligibility: { eligible: true },
  });
  return { prepared, ...activateStagedSnapshot({ root: f.root, staged }) };
}
async function first(f) {
  const initial = run(f, "week-one");
  write(path.join(initial.assetsRoot, "optimized-tiles", uri), f.raw);
  await optimizeStagedBackgrounds(initial);
  await prepareSnapshotGeometry(initial);
  assert.equal((await verifySnapshotGeometry(initial)).backgroundSources, 1);
  return { initial, published: activate(initial) };
}

test("two successfully published weekly snapshots retain a prior old-only restoration without newly expired POIs", async (t) => {
  const f = await fixture(t),
    { published } = await first(f),
    second = run(f, "week-two");
  await prepareSnapshotGeometry(second);
  const proof = await verifySnapshotGeometry(second);
  assert.equal(proof.backgroundSources, 1);
  const next = loadPreparedSnapshotGeometry(second.runDir),
    previous = published.active.geometryInventory.assets[0],
    carried = next.geometryAssets.find((asset) => asset.path === previous.path);
  assert.deepEqual(parseB3dmGmlIds(fs.readFileSync(carried.sourcePath)), [
    "old-expired",
    "unrelated",
  ]);
  assert.notEqual(
    fs.statSync(carried.sourcePath).ino,
    fs.statSync(path.join(published.active.directory, previous.path)).ino,
  );
  const nextPublished = activate(second);
  assert.equal(nextPublished.active.snapshotId, "week-two");
  assert.equal(
    nextPublished.active.geometryInventory.assets[0].sha256,
    previous.sha256,
  );
});

test("a current override supersedes carried background and later expiry restores its former highlighted identity", async (t) => {
  const f = await fixture(t);
  await first(f);
  const active = run(f, "week-active"),
    bg = await syntheticTile({ ids: ["unrelated"] }),
    poi = await syntheticTile({ ids: ["old-expired"] });
  active.pois = [{ id: "active", tiles: { [`tiles/${uri}`]: [0] } }];
  write(path.join(active.assetsRoot, "optimized-tiles", uri), bg);
  write(
    path.join(active.assetsRoot, "public/poi-tiles/active/fragment.b3dm"),
    poi,
  );
  write(
    path.join(
      active.assetsRoot,
      "public/poi-tiles/active/extraction-manifest.json",
    ),
    {
      poiId: "active",
      tiles: [
        {
          sourceTile: `tiles/${uri}`,
          sourceSha256: hash(f.raw),
          originalBatchIds: [0],
          gmlIds: ["old-expired"],
          poiFile: "fragment.b3dm",
          poiSha256: hash(poi),
          poiTriangles: 1,
          backgroundSha256: hash(bg),
        },
      ],
    },
  );
  write(
    path.join(active.assetsRoot, "public/poi-tiles/event-venues/tileset.json"),
    {
      asset: { version: "1.0" },
      root: {
        boundingVolume: { region },
        geometricError: 0,
        children: [
          {
            boundingVolume: { region },
            geometricError: 0,
            content: { uri: "../active/fragment.b3dm" },
            extras: { poiId: "active", sourceTile: `tiles/${uri}` },
          },
        ],
      },
    },
  );
  await optimizeStagedBackgrounds(active);
  await prepareSnapshotGeometry(active);
  await verifySnapshotGeometry(active);
  activate(active);
  const expired = run(f, "week-expired");
  write(path.join(expired.assetsRoot, "optimized-tiles", uri), f.raw);
  await optimizeStagedBackgrounds(expired);
  await prepareSnapshotGeometry(expired);
  await verifySnapshotGeometry(expired);
  const prepared = loadPreparedSnapshotGeometry(expired.runDir),
    reference = JSON.parse(prepared.background).root.content.uri;
  assert.deepEqual(
    parseB3dmGmlIds(
      fs.readFileSync(
        prepared.geometryAssets.find((asset) => asset.path === reference)
          .sourcePath,
      ),
    ),
    ["old-expired", "unrelated"],
  );
  activate(expired);
});

test("carry requires identified source nodes, exact base hash and the same previously selected pointer", async (t) => {
  const f = await fixture(t),
    { initial, published } = await first(f),
    second = run(f, "week-two");
  await prepareSnapshotGeometry(second);
  const pointer = path.join(f.root, "data/approved-snapshot.json"),
    bytes = fs.readFileSync(pointer);
  fs.appendFileSync(pointer, " ");
  assert.throws(
    () => loadPreparedSnapshotGeometry(second.runDir),
    /Previous active snapshot publication input changed/,
  );
  fs.writeFileSync(pointer, bytes);
  const background = JSON.parse(published.prepared.background);
  delete background.root.extras.snapshotBackgroundSource;
  const untagged = run(f, "week-untagged");
  write(path.join(untagged.assetsRoot, "optimized-tiles", uri), f.raw);
  await optimizeStagedBackgrounds(untagged);
  await prepareSnapshotGeometry(untagged);
  activate(untagged, background);
  await assert.rejects(
    () => prepareSnapshotGeometry(run(f, "week-after-untagged")),
    /no exact source identity/,
  );
  // Re-activate the original, verified first snapshot without touching its bytes.
  fs.writeFileSync(pointer, bytes);
  const release = JSON.parse(fs.readFileSync(f.releasePath)),
    manifest = path.join(f.root, release.background.tilesetUrl);
  fs.appendFileSync(manifest, " ");
  release.background.manifestSha256 = hash(fs.readFileSync(manifest));
  write(f.releasePath, release);
  await assert.rejects(
    () => prepareSnapshotGeometry(run(f, "week-new-base")),
    /unproven pinned base/,
  );
  assert.equal(initial.pois.length, 0);
});
