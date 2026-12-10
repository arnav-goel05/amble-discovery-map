import { repairDecemberCatalogues } from "./december-evidence-repair.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  hashBuffer,
  loadApprovedSnapshotPublic,
  stageImmutableSnapshot,
} from "../approved-snapshot.mjs";

// Reject symlinks in every component, including the snapshot directory itself.
function safeSourceFile(root, directory, ref) {
  const base = path.resolve(root);
  const file = path.resolve(directory, ref);
  if (
    !file.startsWith(`${path.resolve(directory)}${path.sep}`) ||
    !file.startsWith(`${base}${path.sep}`)
  )
    throw new Error(`repair_source_unsafe_path:${ref}`);
  let current = base;
  for (const component of path.relative(base, file).split(path.sep)) {
    current = path.join(current, component);
    if (fs.lstatSync(current).isSymbolicLink())
      throw new Error(`repair_source_unsafe_path:${ref}`);
  }
  if (!fs.lstatSync(file).isFile())
    throw new Error(`repair_source_unsafe_path:${ref}`);
  return file;
}

// Resolve only a canonical LFS pointer whose oid is the manifest-pinned digest.
// Git supplies the local common directory (including linked worktrees); no LFS
// command, network access, or checkout mutation is performed.
function readPinnedArtifact({
  root,
  directory,
  ref,
  expected,
  resolveLocalLfs,
}) {
  const bytes = fs.readFileSync(safeSourceFile(root, directory, ref));
  if (hashBuffer(bytes) === expected) return bytes;
  if (!resolveLocalLfs)
    throw new Error(`repair_source_artifact_mismatch:${ref}`);
  const pointer = bytes.toString("utf8");
  const match =
    /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (0|[1-9][0-9]*)\n$/.exec(
      pointer,
    );
  if (
    !match ||
    match[1] !== expected ||
    !Number.isSafeInteger(Number(match[2]))
  )
    throw new Error(`repair_source_artifact_mismatch:${ref}`);
  let common;
  try {
    common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    common = fs.realpathSync(path.resolve(root, common));
    const object = safeSourceFile(
      common,
      common,
      path.join(
        "lfs",
        "objects",
        expected.slice(0, 2),
        expected.slice(2, 4),
        expected,
      ),
    );
    const body = fs.readFileSync(object);
    if (body.length !== Number(match[2]) || hashBuffer(body) !== expected)
      throw new Error("invalid object");
    return body;
  } catch {
    throw new Error(`repair_source_lfs_object_invalid:${ref}`);
  }
}

// Locate a top-level JSON string value without serializing any other value.
function replaceCatalogueId(bytes, sourceId, candidateId) {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes))
    throw new Error("repair_source_catalogue_invalid_utf8");
  const parsed = JSON.parse(text);
  if (parsed.snapshotId !== sourceId)
    throw new Error("repair_source_catalogue_snapshot_mismatch");
  let depth = 0,
    found = null;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      const start = i++;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === '"') break;
        i++;
      }
      const end = i + 1;
      if (depth === 1 && JSON.parse(text.slice(start, end)) === "snapshotId") {
        let colon = end;
        while (/\s/.test(text[colon] ?? "") && colon < text.length) colon++;
        if (text[colon] !== ":") continue;
        let value = colon + 1;
        while (/\s/.test(text[value] ?? "") && value < text.length) value++;
        if (text[value] !== '"' || found)
          throw new Error("repair_source_catalogue_snapshot_mismatch");
        let finish = value + 1;
        while (finish < text.length) {
          if (text[finish] === "\\") {
            finish += 2;
            continue;
          }
          if (text[finish] === '"') break;
          finish++;
        }
        if (JSON.parse(text.slice(value, finish + 1)) !== sourceId)
          throw new Error("repair_source_catalogue_snapshot_mismatch");
        found = [value, finish + 1];
      }
    } else if (text[i] === "{" || text[i] === "[") depth++;
    else if (text[i] === "}" || text[i] === "]") depth--;
  }
  if (!found) throw new Error("repair_source_catalogue_snapshot_mismatch");
  return Buffer.from(
    text.slice(0, found[0]) +
      JSON.stringify(candidateId) +
      text.slice(found[1]),
  );
}

// Stage a byte-preserving baseline for a separately reviewed repair. This does
// not perform reconciliation, attest rendering or authorize activation.
export function stageRepairBaseline({
  root,
  sourceSnapshotId,
  sourceManifestHash,
  snapshotId,
  resolveLocalLfs = false,
  passEvidenceBytes = null,
  occurrenceEvidence = null,
  outputRoot = root,
}) {
  if (
    occurrenceEvidence &&
    (!passEvidenceBytes || path.resolve(root) === path.resolve(outputRoot))
  )
    throw new Error(
      "repair_occurrence_requires_isolated_output_and_full_evidence",
    );
  const active = loadApprovedSnapshotPublic({ root });
  if (
    active.snapshotId !== sourceSnapshotId ||
    active.manifestHash !== sourceManifestHash
  )
    throw new Error("repair_source_pin_mismatch");
  const manifestBytes = fs.readFileSync(
    safeSourceFile(root, active.directory, "manifest.json"),
  );
  if (hashBuffer(manifestBytes) !== sourceManifestHash)
    throw new Error("repair_source_pin_mismatch");
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (
    !manifest.internalEventsRef ||
    !manifest.activitiesRef ||
    !manifest.backgroundTilesetRef ||
    !manifest.geometryAssetsRef ||
    !active.geometryInventory
  )
    throw new Error("repair_source_incomplete_contract");
  const artifacts = Object.create(null);
  for (const [ref, expected] of Object.entries(manifest.artifactHashes)) {
    if (ref === manifest.geometryAssetsRef) continue; // inventory embeds snapshot identity
    const bytes = readPinnedArtifact({
      root,
      directory: active.directory,
      ref,
      expected,
      resolveLocalLfs: resolveLocalLfs && ref === manifest.internalEventsRef,
    });
    artifacts[ref] = bytes;
  }

  // Public catalogue identity belongs to the immutable snapshot containing it.
  // Preserve every record byte-semantically while changing only that identity.
  artifacts[manifest.activitiesRef] = replaceCatalogueId(
    artifacts[manifest.activitiesRef],
    active.snapshotId,
    snapshotId,
  );
  let repair = null;
  if (passEvidenceBytes !== null) {
    repair = repairDecemberCatalogues({
      internal: JSON.parse(
        artifacts[manifest.internalEventsRef].toString("utf8"),
      ),
      publicCatalogue: JSON.parse(
        artifacts[manifest.activitiesRef].toString("utf8"),
      ),
      passEvidenceBytes,
      occurrenceEvidence,
      landmarks: occurrenceEvidence
        ? JSON.parse(artifacts[manifest.landmarksRef].toString("utf8"))
        : null,
    });
    artifacts[manifest.internalEventsRef] = Buffer.from(
      `${JSON.stringify(repair.internal, null, 2)}\n`,
    );
    artifacts[manifest.activitiesRef] = Buffer.from(
      `${JSON.stringify(repair.publicCatalogue, null, 2)}\n`,
    );
  }
  // Parse the inventory from the exact hash-checked bytes, not the loader's reread.
  const inventoryBytes = fs.readFileSync(
    safeSourceFile(root, active.directory, manifest.geometryAssetsRef),
  );
  if (
    hashBuffer(inventoryBytes) !==
    manifest.artifactHashes[manifest.geometryAssetsRef]
  )
    throw new Error("repair_source_artifact_mismatch:geometry_inventory");
  const inventory = JSON.parse(inventoryBytes.toString("utf8"));
  if (JSON.stringify(inventory) !== JSON.stringify(active.geometryInventory))
    throw new Error("repair_source_geometry_mismatch");
  const geometryAssets = inventory.assets.map((asset) => ({
    ...asset,
    sourcePath: safeSourceFile(root, active.directory, asset.path),
  }));
  // Retain the stored manifest's freshness, not the dynamically aged view.
  const snapshot = {
    ...manifest,
    snapshotId,
    previousSnapshotId: active.snapshotId,
    eventPipelineProvenance: {
      ...(manifest.eventPipelineProvenance ?? {}),
      repairBaseline: {
        sourceSnapshotId: active.snapshotId,
        sourceManifestHash: active.manifestHash,
        reconciliation: occurrenceEvidence
          ? "occurrence_level_diagnostic_only"
          : repair
            ? "bounded_diagnostic_only"
            : "not_performed",
        ...(repair ? { applied: repair.applied, holds: repair.holds } : {}),
        publicationGates: "not_run",
      },
    },
  };
  delete snapshot.artifactHashes;
  delete snapshot.contentHash;
  const staged = stageImmutableSnapshot({
    root: outputRoot,
    snapshot,
    artifacts,
    geometryAssets,
    commitEligibility: { eligible: true },
  });
  // Do not return the trusted staging handle: this baseline has not passed
  // reconciliation or any publication gates and must not be activated.
  return {
    snapshotId: staged.snapshotId,
    snapshotDirectory: staged.snapshotDirectory,
    manifestPath: staged.manifestPath,
    manifestHash: staged.manifestHash,
  };
}
