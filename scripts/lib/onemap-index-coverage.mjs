import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readApprovedSourceCapture } from "./onemap-approved-source-index.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const check = (condition, message) => {
  if (!condition) throw new Error(`OneMap index coverage: ${message}`);
};
const digest = (file) => {
  const stat = fs.lstatSync(file);
  check(
    stat.isFile() && !stat.isSymbolicLink(),
    "proof inputs must be regular files",
  );
  return sha(fs.readFileSync(file));
};

function assertNoApprovedProofRows(db) {
  if (
    !db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='places'",
      )
      .get()
  )
    return;
  const proofRow = db
    .prepare(
      "SELECT 1 AS present FROM places WHERE source='onemap-3d' AND (NOT json_valid(tags_json) OR json_extract(tags_json,'$.fullSourceSha256Verified') = 1 OR json_extract(tags_json,'$.sourceSha256') IS NOT NULL) LIMIT 1",
    )
    .get();
  check(
    !proofRow,
    "approved source proof rows cannot lose their scope metadata",
  );
}

export function assertOneMapIndexCoverageCurrent(coverage) {
  check(
    coverage?.schemaVersion === "1.0" &&
      coverage.scope === "approved-source-objects" &&
      coverage.globalCoverage === false &&
      coverage.scopeComplete === true,
    "invalid approved-only descriptor",
  );
  const { fingerprint, ...identity } = coverage;
  check(
    fingerprint === sha(JSON.stringify(identity)),
    "descriptor fingerprint mismatch",
  );
  check(
    digest(coverage.indexPath) === coverage.indexSha256 &&
      digest(coverage.capturePath) === coverage.captureSha256 &&
      digest(coverage.evidencePath) === coverage.evidenceSha256,
    "pinned index/capture/evidence changed",
  );
  for (const suffix of ["-wal", "-journal"])
    check(
      !fs.existsSync(coverage.indexPath + suffix),
      "index must be closed and checkpointed",
    );
  return true;
}

// Synchronous and deliberately uncached. Callers may retain a fully validated
// descriptor within one command, but must check its bytes before using it and
// revalidate the full source capture again at publication.
export function readOneMapIndexCoverage({
  dbPath,
  evidencePath,
  canonicalRoot,
}) {
  if (!fs.existsSync(dbPath)) return null;
  const indexPath = path.resolve(dbPath);
  const db = new Database(indexPath, { readonly: true });
  try {
    if (
      !db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'",
        )
        .get()
    ) {
      assertNoApprovedProofRows(db);
      return null;
    }
    const metadata = Object.fromEntries(
      db
        .prepare("SELECT key,value FROM metadata")
        .all()
        .map((row) => [row.key, row.value]),
    );
    if (metadata.onemap_index_scope !== "approved-source-objects") {
      check(
        metadata.onemap_coverage_kind !== "approved-source-objects" &&
          metadata.onemap_coverage_complete !== "false" &&
          !Object.keys(metadata).some((key) => key.startsWith("onemap_scope_")),
        "partial/approved-scope metadata cannot fall back to legacy resolution",
      );
      assertNoApprovedProofRows(db);
      return null;
    }
    const indexSha256 = digest(indexPath);
    check(
      metadata.onemap_scope_complete === "true" &&
        metadata.onemap_coverage_complete === "false" &&
        metadata.full_source_sha256_verified === "true",
      "scope must be complete only within approved source objects",
    );
    check(
      path.isAbsolute(metadata.onemap_scope_capture_path ?? ""),
      "capture path must be absolute",
    );
    const capturePath = metadata.onemap_scope_capture_path;
    const proof = readApprovedSourceCapture({
      capturePath,
      evidencePath,
      canonicalRoot,
    });
    check(
      proof.captureSha256 === metadata.onemap_scope_capture_sha256 &&
        proof.evidenceSha256 === metadata.onemap_scope_evidence_sha256,
      "metadata does not match source proof",
    );
    check(
      String(proof.objects.length) === metadata.onemap_scope_source_objects &&
        String(proof.rows) === metadata.onemap_scope_rows,
      "scope counts do not match source proof",
    );
    const rows = db
      .prepare(
        "SELECT source_id,name,gml_id,tile_path,batch_id,latitude,longitude,tags_json FROM places WHERE source='onemap-3d'",
      )
      .all();
    check(
      rows.length === proof.rows,
      "index row count differs from approved sources",
    );
    const byId = new Map(rows.map((row) => [row.source_id, row]));
    check(byId.size === rows.length, "duplicate source rows");
    for (const { entry, data } of proof.objects)
      for (let batch = 0; batch < data.ids.length; batch += 1) {
        const name = data.names[batch];
        if (typeof name !== "string" || !name.trim()) continue;
        const row = byId.get(`${entry.sourceUri}:${batch}`);
        check(
          row &&
            row.name === name &&
            row.gml_id === data.ids[batch] &&
            row.tile_path === `public/poi-tiles/source/${entry.sourceUri}` &&
            row.batch_id === batch &&
            row.latitude === data.latitudes[batch] &&
            row.longitude === data.longitudes[batch],
          "index row differs from exact approved source identity",
        );
        const tags = JSON.parse(row.tags_json);
        check(
          tags.fullSourceSha256Verified === true &&
            tags.sourceSha256 === entry.sourceSha256 &&
            tags.sourceUrl === entry.requestUrl,
          "index row lacks full source proof",
        );
      }
    const identity = {
      schemaVersion: "1.0",
      scope: "approved-source-objects",
      globalCoverage: false,
      scopeComplete: true,
      indexPath,
      indexSha256,
      evidencePath: path.resolve(evidencePath),
      evidenceSha256: proof.evidenceSha256,
      capturePath,
      captureSha256: proof.captureSha256,
      canonicalRoot: path.resolve(canonicalRoot),
      sourceObjectCount: proof.objects.length,
      rows: proof.rows,
    };
    const coverage = {
      ...identity,
      fingerprint: sha(JSON.stringify(identity)),
    };
    assertOneMapIndexCoverageCurrent(coverage);
    return coverage;
  } finally {
    db.close();
  }
}
