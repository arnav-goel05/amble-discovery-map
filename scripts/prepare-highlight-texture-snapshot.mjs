#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  activateStagedSnapshot,
  hashBuffer,
  loadApprovedSnapshot,
  resolveActiveSnapshotAsset,
  stageImmutableSnapshot,
} from "./lib/approved-snapshot.mjs";
import { inspectGlb, readB3dm } from "./lib/background-lite-b3dm-container.mjs";
import { capHighlightedTextures } from "./lib/highlighted-textures.mjs";
import { highlightedTextureCap } from "./lib/highlighted-texture-config.cjs";

function* highlightContents(node) {
  if (node.content) yield node.content;
  for (const child of node.children ?? []) yield* highlightContents(child);
}

async function prepare({ root, sourceId, snapshotId, sourceManifestHash }) {
  const current = loadApprovedSnapshot({ root });
  if (current.snapshotId === sourceId) {
    if (sourceManifestHash && current.manifestHash !== sourceManifestHash)
      throw new Error(
        "The active snapshot does not match the source manifest hash",
      );
    return prepareFromSnapshot({
      root,
      active: current,
      current,
      sourceId,
      snapshotId,
    });
  }
  if (!sourceManifestHash || current.previousSnapshotId !== sourceId)
    throw new Error(
      "An archived source must be the pinned predecessor of the current candidate",
    );

  const directory = fs.mkdtempSync(path.join(root, "data/.highlight-source-"));
  try {
    const pointerPath = path.join(directory, "approved-snapshot.json");
    fs.writeFileSync(
      pointerPath,
      JSON.stringify({
        schemaVersion: "1.0",
        snapshotId: sourceId,
        manifestHash: sourceManifestHash,
      }),
    );
    const active = loadApprovedSnapshot({ root, pointerPath });
    return await prepareFromSnapshot({
      root,
      active,
      current,
      sourceId,
      snapshotId,
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function prepareFromSnapshot({
  root,
  active,
  current,
  sourceId,
  snapshotId,
}) {
  if (active.snapshotId !== sourceId || !active.geometryInventory)
    throw new Error("The active immutable snapshot must match the source ID");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(active.directory, "manifest.json"), "utf8"),
  );
  const { artifactHashes, contentHash, ...snapshot } = manifest;
  const artifacts = {};
  for (const [reference, hash] of Object.entries(artifactHashes)) {
    if (reference === active.geometryAssetsRef) continue;
    const bytes = fs.readFileSync(path.join(active.directory, reference));
    if (hashBuffer(bytes) !== hash)
      throw new Error(`Snapshot artifact changed: ${reference}`);
    artifacts[reference] = bytes;
  }

  const overlay = JSON.parse(artifacts[active.tilesetRef]);
  const catalogue = JSON.parse(artifacts[active.activitiesRef]);
  if (catalogue.snapshotId !== sourceId)
    throw new Error("Activity catalogue belongs to a different snapshot");
  catalogue.snapshotId = snapshotId;
  artifacts[active.activitiesRef] = `${JSON.stringify(catalogue)}\n`;
  const evidencePath = path.join(
    root,
    "data/poi-source-identity-evidence.json",
  );
  const originalEvidence = fs.readFileSync(evidencePath, "utf8");
  const evidence = JSON.parse(originalEvidence);
  if (evidence.snapshotId !== current.snapshotId)
    throw new Error("POI evidence belongs to a different snapshot");

  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "amble-highlight-textures-"),
  );
  try {
    const originalAssets = active.geometryInventory.assets.map((asset) => ({
      ...asset,
      sourcePath: resolveActiveSnapshotAsset({
        root,
        snapshotId: sourceId,
        reference: asset.path,
        active,
      }),
    }));
    const byReference = new Map(
      originalAssets.map((asset) => [asset.path, asset]),
    );
    const cappedByReference = new Map();
    const added = new Map();
    const limit = highlightedTextureCap({});

    for (const content of highlightContents(overlay.root)) {
      const reference = content.uri ?? content.url;
      if (!cappedByReference.has(reference)) {
        const asset = byReference.get(reference);
        if (!asset) throw new Error(`Undeclared highlight: ${reference}`);
        const original = fs.readFileSync(asset.sourcePath);
        if (
          original.length !== asset.bytes ||
          hashBuffer(original) !== asset.sha256
        )
          throw new Error(`Highlight hash mismatch: ${reference}`);
        const capped = await capHighlightedTextures(original, limit);
        const sha256 = hashBuffer(capped);
        const next = `geometry/${sha256}.b3dm`;
        if (next !== reference) {
          const oldTile = readB3dm(original);
          const newTile = readB3dm(capped);
          if (
            inspectGlb(oldTile.glb).retainedBufferViewSha256 !==
              inspectGlb(newTile.glb).retainedBufferViewSha256 ||
            ![
              "featureTableJson",
              "featureTableBinary",
              "batchTableJson",
              "batchTableBinary",
            ].every((key) => isDeepStrictEqual(oldTile[key], newTile[key]))
          )
            throw new Error(
              `Highlight geometry or identity changed: ${reference}`,
            );
          if (!byReference.has(next) && !added.has(next)) {
            const sourcePath = path.join(temporaryRoot, `${sha256}.b3dm`);
            fs.writeFileSync(sourcePath, capped);
            added.set(next, {
              path: next,
              sha256,
              bytes: capped.length,
              sourcePath,
            });
          }
        }
        cappedByReference.set(reference, next);
      }
      content.uri = cappedByReference.get(reference);
      delete content.url;
    }
    if (!added.size) throw new Error("No new capped highlights were produced");
    artifacts[active.tilesetRef] = `${JSON.stringify(overlay)}\n`;

    // Original content hashes remain in the inventory as the release verifier’s
    // extraction proof. Only the new hashes are referenced by the overlay.
    const staged = stageImmutableSnapshot({
      root,
      snapshot: { ...snapshot, snapshotId, previousSnapshotId: sourceId },
      artifacts,
      geometryAssets: [...originalAssets, ...added.values()],
      commitEligibility: { eligible: true },
    });
    const unchanged = loadApprovedSnapshot({ root });
    if (unchanged.manifestHash !== current.manifestHash)
      throw new Error(
        "The active candidate changed while capped highlights were prepared",
      );
    evidence.snapshotId = snapshotId;
    const evidenceTemp = `${evidencePath}.tmp-${process.pid}`;
    fs.writeFileSync(evidenceTemp, `${JSON.stringify(evidence, null, 2)}\n`, {
      flag: "wx",
    });
    fs.renameSync(evidenceTemp, evidencePath);
    try {
      activateStagedSnapshot({ root, staged });
    } catch (error) {
      fs.writeFileSync(evidenceTemp, originalEvidence, { flag: "wx" });
      fs.renameSync(evidenceTemp, evidencePath);
      throw error;
    }
    return {
      snapshotId,
      maximumTextureDimension: limit,
      originalHighlights: cappedByReference.size,
      newObjects: added.size,
      originalBytes: [...cappedByReference.keys()].reduce(
        (sum, ref) => sum + byReference.get(ref).bytes,
        0,
      ),
      cappedBytes: [...cappedByReference.values()].reduce(
        (sum, ref) => sum + (added.get(ref) ?? byReference.get(ref)).bytes,
        0,
      ),
    };
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

const [sourceId, snapshotId, sourceManifestHash] = process.argv.slice(2);
if (
  !sourceId ||
  !snapshotId ||
  sourceId === snapshotId ||
  process.argv.length > 5 ||
  (sourceManifestHash !== undefined &&
    !/^[a-f0-9]{64}$/.test(sourceManifestHash))
)
  throw new Error(
    "Usage: prepare-highlight-texture-snapshot.mjs <source-snapshot-id> <new-snapshot-id> [source-manifest-sha256]",
  );
// The release gate regenerates capped pixels to verify the exact content hash.
// Sharp's resize can round pixels differently on macOS and Linux.
if (process.platform !== "linux" || process.arch !== "x64")
  throw new Error(
    "Prepare production highlights with the release runner's Linux x64 Sharp build",
  );
console.log(
  JSON.stringify(
    await prepare({
      root: fileURLToPath(new URL("../", import.meta.url)),
      sourceId,
      snapshotId,
      sourceManifestHash,
    }),
    null,
    2,
  ),
);
