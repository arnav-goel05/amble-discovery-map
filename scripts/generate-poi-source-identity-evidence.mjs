#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  loadApprovedPoiCatalogue,
  normalizeSourceTile,
  parseB3dmGmlIds,
} from "./lib/poi-source-identity-evidence.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    "source-cache": { type: "string", default: "public/poi-tiles/source" },
    output: {
      type: "string",
      default: "data/poi-source-identity-evidence.json",
    },
  },
});
const outputPath = path.resolve(root, values.output);
const sourceRoot = path.resolve(root, values["source-cache"]);
const active = loadApprovedPoiCatalogue({ root });
const pois = active.pois;
const sources = new Map();

for (const poi of pois) {
  const manifest = JSON.parse(
    await readFile(
      path.join(
        root,
        "public",
        path.dirname(poi.data),
        "extraction-manifest.json",
      ),
      "utf8",
    ),
  );
  for (const tile of manifest.tiles ?? []) {
    const sourceTile = normalizeSourceTile(tile.sourceTile);
    const previous = sources.get(sourceTile);
    if (previous && previous !== tile.sourceSha256)
      throw new Error(`Conflicting source hashes for ${sourceTile}`);
    sources.set(sourceTile, tile.sourceSha256);
  }
}

// Restored background fragments are release inputs even after their POI expires.
const manifest = JSON.parse(
  await readFile(path.join(active.directory, "manifest.json"), "utf8"),
);
if (manifest.backgroundTilesetRef) {
  const bytes = await readFile(
    path.join(active.directory, manifest.backgroundTilesetRef),
  );
  if (
    createHash("sha256").update(bytes).digest("hex") !==
    manifest.artifactHashes[manifest.backgroundTilesetRef]
  )
    throw new Error("Active background manifest hash mismatch");
  const visit = (tile) => {
    if (tile.extras?.snapshotBackgroundSource) {
      const sourceTile = normalizeSourceTile(
        `tiles/${tile.extras.snapshotBackgroundSource}`,
      );
      if (!sources.has(sourceTile)) sources.set(sourceTile, null);
    }
    for (const child of tile.children ?? []) visit(child);
  };
  visit(JSON.parse(bytes).root);
}
const records = [];
for (const [sourceTile, sourceSha256] of [...sources].sort(([left], [right]) =>
  left.localeCompare(right),
)) {
  const bytes = await readFile(
    path.join(sourceRoot, sourceTile.replace(/^tiles\//u, "")),
  );
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  if (sourceSha256 && actualSha256 !== sourceSha256)
    throw new Error(
      `Pristine source hash mismatch for ${sourceTile}: expected ${sourceSha256}, received ${actualSha256}`,
    );
  records.push({
    sourceTile,
    sourceSha256: actualSha256,
    gmlIds: parseB3dmGmlIds(bytes),
  });
}

const evidence = {
  schemaVersion: "poi-source-identity-evidence-v1",
  snapshotId: active.snapshotId,
  records,
};
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(
  JSON.stringify({
    snapshotId: active.snapshotId,
    sourceObjectCount: records.length,
    sourceIdentityCount: records.reduce(
      (total, record) => total + record.gmlIds.length,
      0,
    ),
    outputPath,
  }),
);
