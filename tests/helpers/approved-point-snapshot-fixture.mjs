import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  approvedIndexFixture,
  write,
} from "./approved-index-resolution-fixtures.mjs";
import { prepareFrontendSnapshot } from "../../scripts/event-frontend-snapshot.mjs";
import { captureExecutionIdentity } from "../../scripts/lib/event-execution-identity.mjs";
import { computePointLocationEvidenceHash } from "../../scripts/lib/event-pipeline/evidence-hash.mjs";

import { stageImmutableSnapshot } from "../../scripts/lib/approved-snapshot.mjs";
import { approvedSnapshot } from "./baseline-fixtures.mjs";

export async function createApprovedPointSnapshot(t) {
  const f = approvedIndexFixture(t),
    runId = "point-approval",
    root = path.join(f.root, "runs"),
    run = path.join(root, runId);
  const events = ["fixed", "area"].map((id) => ({
    id,
    occurrenceId: id,
    identityAnchor: id,
    publishedEventId: id,
    parentActivityId: `parent:${id}`,
    parentListingId: `fixture:${id}`,
    title: `Event ${id}`,
    venue: id,
    venueName: id,
    address: "Singapore",
    dateText: "16 Dec 2026",
    schedule: {
      kind: "exact",
      start: "2026-12-16T10:00:00+08:00",
      end: "2026-12-16T11:00:00+08:00",
    },
    lifecycleState: "active",
    publicPlacement: "off_map",
    mappingStatus: "pending_review",
    sources: [{ source: "Fixture", sourceId: id }],
    sourceContributions: [
      {
        sourceName: "Fixture",
        sourceRecordId: `Fixture:${id}`,
        fields: ["title", "location", "occurrence"],
        fieldValues: {
          title: `Event ${id}`,
          location: { venue: id, venueName: id, address: "Singapore" },
          venueOccurrences: [{ publishedVenueName: id, address: "Singapore" }],
          occurrence: {
            dateText: "16 Dec 2026",
            schedule: {
              kind: "exact",
              start: "2026-12-16T10:00:00+08:00",
              end: "2026-12-16T11:00:00+08:00",
            },
          },
        },
      },
    ],
  }));
  const venues = Object.fromEntries(
    events.map((e) => [
      e.id,
      {
        venue: e.venue,
        eventIds: [e.id],
        stages: { resolve: { status: "pending" } },
      },
    ]),
  );
  for (const event of events) {
    event.sources.push({ source: "Other", sourceId: event.id });
    event.sourceContributions.push({
      ...structuredClone(event.sourceContributions[0]),
      sourceName: "Other",
      sourceRecordId: `Other:${event.id}`,
    });
  }
  const aliases = events.map((e) => {
    const facts =
      e.id === "fixed"
        ? { locationKind: "fixed_point", coordinates: [103.82, 1.32] }
        : {
            locationKind: "area",
            boundary: {
              type: "Polygon",
              coordinates: [
                [
                  [103.82, 1.32],
                  [103.8206, 1.32],
                  [103.8206, 1.3206],
                  [103.82, 1.3206],
                  [103.82, 1.32],
                ],
              ],
            },
          };
    const evidence = {
      status: "approved",
      jurisdiction: "SG",
      jurisdictionEvidence: "Fixture source identifies Singapore",
      sourceUrl: "https://example.org/fixture",
      approvedLocationId: e.id,
      ...facts,
    };
    const body = JSON.stringify(evidence),
      evidenceRef = `evidence/${e.id}.json`;
    write(f.assetRoot, evidenceRef, body);
    return {
      ...evidence,
      rawVenue: e.venue,
      canonicalVenue: e.venue,
      evidenceRef,
      evidenceSha256: createHash("sha256").update(body).digest("hex"),
      locationEvidenceHash: computePointLocationEvidenceHash({
        venue: e.venue,
        eventIds: [e.id],
        events,
      }),
    };
  });
  const aliasPath = write(
    f.root,
    "aliases.json",
    JSON.stringify({ entries: aliases }),
  );
  write(
    run,
    "orchestrator-state.json",
    JSON.stringify({
      runId,
      overallStatus: "running",
      resolutionPreparation: { status: "success" },
      venues,
    }),
  );
  write(run, "run.json", JSON.stringify({ runId, artifacts: {} }));
  write(run, "normalized/events.json", JSON.stringify({ records: events }));
  const env = {
    ...process.env,
    EVENT_PIPELINE_OUTPUT_ROOT: root,
    EVENT_PIPELINE_ASSET_ROOT: f.assetRoot,
    EVENT_PIPELINE_ALIAS_REGISTRY: aliasPath,
    EVENT_PIPELINE_VENUE_INDEX: f.dbPath,
    CI_EXTERNAL_SERVICES: "forbidden",
  };
  const execute = (args) =>
    spawnSync(process.execPath, args, {
      env,
      encoding: "utf8",
      timeout: 30000,
    });
  const resolver = execute([
    "scripts/resolve-venues-locally.mjs",
    "--run",
    runId,
    "--db",
    f.dbPath,
  ]);
  assert.equal(resolver.status, 0, resolver.stderr);
  const reportPath = path.join(run, "local-venue-resolution.json"),
    bytes = fs.readFileSync(reportPath),
    report = JSON.parse(bytes);
  assert.deepEqual(
    report.results.map((row) => row.reasonCode),
    ["approved_point_revalidated", "approved_point_revalidated"],
  );
  const state = JSON.parse(
    fs.readFileSync(path.join(run, "orchestrator-state.json")),
  );
  state.resolutionPreparation.indexCoverage = report.coverage;
  write(run, "orchestrator-state.json", JSON.stringify(state));
  const manifest = fs.readFileSync("pull_data.md"),
    config = fs.readFileSync("data/event-pipeline-config.json");
  write(run, "manifest.snapshot.md", manifest);
  write(run, "pipeline-config.snapshot.json", config);
  const executionIdentity = captureExecutionIdentity({
    root: process.cwd(),
    sourceNames: JSON.parse(config).sources.map((source) => source.name),
    manifestPath: path.resolve("pull_data.md"),
    runtimePaths: {
      aliasRegistry: aliasPath,
      resolutionCache: path.join(root, "venue-resolution-cache.json"),
    },
    publicationRoot: process.cwd(),
  });
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  write(
    run,
    "run.json",
    JSON.stringify({
      runId,
      manifestSnapshot: {
        path: "manifest.snapshot.md",
        sha256: digest(manifest),
      },
      adapterDefinitionsSnapshot: {
        path: "pipeline-config.snapshot.json",
        sha256: digest(config),
      },
      executionIdentity,
      artifacts: {
        "local-venue-resolution.json": {
          status: "success",
          sha256: digest(bytes),
        },
      },
    }),
  );
  // A resolver report cannot authorize a later modified evidence file.
  const evidencePath = path.join(f.assetRoot, "evidence/fixed.json");
  const originalEvidence = fs.readFileSync(evidencePath);
  fs.writeFileSync(
    evidencePath,
    JSON.stringify({ ...aliases[0], coordinates: [103.9, 1.4] }),
  );
  const tampered = execute([
    "scripts/event-pipeline.mjs",
    "resolve-local",
    "--run",
    runId,
  ]);
  assert.notEqual(tampered.status, 3, "tampered evidence must not be accepted");
  assert.match(
    tampered.stderr + tampered.stdout,
    /Point approval (does not match current evidence-bound resolver row|evidence)/i,
  );
  fs.writeFileSync(evidencePath, originalEvidence);
  const accepted = execute([
    "scripts/event-pipeline.mjs",
    "resolve-local",
    "--run",
    runId,
  ]);
  assert.equal(accepted.status, 3, accepted.stderr);
  const acceptedState = JSON.parse(
    fs.readFileSync(path.join(run, "orchestrator-state.json")),
  );
  acceptedState.sources = {
    Fixture: { status: "success" },
    Other: { status: "success" },
  };
  const priorAssetRoot = process.env.EVENT_PIPELINE_ASSET_ROOT;
  process.env.EVENT_PIPELINE_ASSET_ROOT = f.assetRoot;
  t.after(() => {
    if (priorAssetRoot === undefined)
      delete process.env.EVENT_PIPELINE_ASSET_ROOT;
    else process.env.EVENT_PIPELINE_ASSET_ROOT = priorAssetRoot;
  });
  await prepareFrontendSnapshot({
    runDir: run,
    state: acceptedState,
    run: {
      runId,
      window: {
        start: "2026-12-15T00:00:00+08:00",
        end: "2026-12-22T23:59:59+08:00",
      },
    },
    currentPois: [],
    currentLandmarks: [],
    approvedAliases: aliases,
  });
  const catalogue = JSON.parse(
    fs.readFileSync(path.join(run, "frontend/approved-events.json")),
  );
  assert.equal(catalogue.mapped.length, 2);
  assert.ok(
    catalogue.mapped.every(
      (event) => event.sourceContributions[0].fieldValues.approvedLocation,
    ),
  );
  const privateLandmarks = JSON.parse(
    fs.readFileSync(path.join(run, "frontend/approved-landmarks.json")),
  ).records;
  const privatePois = JSON.parse(
    fs.readFileSync(path.join(run, "frontend/approved-pois.json")),
  ).records;
  write(run, "normalized/events.json", JSON.stringify({ records: [] }));
  await prepareFrontendSnapshot({
    runDir: run,
    state: {
      ...acceptedState,
      venues: {},
      sources: { Fixture: { status: "failed" }, Other: { status: "success" } },
    },
    run: {
      runId,
      window: {
        start: "2026-12-15T00:00:00+08:00",
        end: "2026-12-22T23:59:59+08:00",
      },
    },
    currentPois: privatePois,
    currentLandmarks: privateLandmarks,
    currentEventsCatalogue: catalogue,
    approvedAliases: aliases,
  });
  const retained = JSON.parse(
    fs.readFileSync(path.join(run, "frontend/approved-events.json")),
  );
  assert.equal(
    retained.mapped.length,
    2,
    JSON.stringify(retained.locationHolds),
  );
  assert.ok(retained.mapped.every((event) => event.freshness === "stale"));
  assert.ok(
    retained.mapped.every(
      (event) =>
        event.sources.length === 1 && event.sources[0].source === "Fixture",
    ),
  );
  fs.writeFileSync(evidencePath, "{}");
  await prepareFrontendSnapshot({
    runDir: run,
    state: {
      ...acceptedState,
      venues: {},
      sources: { Fixture: { status: "failed" }, Other: { status: "success" } },
    },
    run: {
      runId,
      window: {
        start: "2026-12-15T00:00:00+08:00",
        end: "2026-12-22T23:59:59+08:00",
      },
    },
    currentPois: privatePois,
    currentLandmarks: privateLandmarks,
    currentEventsCatalogue: catalogue,
    approvedAliases: aliases,
  });
  const tamperedRetained = JSON.parse(
    fs.readFileSync(path.join(run, "frontend/approved-events.json")),
  );
  assert.deepEqual(
    tamperedRetained.mapped.map((event) => event.approvedLocationId),
    ["area"],
  );
  assert.equal(
    tamperedRetained.locationHolds[0].reasonCode,
    "unattributed_location",
  );
  fs.writeFileSync(evidencePath, originalEvidence);
  await prepareFrontendSnapshot({
    runDir: run,
    state: {
      ...acceptedState,
      venues: {},
      sources: { Fixture: { status: "failed" }, Other: { status: "success" } },
    },
    run: {
      runId,
      window: {
        start: "2026-12-15T00:00:00+08:00",
        end: "2026-12-22T23:59:59+08:00",
      },
    },
    currentPois: privatePois,
    currentLandmarks: privateLandmarks,
    currentEventsCatalogue: catalogue,
    approvedAliases: aliases,
  });
  const landmarks = JSON.parse(
    fs.readFileSync(path.join(run, "frontend/approved-public-landmarks.json")),
  ).records;
  assert.deepEqual(landmarks.map((item) => item.id).sort(), ["area", "fixed"]);
  for (const e of events) {
    const result = JSON.parse(
      fs.readFileSync(path.join(run, `stages/${e.id}/resolve.json`)),
    ).result;
    assert.equal(
      result.locationKind,
      e.id === "fixed" ? "fixed_point" : "area",
    );
    assert.equal(result.approvedLocationId, e.id);
    assert.equal(result.poiId, undefined);
    assert.equal(result.sourceTiles, undefined);
  }
  const names = [
    "approved-public-landmarks.json",
    "approved-pois.json",
    "approved-activities.json",
  ];
  const artifacts = Object.fromEntries(
    names.map((name) => [
      name,
      fs.readFileSync(path.join(run, "frontend", name)),
    ]),
  );
  artifacts[names[0]] = JSON.stringify(JSON.parse(artifacts[names[0]]).records);
  artifacts[names[1]] = JSON.stringify(JSON.parse(artifacts[names[1]]).records);
  artifacts["tileset.json"] = "{}";
  const staged = stageImmutableSnapshot({
    root: f.root,
    snapshot: approvedSnapshot({
      snapshotId: runId,
      landmarksRef: names[0],
      poisRef: names[1],
      activitiesRef: names[2],
      tilesetRef: "tileset.json",
    }),
    artifacts,
    commitEligibility: { eligible: true },
  });
  const stagedManifest = JSON.parse(fs.readFileSync(staged.manifestPath));
  for (const [ref, expected] of Object.entries(stagedManifest.artifactHashes)) {
    assert.equal(
      digest(fs.readFileSync(path.join(staged.snapshotDirectory, ref))),
      expected,
    );
  }
  const readRecords = (ref) => {
    const data = JSON.parse(
      fs.readFileSync(path.join(staged.snapshotDirectory, ref)),
    );
    return Array.isArray(data) ? data : data.records;
  };
  return {
    snapshotId: runId,
    pois: readRecords(stagedManifest.poisRef),
    landmarks: readRecords(stagedManifest.landmarksRef),
    activities: readRecords(stagedManifest.activitiesRef),
  };
}
