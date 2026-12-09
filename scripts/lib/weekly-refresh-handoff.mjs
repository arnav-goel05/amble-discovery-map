import fs from "node:fs";
import path from "node:path";
import { loadApprovedSnapshot } from "./approved-snapshot.mjs";
import { safeRunId } from "./weekly-refresh-control.mjs";

// This validates local pipeline evidence; it never commits, promotes or deploys.
export function createWeeklyReleaseHandoff({ root, env, events, now }) {
  if (!safeRunId(events?.runId))
    throw new Error("Event run identity is missing");
  const eventRoot = path.resolve(
    env.EVENT_PIPELINE_OUTPUT_ROOT || path.join(root, "outputs/event-pipeline"),
  );
  const summary = JSON.parse(
    fs.readFileSync(path.join(eventRoot, events.runId, "status.json"), "utf8"),
  );
  const verified = summary.verification;
  if (
    summary.runId !== events.runId ||
    summary.status !== "success" ||
    !Number.isFinite(Date.parse(summary.finalizedAt)) ||
    verified?.status !== "success" ||
    !["poiSeparation", "build", "eventUi", "browser"].every(
      (key) => verified[key]?.status === "success",
    )
  )
    throw new Error(
      "The event run does not have complete successful local validation evidence",
    );
  const snapshot = loadApprovedSnapshot({
    root: path.resolve(env.EVENT_PIPELINE_FRONTEND_ROOT || root),
    now: now(),
  });
  if (
    snapshot.stale ||
    summary.publication?.decision !== "publish" ||
    summary.publication.activeSnapshotId !== snapshot.snapshotId ||
    summary.publication.candidateSnapshotId !== snapshot.snapshotId
  )
    throw new Error(
      "The active snapshot does not match the fresh validated event candidate",
    );
  return {
    schemaVersion: "1.0",
    status: "awaiting_explicit_release",
    createdAt: now().toISOString(),
    eventRunId: events.runId,
    snapshotId: snapshot.snapshotId,
    manifestHash: snapshot.manifestHash,
    contentHash: snapshot.contentHash,
    artifactHashes: snapshot.artifactHashes,
    localValidation: {
      status: "success",
      gates: ["poiSeparation", "build", "eventUi", "browser"],
    },
    production: {
      status: "not_released",
      workflow: ".github/workflows/release-production.yml",
      branch: "develop",
      candidateCommitSha: null,
      requires: [
        "explicit_owner_release_instruction",
        "committed_and_pushed_develop_candidate",
        "exact_sha_release_verification",
      ],
    },
  };
}
