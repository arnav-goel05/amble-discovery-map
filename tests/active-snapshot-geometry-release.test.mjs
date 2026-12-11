import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import release from "../data/building-asset-release.json" with { type: "json" };
import { stageSnapshotGeometry } from "../scripts/stage-snapshot-geometry.mjs";
import {
  stageImmutableSnapshot,
  activateStagedSnapshot,
} from "../scripts/lib/approved-snapshot.mjs";
import {
  hydrateActiveSnapshotGeometry,
  verifyActiveSnapshotGeometry,
  assertSnapshotHydrationReceipt,
} from "../scripts/lib/active-snapshot-geometry-release.mjs";
import {
  temporaryState,
  approvedSnapshot,
} from "./helpers/baseline-fixtures.mjs";
import sharp from "sharp";
import {
  buildGlb,
  readB3dm,
  writeB3dm,
} from "../scripts/lib/background-lite-b3dm-container.mjs";
import { capHighlightedTextures } from "../scripts/lib/highlighted-textures.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const b3dm = (ids) => {
  const batch = Buffer.from(JSON.stringify({ "gml:id": ids }));
  const header = Buffer.alloc(28);
  header.write("b3dm");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + batch.length, 8);
  header.writeUInt32LE(batch.length, 20);
  return Buffer.concat([header, batch]);
};
async function fixture(
  context,
  {
    backgroundIds = ["unrelated"],
    sourceTile = "tiles/1/1/1_0.b3dm",
    duplicate = false,
    shiftedAnchor = false,
    uncapped = false,
  } = {},
) {
  const state = temporaryState("snapshot-release-");
  context.after(state.cleanup);
  const baseTileset = {
    root: { children: [{ content: { uri: "1/1/1_0.b3dm" } }] },
  };
  const baseBytes = Buffer.from(JSON.stringify(baseTileset));
  const baseRelease = structuredClone(release);
  baseRelease.background.manifestSha256 = sha(baseBytes);
  const bg = b3dm(backgroundIds),
    source = b3dm(["selected", "unrelated"]);
  const image = await sharp({
    create: { width: 513, height: 1, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  const original = writeB3dm(
    readB3dm(b3dm(["selected"])),
    buildGlb(
      {
        asset: { version: "2.0" },
        buffers: [{ byteLength: image.length }],
        bufferViews: [{ buffer: 0, byteLength: image.length }],
        images: [{ bufferView: 0, mimeType: "image/png" }],
      },
      image,
    ),
  );
  const poi = uncapped ? original : await capHighlightedTextures(original, 512);
  const geometries = [bg, poi].map((bytes, i) => {
    const sourcePath = path.join(state.root, `${i}.b3dm`);
    fs.writeFileSync(sourcePath, bytes);
    return {
      sourcePath,
      path: `geometry/${sha(bytes)}.b3dm`,
      sha256: sha(bytes),
      bytes: bytes.length,
    };
  });
  const fragment = {
    content: { uri: geometries[1].path },
    extras: { poiId: "fixture", sourceTile },
  };
  const overlay = {
    root: { children: duplicate ? [fragment, fragment] : [fragment] },
  };
  const background = structuredClone(baseTileset);
  background.root.children[0].content.uri = geometries[0].path;
  background.root.children[0].extras = {
    snapshotBackgroundSource: "1/1/1_0.b3dm",
  };
  if (shiftedAnchor) background.root.children.unshift({});
  background.extras = {
    snapshotBackgroundBaseRelease: baseRelease.releaseId,
    snapshotBackgroundBaseSha256: baseRelease.background.manifestSha256,
  };
  const pois = [
    {
      id: "fixture",
      data: "poi-tiles/fixture/tileset.json",
      tiles: { "tiles/1/1/1_0.b3dm": [0] },
    },
  ];
  const snapshot = approvedSnapshot({
    landmarksRef: "landmarks.json",
    poisRef: "pois.json",
    tilesetRef: "tileset.json",
    backgroundTilesetRef: "background-tileset.json",
    geometryAssetsRef: "geometry-assets.json",
    eventsRef: "events.json",
  });
  const staged = stageImmutableSnapshot({
    root: state.root,
    snapshot,
    geometryAssets: geometries,
    artifacts: {
      [`geometry-extraction-proof/${sha(original)}.b3dm`]: original,
      "landmarks.json": "[]",
      "events.json": "[]",
      "pois.json": JSON.stringify(pois),
      "tileset.json": JSON.stringify(overlay),
      "background-tileset.json": JSON.stringify(background),
    },
    commitEligibility: { eligible: true },
  });
  activateStagedSnapshot({ root: state.root, staged });
  fs.writeFileSync(
    path.join(state.root, "data/poi-source-identity-evidence.json"),
    JSON.stringify({
      schemaVersion: "poi-source-identity-evidence-v1",
      snapshotId: snapshot.snapshotId,
      records: [
        {
          sourceTile: "tiles/1/1/1_0.b3dm",
          sourceSha256: sha(source),
          gmlIds: ["selected", "unrelated"],
        },
      ],
    }),
  );
  const manifestDir = path.join(state.root, "public/poi-tiles/fixture");
  fs.mkdirSync(manifestDir, { recursive: true });

  fs.writeFileSync(
    path.join(manifestDir, "extraction-manifest.json"),
    JSON.stringify({
      poiId: "fixture",
      tiles: [
        {
          sourceTile: "tiles/1/1/1_0.b3dm",
          sourceSha256: sha(source),
          originalBatchIds: [0],
          gmlIds: ["selected"],
          poiTriangles: 1,
          poiSha256: sha(original),
          poiFile: "original.b3dm",
        },
      ],
    }),
  );
  return {
    ...state,
    baseTileset,
    baseRelease,
    baseBytes,
    geometries,
    snapshot,
  };
}

test("release verification checks exact snapshot objects and separated identities", async (context) => {
  const state = await fixture(context);
  const result = await verifyActiveSnapshotGeometry(state);
  assert.equal(result.complete, true);
  assert.equal(result.geometryObjects, 2);
  assert.equal(result.overlayFragments, 1);
});
for (const [name, options] of [
  [
    "selected building still in effective background",
    { backgroundIds: ["selected", "unrelated"] },
  ],
  ["unrelated background building lost", { backgroundIds: [] }],
  ["overlay bound to foreign source", { sourceTile: "tiles/1/1/2_0.b3dm" }],
  ["duplicate overlay fragment", { duplicate: true }],
  ["changed pinned background anchor", { shiftedAnchor: true }],
])
  test(`release verification rejects ${name}`, async (context) => {
    const state = await fixture(context, options);
    await assert.rejects(verifyActiveSnapshotGeometry(state));
  });

test("release verification rejects and identifies a tile with a different capped hash", async (context) => {
  const state = await fixture(context, { uncapped: true });
  await assert.rejects(
    verifyActiveSnapshotGeometry(state),
    /Snapshot highlight hash mismatch for fixture .* expected geometry\/[a-f0-9]{64}\.b3dm, got geometry\/[a-f0-9]{64}\.b3dm/,
  );
});

test("release hydration downloads only absent exact snapshot objects and rejects corrupt bytes", async (context) => {
  const state = await fixture(context);
  const directory = path.join(
    state.root,
    "data/snapshots",
    state.snapshot.snapshotId,
  );
  for (const asset of state.geometries)
    fs.unlinkSync(path.join(directory, asset.path));
  const requests = [];
  const fetchBytes = async (url) => {
    requests.push(url.pathname);
    if (url.pathname.endsWith("tileset.json")) return state.baseBytes;
    const asset = state.geometries.find((x) =>
      url.pathname.endsWith(`${x.sha256}.b3dm`),
    );
    assert.ok(asset);
    return fs.readFileSync(asset.sourcePath);
  };
  const result = await hydrateActiveSnapshotGeometry({ ...state, fetchBytes });
  assert.equal(result.downloaded, 2);
  assert.equal(requests.length, 3);
  const second = await hydrateActiveSnapshotGeometry({ ...state, fetchBytes });
  assert.equal(second.downloaded, 0);
  assert.equal(requests.length, 4);
  const remote = await hydrateActiveSnapshotGeometry({
    ...state,
    fetchBytes,
    verifyRemote: true,
  });
  assert.equal(remote.remoteVerified, 2);
  assert.equal(requests.length, 7);
  fs.unlinkSync(path.join(directory, state.geometries[0].path));
  await assert.rejects(
    hydrateActiveSnapshotGeometry({
      ...state,
      fetchBytes: async (url) =>
        url.pathname.endsWith("tileset.json")
          ? state.baseBytes
          : Buffer.alloc(state.geometries[1].bytes),
    }),
    /hash\/format mismatch/,
  );
  assert.equal(
    fs.existsSync(
      path.join(state.root, "outputs/release-geometry/hydration-receipt.json"),
    ),
    false,
  );
});

test("snapshot staging is plan-only by default and validates all content before writes", async (context) => {
  const state = await fixture(context);
  const writes = [];
  const putObject = async (object) => writes.push(object);
  const plan = await stageSnapshotGeometry({ root: state.root, putObject });
  assert.equal(plan.plannedObjects, 2);
  assert.equal(plan.planOnly, true);
  assert.equal(writes.length, 0);
  const uploaded = await stageSnapshotGeometry({
    root: state.root,
    execute: true,
    putObject,
  });
  assert.equal(uploaded.complete, true);
  assert.equal(uploaded.uploadedObjects, 2);
  for (const write of writes) {
    assert.match(
      write.key,
      /^poi-tiles\/snapshot-geometry\/[a-f0-9]{64}\.b3dm$/,
    );
    assert.equal(write.cacheControl, "public, max-age=31536000, immutable");
  }
  writes.length = 0;
  fs.writeFileSync(
    path.join(
      state.root,
      "data/snapshots",
      state.snapshot.snapshotId,
      state.geometries[1].path,
    ),
    Buffer.alloc(state.geometries[1].bytes),
  );
  await assert.rejects(
    stageSnapshotGeometry({ root: state.root, execute: true, putObject }),
    /hash\/size mismatch/,
  );
  assert.equal(writes.length, 0);
});

test("snapshot staging uploads only new hashes when reusing pinned geometry", async (context) => {
  const state = await fixture(context);
  await stageSnapshotGeometry({ root: state.root });
  const pointer = JSON.parse(
    fs.readFileSync(path.join(state.root, "data/approved-snapshot.json")),
  );
  const directory = path.join(state.root, "data/snapshots", pointer.snapshotId);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, "manifest.json")),
  );
  const { artifactHashes, ...snapshot } = manifest;
  const artifacts = Object.fromEntries(
    Object.keys(artifactHashes)
      .filter((reference) => reference !== manifest.geometryAssetsRef)
      .map((reference) => [
        reference,
        fs.readFileSync(path.join(directory, reference)),
      ]),
  );
  const bytes = b3dm(["new-proof"]);
  const sha256 = sha(bytes);
  const sourcePath = path.join(state.root, "new.b3dm");
  fs.writeFileSync(sourcePath, bytes);
  const staged = stageImmutableSnapshot({
    root: state.root,
    snapshot: {
      ...snapshot,
      snapshotId: "new-snapshot",
      previousSnapshotId: pointer.snapshotId,
    },
    artifacts,
    geometryAssets: [
      ...state.geometries,
      {
        path: `geometry/${sha256}.b3dm`,
        sha256,
        bytes: bytes.length,
        sourcePath,
      },
    ],
    commitEligibility: { eligible: true },
  });
  activateStagedSnapshot({ root: state.root, staged });
  const writes = [];
  const putObject = async ({ key }) => writes.push(key);
  await assert.rejects(
    stageSnapshotGeometry({
      root: state.root,
      execute: true,
      reuseFromManifestHash: "0".repeat(64),
      putObject,
    }),
    /manifest.*hash/i,
  );
  const result = await stageSnapshotGeometry({
    root: state.root,
    execute: true,
    reuseFromManifestHash: pointer.manifestHash,
    putObject,
  });
  assert.deepEqual(writes, [`poi-tiles/snapshot-geometry/${sha256}.b3dm`]);
  assert.equal(result.reusedObjects, 2);
  assert.equal(result.uploadedObjects, 1);
  const fromStaged = {
    root: state.root,
    reuseFromManifestHash: pointer.manifestHash,
    reuseFromStagedSnapshotId: pointer.snapshotId,
  };
  await assert.rejects(
    stageSnapshotGeometry(fromStaged),
    /complete geometry receipt/,
  );
  const receipt = path.join(
    state.root,
    "outputs/snapshot-geometry-publication",
    pointer.snapshotId,
    "staging-receipt.json",
  );
  fs.writeFileSync(
    receipt,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(receipt)),
      planOnly: false,
      complete: true,
      uploadedObjects: 2,
    }),
  );
  const repeatedPlan = await stageSnapshotGeometry(fromStaged);
  assert.equal(repeatedPlan.plannedObjects, 1);
  assert.equal(repeatedPlan.reusedObjects, 2);
});

test("snapshot staging rejects pointer changes before another upload batch", async (context) => {
  const state = await fixture(context);
  const pointer = path.join(state.root, "data/approved-snapshot.json");
  await assert.rejects(
    stageSnapshotGeometry({
      root: state.root,
      execute: true,
      putObject: async () => fs.appendFileSync(pointer, " "),
    }),
    /snapshot changed/,
  );
  const receipt = JSON.parse(
    fs.readFileSync(
      path.join(
        state.root,
        "outputs/snapshot-geometry-publication",
        state.snapshot.snapshotId,
        "staging-receipt.json",
      ),
    ),
  );
  assert.equal(receipt.complete, false);
});

test("remote release admission rejects local-only, stale and wrong-candidate hydration receipts", () => {
  const now = Date.parse("2026-12-10T00:00:00Z");
  const active = {
    snapshotId: "verified-snapshot",
    manifestHash: "a".repeat(64),
    geometryInventory: { assets: [{}, {}] },
  };
  const receipt = {
    complete: true,
    snapshotId: active.snapshotId,
    manifestHash: active.manifestHash,
    baseManifestHash: release.background.manifestSha256,
    remoteVerified: 2,
    candidateSha: "b".repeat(40),
    verifiedAt: new Date(now).toISOString(),
  };
  const check = (changes = {}) =>
    assertSnapshotHydrationReceipt({
      receipt: { ...receipt, ...changes },
      active,
      baseRelease: release,
      candidateSha: receipt.candidateSha,
      now,
    });
  assert.doesNotThrow(() => check());
  for (const change of [
    { remoteVerified: 0 },
    { complete: false },
    { snapshotId: "other" },
    { manifestHash: "c".repeat(64) },
    { baseManifestHash: "d".repeat(64) },
    { candidateSha: "e".repeat(40) },
    { verifiedAt: "invalid" },
    { verifiedAt: new Date(now - 7200001).toISOString() },
    { verifiedAt: new Date(now + 1).toISOString() },
  ])
    assert.throws(() => check(change), /hydration evidence/);
});
