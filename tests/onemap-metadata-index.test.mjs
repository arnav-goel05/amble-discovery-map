import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildMetadataVenueIndex,
  validateMetadataCapture,
  decodeMetadataPrefix,
  officialSourceUris,
} from "../scripts/lib/onemap-metadata-index.mjs";
const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const BASE = "https://www.onemap.gov.sg/omapi/tilesets/sg_noterrain_tiles/";
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
};
function prefix(overrides = {}) {
  const feature = Buffer.from(JSON.stringify({ BATCH_LENGTH: 1 }));
  const batch = Buffer.from(
    JSON.stringify({
      "gml:id": ["real-gml-id"],
      "gml:name": ["REAL SOURCE BUILDING"],
      Latitude: ["1.3012"],
      Longitude: [103.8123],
      ...overrides,
    }),
  );
  const header = Buffer.alloc(28);
  header.write("b3dm");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(100000, 8);
  header.writeUInt32LE(feature.length, 12);
  header.writeUInt32LE(batch.length, 20);
  return Buffer.concat([header, feature, batch]);
}
function fixture(t, uris = ["3/5/1_0.b3dm", "4/6/2_0.b3dm"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "onemap-metadata-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "metadata"),
    capturePath = path.join(directory, "capture.json");
  const manifest = {
    root: {
      children: uris.map((uri) => ({
        content: { uri },
      })),
    },
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  write(path.join(root, "official-tileset.json"), bytes);
  const entries = manifest.root.children.map(({ content }) => {
    const value = prefix();
    const prefixRef = content.uri.replace(/\.b3dm$/, ".prefix.bin");
    write(path.join(directory, prefixRef), value);
    return {
      sourceUri: content.uri,
      prefixRef,
      prefixSha256: hash(value),
      objectByteLength: 100000,
      etag: '"stable-official-etag"',
      contentRange: `bytes 0-${value.length - 1}/100000`,
      fetchedAt: "2026-11-15T12:00:00Z",
      metadataOnly: true,
      expectedSourceSha256: null,
      fullSourceSha256Verified: false,
    };
  });
  const capture = {
    schemaVersion: "onemap-b3dm-metadata-capture-v1",
    status: "complete",
    sourceManifest: {
      url: `${BASE}tileset.json`,
      sha256: hash(bytes),
      path: "../official-tileset.json",
    },
    entries,
    counts: { expectedObjects: 2, capturedObjects: 2 },
  };
  const save = () => write(capturePath, JSON.stringify(capture));
  save();
  return {
    root,
    directory,
    capturePath,
    capture,
    save,
    output: path.join(root, "venues.sqlite"),
  };
}

test("complete metadata mode builds actual named OneMap coordinates with explicit partial-byte provenance", (t) => {
  const f = fixture(t);
  const result = buildMetadataVenueIndex(f);
  assert.equal(result.oneMapRows, 2);
  assert.equal(result.oneMapObjects, 2);
  assert.equal(result.fullSourceSha256Verified, false);
  const db = new Database(f.output, { readonly: true });
  try {
    const rows = db.prepare("SELECT * FROM places ORDER BY id").all();
    assert.equal(rows[0].latitude, 1.3012);
    assert.equal(rows[0].longitude, 103.8123);
    assert.equal(rows[0].name, "REAL SOURCE BUILDING");
    assert.equal(rows[0].gml_id, "real-gml-id");
    assert.equal(rows[0].batch_id, 0);
    assert.equal(rows[0].tile_path, "public/poi-tiles/source/3/5/1_0.b3dm");
    assert.equal(JSON.parse(rows[0].tags_json).metadataOnly, true);
    assert.equal(JSON.parse(rows[0].tags_json).fullSourceSha256Verified, false);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS count FROM place_fts WHERE place_fts MATCH 'SOURCE'",
        )
        .get().count,
      2,
    );
    assert.equal(
      db.prepare("SELECT count(*) AS count FROM place_spatial").get().count,
      2,
    );
    const metadata = Object.fromEntries(
      db
        .prepare("SELECT key,value FROM metadata")
        .all()
        .map(({ key, value }) => [key, value]),
    );
    assert.equal(metadata.onemap_coverage_complete, "true");
    assert.equal(metadata.onemap_source_objects, "2");
    assert.equal(metadata.full_source_sha256_verified, "false");
    assert.equal(db.pragma("quick_check", { simple: true }), "ok");
  } finally {
    db.close();
  }
  assert.equal(fs.existsSync(path.join(f.root, "tiles")), false);
});

test("incomplete, missing, duplicate and foreign manifest coverage cannot replace an existing index", (t) => {
  const f = fixture(t);
  write(f.output, "existing-index-sentinel");
  const baseline = structuredClone(f.capture);
  const changes = [
    (capture) => {
      capture.status = "running";
    },
    (capture) => {
      capture.entries.pop();
    },
    (capture) => {
      capture.entries[1] = capture.entries[0];
    },
    (capture) => {
      capture.entries[0].sourceUri = "../outside.b3dm";
    },
    (capture) => {
      capture.sourceManifest.sha256 = "0".repeat(64);
    },
    (capture) => {
      capture.counts.capturedObjects = 1;
    },
    (capture) => {
      capture.entries[0].metadataOnly = false;
    },
    (capture) => {
      capture.entries[0].fullSourceSha256Verified = true;
    },
    (capture) => {
      capture.entries[0].prefixSha256 = "0".repeat(64);
    },
    (capture) => {
      capture.entries[0].contentRange = "bytes 1-100/100000";
    },
    (capture) => {
      capture.entries[0].prefixRef = "../outside.prefix.bin";
    },
    (capture) => {
      capture.entries[0].etag = 'W/"weak"';
    },
  ];
  for (const change of changes) {
    const candidate = structuredClone(baseline);
    change(candidate);
    write(f.capturePath, JSON.stringify(candidate));
    assert.throws(() => buildMetadataVenueIndex(f));
    assert.equal(fs.readFileSync(f.output, "utf8"), "existing-index-sentinel");
  }
});

test("raw prefix validation rejects truncated tables, cardinality mismatch and invented or invalid coordinates", () => {
  const valid = prefix();
  assert.equal(decodeMetadataPrefix(valid, 100000).ids[0], "real-gml-id");
  assert.throws(
    () => decodeMetadataPrefix(valid.subarray(0, valid.length - 1), 100000),
    /Incomplete/,
  );
  assert.throws(() => decodeMetadataPrefix(valid, 100001), /length\/version/);
  for (const changed of [
    { Latitude: [] },
    { Longitude: [null] },
    { Latitude: [""] },
    { Longitude: [181] },
    { "gml:id": [""] },
    { "gml:id": ["   "] },
  ])
    assert.throws(() => decodeMetadataPrefix(prefix(changed), 100000));
  for (const uri of [
    "../outside.b3dm",
    "https://foreign.invalid/a.b3dm",
    "3/%2e%2e/x.b3dm",
    "3/x.b3dm?key=x",
    "nested.json",
  ])
    assert.throws(
      () => officialSourceUris({ root: { content: { uri } } }),
      /Unsafe/,
    );
});

test("known source identity evidence checks actual batch ordering without claiming the full object hash was verified", (t) => {
  const f = fixture(t),
    evidencePath = path.join(f.root, "evidence.json");
  write(
    evidencePath,
    JSON.stringify({
      schemaVersion: "poi-source-identity-evidence-v1",
      records: [
        {
          sourceTile: "tiles/3/5/1_0.b3dm",
          sourceSha256: "a".repeat(64),
          gmlIds: ["real-gml-id"],
        },
      ],
    }),
  );
  f.capture.entries[0].expectedSourceSha256 = "a".repeat(64);
  f.save();
  assert.equal(
    validateMetadataCapture(f.capturePath, { evidencePath }).rows,
    2,
  );
  f.capture.entries[0].expectedSourceSha256 = "b".repeat(64);
  f.save();
  assert.throws(
    () => validateMetadataCapture(f.capturePath, { evidencePath }),
    /provenance mismatch/,
  );
  f.capture.entries[0].expectedSourceSha256 = "a".repeat(64);
  f.save();
  write(
    evidencePath,
    JSON.stringify({
      schemaVersion: "poi-source-identity-evidence-v1",
      records: [
        {
          sourceTile: "tiles/3/5/1_0.b3dm",
          sourceSha256: "a".repeat(64),
          gmlIds: ["different-real-source-id"],
        },
      ],
    }),
  );
  assert.throws(
    () => validateMetadataCapture(f.capturePath, { evidencePath }),
    /ordering changed/,
  );
});

test("zero-feature official objects are accounted without inventing batch fields", (t) => {
  const f = fixture(t);
  const feature = Buffer.from(JSON.stringify({ BATCH_LENGTH: 0 }));
  const empty = Buffer.alloc(28 + feature.length);
  empty.write("b3dm");
  empty.writeUInt32LE(1, 4);
  empty.writeUInt32LE(100000, 8);
  empty.writeUInt32LE(feature.length, 12);
  feature.copy(empty, 28);
  const entry = f.capture.entries[0];
  write(path.join(f.directory, entry.prefixRef), empty);
  entry.prefixSha256 = hash(empty);
  entry.contentRange = `bytes 0-${empty.length - 1}/100000`;
  f.save();
  const result = buildMetadataVenueIndex(f);
  assert.equal(result.oneMapRows, 1);
  assert.equal(result.oneMapObjects, 2);
  assert.equal(result.emptyObjects, 1);
});

test("the operator CLI metadata mode writes only the requested isolated candidate", (t) => {
  const f = fixture(t, ["fixture/only/1_0.b3dm", "fixture/only/2_0.b3dm"]);
  const script = fileURLToPath(
    new URL("../scripts/build-local-venue-index.mjs", import.meta.url),
  );
  const result = spawnSync(
    process.execPath,
    [script, "--onemap-metadata", f.capturePath, "--output", f.output],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).oneMapRows, 2);
  assert.equal(fs.existsSync(f.output), true);
});

test("unnamed features are accounted and duplicate GML parts retain their real source batch identity", (t) => {
  const f = fixture(t),
    entry = f.capture.entries[0];
  const feature = Buffer.from(JSON.stringify({ BATCH_LENGTH: 3 }));
  const batch = Buffer.from(
    JSON.stringify({
      "gml:id": ["part", "part", "unnamed"],
      "gml:name": ["ONE", "TWO", null],
      Latitude: [1.3, 1.31, null],
      Longitude: [103.8, 103.81, null],
    }),
  );
  const bytes = Buffer.alloc(28 + feature.length + batch.length);
  bytes.write("b3dm");
  bytes.writeUInt32LE(1, 4);
  bytes.writeUInt32LE(100000, 8);
  bytes.writeUInt32LE(feature.length, 12);
  bytes.writeUInt32LE(batch.length, 20);
  feature.copy(bytes, 28);
  batch.copy(bytes, 28 + feature.length);
  write(path.join(f.directory, entry.prefixRef), bytes);
  entry.prefixSha256 = hash(bytes);
  entry.contentRange = `bytes 0-${bytes.length - 1}/100000`;
  f.save();
  const result = buildMetadataVenueIndex(f);
  assert.equal(result.oneMapRows, 3);
  assert.equal(result.unnamedRows, 1);
  const db = new Database(f.output, { readonly: true });
  try {
    const parts = db
      .prepare(
        "SELECT source_id,batch_id,gml_id FROM places WHERE gml_id='part' ORDER BY batch_id",
      )
      .all();
    assert.equal(parts.length, 2);
    assert.deepEqual(
      parts.map(({ batch_id }) => batch_id),
      [0, 1],
    );
    assert.notEqual(parts[0].source_id, parts[1].source_id);
  } finally {
    db.close();
  }
});
