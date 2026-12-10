import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  approvedSnapshot,
  temporaryState,
} from "./helpers/baseline-fixtures.mjs";
import {
  stageImmutableSnapshot,
  writeActiveSnapshotPointer,
  loadApprovedSnapshot,
  loadApprovedSnapshotGeometry,
  resolveActiveSnapshotAsset,
} from "../scripts/lib/approved-snapshot.mjs";
function fixture(t, overrides = {}) {
  const f = temporaryState("snapshot-metadata-cache-");
  t.after(f.cleanup);
  const events = JSON.stringify([{ padding: "x".repeat(2 * 1024 * 1024) }]);
  const args = {
    root: f.root,
    snapshot: approvedSnapshot({
      snapshotId: "cache-one",
      ...overrides,
      landmarksRef: "landmarks.json",
      poisRef: "pois.json",
      tilesetRef: "tileset.json",
      eventsRef: "events.json",
      backgroundTilesetRef: "background-tileset.json",
      geometryAssetsRef: "geometry-assets.json",
    }),
    artifacts: {
      "landmarks.json": "[]",
      "pois.json": "[]",
      "events.json": events,
      "tileset.json": '{"asset":{"version":"1.0"},"root":{"children":[]}}',
      "background-tileset.json":
        '{"asset":{"version":"1.0"},"root":{"children":[]}}',
    },
    commitEligibility: { eligible: true },
  };
  const staged = stageImmutableSnapshot(args);
  writeActiveSnapshotPointer({
    root: f.root,
    snapshotId: staged.snapshotId,
    manifestPath: staged.manifestPath,
  });
  return { ...f, args, staged, events };
}

test("200 repeated full and scoped geometry admissions bound JSON reads to one cold verification", (t) => {
  const f = fixture(t),
    original = fs.readFileSync;
  let eventReads = 0,
    bytes = 0;
  fs.readFileSync = function (file, ...args) {
    const result = original.call(this, file, ...args);
    if (String(file).endsWith("events.json")) eventReads++;
    bytes += Buffer.byteLength(result);
    return result;
  };
  try {
    for (let i = 0; i < 200; i++) {
      loadApprovedSnapshot({ root: f.root });
      const geometry = loadApprovedSnapshotGeometry({ root: f.root });
      resolveActiveSnapshotAsset({
        root: f.root,
        snapshotId: geometry.snapshotId,
        reference: "background-tileset.json",
        active: geometry,
      });
    }
    assert.equal(eventReads, 1);
    assert.ok(
      bytes < f.events.length + 512 * 1024,
      `Read ${bytes} bytes for ${f.events.length}-byte catalogue`,
    );
  } finally {
    fs.readFileSync = original;
  }
});

test("scoped geometry admission does not inspect unrelated catalogues and cannot expose them", (t) => {
  const f = fixture(t);
  fs.writeFileSync(
    path.join(f.staged.snapshotDirectory, "events.json"),
    "tampered",
  );
  const geometry = loadApprovedSnapshotGeometry({ root: f.root });
  assert.throws(
    () =>
      resolveActiveSnapshotAsset({
        root: f.root,
        snapshotId: geometry.snapshotId,
        reference: "events.json",
        active: geometry,
      }),
    /cannot serve catalogue/,
  );
  assert.throws(
    () => loadApprovedSnapshot({ root: f.root, geometryOnly: true }),
    /hash mismatch/,
  );
});

test("metadata drift invalidates cached proof even when an old mtime is restored", (t) => {
  const f = fixture(t);
  loadApprovedSnapshot({ root: f.root });
  const file = path.join(f.staged.snapshotDirectory, "pois.json"),
    stat = fs.statSync(file);
  fs.writeFileSync(file, "{}");
  fs.utimesSync(file, stat.atime, stat.mtime);
  assert.throws(() => loadApprovedSnapshot({ root: f.root }), /hash mismatch/);
});

test("geometry JSON and inventory drift invalidate scoped proof without reading binaries", (t) => {
  for (const reference of ["geometry-assets.json", "background-tileset.json"]) {
    const f = fixture(t);
    loadApprovedSnapshotGeometry({ root: f.root });
    fs.appendFileSync(path.join(f.staged.snapshotDirectory, reference), " ");
    assert.throws(
      () => loadApprovedSnapshotGeometry({ root: f.root }),
      /hash mismatch/,
    );
  }
});

test("cached freshness crosses staleAfter per request and trusted handles are immutable", (t) => {
  const f = fixture(t);
  const before = loadApprovedSnapshot({
    root: f.root,
    now: new Date("2026-07-15T00:00:00.000Z"),
  });
  const after = loadApprovedSnapshot({
    root: f.root,
    now: new Date("2030-07-15T00:00:00.000Z"),
  });
  assert.equal(before.stale, false);
  assert.equal(after.stale, true);
  assert.equal(after.freshness, "potentially_outdated");
  assert.match(after.warning, /last published/);
  assert.equal(
    loadApprovedSnapshot({
      root: f.root,
      now: new Date("2026-07-15T00:00:00.000Z"),
    }).stale,
    false,
  );
  assert.throws(() => before.geometryInventory.assets.push({}));
  assert.throws(() => {
    before.publicRefs.pois = "private.json";
  });
});

test("pointer changes select the new verified snapshot and bounded LRU eviction revalidates", (t) => {
  const fixtures = Array.from({ length: 5 }, () => fixture(t)),
    first = fixtures[0],
    original = fs.readFileSync;
  let firstReads = 0;
  fs.readFileSync = function (file, ...args) {
    if (
      String(file) === path.join(first.staged.snapshotDirectory, "events.json")
    )
      firstReads++;
    return original.call(this, file, ...args);
  };
  try {
    for (const f of fixtures) loadApprovedSnapshot({ root: f.root });
    loadApprovedSnapshot({ root: first.root });
    assert.equal(firstReads, 2);
  } finally {
    fs.readFileSync = original;
  }
  const next = stageImmutableSnapshot({
    ...first.args,
    snapshot: {
      ...first.args.snapshot,
      snapshotId: "cache-two",
      previousSnapshotId: "cache-one",
    },
  });
  writeActiveSnapshotPointer({
    root: first.root,
    snapshotId: next.snapshotId,
    manifestPath: next.manifestPath,
  });
  assert.equal(
    loadApprovedSnapshot({ root: first.root }).snapshotId,
    "cache-two",
  );
  fs.writeFileSync(
    path.join(first.root, "data/approved-snapshot.json"),
    JSON.stringify({
      schemaVersion: "1.0",
      snapshotId: "cache-two",
      manifestHash: "0".repeat(64),
    }),
  );
  assert.throws(
    () => loadApprovedSnapshot({ root: first.root }),
    /manifest hash/,
  );
});

test("explicitly outdated manifests stay stale before their deadline, including cache hits", (t) => {
  const f = fixture(t, {
    freshness: "potentially_outdated",
    staleAfter: "2099-01-01T00:00:00.000Z",
  });
  for (let i = 0; i < 2; i++) {
    const active = loadApprovedSnapshot({
      root: f.root,
      now: new Date("2026-07-15T00:00:00.000Z"),
    });
    assert.equal(active.stale, true);
    assert.match(active.warning, /potentially outdated/);
  }
});
