import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadApprovedSnapshot,
  loadApprovedSnapshotPublic,
} from "../approved-snapshot.mjs";

// This is a fresh-only rebootstrap, never a reconstruction of the old evidence.
export function missingCatalogueBaseline(root, expected = null) {
  let failure;
  try {
    loadApprovedSnapshot({ root });
  } catch (error) {
    failure = error;
  }
  if (failure && failure.code !== "snapshot_artifact_missing") throw failure;
  if (!failure)
    throw new Error(
      "Catalogue recovery requires a missing private catalogue; normal admission remains strict",
    );
  const active = loadApprovedSnapshotPublic({ root });
  if (!active.activitiesRef)
    throw new Error(
      "Catalogue recovery requires an activity public baseline; legacy event recovery needs explicit evidence preservation",
    );
  const reference = active.internalEventsRef;
  if (!reference || existsSync(join(active.directory, reference)))
    throw failure;
  const proof = {
    mode: "fresh_only_missing_catalogue",
    snapshotId: active.snapshotId,
    manifestHash: active.manifestHash,
    missingReference: reference,
    missingSha256: active.artifactHashes[reference],
  };
  if (expected && JSON.stringify(proof) !== JSON.stringify(expected))
    throw new Error(
      "Catalogue recovery baseline changed; start a new recovery run",
    );
  return { active, proof };
}

export function loadCatalogueRecoveryData(root, proof) {
  const { active } = missingCatalogueBaseline(root, proof);
  const read = (reference) =>
    JSON.parse(readFileSync(join(active.directory, reference), "utf8"));
  return {
    snapshot: active,
    pois: read(active.poisRef),
    // Keep old geometry in the reconciliation/removal inventory, but never infer
    // source occurrence identities from the lossy public activity projection.
    landmarks: read(active.landmarksRef).map((landmark) => ({
      ...landmark,
      events: [],
    })),
    publicLandmarks: read(active.landmarksRef),
    events: {
      mapped: [],
      offMap: [],
      recoveryHolds: {
        baseline: proof,
        records: (active.activitiesRef
          ? (read(active.activitiesRef).records ?? [])
          : []
        ).map((activity, index) => ({
          activityId: activity.activityId,
          lifecycleState: "held",
          publicPlacement: "none",
          mappingStatus: "pending_review",
          freshness: "stale",
          reasonCode: "missing_private_occurrence_provenance",
          evidenceRef: `${active.activitiesRef}#/records/${index}`,
          publicEvidence: activity,
        })),
      },
    },
    activities: null,
  };
}

export function assertCatalogueRecoverySources(state) {
  if (!state?.catalogueRecovery) return;
  const enabled = Object.entries(state.sources ?? {}).filter(
    ([, source]) => source.operatingMode !== "disabled",
  );
  const unavailableStatuses = new Set(["blocked", "failed", "pilot_failed"]);
  const incomplete = enabled.filter(
    ([, source]) =>
      source.status !== "success" &&
      (!unavailableStatuses.has(source.status) ||
        typeof source.error !== "string" ||
        !source.error.trim() ||
        (source.status === "blocked" &&
          (typeof source.blockerReasonCode !== "string" ||
            !source.blockerReasonCode.trim()))),
  );
  if (incomplete.length)
    throw new Error(
      `Fresh catalogue recovery requires every enabled source to have a documented terminal outcome; incomplete: ${incomplete.map(([name]) => name).join(", ")}`,
    );
  if (!enabled.some(([, source]) => source.status === "success"))
    throw new Error(
      "Fresh catalogue recovery requires at least one successful enabled source",
    );
}
