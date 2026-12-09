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
import {
  pinnedRenderBase,
  previousSnapshotInputProof,
} from "../scripts/lib/event-pipeline/snapshot-geometry-producer.mjs";
import {
  auditEffectiveBackground,
  assertEffectiveBackgroundAuditCurrent,
} from "../scripts/lib/event-pipeline/effective-background-audit.mjs";
import { geometryDependencyClosure } from "../scripts/lib/event-pipeline/geometry-dependencies.mjs";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const uri = "1/1/1_0.b3dm",
  region = [0, 0, 1, 1, 0, 1];
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.isBuffer(data) ? data : JSON.stringify(data));
  return file;
};
async function fixture(t, baseIds = ["selected", "other"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "effective-bg-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = await syntheticTile({ ids: ["selected", "other"] }),
    effective = await syntheticTile({ ids: baseIds });
  const releasePath = fixtureRenderRelease(root, {
    asset: { version: "1.0" },
    root: { boundingVolume: { region }, geometricError: 0, content: { uri } },
  });
  const renderBase = pinnedRenderBase({ root, releasePath });
  write(path.join(path.dirname(renderBase.file), uri), effective);
  write(path.join(root, "public/poi-tiles/source", uri), source);
  const sourceEvidence = {
    records: [
      {
        sourceTile: `tiles/${uri}`,
        sourceSha256: sha(source),
        gmlIds: ["selected", "other"],
      },
    ],
  };
  write(
    path.join(root, "data/poi-source-identity-evidence.json"),
    sourceEvidence,
  );
  return {
    root,
    renderBase,
    sourceEvidence,
    previousInput: null,
    pois: [{ id: "noop", tiles: { [`tiles/${uri}`]: [0] } }],
  };
}
test("all-noop unseparated render base schedules geometry repair; healthy base remains noop", async (t) => {
  const bad = await fixture(t),
    report = auditEffectiveBackground(bad);
  assert.deepEqual(report.mismatchSourceUris, [uri]);
  const closure = geometryDependencyClosure(
    bad.pois,
    [],
    report.mismatchSourceUris,
  );
  assert.deepEqual(closure.dependencyPoiIds, ["noop"]);
  assert.deepEqual(closure.records, bad.pois);
  const good = await fixture(t, ["other"]);
  assert.deepEqual(auditEffectiveBackground(good).mismatchSourceUris, []);
  assert.deepEqual(
    auditEffectiveBackground({ ...bad, skipSourceUris: [uri] }).records,
    [],
  );
});
test("source batches, source hashes, foreign and duplicate effective identities fail closed", async (t) => {
  const f = await fixture(t);
  assert.throws(
    () =>
      auditEffectiveBackground({
        ...f,
        pois: [{ id: "bad", tiles: { [`tiles/${uri}`]: [7] } }],
      }),
    /outside pristine/,
  );
  const effective = path.join(path.dirname(f.renderBase.file), uri);
  write(effective, await syntheticTile({ ids: ["foreign"] }));
  assert.throws(() => auditEffectiveBackground(f), /foreign/);
  write(effective, await syntheticTile({ ids: ["other", "other"] }));
  assert.throws(() => auditEffectiveBackground(f), /gml:id/);
  write(
    path.join(f.root, "public/poi-tiles/source", uri),
    await syntheticTile({ ids: ["changed"] }),
  );
  assert.throws(() => auditEffectiveBackground(f), /SHA mismatch/);
});
test("captured effective file and source evidence hashes are rechecked rather than rebaselined", async (t) => {
  const f = await fixture(t),
    report = auditEffectiveBackground(f);
  assertEffectiveBackgroundAuditCurrent(report);
  write(
    path.join(path.dirname(f.renderBase.file), uri),
    await syntheticTile({ ids: ["other"] }),
  );
  assert.throws(
    () => assertEffectiveBackgroundAuditCurrent(report),
    /changed before publication/,
  );
});
test("validated previous separated override takes precedence over unseparated pinned base", async (t) => {
  const f = await fixture(t),
    bytes = await syntheticTile({ ids: ["other"] }),
    hash = sha(bytes),
    ref = `geometry/${hash}.b3dm`;
  const file = write(path.join(f.root, "outputs/override.b3dm"), bytes);
  const bg = {
    ...f.renderBase.tileset,
    extras: {
      snapshotBackgroundBaseRelease: f.renderBase.releaseId,
      snapshotBackgroundBaseSha256: f.renderBase.sha256,
    },
    root: {
      ...f.renderBase.tileset.root,
      content: { uri: ref },
      extras: { snapshotBackgroundSource: uri },
    },
  };
  const snapshot = approvedSnapshot({
    snapshotId: "prior-week",
    landmarksRef: "landmarks.json",
    poisRef: "pois.json",
    eventsRef: "events.json",
    tilesetRef: "tileset.json",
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
      "tileset.json": JSON.stringify({
        asset: { version: "1.0" },
        root: { boundingVolume: { region }, geometricError: 0, children: [] },
      }),
      "background-tileset.json": JSON.stringify(bg),
    },
    geometryAssets: [
      { path: ref, sourcePath: file, sha256: hash, bytes: bytes.length },
    ],
    commitEligibility: { eligible: true },
  });
  const { active } = activateStagedSnapshot({ root: f.root, staged });
  const report = auditEffectiveBackground({
    ...f,
    previousInput: previousSnapshotInputProof(f.root),
  });
  assert.deepEqual(report.mismatchSourceUris, []);
  assert.equal(
    report.records[0].effectivePath,
    fs.realpathSync(path.join(active.directory, ref)),
  );
  write(
    path.join(active.directory, ref),
    await syntheticTile({ ids: ["selected", "other"] }),
  );
  assert.throws(
    () => assertEffectiveBackgroundAuditCurrent(report),
    /changed before publication/,
  );
});
