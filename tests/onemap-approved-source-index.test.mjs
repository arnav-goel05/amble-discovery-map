import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import {
  buildApprovedSourceVenueIndex,
  readApprovedSourceCapture,
} from "../scripts/lib/onemap-approved-source-index.mjs";
const require = createRequire(import.meta.url),
  Database = require("better-sqlite3");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
};
function tile(overrides = {}) {
  const feature = Buffer.from(JSON.stringify({ BATCH_LENGTH: 2 }));
  const batch = Buffer.from(
    JSON.stringify({
      "gml:id": ["real-id", "real-id"],
      "gml:name": ["Actual Building", null],
      Latitude: [1.301, null],
      Longitude: [103.812, null],
      ...overrides,
    }),
  );
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" } }));
  const padded = Buffer.concat([
    json,
    Buffer.alloc((4 - (json.length % 4)) % 4, 32),
  ]);
  const glb = Buffer.alloc(20);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(20 + padded.length, 8);
  glb.writeUInt32LE(padded.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  const header = Buffer.alloc(28);
  header.write("b3dm");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(
    28 + feature.length + batch.length + glb.length + padded.length,
    8,
  );
  header.writeUInt32LE(feature.length, 12);
  header.writeUInt32LE(batch.length, 20);
  return Buffer.concat([header, feature, batch, glb, padded]);
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "approved-source-index-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const capturePath = path.join(root, "capture/capture.json"),
    evidencePath = path.join(root, "data/evidence.json"),
    canonicalRoot = path.join(root, "public/poi-tiles/source");
  const uris = ["3/5/1_0.b3dm", "4/6/2_0.b3dm"],
    bytes = tile();
  const evidence = {
    schemaVersion: "poi-source-identity-evidence-v1",
    records: uris.map((uri) => ({
      sourceTile: `tiles/${uri}`,
      sourceSha256: hash(bytes),
      gmlIds: ["real-id", "real-id"],
    })),
  };
  write(evidencePath, JSON.stringify(evidence));
  const capture = {
    schemaVersion: "onemap-approved-source-capture-v1",
    status: "complete",
    scope: "approved-source-objects",
    approvedEvidence: {
      path: evidencePath,
      sha256: hash(fs.readFileSync(evidencePath)),
    },
    sourceRoot: "./tiles",
    entries: uris.map((sourceUri) => ({
      sourceUri,
      sourceSha256: hash(bytes),
      byteLength: bytes.length,
      requestUrl: `https://www.onemap.gov.sg/omapi/tilesets/sg_noterrain_tiles/${sourceUri}`,
      etag: '"actual-etag"',
      fetchedAt: "2026-11-15T12:00:00Z",
      fullSourceSha256Verified: true,
    })),
    counts: { expectedObjects: 2, capturedObjects: 2 },
  };
  const save = () => write(capturePath, JSON.stringify(capture));
  save();
  for (const uri of uris) {
    write(path.join(root, "capture/tiles", uri), bytes);
    write(path.join(canonicalRoot, uri), bytes);
  }
  return {
    root,
    capturePath,
    evidencePath,
    canonicalRoot,
    output: path.join(root, "candidate.sqlite"),
    capture,
    evidence,
    bytes,
    save,
  };
}
test("approved-source mode indexes actual full bytes and declares globally incomplete coverage", (t) => {
  const f = fixture(t);
  const result = buildApprovedSourceVenueIndex(f);
  assert.equal(result.oneMapRows, 2);
  assert.equal(result.globalCoverageComplete, false);
  const db = new Database(f.output, { readonly: true });
  t.after(() => db.close());
  const meta = Object.fromEntries(
    db
      .prepare("SELECT * FROM metadata")
      .all()
      .map((r) => [r.key, r.value]),
  );
  assert.equal(meta.onemap_index_scope, "approved-source-objects");
  assert.equal(meta.onemap_scope_complete, "true");
  assert.equal(meta.onemap_coverage_complete, "false");
  assert.equal(
    meta.onemap_scope_evidence_sha256,
    f.capture.approvedEvidence.sha256,
  );
  const rows = db.prepare("SELECT * FROM places").all();
  assert.equal(rows[0].latitude, 1.301);
  assert.equal(rows[0].batch_id, 0);
  assert.equal(rows[0].source_id, "3/5/1_0.b3dm:0");
  assert.equal(rows[0].tile_path, "public/poi-tiles/source/3/5/1_0.b3dm");
  assert.equal(JSON.parse(rows[0].tags_json).fullSourceSha256Verified, true);
  assert.equal(meta.onemap_unnamed_rows, "2");
});
test("incomplete, duplicated, foreign or dishonest approved scope cannot replace an index", (t) => {
  const f = fixture(t),
    original = structuredClone(f.capture);
  write(f.output, "previous-index");
  const changes = [
    (c) => (c.status = "partial"),
    (c) => (c.scope = "global"),
    (c) => c.entries.pop(),
    (c) => (c.entries[1] = c.entries[0]),
    (c) => (c.entries[1].sourceUri = "../escape.b3dm"),
    (c) => (c.counts.expectedObjects = 3),
    (c) => (c.approvedEvidence.sha256 = "0".repeat(64)),
    (c) => (c.approvedEvidence.path = "/wrong"),
    (c) => (c.sourceRoot = "../tiles"),
    (c) => (c.entries[0].fullSourceSha256Verified = false),
    (c) => (c.entries[0].sourceSha256 = "0".repeat(64)),
    (c) => (c.entries[0].byteLength += 1),
    (c) => (c.entries[0].requestUrl = "https://evil.test/tile"),
    (c) => (c.entries[0].etag = 'W/"weak"'),
  ];
  for (const change of changes) {
    f.capture = structuredClone(original);
    change(f.capture);
    write(f.capturePath, JSON.stringify(f.capture));
    assert.throws(() => buildApprovedSourceVenueIndex(f));
    assert.equal(fs.readFileSync(f.output, "utf8"), "previous-index");
  }
});
test("full hash, exact GML order, raw coordinate schema and canonical copies are mandatory", (t) => {
  const f = fixture(t);
  const staged = path.join(f.root, "capture/tiles/3/5/1_0.b3dm"),
    canonical = path.join(f.canonicalRoot, "3/5/1_0.b3dm");
  write(staged, Buffer.concat([f.bytes, Buffer.from("tamper")]));
  assert.throws(() => readApprovedSourceCapture(f), /hash\/length/);
  write(staged, f.bytes);
  write(canonical, Buffer.from("wrong"));
  assert.throws(() => readApprovedSourceCapture(f), /Canonical/);
  write(canonical, f.bytes);
  const replace = (bytes, ids = ["real-id", "real-id"]) => {
    for (const e of f.capture.entries) {
      e.sourceSha256 = hash(bytes);
      e.byteLength = bytes.length;
      write(path.join(f.root, "capture/tiles", e.sourceUri), bytes);
      write(path.join(f.canonicalRoot, e.sourceUri), bytes);
    }
    for (const r of f.evidence.records) {
      r.sourceSha256 = hash(bytes);
      r.gmlIds = ids;
    }
    write(f.evidencePath, JSON.stringify(f.evidence));
    f.capture.approvedEvidence.sha256 = hash(fs.readFileSync(f.evidencePath));
    f.save();
  };
  replace(tile(), ["different", "real-id"]);
  assert.throws(() => readApprovedSourceCapture(f), /batch ordering/);
  replace(tile({ Latitude: [null, null] }));
  assert.throws(() => readApprovedSourceCapture(f), /coordinate/);
  const broken = tile();
  const glbOffset =
    28 +
    [12, 16, 20, 24].reduce(
      (sum, offset) => sum + broken.readUInt32LE(offset),
      0,
    );
  broken.writeUInt32LE(3, glbOffset + 4);
  replace(broken);
  assert.throws(() => readApprovedSourceCapture(f), /GLB/);
});
test("cached full sources require explicit revalidation evidence when ETag is absent", (t) => {
  const f = fixture(t);
  f.capture.entries[0].etag = null;
  f.save();
  assert.throws(() => readApprovedSourceCapture(f), /provenance/);
  f.capture.entries[0].revalidatedAt = "2026-11-15T13:00:00Z";
  f.save();
  assert.equal(readApprovedSourceCapture(f).rows, 2);
});
test("approved source symlinks are rejected before candidate replacement", (t) => {
  const f = fixture(t),
    file = path.join(f.canonicalRoot, "3/5/1_0.b3dm");
  fs.rmSync(file);
  fs.symlinkSync(path.join(f.root, "capture/tiles/3/5/1_0.b3dm"), file);
  write(f.output, "previous");
  assert.throws(() => buildApprovedSourceVenueIndex(f), /symlink/);
  assert.equal(fs.readFileSync(f.output, "utf8"), "previous");
});
test("a source changed during private SQLite construction preserves the previous index", (t) => {
  const f = fixture(t);
  write(f.output, "previous-approved-index");
  const originalRead = fs.readFileSync;
  let captureReads = 0;
  fs.readFileSync = function (file, ...args) {
    if (path.resolve(String(file)) === f.capturePath && ++captureReads === 2)
      write(path.join(f.canonicalRoot, "3/5/1_0.b3dm"), "concurrent-tamper");
    return originalRead.call(this, file, ...args);
  };
  try {
    assert.throws(() => buildApprovedSourceVenueIndex(f), /Canonical/);
  } finally {
    fs.readFileSync = originalRead;
  }
  assert.equal(fs.readFileSync(f.output, "utf8"), "previous-approved-index");
  assert.equal(
    fs.readdirSync(f.root).some((name) => name.includes(".building-")),
    false,
  );
});
