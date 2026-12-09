import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const BASE = "https://www.onemap.gov.sg/omapi/tilesets/sg_noterrain_tiles/";
const MAX_PREFIX = 4 * 1024 * 1024;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const check = (value, message) => {
  if (!value) throw new Error(message);
};
const named = (value) => typeof value === "string" && value.trim().length > 0;
const normalize = (value) =>
  String(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
function read(file, maximum) {
  const info = fs.lstatSync(file);
  check(
    info.isFile() && !info.isSymbolicLink() && info.size <= maximum,
    "Invalid or oversized metadata input",
  );
  const bytes = fs.readFileSync(file);
  check(bytes.length <= maximum, "Metadata input grew beyond its limit");
  return bytes;
}
export function officialSourceUris(tileset) {
  const refs = new Set();
  const visit = (tile) => {
    check(tile && typeof tile === "object", "Invalid official tileset node");
    for (const content of [
      ...(tile.content ? [tile.content] : []),
      ...(tile.contents || []),
    ]) {
      const uri = content.uri ?? content.url;
      check(
        typeof uri === "string" &&
          /^[A-Za-z0-9_./-]+\.b3dm$/.test(uri) &&
          !uri.startsWith("/") &&
          !uri
            .split("/")
            .some((part) => !part || part === "." || part === ".."),
        "Unsafe or unsupported official source URI",
      );
      check(
        !content.uri || !content.url || content.uri === content.url,
        "Conflicting source URI aliases",
      );
      refs.add(uri);
    }
    for (const child of tile.children || []) visit(child);
  };
  visit(tileset.root);
  check(refs.size > 0, "Official tileset contains no B3DM content");
  return [...refs].sort();
}
export function decodeMetadataPrefix(bytes, objectByteLength) {
  check(
    bytes.length >= 28 &&
      bytes.length <= MAX_PREFIX &&
      bytes.toString("ascii", 0, 4) === "b3dm",
    "Invalid B3DM metadata prefix",
  );
  check(
    bytes.readUInt32LE(4) === 1 &&
      bytes.readUInt32LE(8) === objectByteLength &&
      objectByteLength >= bytes.length,
    "B3DM declared object length/version mismatch",
  );
  const lengths = [12, 16, 20, 24].map((offset) => bytes.readUInt32LE(offset));
  const end = 28 + lengths.reduce((sum, value) => sum + value, 0);
  check(
    end <= bytes.length && end + 12 <= objectByteLength,
    "Incomplete B3DM metadata tables",
  );
  const json = (offset, length) =>
    length
      ? JSON.parse(
          bytes
            .toString("utf8", offset, offset + length)
            .replace(/\0+$/, "")
            .trim(),
        )
      : {};
  const feature = json(28, lengths[0]);
  const batch = json(28 + lengths[0] + lengths[1], lengths[2]);
  const count = feature.BATCH_LENGTH;
  check(
    Number.isSafeInteger(count) && count >= 0,
    "Invalid B3DM batch cardinality",
  );
  const names = batch["gml:name"] ?? (count === 0 ? [] : null);
  const ids = batch["gml:id"] ?? (count === 0 ? [] : null);
  const latitudes =
    batch.Latitude ?? batch.latitude ?? (count === 0 ? [] : null);
  const longitudes =
    batch.Longitude ?? batch.longitude ?? (count === 0 ? [] : null);
  check(
    [names, ids, latitudes, longitudes].every(
      (array) => Array.isArray(array) && array.length === count,
    ),
    "Missing or mismatched raw B3DM identity/coordinate arrays",
  );
  check(
    ids.every((id) => typeof id === "string" && id.trim().length > 0) &&
      names.every((name) => name === null || typeof name === "string"),
    "Invalid raw B3DM names/GML identities",
  );
  const coordinates = (values, limit) =>
    values.map((value, index) => {
      if (!named(names[index])) return null;
      check(
        (typeof value === "number" ||
          (typeof value === "string" && value.trim() !== "")) &&
          Number.isFinite(Number(value)) &&
          Math.abs(Number(value)) <= limit,
        "Invalid raw B3DM coordinate",
      );
      return Number(value);
    });
  return {
    names,
    ids,
    latitudes: coordinates(latitudes, 90),
    longitudes: coordinates(longitudes, 180),
  };
}
function prefixFile(directory, entry) {
  check(
    entry.prefixRef === entry.sourceUri.replace(/\.b3dm$/, ".prefix.bin"),
    "Unexpected metadata prefix path",
  );
  let current = directory;
  for (const part of entry.prefixRef.split("/")) {
    current = path.join(current, part);
    check(
      !fs.lstatSync(current).isSymbolicLink(),
      "Metadata prefix paths cannot traverse symlinks",
    );
  }
  return current;
}
function verifiedPrefix(directory, entry, known) {
  check(
    entry.metadataOnly === true && entry.fullSourceSha256Verified === false,
    "Metadata-only provenance must remain explicit",
  );
  check(
    typeof entry.etag === "string" &&
      /^"[^"\r\n]+"$/.test(entry.etag) &&
      Number.isFinite(Date.parse(entry.fetchedAt)),
    "Missing stable metadata retrieval evidence",
  );
  const bytes = read(prefixFile(directory, entry), MAX_PREFIX);
  check(hash(bytes) === entry.prefixSha256, "Metadata prefix SHA256 mismatch");
  const range = /^bytes 0-(\d+)\/(\d+)$/.exec(entry.contentRange || "");
  check(
    range &&
      Number(range[1]) + 1 === bytes.length &&
      Number(range[2]) === entry.objectByteLength,
    "Metadata Content-Range/body length mismatch",
  );
  const decoded = decodeMetadataPrefix(bytes, entry.objectByteLength);
  const expected = known.get(`tiles/${entry.sourceUri}`);
  check(
    entry.expectedSourceSha256 === (expected?.sourceSha256 ?? null),
    "Expected source SHA256 provenance mismatch",
  );
  if (expected)
    check(
      JSON.stringify(decoded.ids) === JSON.stringify(expected.gmlIds),
      "Known source GML batch ordering changed; review upstream source",
    );
  return decoded;
}
export function validateMetadataCapture(
  capturePath,
  { evidencePath = null } = {},
) {
  const directory = path.dirname(path.resolve(capturePath));
  const captureBytes = read(capturePath, 64 * 1024 * 1024),
    capture = JSON.parse(captureBytes);
  check(
    capture.schemaVersion === "onemap-b3dm-metadata-capture-v1" &&
      capture.status === "complete",
    "Metadata capture is not complete",
  );
  check(
    capture.sourceManifest?.url === `${BASE}tileset.json` &&
      capture.sourceManifest.path === "../official-tileset.json",
    "Metadata manifest provenance is invalid",
  );
  const manifestBytes = read(
    path.resolve(directory, capture.sourceManifest.path),
    32 * 1024 * 1024,
  );
  check(
    hash(manifestBytes) === capture.sourceManifest.sha256,
    "Official source manifest SHA256 mismatch",
  );
  const uris = officialSourceUris(JSON.parse(manifestBytes));
  check(
    Array.isArray(capture.entries) &&
      capture.entries.length === uris.length &&
      capture.counts?.expectedObjects === uris.length &&
      capture.counts?.capturedObjects === uris.length,
    "Incomplete official source coverage counts",
  );
  check(
    JSON.stringify(capture.entries.map((entry) => entry.sourceUri).sort()) ===
      JSON.stringify(uris),
    "Metadata capture must cover every official source exactly once",
  );
  const known = new Map();
  if (evidencePath) {
    const evidence = JSON.parse(read(evidencePath, 16 * 1024 * 1024));
    check(
      evidence.schemaVersion === "poi-source-identity-evidence-v1" &&
        Array.isArray(evidence.records),
      "Invalid approved source identity evidence",
    );
    for (const entry of evidence.records) known.set(entry.sourceTile, entry);
  }
  let rows = 0,
    emptyObjects = 0,
    unnamedRows = 0;
  for (const entry of capture.entries) {
    const decoded = verifiedPrefix(directory, entry, known);
    const namedCount = decoded.names.filter(named).length;
    rows += namedCount;
    unnamedRows += decoded.names.length - namedCount;
    if (decoded.ids.length === 0) emptyObjects += 1;
  }
  check(rows > 0, "Complete metadata capture contains no named OneMap rows");
  return {
    directory,
    capture,
    known,
    rows,
    emptyObjects,
    unnamedRows,
    captureSha256: hash(captureBytes),
    manifestSha256: hash(manifestBytes),
  };
}
export function buildMetadataVenueIndex({
  capturePath,
  output,
  evidencePath = null,
}) {
  const validated = validateMetadataCapture(capturePath, { evidencePath });
  for (const suffix of ["-wal", "-shm"])
    check(
      !fs.existsSync(`${path.resolve(output)}${suffix}`),
      "Close and checkpoint the previous index before replacing it",
    );
  const Database = require("better-sqlite3");
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  const temporary = `${path.resolve(output)}.building-${process.pid}-${randomUUID()}`;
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
    let rows = 0;
    db.transaction(() => {
      for (const entry of validated.capture.entries) {
        const data = verifiedPrefix(
          validated.directory,
          entry,
          validated.known,
        );
        for (let index = 0; index < data.ids.length; index += 1) {
          const name = data.names[index];
          if (!named(name)) continue;
          const lat = data.latitudes[index],
            lng = data.longitudes[index];
          const result = insert.run(
            `${entry.sourceUri}:${index}`,
            name,
            normalize(name),
            lat,
            lng,
            data.ids[index],
            `public/poi-tiles/source/${entry.sourceUri}`,
            index,
            JSON.stringify({
              metadataOnly: true,
              fullSourceSha256Verified: false,
              prefixSha256: entry.prefixSha256,
              etag: entry.etag,
              sourceUrl: new URL(entry.sourceUri, BASE).href,
            }),
          );
          fts.run(result.lastInsertRowid, name, normalize(name));
          spatial.run(result.lastInsertRowid, lng, lng, lat, lat);
          rows += 1;
        }
      }
      const metadata = {
        built_at: new Date().toISOString(),
        onemap_rows: rows,
        osm_rows: 0,
        onemap_coverage_kind: "complete-official-b3dm-metadata",
        onemap_coverage_complete: true,
        onemap_source_objects: validated.capture.entries.length,
        onemap_empty_objects: validated.emptyObjects,
        onemap_unnamed_rows: validated.unnamedRows,
        source_manifest_sha256: validated.manifestSha256,
        metadata_capture_sha256: validated.captureSha256,
        full_source_sha256_verified: false,
      };
      const add = db.prepare("INSERT INTO metadata VALUES(?,?)");
      for (const [key, value] of Object.entries(metadata))
        add.run(key, String(value));
    })();
    check(
      rows === validated.rows &&
        db.pragma("quick_check", { simple: true }) === "ok",
      "Metadata index integrity check failed",
    );
    db.close();
    db = null;
    const final = validateMetadataCapture(capturePath, { evidencePath });
    check(
      final.captureSha256 === validated.captureSha256 &&
        final.manifestSha256 === validated.manifestSha256,
      "Metadata inputs changed during index construction",
    );
    fs.renameSync(temporary, path.resolve(output));
    return {
      output: path.resolve(output),
      oneMapRows: rows,
      oneMapObjects: validated.capture.entries.length,
      emptyObjects: validated.emptyObjects,
      unnamedRows: validated.unnamedRows,
      coverageKind: "complete-official-b3dm-metadata",
      fullSourceSha256Verified: false,
    };
  } finally {
    db?.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"])
      fs.rmSync(`${temporary}${suffix}`, { force: true });
  }
}
