import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import {
  approvedSnapshot,
  temporaryState,
} from "./helpers/baseline-fixtures.mjs";
import {
  activateStagedSnapshot,
  hashBuffer,
  loadApprovedSnapshot,
  stageImmutableSnapshot,
} from "../scripts/lib/approved-snapshot.mjs";
import { stageRepairBaseline } from "../scripts/lib/event-pipeline/stage-repair-baseline.mjs";

function fixture(t, { catalogueExtra = "" } = {}) {
  const state = temporaryState("repair-baseline-");
  t.after(state.cleanup);
  const binary = Buffer.alloc(52);
  binary.write("b3dm");
  binary.writeUInt32LE(1, 4);
  binary.writeUInt32LE(52, 8);
  binary.write("glTF", 28);
  binary.writeUInt32LE(2, 32);
  binary.writeUInt32LE(24, 36);
  binary.writeUInt32LE(4, 40);
  binary.writeUInt32LE(0x4e4f534a, 44);
  binary.write("{}  ", 48);
  const sha256 = hashBuffer(binary);
  const sourcePath = path.join(state.root, "geometry.b3dm");
  fs.writeFileSync(sourcePath, binary);
  const snapshot = approvedSnapshot({
    snapshotId: "source",
    landmarksRef: "landmarks.json",
    poisRef: "pois.json",
    tilesetRef: "tileset.json",
    activitiesRef: "activities.json",
    internalEventsRef: "internal-events.json",
    backgroundTilesetRef: "background.json",
    geometryAssetsRef: "inventory.json",
  });
  const descriptor = JSON.stringify({
    asset: { version: "1.0" },
    root: { children: [] },
  });
  let activities = JSON.stringify({
    schemaVersion: "1.0",
    snapshotId: "source",
    records: [],
    counts: {
      activities: 0,
      sessions: 0,
      venueGroups: 0,
      sourceOffers: 0,
      mappedActivities: 0,
      offMapActivities: 0,
    },
  });
  if (catalogueExtra)
    activities = activities.replace(
      '"records":[]',
      `"records":[],${catalogueExtra}`,
    );
  const staged = stageImmutableSnapshot({
    root: state.root,
    snapshot,
    artifacts: {
      "landmarks.json": "[]",
      "pois.json": "[]",
      "tileset.json": descriptor,
      "background.json": descriptor,
      "activities.json": activities,
      "internal-events.json":
        '{"mapped":[],"offMap":[],"activities":{"records":[]}}',
    },
    geometryAssets: [
      {
        path: `geometry/${sha256}.b3dm`,
        sourcePath,
        sha256,
        bytes: binary.length,
      },
    ],
    commitEligibility: { eligible: true },
  });
  activateStagedSnapshot({ root: state.root, staged });
  return {
    ...state,
    source: loadApprovedSnapshot({ root: state.root }),
    binary,
  };
}

test("stages pinned complete baseline without changing active pointer or source lineage", (t) => {
  const f = fixture(t),
    before = fs.readFileSync(path.join(f.root, "data/approved-snapshot.json"));
  const staged = stageRepairBaseline({
    root: f.root,
    sourceSnapshotId: f.source.snapshotId,
    sourceManifestHash: f.source.manifestHash,
    snapshotId: "candidate",
  });
  assert.throws(
    () => activateStagedSnapshot({ root: f.root, staged }),
    /lacks publication verification/,
  );
  const original = JSON.parse(
    fs.readFileSync(path.join(f.source.directory, "manifest.json")),
  );
  const candidate = JSON.parse(fs.readFileSync(staged.manifestPath));
  for (const key of [
    "publishedAt",
    "coveredWindow",
    "freshness",
    "staleAfter",
    "sourceHealth",
  ])
    assert.deepEqual(candidate[key], original[key]);
  for (const [ref, hash] of Object.entries(original.artifactHashes))
    if (ref !== original.geometryAssetsRef && ref !== original.activitiesRef)
      assert.equal(candidate.artifactHashes[ref], hash);
  const catalogue = JSON.parse(
    fs.readFileSync(
      path.join(staged.snapshotDirectory, candidate.activitiesRef),
    ),
  );
  assert.equal(catalogue.snapshotId, "candidate");
  assert.equal(
    candidate.eventPipelineProvenance.repairBaseline.reconciliation,
    "not_performed",
  );
  assert.equal(
    candidate.eventPipelineProvenance.repairBaseline.sourceManifestHash,
    f.source.manifestHash,
  );
  assert.deepEqual(
    fs.readFileSync(path.join(f.root, "data/approved-snapshot.json")),
    before,
  );
  const inventory = JSON.parse(
    fs.readFileSync(
      path.join(staged.snapshotDirectory, candidate.geometryAssetsRef),
    ),
  );
  assert.equal(inventory.snapshotId, "candidate");
  assert.deepEqual(
    fs.readFileSync(
      path.join(staged.snapshotDirectory, inventory.assets[0].path),
    ),
    f.binary,
  );
});

test("rejects incorrect pin and changed private or geometry bytes", (t) => {
  const f = fixture(t),
    args = {
      root: f.root,
      sourceSnapshotId: "source",
      sourceManifestHash: f.source.manifestHash,
      snapshotId: "candidate",
    };
  assert.throws(
    () => stageRepairBaseline({ ...args, sourceManifestHash: "0".repeat(64) }),
    /pin_mismatch/,
  );
  const file = path.join(
    f.source.directory,
    f.source.geometryInventory.assets[0].path,
  );
  fs.writeFileSync(file, Buffer.alloc(f.binary.length));
  assert.throws(() => stageRepairBaseline(args), /geometry|hash/i);
  assert.equal(
    fs.existsSync(path.join(f.root, "data/snapshots/candidate")),
    false,
  );
});

test("preserves catalogue numeric bytes and changes only its identity", (t) => {
  const f = fixture(t, { catalogueExtra: '"large":9007199254740993123456789' });
  const original = fs.readFileSync(
    path.join(f.source.directory, "activities.json"),
    "utf8",
  );
  const staged = stageRepairBaseline({
    root: f.root,
    sourceSnapshotId: "source",
    sourceManifestHash: f.source.manifestHash,
    snapshotId: "candidate",
  });
  const result = fs.readFileSync(
    path.join(staged.snapshotDirectory, "activities.json"),
    "utf8",
  );
  assert.equal(
    result,
    original.replace('"snapshotId":"source"', '"snapshotId":"candidate"'),
  );
});

test("rejects a private artifact mutation and symlinked source components", (t) => {
  for (const mode of ["mutation", "symlink"]) {
    const f = fixture(t);
    const pointer = fs.readFileSync(
      path.join(f.root, "data/approved-snapshot.json"),
    );
    const file = path.join(f.source.directory, "internal-events.json");
    if (mode === "mutation") fs.writeFileSync(file, '{"changed":true}');
    else {
      const outside = path.join(f.root, "outside.json");
      fs.copyFileSync(file, outside);
      fs.unlinkSync(file);
      fs.symlinkSync(outside, file);
    }
    assert.throws(
      () =>
        stageRepairBaseline({
          root: f.root,
          sourceSnapshotId: "source",
          sourceManifestHash: f.source.manifestHash,
          snapshotId: "candidate",
        }),
      /mismatch|unsafe_path|symlink/i,
    );
    assert.deepEqual(
      fs.readFileSync(path.join(f.root, "data/approved-snapshot.json")),
      pointer,
    );
    assert.equal(
      fs.existsSync(path.join(f.root, "data/snapshots/candidate")),
      false,
    );
  }
});

test("rejects symlinked geometry parent and invalid candidate identities", (t) => {
  const f = fixture(t);
  const args = {
    root: f.root,
    sourceSnapshotId: "source",
    sourceManifestHash: f.source.manifestHash,
    snapshotId: "candidate",
  };
  for (const snapshotId of ["../escape", "source", "", "."])
    assert.throws(() => stageRepairBaseline({ ...args, snapshotId }));
  const geometry = path.join(f.source.directory, "geometry");
  const relocated = path.join(f.root, "relocated-geometry");
  fs.renameSync(geometry, relocated);
  fs.symlinkSync(relocated, geometry);
  assert.throws(() => stageRepairBaseline(args), /unsafe_path/);
  assert.equal(
    fs.existsSync(path.join(f.root, "data/snapshots/candidate")),
    false,
  );
});

test("resolves only verified local LFS objects for an opt-in repair baseline", (t) => {
  for (const mode of ["exact", "missing", "tampered", "wrong_oid", "symlink"]) {
    const f = fixture(t);
    execFileSync("git", ["init", "-q", f.root]);
    const pointerPath = path.join(f.root, "data/approved-snapshot.json");
    const before = fs.readFileSync(pointerPath);
    const privateFile = path.join(f.source.directory, "internal-events.json");
    const body = fs.readFileSync(privateFile),
      digest = hashBuffer(body);
    const oid = mode === "wrong_oid" ? "0".repeat(64) : digest;
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${body.length}\n`;
    fs.writeFileSync(privateFile, pointer);
    const object = path.join(
      f.root,
      ".git/lfs/objects",
      digest.slice(0, 2),
      digest.slice(2, 4),
      digest,
    );
    fs.mkdirSync(path.dirname(object), { recursive: true });
    if (mode === "symlink") {
      const target = path.join(f.root, "target");
      fs.writeFileSync(target, body);
      fs.symlinkSync(target, object);
    } else if (mode !== "missing")
      fs.writeFileSync(object, mode === "tampered" ? "bad" : body);
    const args = {
      root: f.root,
      sourceSnapshotId: "source",
      sourceManifestHash: f.source.manifestHash,
      snapshotId: "candidate",
    };
    assert.throws(() => stageRepairBaseline(args), /artifact_mismatch/);
    if (mode === "exact") {
      const staged = stageRepairBaseline({ ...args, resolveLocalLfs: true });
      assert.deepEqual(
        fs.readFileSync(
          path.join(staged.snapshotDirectory, "internal-events.json"),
        ),
        body,
      );
      assert.throws(
        () => activateStagedSnapshot({ root: f.root, staged }),
        /lacks publication verification/,
      );
    } else {
      assert.throws(
        () => stageRepairBaseline({ ...args, resolveLocalLfs: true }),
        /artifact_mismatch|lfs_object_invalid/,
      );
      assert.equal(
        fs.existsSync(path.join(f.root, "data/snapshots/candidate")),
        false,
      );
    }
    assert.equal(fs.readFileSync(privateFile, "utf8"), pointer);
    assert.deepEqual(fs.readFileSync(pointerPath), before);
  }
});

test("rejects unverified December repair evidence without staging or changing the pointer", (t) => {
  const f = fixture(t);
  const pointerPath = path.join(f.root, "data/approved-snapshot.json");
  const pointer = fs.readFileSync(pointerPath);
  assert.throws(
    () =>
      stageRepairBaseline({
        root: f.root,
        sourceSnapshotId: f.source.snapshotId,
        sourceManifestHash: f.source.manifestHash,
        snapshotId: "candidate",
        passEvidenceBytes: Buffer.from("{}"),
      }),
    /december_repair_pass_evidence_mismatch/,
  );
  assert.deepEqual(fs.readFileSync(pointerPath), pointer);
  assert.equal(
    fs.existsSync(path.join(f.root, "data/snapshots/candidate")),
    false,
  );
});

test("occurrence-level repairs require an isolated output root and pass evidence", (t) => {
  const f = fixture(t);
  const before = fs.readFileSync(
    path.join(f.root, "data/approved-snapshot.json"),
  );
  const input = {
    root: f.root,
    sourceSnapshotId: f.source.snapshotId,
    sourceManifestHash: f.source.manifestHash,
    snapshotId: "restricted",
    occurrenceEvidence: {},
  };
  assert.throws(
    () =>
      stageRepairBaseline({ ...input, passEvidenceBytes: Buffer.from("{}") }),
    /repair_occurrence_requires_isolated_output_and_full_evidence/,
  );
  assert.throws(
    () =>
      stageRepairBaseline({
        ...input,
        outputRoot: path.join(f.root, "isolated"),
      }),
    /repair_occurrence_requires_isolated_output_and_full_evidence/,
  );
  assert.equal(
    fs.existsSync(path.join(f.root, "data/snapshots/restricted")),
    false,
  );
  assert.deepEqual(
    fs.readFileSync(path.join(f.root, "data/approved-snapshot.json")),
    before,
  );
});
