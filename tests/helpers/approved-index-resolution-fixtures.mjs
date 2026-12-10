import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { buildApprovedSourceVenueIndex } from "../../scripts/lib/onemap-approved-source-index.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
export function write(root, ref, bytes) {
  const file = path.join(root, ref);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}
export const approvedAlias = () => ({
  status: "approved",
  rawVenue: "Trusted Venue",
  canonicalVenue: "Trusted Hall",
  coordinates: { lat: 1.3003, lng: 103.8003 },
  acceptedGmlNames: ["Trusted Hall"],
  gmlIds: ["gml-a"],
  sourceTiles: [{ tilePath: "tiles/1/2/3_4.b3dm", batchIds: [0] }],
});
export function approvedIndexFixture(t, { competingBuildings = false } = {}) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "approved-index-resolution-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assetRoot = path.join(root, "assets"),
    canonicalRoot = path.join(assetRoot, "public/poi-tiles/source");
  const uri = "1/2/3_4.b3dm";
  const padded = (value, offset = 0, alignment = 8) => {
    const raw = Buffer.from(JSON.stringify(value));
    return Buffer.concat([
      raw,
      Buffer.alloc(
        (alignment - ((offset + raw.length) % alignment)) % alignment,
        32,
      ),
    ]);
  };
  const feature = padded({ BATCH_LENGTH: 2 }, 28);
  const batch = padded({
    "gml:id": ["gml-a", "gml-new"],
    "gml:name": ["Trusted Hall", "New Venue"],
    Latitude: [1.3, competingBuildings ? 1.3004 : 1.31],
    Longitude: [103.8, competingBuildings ? 103.8004 : 103.81],
  });
  const json = padded({ asset: { version: "2.0" } }, 0, 4);
  const glb = Buffer.alloc(20 + json.length);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(json.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  json.copy(glb, 20);
  const header = Buffer.alloc(28);
  header.write("b3dm");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + feature.length + batch.length + glb.length, 8);
  header.writeUInt32LE(feature.length, 12);
  header.writeUInt32LE(batch.length, 20);
  const bytes = Buffer.concat([header, feature, batch, glb]);
  const evidence = {
    schemaVersion: "poi-source-identity-evidence-v1",
    records: [
      {
        sourceTile: `tiles/${uri}`,
        sourceSha256: hash(bytes),
        gmlIds: ["gml-a", "gml-new"],
      },
    ],
  };
  const evidenceBytes = Buffer.from(JSON.stringify(evidence));
  const evidencePath = write(
    assetRoot,
    "data/poi-source-identity-evidence.json",
    evidenceBytes,
  );
  write(canonicalRoot, uri, bytes);
  const captureRoot = path.join(root, "capture");
  write(captureRoot, `tiles/${uri}`, bytes);
  const capture = {
    schemaVersion: "onemap-approved-source-capture-v1",
    status: "complete",
    scope: "approved-source-objects",
    globallyComplete: false,
    approvedEvidence: { path: evidencePath, sha256: hash(evidenceBytes) },
    sourceRoot: "./tiles",
    counts: { expectedObjects: 1, capturedObjects: 1 },
    entries: [
      {
        sourceUri: uri,
        sourceSha256: hash(bytes),
        byteLength: bytes.length,
        requestUrl: `https://www.onemap.gov.sg/omapi/tilesets/sg_noterrain_tiles/${uri}`,
        etag: null,
        fetchedAt: "2026-11-15T00:00:00Z",
        revalidatedAt: "2026-11-15T00:00:00Z",
        fullSourceSha256Verified: true,
      },
    ],
  };
  const capturePath = write(
    captureRoot,
    "capture.json",
    JSON.stringify(capture),
  );
  const dbPath = path.join(root, "index.sqlite");
  buildApprovedSourceVenueIndex({
    capturePath,
    evidencePath,
    canonicalRoot,
    output: dbPath,
  });
  return {
    root,
    assetRoot,
    canonicalRoot,
    evidencePath,
    capturePath,
    dbPath,
    uri,
    bytes,
  };
}
