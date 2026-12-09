import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { approvedIndexFixture } from "./helpers/approved-index-resolution-fixtures.mjs";
import {
  readOneMapIndexCoverage,
  assertOneMapIndexCoverageCurrent,
} from "../scripts/lib/onemap-index-coverage.mjs";
import {
  indexCoverageEvidenceHash,
  validateIndexCoverageHold,
  validateScopedApprovedOutcome,
} from "../scripts/lib/event-pipeline/index-coverage-hold.mjs";
import {
  reusableResolutionEntry,
  validateResolveRecoveryEvidence,
} from "../scripts/event-pipeline.mjs";

const Database = createRequire(import.meta.url)("better-sqlite3");
const coverageFor = (f) =>
  readOneMapIndexCoverage({
    dbPath: f.dbPath,
    evidencePath: f.evidencePath,
    canonicalRoot: f.canonicalRoot,
  });
function hold(coverage) {
  const row = {
    venueId: "unknown",
    venue: "Unknown Venue",
    eventIds: ["event-a", "event-b"],
    status: "needs_review",
    reasonCode: "index_coverage_unavailable",
    building: null,
    alternatives: [],
    reason:
      "Only approved source objects are indexed; this new venue has no revalidated approved alias.",
    coverage,
  };
  const domain = {
    resolutionStatus: "needs_review",
    reasonCode: row.reasonCode,
    inputVenue: row.venue,
    inputEventIds: row.eventIds,
    indexCoverage: coverage,
    finalReason: row.reason,
    competingCandidates: [],
    evidenceInspected: [
      {
        sourceType: "local_index_coverage",
        artifactRef: "local-venue-resolution.json",
      },
    ],
  };
  return {
    row,
    domain,
    input: {
      domain,
      localRow: row,
      coverage,
      eventIds: row.eventIds,
      venueId: row.venueId,
    },
  };
}

test("coverage proof binds the complete approved-source SQLite rows and current source inputs", (t) => {
  const f = approvedIndexFixture(t);
  const coverage = coverageFor(f);
  assert.equal(coverage.globalCoverage, false);
  assert.equal(coverage.scopeComplete, true);
  assert.equal(coverage.rows, 2);
  assert.equal(assertOneMapIndexCoverageCurrent(coverage), true);
  fs.appendFileSync(f.capturePath, " ");
  assert.throws(() => assertOneMapIndexCoverageCurrent(coverage), /changed/);
});

test("partial proof cannot fall back to legacy after scope metadata is stripped", (t) => {
  const f = approvedIndexFixture(t);
  const db = new Database(f.dbPath);
  db.prepare("DELETE FROM metadata WHERE key='onemap_index_scope'").run();
  db.close();
  assert.throws(() => coverageFor(f), /cannot fall back/);
  const stripped = new Database(f.dbPath);
  stripped.prepare("DELETE FROM metadata").run();
  stripped.close();
  assert.throws(() => coverageFor(f), /proof rows cannot lose/);
});

test("coverage holds cover every event and cannot invent research, approve, or classify off-map", (t) => {
  const f = approvedIndexFixture(t),
    coverage = coverageFor(f);
  const valid = hold(coverage);
  assert.equal(validateIndexCoverageHold(valid.input), true);
  for (const change of [
    (domain) => {
      domain.inputEventIds = ["event-a"];
    },
    (domain) => {
      domain.inputEventIds = ["event-a", "event-a"];
    },
    (domain) => {
      domain.resolutionStatus = "not_mappable";
    },
    (domain) => {
      domain.notMappableEvidence = { reasonCode: "no_target_building" };
    },
    (domain) => {
      domain.poiId = "invented";
    },
    (domain) => {
      domain.webResearch = [];
    },
    (domain) => {
      domain.recoveryAttempts = [{ attempt: 1 }];
    },
    (domain) => {
      domain.indexCoverage = { ...coverage, fingerprint: "fake" };
    },
  ]) {
    const candidate = hold(coverage);
    change(candidate.domain);
    assert.throws(() => validateIndexCoverageHold(candidate.input));
  }
  const candidate = hold(coverage);
  candidate.row.venueId = "other";
  assert.throws(
    () => validateIndexCoverageHold(candidate.input),
    /current resolver row/,
  );
  // Public/manual stage submission cannot opt into the engine-only admission path.
  assert.throws(
    () =>
      validateResolveRecoveryEvidence(
        f.root,
        "run",
        "unknown",
        valid.row.eventIds,
        { stage: "resolve", status: "unresolved", result: valid.domain },
      ),
    /automated coverage path/,
  );
});

test("coverage cache reuse requires the current exact fingerprint and event evidence", (t) => {
  const f = approvedIndexFixture(t),
    coverage = coverageFor(f),
    branch = "branch-hash";
  const { domain } = hold(coverage);
  domain.evidenceHash = indexCoverageEvidenceHash(branch, coverage);
  const entry = {
    normalizedVenue: "unknown venue",
    cacheKey: "unknown venue",
    evidenceHash: domain.evidenceHash,
    coverageFingerprint: coverage.fingerprint,
    result: domain,
  };
  const lookup = (context) =>
    reusableResolutionEntry(
      { entries: [entry] },
      "unknown venue",
      branch,
      domain.inputEventIds,
      [],
      context,
    );
  assert.equal(lookup(coverage), entry);
  assert.equal(
    lookup(null),
    null,
    "a full/legacy index cannot inherit approved-only holds by same events",
  );
  const db = new Database(f.dbPath);
  db.prepare(
    "UPDATE metadata SET value='corrected-index-generation' WHERE key='built_at'",
  ).run();
  db.close();
  const corrected = coverageFor(f);
  assert.notEqual(corrected.fingerprint, coverage.fingerprint);
  assert.equal(lookup(corrected), null);
  assert.equal(
    reusableResolutionEntry(
      { entries: [entry] },
      "unknown venue",
      "changed-branch",
      domain.inputEventIds,
      [],
      coverage,
    ),
    null,
  );
});

test("scoped approval cannot be manufactured from an unknown coverage row", (t) => {
  const f = approvedIndexFixture(t),
    coverage = coverageFor(f),
    { row } = hold(coverage);
  assert.throws(
    () =>
      validateScopedApprovedOutcome({
        row,
        coverage,
        value: {},
        eventIds: row.eventIds,
        venueId: row.venueId,
      }),
    /approved-alias/,
  );
  const db = new Database(f.dbPath);
  db.prepare("UPDATE places SET longitude=103.9 WHERE gml_id='gml-a'").run();
  db.close();
  assert.throws(() => coverageFor(f), /row differs/);
});
