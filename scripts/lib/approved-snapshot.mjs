import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { validateApprovedSnapshot } from "./contracts/baseline-contracts.mjs";
import {
  snapshotGeometryFile,
  verifySnapshotGeometryFiles,
  assertSnapshotGeometryUnchanged,
} from "./snapshot-geometry-files.mjs";
import { createSnapshotMetadataCache } from "./snapshot-metadata-cache.mjs";
import { isStructuralVenueLabel } from "./event-pipeline/venue-values.mjs";

const require = createRequire(import.meta.url);
const geometryContract = require("./snapshot-geometry-contract.cjs");
const baseBuildingRelease = require("../../data/building-asset-release.json");
const approvedHandles = new WeakMap();
const stagedGeometryProofs = new WeakMap();
const {
  validatePublicActivityCatalogue,
  validatePublicLandmarks,
} = require("./public-event-catalogue.cjs");

export class ApprovedSnapshotError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ApprovedSnapshotError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new ApprovedSnapshotError(code, message);
};
export const hashBuffer = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");
export const hashFile = (file) => hashBuffer(fs.readFileSync(file));
export function computeSnapshotContentHash(manifest) {
  const { contentHash: _contentHash, ...contract } = manifest;
  return hashBuffer(JSON.stringify(contract));
}

export function migrateApprovedSnapshotV2(snapshot) {
  if (snapshot?.schemaVersion === "3.0") return structuredClone(snapshot);
  if (
    !snapshot ||
    !["1.0", "2.0"].includes(snapshot.schemaVersion) ||
    !Array.isArray(snapshot.events)
  )
    fail(
      "snapshot_migration_invalid",
      "A v1/v2 snapshot with events is required for v3 migration",
    );
  const events = snapshot.events.map((event) => {
    const locationStatus =
      event.locationStatus ??
      (event.approvedLocationId ? "approved" : "needs_review");
    const lifecycleState =
      event.lifecycleState ??
      (event.status === "review"
        ? "held"
        : event.status === "archived"
          ? "archived"
          : event.status === "excluded"
            ? "excluded"
            : "active");
    const publicPlacement =
      event.publicPlacement ??
      (locationStatus === "approved"
        ? "mapped"
        : locationStatus === "not_mappable"
          ? "off_map"
          : "none");
    const mappingStatus =
      event.mappingStatus ??
      (locationStatus === "approved"
        ? "approved"
        : locationStatus === "not_mappable"
          ? "not_required"
          : "pending_review");
    const freshness =
      event.freshness === "stale" || event.stale === true ? "stale" : "current";
    const publishedEventId =
      event.publishedEventId ?? event.identityAnchor ?? event.id;
    return {
      ...event,
      publishedEventId,
      identityAnchor: event.identityAnchor ?? publishedEventId,
      lifecycleState,
      publicPlacement,
      mappingStatus,
      freshness,
      sourceContributions:
        event.sourceContributions ??
        (event.sources ?? []).map((source) => ({
          sourceRecordId:
            source.sourceRecordId ?? `${source.source}:${source.sourceId}`,
          freshness,
          lastConfirmedAt: snapshot.publishedAt ?? null,
          staleSince:
            freshness === "stale"
              ? (event.staleSince ?? snapshot.publishedAt ?? null)
              : null,
          staleReason:
            freshness === "stale"
              ? (event.staleReason ?? "legacy_snapshot")
              : null,
          fields: ["title", "schedule", "location"],
        })),
      fieldFreshness: event.fieldFreshness ?? {
        title: freshness,
        schedule: freshness,
        location: freshness,
      },
    };
  });
  return {
    ...snapshot,
    schemaVersion: "3.0",
    migratedFromSchemaVersion: snapshot.schemaVersion,
    events,
  };
}

export function assembleCandidateSnapshot({
  events = [],
  previousSnapshotId = null,
} = {}) {
  const identities = new Set();
  const outcomes = { active: [], held: [], archived: [], excluded: [] };
  for (const event of events) {
    const publishedEventId =
      event.publishedEventId ?? event.identityAnchor ?? event.id;
    if (!publishedEventId || identities.has(publishedEventId))
      fail(
        "snapshot_event_identity_invalid",
        `Candidate event identity is missing or duplicated: ${publishedEventId ?? "missing"}`,
      );
    identities.add(publishedEventId);
    if (
      isStructuralVenueLabel(event.venue) ||
      isStructuralVenueLabel(event.venueName)
    )
      fail(
        "snapshot_event_venue_invalid",
        `Candidate event contains a structural venue label: ${publishedEventId}`,
      );
    const lifecycleState = event.lifecycleState ?? "held";
    if (!(lifecycleState in outcomes))
      fail(
        "snapshot_event_state_invalid",
        `Candidate event lifecycle is invalid: ${lifecycleState}`,
      );
    if (
      event.publicPlacement === "mapped" &&
      event.mappingStatus !== "approved"
    )
      fail(
        "snapshot_event_geometry_invalid",
        `Mapped event lacks approved geometry: ${publishedEventId}`,
      );
    if (
      lifecycleState === "active" &&
      !["mapped", "off_map"].includes(event.publicPlacement)
    )
      fail(
        "snapshot_event_placement_invalid",
        `Active event lacks public placement: ${publishedEventId}`,
      );
    outcomes[lifecycleState].push({
      ...event,
      publishedEventId,
      identityAnchor: event.identityAnchor ?? publishedEventId,
    });
  }
  return {
    schemaVersion: "3.0",
    previousSnapshotId,
    events: [
      ...outcomes.active,
      ...outcomes.held,
      ...outcomes.archived,
      ...outcomes.excluded,
    ],
    outcomes,
    counts: Object.fromEntries(
      Object.entries(outcomes).map(([key, values]) => [key, values.length]),
    ),
  };
}

function readJson(file, code) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    fail(code, `${path.basename(file)} could not be read: ${error.message}`);
  }
}

function safeSnapshotId(snapshotId) {
  if (
    typeof snapshotId !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(snapshotId)
  )
    fail("snapshot_id_invalid", "Active snapshot identity is invalid");
  return snapshotId;
}

function resolveInside(directory, reference) {
  const resolved = path.resolve(directory, reference);
  if (resolved === directory || !resolved.startsWith(`${directory}${path.sep}`))
    fail(
      "snapshot_reference_invalid",
      `Snapshot reference escapes its directory: ${reference}`,
    );
  return resolved;
}

export function writeActiveSnapshotPointer({
  root,
  snapshotId,
  manifestPath,
  pointerPath = path.join(root, "data/approved-snapshot.json"),
}) {
  safeSnapshotId(snapshotId);
  if (!fs.existsSync(manifestPath))
    fail(
      "snapshot_manifest_missing",
      "Cannot activate a missing snapshot manifest",
    );
  const pointer = {
    schemaVersion: "1.0",
    snapshotId,
    manifestHash: hashFile(manifestPath),
  };
  fs.mkdirSync(path.dirname(pointerPath), { recursive: true });
  const temporary = `${pointerPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(pointer, null, 2)}\n`, {
    mode: 0o644,
  });
  fs.renameSync(temporary, pointerPath);
  return pointer;
}

function readApprovedSnapshot({
  root,
  pointerPath = path.join(root, "data/approved-snapshot.json"),
  now = new Date(),
  geometryOnly = false,
  publicOnly = false,
} = {}) {
  if (!root) fail("snapshot_root_missing", "Snapshot root is required");
  if (!fs.existsSync(pointerPath))
    fail(
      "snapshot_pointer_missing",
      "No active approved snapshot is configured",
    );
  const pointer = readJson(pointerPath, "snapshot_pointer_invalid");
  if (
    pointer.schemaVersion !== "1.0" ||
    !/^[a-f0-9]{64}$/i.test(pointer.manifestHash ?? "")
  )
    fail("snapshot_pointer_invalid", "Active snapshot pointer is invalid");
  const snapshotId = safeSnapshotId(pointer.snapshotId);
  const snapshotDirectory = path.join(root, "data/snapshots", snapshotId);
  const manifestPath = path.join(snapshotDirectory, "manifest.json");
  if (!fs.existsSync(manifestPath))
    fail("snapshot_manifest_missing", `Manifest for ${snapshotId} is missing`);
  if (hashFile(manifestPath) !== pointer.manifestHash)
    fail(
      "snapshot_manifest_hash_mismatch",
      "Active snapshot manifest hash does not match its pointer",
    );
  let manifest;
  try {
    manifest = validateApprovedSnapshot(
      readJson(manifestPath, "snapshot_manifest_invalid"),
    );
  } catch (error) {
    if (error instanceof ApprovedSnapshotError) throw error;
    fail(error.code ?? "snapshot_manifest_invalid", error.message);
  }
  if (manifest.snapshotId !== snapshotId)
    fail(
      "snapshot_identity_mismatch",
      "Pointer and manifest snapshot identities differ",
    );
  if (computeSnapshotContentHash(manifest) !== manifest.contentHash)
    fail(
      "snapshot_content_hash_mismatch",
      "Snapshot content hash does not match its manifest contract",
    );
  if (!manifest.artifactHashes || typeof manifest.artifactHashes !== "object")
    fail(
      "snapshot_artifact_hashes_missing",
      "Snapshot artifact hashes are required",
    );
  const geometryRefs = [
    manifest.tilesetRef,
    manifest.backgroundTilesetRef,
    manifest.geometryAssetsRef,
  ].filter(Boolean);
  const checkedRefs = geometryOnly
    ? geometryRefs
    : [
        manifest.landmarksRef,
        manifest.poisRef,
        manifest.tilesetRef,
        manifest.activitiesRef,
        manifest.eventsRef,
        ...(!publicOnly ? [manifest.internalEventsRef] : []),
        manifest.backgroundTilesetRef,
        manifest.geometryAssetsRef,
      ].filter(Boolean);
  for (const reference of checkedRefs) {
    const file = resolveInside(snapshotDirectory, reference);
    const expectedHash = manifest.artifactHashes[reference];
    if (!fs.existsSync(file))
      fail(
        "snapshot_artifact_missing",
        `Snapshot artifact is missing: ${reference}`,
      );
    if (
      !/^[a-f0-9]{64}$/i.test(expectedHash ?? "") ||
      hashFile(file) !== expectedHash
    )
      fail(
        "snapshot_artifact_hash_mismatch",
        `Snapshot artifact hash mismatch: ${reference}`,
      );
  }
  const geometryInventory = manifest.geometryAssetsRef
    ? geometryContract.validateSnapshotGeometryInventory(
        readJson(
          resolveInside(snapshotDirectory, manifest.geometryAssetsRef),
          "snapshot_geometry_invalid",
        ),
        { snapshotId },
      )
    : null;
  if (geometryInventory)
    geometryContract.validateSnapshotGeometryTilesets(
      geometryInventory,
      [manifest.tilesetRef, manifest.backgroundTilesetRef].map((reference) =>
        readJson(
          resolveInside(snapshotDirectory, reference),
          "snapshot_geometry_invalid",
        ),
      ),
      { baseReleaseId: baseBuildingRelease.releaseId },
    );
  const stale =
    manifest.freshness === "potentially_outdated" ||
    new Date(now) > new Date(manifest.staleAfter);
  const publicBase = `/api/snapshot/assets/${encodeURIComponent(snapshotId)}/`;
  const active = {
    ...manifest,
    ...(geometryInventory ? { geometryInventory } : {}),
    freshness: stale ? "potentially_outdated" : manifest.freshness,
    stale,
    warning: stale
      ? `Event data may be potentially outdated; last published ${manifest.publishedAt}.`
      : null,
    publicRefs: {
      landmarks: `${publicBase}${manifest.landmarksRef.split("/").map(encodeURIComponent).join("/")}`,
      pois: `${publicBase}${manifest.poisRef.split("/").map(encodeURIComponent).join("/")}`,
      tileset: `${publicBase}${manifest.tilesetRef.split("/").map(encodeURIComponent).join("/")}`,
      ...(manifest.backgroundTilesetRef
        ? {
            backgroundTileset: `${publicBase}${manifest.backgroundTilesetRef.split("/").map(encodeURIComponent).join("/")}`,
          }
        : {}),
      ...(manifest.eventsRef
        ? {
            events: `${publicBase}${manifest.eventsRef.split("/").map(encodeURIComponent).join("/")}`,
          }
        : {}),
      ...(manifest.activitiesRef
        ? {
            activities: `${publicBase}${manifest.activitiesRef.split("/").map(encodeURIComponent).join("/")}`,
          }
        : {}),
    },
    directory: snapshotDirectory,
    manifestHash: pointer.manifestHash,
  };
  approvedHandles.set(active, {
    root: path.resolve(root),
    pointerPath,
    geometryOnly,
    publicOnly,
    manifestFreshness: manifest.freshness,
  });
  return active;
}

const cachedSnapshot = createSnapshotMetadataCache({
  readSnapshot: readApprovedSnapshot,
  contextFor: (active) => approvedHandles.get(active),
  registerHandle: (active, context) => approvedHandles.set(active, context),
  fail,
  filesFor: ({ root, pointerPath, geometryOnly, publicOnly }) => {
    const pointer = readJson(pointerPath, "snapshot_pointer_invalid");
    const directory = path.join(
      root,
      "data/snapshots",
      safeSnapshotId(pointer.snapshotId),
    );
    const manifestPath = path.join(directory, "manifest.json");
    const manifest = validateApprovedSnapshot(
      readJson(manifestPath, "snapshot_manifest_invalid"),
    );
    const references = geometryOnly
      ? [
          manifest.tilesetRef,
          manifest.backgroundTilesetRef,
          manifest.geometryAssetsRef,
        ]
      : [
          manifest.landmarksRef,
          manifest.poisRef,
          manifest.tilesetRef,
          manifest.eventsRef,
          manifest.activitiesRef,
          ...(!publicOnly ? [manifest.internalEventsRef] : []),
          manifest.backgroundTilesetRef,
          manifest.geometryAssetsRef,
        ];
    return [
      pointerPath,
      manifestPath,
      ...references.filter(Boolean).map((ref) => resolveInside(directory, ref)),
    ];
  },
});

export function loadApprovedSnapshot(options = {}) {
  return cachedSnapshot(options, false);
}

// Public delivery verifies its complete public contract independently from the
// private occurrence catalogue. Pipeline and publication retain full admission.
export function loadApprovedSnapshotPublic(options = {}) {
  return cachedSnapshot(options, false, true);
}

export function loadApprovedSnapshotGeometry(options = {}) {
  return cachedSnapshot(options, true);
}

export function resolveActiveSnapshotAsset({
  root,
  snapshotId,
  reference,
  active: suppliedActive,
}) {
  if (suppliedActive && !approvedHandles.has(suppliedActive))
    fail(
      "snapshot_asset_handle_invalid",
      "Snapshot handle was not verified by the loader",
    );
  if (suppliedActive) {
    const context = approvedHandles.get(suppliedActive);
    const pointer = readJson(context.pointerPath, "snapshot_pointer_invalid");
    if (
      context.root !== path.resolve(root) ||
      pointer.snapshotId !== suppliedActive.snapshotId ||
      pointer.manifestHash !== suppliedActive.manifestHash
    )
      fail(
        "snapshot_asset_not_active",
        "Snapshot handle no longer selects the active pointer",
      );
  }
  const active = suppliedActive ?? loadApprovedSnapshotPublic({ root });
  if (active.snapshotId !== snapshotId)
    fail("snapshot_asset_not_active", "Only active snapshot assets are public");
  const allowed = new Set(
    [
      active.landmarksRef,
      active.poisRef,
      active.tilesetRef,
      active.activitiesRef,
      active.eventsRef,
      active.backgroundTilesetRef,
    ].filter(Boolean),
  );
  const geometryAsset = geometryContract.geometryAssetForReference(
    active.geometryInventory,
    reference,
  );
  if (geometryAsset)
    return snapshotGeometryFile(active.directory, geometryAsset);
  if (!allowed.has(reference))
    fail(
      "snapshot_asset_unapproved",
      "Snapshot asset is not part of the public contract",
    );
  const context = approvedHandles.get(active);
  if (
    context.geometryOnly &&
    ![active.tilesetRef, active.backgroundTilesetRef].includes(reference)
  )
    fail(
      "snapshot_asset_scope_invalid",
      "Geometry verification cannot serve catalogue artifacts",
    );
  return resolveInside(active.directory, reference);
}

export function stageImmutableSnapshot({
  root,
  snapshot,
  artifacts,
  commitEligibility,
  geometryAssets = [],
}) {
  if (commitEligibility?.eligible !== true)
    fail(
      "snapshot_commit_ineligible",
      `Snapshot is not publishable: ${commitEligibility?.reason ?? "commit_gate_failed"}`,
    );
  if (!snapshot || typeof artifacts !== "object" || Array.isArray(artifacts))
    fail(
      "snapshot_stage_invalid",
      "Snapshot metadata and artifacts are required",
    );
  const snapshotId = safeSnapshotId(snapshot.snapshotId);
  const snapshotDirectory = path.join(root, "data/snapshots", snapshotId);
  if (fs.existsSync(snapshotDirectory))
    fail(
      "snapshot_immutable_exists",
      `Immutable snapshot ${snapshotId} already exists`,
    );
  geometryContract.validateSnapshotGeometryReferences(snapshot);
  if (!Array.isArray(geometryAssets))
    fail("snapshot_geometry_invalid", "Geometry source files must be an array");
  if (geometryAssets.length && !snapshot.geometryAssetsRef)
    fail(
      "snapshot_geometry_invalid",
      "Geometry files require a declared inventory",
    );
  const inventory = snapshot.geometryAssetsRef
    ? geometryContract.validateSnapshotGeometryInventory(
        {
          schemaVersion: "snapshot-geometry-assets-v1",
          snapshotId,
          assets: geometryAssets.map(({ path, sha256, bytes }) => ({
            path,
            sha256,
            bytes,
          })),
        },
        { snapshotId },
      )
    : null;
  const stageArtifacts = { ...artifacts };
  if (inventory) {
    if (
      stageArtifacts[snapshot.geometryAssetsRef] !== undefined &&
      JSON.stringify(
        geometryContract.validateSnapshotGeometryInventory(
          JSON.parse(String(stageArtifacts[snapshot.geometryAssetsRef])),
          { snapshotId },
        ),
      ) !== JSON.stringify(inventory)
    )
      fail(
        "snapshot_geometry_invalid",
        "Provided geometry inventory does not match source files",
      );
    stageArtifacts[snapshot.geometryAssetsRef] =
      `${JSON.stringify(inventory)}\n`;
  }
  const entries = Object.entries(stageArtifacts);
  if (!entries.length)
    fail("snapshot_stage_invalid", "Snapshot artifacts are empty");
  fs.mkdirSync(snapshotDirectory, { recursive: true });
  try {
    for (const [reference, contents] of entries) {
      const file = resolveInside(snapshotDirectory, reference);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    }
    for (const asset of geometryAssets) {
      if (stageArtifacts[asset.path] !== undefined)
        fail(
          "snapshot_geometry_invalid",
          "Geometry cannot also be a metadata artifact",
        );
      const source = fs.lstatSync(asset.sourcePath);
      if (
        !source.isFile() ||
        source.isSymbolicLink() ||
        source.size !== asset.bytes
      )
        fail(
          "snapshot_geometry_invalid",
          "Geometry source is missing, nonregular or has changed length",
        );
      const destination = resolveInside(snapshotDirectory, asset.path);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(asset.sourcePath, destination);
    }
    if (inventory)
      geometryContract.validateSnapshotGeometryTilesets(
        inventory,
        [snapshot.tilesetRef, snapshot.backgroundTilesetRef].map((reference) =>
          readJson(
            resolveInside(snapshotDirectory, reference),
            "snapshot_geometry_invalid",
          ),
        ),
        { baseReleaseId: baseBuildingRelease.releaseId },
      );
    const geometryProof = inventory
      ? verifySnapshotGeometryFiles(snapshotDirectory, inventory)
      : null;
    const references = entries.map(([reference]) => reference);
    for (const reference of [
      snapshot.backgroundTilesetRef,
      snapshot.geometryAssetsRef,
    ].filter(Boolean))
      if (!references.includes(reference))
        fail(
          "snapshot_geometry_invalid",
          "Snapshot geometry metadata artifact is missing",
        );
    const landmarksRef =
      snapshot.landmarksRef && references.includes(snapshot.landmarksRef)
        ? snapshot.landmarksRef
        : references.find((item) => /landmarks/i.test(item));
    const poisRef =
      snapshot.poisRef && references.includes(snapshot.poisRef)
        ? snapshot.poisRef
        : references.find((item) => /pois/i.test(item));
    const tilesetRef =
      snapshot.tilesetRef && references.includes(snapshot.tilesetRef)
        ? snapshot.tilesetRef
        : references.find((item) => /tileset/i.test(item));
    const eventsRef =
      snapshot.eventsRef && references.includes(snapshot.eventsRef)
        ? snapshot.eventsRef
        : references.find((item) => /events/i.test(item));
    const activitiesRef =
      snapshot.activitiesRef && references.includes(snapshot.activitiesRef)
        ? snapshot.activitiesRef
        : references.find((item) => /activities/i.test(item));
    const internalEventsRef =
      snapshot.internalEventsRef &&
      references.includes(snapshot.internalEventsRef)
        ? snapshot.internalEventsRef
        : references.find((item) => /internal-events/i.test(item));
    if (!landmarksRef || !poisRef || !tilesetRef)
      fail(
        "snapshot_stage_invalid",
        "Landmark, POI, and tileset artifacts are required",
      );
    if (activitiesRef) {
      const activities = validatePublicActivityCatalogue(
        readJson(
          resolveInside(snapshotDirectory, activitiesRef),
          "snapshot_activity_catalogue_invalid",
        ),
      );
      validatePublicLandmarks(
        readJson(
          resolveInside(snapshotDirectory, landmarksRef),
          "snapshot_landmarks_invalid",
        ),
        activities,
      );
    }
    const artifactHashes = Object.fromEntries(
      references.map((reference) => [
        reference,
        hashFile(resolveInside(snapshotDirectory, reference)),
      ]),
    );
    const base = {
      ...snapshot,
      landmarksRef,
      poisRef,
      tilesetRef,
      ...(activitiesRef ? { activitiesRef } : {}),
      ...(eventsRef ? { eventsRef } : {}),
      ...(internalEventsRef ? { internalEventsRef } : {}),
      artifactHashes,
    };
    if (activitiesRef) delete base.eventsRef;
    delete base.contentHash;
    const manifest = validateApprovedSnapshot({
      ...base,
      contentHash: computeSnapshotContentHash(base),
    });
    const manifestPath = path.join(snapshotDirectory, "manifest.json");
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const staged = {
      snapshotId,
      snapshotDirectory,
      manifestPath,
      manifestHash: hashFile(manifestPath),
      commitEligibility,
    };
    if (geometryProof) stagedGeometryProofs.set(staged, geometryProof);
    return staged;
  } catch (error) {
    fs.rmSync(snapshotDirectory, { recursive: true, force: true });
    throw error;
  }
}

export function activateStagedSnapshot({ root, staged }) {
  if (!staged?.manifestPath || !fs.existsSync(staged.manifestPath))
    fail("snapshot_stage_missing", "Staged snapshot manifest is missing");
  if (hashFile(staged.manifestPath) !== staged.manifestHash)
    fail(
      "snapshot_stage_changed",
      "Staged snapshot changed after verification",
    );
  const stagedManifest = readJson(
    staged.manifestPath,
    "snapshot_manifest_invalid",
  );
  if (stagedManifest.geometryAssetsRef) {
    const proof = stagedGeometryProofs.get(staged);
    if (!proof)
      fail(
        "snapshot_geometry_invalid",
        "Snapshot geometry lacks publication verification",
      );
    assertSnapshotGeometryUnchanged(staged.snapshotDirectory, proof);
  }
  const pointerPath = path.join(root, "data/approved-snapshot.json");
  const previousPointer = fs.existsSync(pointerPath)
    ? fs.readFileSync(pointerPath)
    : null;
  let pointer;
  try {
    pointer = writeActiveSnapshotPointer({
      root,
      snapshotId: staged.snapshotId,
      manifestPath: staged.manifestPath,
      pointerPath,
    });
    const active = loadApprovedSnapshot({ root, pointerPath });
    if (active.snapshotId !== staged.snapshotId)
      fail(
        "snapshot_activation_failed",
        "Active pointer did not select the staged snapshot",
      );
    return { pointer, active };
  } catch (error) {
    if (previousPointer) {
      const temporary = `${pointerPath}.rollback-${process.pid}-${crypto.randomUUID()}`;
      fs.writeFileSync(temporary, previousPointer);
      fs.renameSync(temporary, pointerPath);
    } else {
      fs.rmSync(pointerPath, { force: true });
    }
    throw error;
  }
}
