import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  decodeMetadataPrefix,
  officialSourceUris,
} from "./onemap-metadata-index.mjs";
const require = createRequire(import.meta.url);
const BASE = "https://www.onemap.gov.sg/omapi/tilesets/sg_noterrain_tiles/";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const check = (value, message) => {
  if (!value) throw new Error(message);
};
const named = (value) => typeof value === "string" && value.trim().length > 0;
function read(file, maximum) {
  const info = fs.lstatSync(file);
  check(
    info.isFile() && !info.isSymbolicLink() && info.size <= maximum,
    "Invalid approved-source input file",
  );
  const bytes = fs.readFileSync(file);
  check(bytes.length <= maximum, "Approved-source input exceeds size limit");
  return bytes;
}
function safeFile(root, uri) {
  let file = path.resolve(root);
  check(
    !fs.lstatSync(file).isSymbolicLink(),
    "Approved-source root cannot be a symlink",
  );
  for (const part of uri.split("/")) {
    file = path.join(file, part);
    check(
      !fs.lstatSync(file).isSymbolicLink(),
      "Approved-source paths cannot traverse symlinks",
    );
  }
  return file;
}
function decodeFull(bytes) {
  check(
    bytes.length >= 40 && bytes.toString("ascii", 0, 4) === "b3dm",
    "Invalid full B3DM source",
  );
  const end =
    28 +
    [12, 16, 20, 24].reduce(
      (sum, offset) => sum + bytes.readUInt32LE(offset),
      0,
    );
  check(
    end <= 4 * 1024 * 1024 && end + 12 <= bytes.length,
    "Invalid full B3DM table bounds",
  );
  const decoded = decodeMetadataPrefix(bytes.subarray(0, end), bytes.length);
  check(
    bytes.toString("ascii", end, end + 4) === "glTF" &&
      [1, 2].includes(bytes.readUInt32LE(end + 4)) &&
      bytes.readUInt32LE(end + 8) >= 12 &&
      bytes.readUInt32LE(end + 8) <= bytes.length - end &&
      bytes.length - end - bytes.readUInt32LE(end + 8) <= 7,
    "Invalid full B3DM GLB payload bounds",
  );
  return decoded;
}
export function readApprovedSourceCapture({
  capturePath,
  evidencePath,
  canonicalRoot,
}) {
  check(
    typeof evidencePath === "string" && typeof canonicalRoot === "string",
    "Approved-source validation requires canonical evidence and source root",
  );
  const captureBytes = read(capturePath, 16 * 1024 * 1024),
    capture = JSON.parse(captureBytes);
  const evidenceBytes = read(evidencePath, 16 * 1024 * 1024),
    evidence = JSON.parse(evidenceBytes);
  check(
    evidence.schemaVersion === "poi-source-identity-evidence-v1" &&
      Array.isArray(evidence.records) &&
      evidence.records.length > 0,
    "Invalid approved source identity evidence",
  );
  const known = new Map();
  for (const record of evidence.records) {
    check(
      typeof record.sourceTile === "string" &&
        record.sourceTile.startsWith("tiles/"),
      "Invalid approved source path",
    );
    const uri = record.sourceTile.slice(6);
    officialSourceUris({ root: { content: { uri } } });
    check(
      !known.has(uri) &&
        /^[a-f0-9]{64}$/.test(record.sourceSha256) &&
        Array.isArray(record.gmlIds),
      "Duplicate or invalid approved source evidence",
    );
    known.set(uri, record);
  }
  check(
    capture.schemaVersion === "onemap-approved-source-capture-v1" &&
      capture.status === "complete" &&
      capture.scope === "approved-source-objects",
    "Approved-source capture is not scope-complete",
  );
  check(
    capture.approvedEvidence?.path === path.resolve(evidencePath) &&
      capture.approvedEvidence.sha256 === hash(evidenceBytes),
    "Approved-source evidence hash/path mismatch",
  );
  check(
    capture.sourceRoot === "./tiles",
    "Approved-source capture root must be ./tiles",
  );
  check(
    Array.isArray(capture.entries) &&
      capture.entries.length === known.size &&
      capture.counts?.expectedObjects === known.size &&
      capture.counts?.capturedObjects === known.size,
    "Incomplete approved-source capture counts",
  );
  check(
    JSON.stringify(capture.entries.map((entry) => entry.sourceUri).sort()) ===
      JSON.stringify([...known.keys()].sort()),
    "Capture must cover every approved source exactly once",
  );
  const sourceRoot = path.join(
    path.dirname(path.resolve(capturePath)),
    "tiles",
  );
  const objects = [];
  let rows = 0,
    unnamedRows = 0;
  for (const entry of capture.entries) {
    const expected = known.get(entry.sourceUri);
    check(
      entry.fullSourceSha256Verified === true &&
        entry.sourceSha256 === expected.sourceSha256 &&
        entry.requestUrl === new URL(entry.sourceUri, BASE).href &&
        ((typeof entry.etag === "string" && /^"[^"\r\n]+"$/.test(entry.etag)) ||
          (entry.etag === null &&
            Number.isFinite(Date.parse(entry.revalidatedAt)))) &&
        Number.isFinite(Date.parse(entry.fetchedAt)),
      "Invalid approved-source retrieval provenance",
    );
    const bytes = read(
      safeFile(sourceRoot, entry.sourceUri),
      128 * 1024 * 1024,
    );
    check(
      bytes.length === entry.byteLength &&
        hash(bytes) === expected.sourceSha256,
      "Approved full source hash/length mismatch",
    );
    const data = decodeFull(bytes);
    check(
      JSON.stringify(data.ids) === JSON.stringify(expected.gmlIds),
      "Approved source GML batch ordering mismatch",
    );
    const canonical = read(
      safeFile(canonicalRoot, entry.sourceUri),
      128 * 1024 * 1024,
    );
    check(
      canonical.length === bytes.length &&
        hash(canonical) === expected.sourceSha256,
      "Canonical approved source hash mismatch",
    );
    rows += data.names.filter(named).length;
    unnamedRows += data.names.filter((value) => !named(value)).length;
    objects.push({ entry, data });
  }
  check(rows > 0, "Approved source capture has no named rows");
  return {
    capture,
    objects,
    rows,
    unnamedRows,
    captureSha256: hash(captureBytes),
    evidenceSha256: hash(evidenceBytes),
  };
}
export function buildApprovedSourceVenueIndex({
  capturePath,
  evidencePath,
  canonicalRoot,
  output,
}) {
  const input = { capturePath, evidencePath, canonicalRoot };
  const validated = readApprovedSourceCapture(input);
  check(
    path.extname(output) === ".sqlite",
    "Approved-source output must be a SQLite candidate",
  );
  for (const suffix of ["-wal", "-shm"])
    check(
      !fs.existsSync(`${path.resolve(output)}${suffix}`),
      "Close and checkpoint the previous index before replacing it",
    );
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  const temporary = `${path.resolve(output)}.building-${randomUUID()}`;
  const Database = require("better-sqlite3");
  let db;
  try {
    db = new Database(temporary);
    db.exec(`CREATE TABLE places(id INTEGER PRIMARY KEY,source TEXT NOT NULL,source_id TEXT NOT NULL,name TEXT NOT NULL,normalized_name TEXT NOT NULL,aliases TEXT NOT NULL DEFAULT '',address TEXT,postal_code TEXT,latitude REAL NOT NULL,longitude REAL NOT NULL,kind TEXT,gml_id TEXT,tile_path TEXT,batch_id INTEGER,tags_json TEXT);
      CREATE VIRTUAL TABLE place_fts USING fts5(name,normalized_name,aliases,address,content='places',content_rowid='id');
      CREATE VIRTUAL TABLE place_spatial USING rtree(id,min_lng,max_lng,min_lat,max_lat);
      CREATE TABLE osm_footprints(id INTEGER PRIMARY KEY,osm_id TEXT NOT NULL,name TEXT,address TEXT,postal_code TEXT,centroid_lat REAL NOT NULL,centroid_lng REAL NOT NULL,coordinates_json TEXT NOT NULL,tags_json TEXT NOT NULL);
      CREATE VIRTUAL TABLE footprint_spatial USING rtree(id,min_lng,max_lng,min_lat,max_lat);
      CREATE INDEX places_source_id ON places(source,source_id); CREATE INDEX places_postal_code ON places(postal_code);
      CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
    const insert = db.prepare(
      "INSERT INTO places(source,source_id,name,normalized_name,latitude,longitude,kind,gml_id,tile_path,batch_id,tags_json) VALUES('onemap-3d',?,?,?,?,?,'building',?,?,?,?)",
    );
    const fts = db.prepare(
      "INSERT INTO place_fts(rowid,name,normalized_name,aliases,address) VALUES(?,?,?,'',NULL)",
    );
    const spatial = db.prepare("INSERT INTO place_spatial VALUES(?,?,?,?,?)");
    const normalize = (value) =>
      value
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");
    db.transaction(() => {
      for (const { entry, data } of validated.objects)
        for (let i = 0; i < data.ids.length; i += 1) {
          const name = data.names[i];
          if (!named(name)) continue;
          const lat = data.latitudes[i],
            lng = data.longitudes[i];
          const result = insert.run(
            `${entry.sourceUri}:${i}`,
            name,
            normalize(name),
            lat,
            lng,
            data.ids[i],
            `public/poi-tiles/source/${entry.sourceUri}`,
            i,
            JSON.stringify({
              metadataOnly: false,
              fullSourceSha256Verified: true,
              sourceSha256: entry.sourceSha256,
              sourceUrl: entry.requestUrl,
            }),
          );
          fts.run(result.lastInsertRowid, name, normalize(name));
          spatial.run(result.lastInsertRowid, lng, lng, lat, lat);
        }
      const metadata = {
        built_at: new Date().toISOString(),
        onemap_rows: validated.rows,
        osm_rows: 0,
        onemap_index_scope: "approved-source-objects",
        onemap_coverage_kind: "approved-source-objects",
        onemap_coverage_complete: false,
        onemap_scope_complete: true,
        onemap_scope_evidence_sha256: validated.evidenceSha256,
        onemap_scope_capture_sha256: validated.captureSha256,
        onemap_scope_capture_path: path.resolve(capturePath),
        onemap_scope_source_objects: validated.objects.length,
        onemap_scope_rows: validated.rows,
        onemap_unnamed_rows: validated.unnamedRows,
        full_source_sha256_verified: true,
      };
      const add = db.prepare("INSERT INTO metadata VALUES(?,?)");
      for (const [key, value] of Object.entries(metadata))
        add.run(key, String(value));
    })();
    check(
      db.pragma("quick_check", { simple: true }) === "ok" &&
        db.prepare("SELECT count(*) AS count FROM places").get().count ===
          validated.rows,
      "Approved-source index integrity failure",
    );
    db.close();
    db = null;
    const final = readApprovedSourceCapture(input);
    check(
      final.captureSha256 === validated.captureSha256 &&
        final.evidenceSha256 === validated.evidenceSha256,
      "Approved-source inputs changed during build",
    );
    fs.renameSync(temporary, path.resolve(output));
    return {
      output: path.resolve(output),
      oneMapRows: validated.rows,
      oneMapObjects: validated.objects.length,
      indexScope: "approved-source-objects",
      globalCoverageComplete: false,
      fullSourceSha256Verified: true,
    };
  } finally {
    db?.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"])
      fs.rmSync(`${temporary}${suffix}`, { force: true });
  }
}
