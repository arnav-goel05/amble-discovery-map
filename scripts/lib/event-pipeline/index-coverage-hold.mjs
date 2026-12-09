import { createHash } from "node:crypto";
import { assertOneMapIndexCoverageCurrent } from "../onemap-index-coverage.mjs";

const check = (condition, message) => {
  if (!condition) throw new Error(`Index coverage hold: ${message}`);
};
const sameIds = (left, right) =>
  Array.isArray(left) &&
  new Set(left).size === left.length &&
  left.length === right.length &&
  left.every((id) => right.includes(id));

export function indexCoverageEvidenceHash(branchHash, coverage) {
  return createHash("sha256")
    .update(
      JSON.stringify({ branchHash, coverageFingerprint: coverage.fingerprint }),
    )
    .digest("hex");
}

export function validateIndexCoverageHold({
  domain,
  localRow,
  coverage,
  eventIds,
  venueId,
}) {
  assertOneMapIndexCoverageCurrent(coverage);
  check(
    domain.resolutionStatus === "needs_review" &&
      domain.reasonCode === "index_coverage_unavailable",
    "only needs_review is allowed",
  );
  check(
    localRow?.venueId === venueId &&
      localRow.status === "needs_review" &&
      localRow.reasonCode === "index_coverage_unavailable",
    "current resolver row does not establish unavailable coverage",
  );
  check(
    JSON.stringify(localRow.coverage) === JSON.stringify(coverage) &&
      JSON.stringify(domain.indexCoverage) === JSON.stringify(coverage),
    "resolver/result coverage does not match pinned current proof",
  );
  check(
    localRow.venue === domain.inputVenue &&
      sameIds(localRow.eventIds, eventIds) &&
      sameIds(domain.inputEventIds, eventIds),
    "hold must cover exactly every branch event and venue",
  );
  check(
    !localRow.building &&
      !domain.poiId &&
      !domain.notMappableEvidence &&
      !domain.coordinates &&
      !domain.sourceTiles,
    "coverage cannot approve a candidate or classify it off-map",
  );
  check(
    !domain.webResearch &&
      !domain.recoveryAttempts &&
      !domain.recoveryEvidenceRef,
    "coverage holds cannot invent research or recovery attempts",
  );
  check(
    Array.isArray(domain.competingCandidates) &&
      domain.competingCandidates.length === 0 &&
      !localRow.alternatives?.length,
    "unavailable coverage cannot claim competing candidates",
  );
  check(
    typeof domain.finalReason === "string" &&
      domain.finalReason === localRow.reason &&
      Array.isArray(domain.evidenceInspected) &&
      domain.evidenceInspected.length > 0,
    "hold must cite the actual local coverage outcome",
  );
  return true;
}

export function validateScopedApprovedOutcome({
  row,
  coverage,
  value,
  eventIds,
  venueId,
}) {
  assertOneMapIndexCoverageCurrent(coverage);
  check(
    row?.venueId === venueId &&
      row.status === "candidate_matched" &&
      row.reasonCode === "approved_alias_revalidated" &&
      JSON.stringify(row.coverage) === JSON.stringify(coverage),
    "approved outcome lacks a current revalidated approved-alias row",
  );
  check(
    row.alias?.status === "approved" && sameIds(row.eventIds, eventIds),
    "approved outcome must retain approved alias and all branch events",
  );
  check(
    sameIds(value.gmlIds ?? [], row.building?.gmlIds ?? []) &&
      value.gmlIds?.length > 0,
    "approved outcome changed exact GML identity",
  );
  check(
    value.canonicalVenue === row.alias.canonicalVenue &&
      value.coordinates?.lng === row.building.longitude &&
      value.coordinates?.lat === row.building.latitude,
    "approved outcome changed the approved venue/pin",
  );
  const tiles = (rows) =>
    (rows ?? [])
      .map((tile) => ({
        path: tile.path ?? tile.tilePath,
        batchIds: [...(tile.batchIds ?? [])].sort((a, b) => a - b),
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  check(
    JSON.stringify(tiles(value.sourceTiles)) ===
      JSON.stringify(tiles(row.building.sourceTiles)),
    "approved outcome changed exact tile/batch bindings",
  );
  return true;
}
