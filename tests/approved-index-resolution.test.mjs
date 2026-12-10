import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { buildMetadataVenueIndex } from "../scripts/lib/onemap-metadata-index.mjs";
import { readOneMapIndexCoverage } from "../scripts/lib/onemap-index-coverage.mjs";
import { prepareFrontendSnapshot } from "../scripts/event-frontend-snapshot.mjs";
import {
  approvedAliasBuilding,
  approvedScopeResolution,
} from "../scripts/lib/approved-index-resolution.mjs";
import {
  approvedAlias,
  approvedIndexFixture,
  write,
} from "./helpers/approved-index-resolution-fixtures.mjs";
const Database = createRequire(import.meta.url)("better-sqlite3");

test("a genuinely complete metadata index retains its existing global resolution mode", (t) => {
  const f = approvedIndexFixture(t),
    hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const prefixEnd =
    28 +
    [12, 16, 20, 24].reduce(
      (sum, offset) => sum + f.bytes.readUInt32LE(offset),
      0,
    );
  const prefix = f.bytes.subarray(0, prefixEnd);
  const base = path.join(f.root, "global-metadata"),
    directory = path.join(base, "metadata");
  const manifest = Buffer.from(
    JSON.stringify({ root: { content: { uri: f.uri } } }),
  );
  write(base, "official-tileset.json", manifest);
  const prefixRef = f.uri.replace(/\.b3dm$/, ".prefix.bin");
  write(directory, prefixRef, prefix);
  const capturePath = write(
    directory,
    "capture.json",
    JSON.stringify({
      schemaVersion: "onemap-b3dm-metadata-capture-v1",
      status: "complete",
      metadataOnly: true,
      sourceManifest: {
        url: "https://www.onemap.gov.sg/omapi/tilesets/sg_noterrain_tiles/tileset.json",
        path: "../official-tileset.json",
        sha256: hash(manifest),
      },
      counts: { expectedObjects: 1, capturedObjects: 1 },
      entries: [
        {
          sourceUri: f.uri,
          prefixRef,
          prefixSha256: hash(prefix),
          objectByteLength: f.bytes.length,
          contentRange: `bytes 0-${prefix.length - 1}/${f.bytes.length}`,
          etag: '"fixture"',
          fetchedAt: "2026-11-15T00:00:00Z",
          metadataOnly: true,
          expectedSourceSha256: null,
          fullSourceSha256Verified: false,
        },
      ],
    }),
  );
  const output = path.join(base, "global.sqlite");
  buildMetadataVenueIndex({ capturePath, output });
  assert.equal(
    readOneMapIndexCoverage({
      dbPath: output,
      evidencePath: f.evidencePath,
      canonicalRoot: f.canonicalRoot,
    }),
    null,
  );
});

test("approved-only reuse requires every exact tile/batch/GML binding and preserves the approved pin", (t) => {
  const fixture = approvedIndexFixture(t),
    db = new Database(fixture.dbPath);
  t.after(() => db.close());
  const alias = approvedAlias();
  const accepted = approvedAliasBuilding(db, alias);
  assert.deepEqual(accepted.gmlIds, ["gml-a"]);
  assert.deepEqual(accepted.sourceTiles, alias.sourceTiles);
  assert.equal(accepted.latitude, alias.coordinates.lat);
  assert.equal(accepted.longitude, alias.coordinates.lng);
  for (const change of [
    { status: "pending" },
    { gmlIds: "gml-a", gmlId: "gml-a" },
    { gmlIds: [] },
    { gmlIds: ["gml-a", "missing"] },
    { coordinates: { lat: 0, lng: 0 } },
    { sourceTiles: [] },
    { sourceTiles: [null] },
    { sourceTiles: [{ tilePath: "tiles/1/2/3_4.b3dm", batchIds: [0, 1] }] },
    { sourceTiles: [{ tilePath: "tiles/other.b3dm", batchIds: [0] }] },
    { sourceTiles: [{ tilePath: "tiles/1/2/3_4.b3dm", batchIds: ["0"] }] },
  ])
    assert.equal(approvedAliasBuilding(db, { ...alias, ...change }), null);
  db.prepare("UPDATE places SET latitude=0 WHERE gml_id='gml-a'").run();
  assert.equal(approvedAliasBuilding(db, alias), null);
});

test("incomplete scope and name-only aliases produce a coverage hold without invented geography", () => {
  const db = {
    prepare: () => {
      throw new Error("name lookup must not occur");
    },
  };
  const branch = { venue: "Trusted Venue", eventIds: ["event-a", "event-b"] };
  const row = approvedScopeResolution({
    db,
    alias: { ...approvedAlias(), gmlIds: [] },
    venueId: "venue",
    branch,
    coverage: { scopeComplete: true },
  });
  assert.equal(row.status, "needs_review");
  assert.equal(row.reasonCode, "index_coverage_unavailable");
  assert.equal(row.publicPlacement, null);
  assert.equal(row.offMapSubtype, null);
  assert.equal(row.building, null);
  assert.deepEqual(row.eventIds, branch.eventIds);
  assert.deepEqual(row.alternatives, []);
  assert.equal(
    approvedScopeResolution({
      db,
      alias: approvedAlias(),
      venueId: "venue",
      branch,
      coverage: { scopeComplete: false },
    }).status,
    "needs_review",
  );
});

test("resolver reuses a room's approved parent but holds mixed postal evidence", async (t) => {
  const f = approvedIndexFixture(t, { competingBuildings: true });
  const outputRoot = path.join(f.root, "runs");
  const run = path.join(outputRoot, "room-fixture");
  const alias = {
    ...approvedAlias(),
    rawVenue: "Trusted Hall, Level 2 Room",
    verifiedAddress: "1 Complex Road, Singapore 123456",
  };
  const aliases = [
    alias,
    { ...alias, rawVenue: "Conflicting Room" },
    { ...alias, rawVenue: "Wrong Building Room" },
    {
      ...alias,
      rawVenue: "Array Wrong Building",
      coordinates: [103.8003, 1.3003],
    },
    {
      ...alias,
      rawVenue: "Array Distant Pin",
      coordinates: [103.8003, 1.3003],
    },
    { ...alias, rawVenue: "Invalid Coordinate", coordinates: [103.8003, null] },
    {
      ...alias,
      rawVenue: "Other Building Room",
      canonicalVenue: "New Venue",
      acceptedGmlNames: ["New Venue"],
      gmlIds: ["gml-new"],
      coordinates: { lat: 1.3004, lng: 103.8004 },
      sourceTiles: [{ tilePath: "tiles/1/2/3_4.b3dm", batchIds: [1] }],
    },
  ];
  const aliasPath = write(
    f.root,
    "room-aliases.json",
    JSON.stringify({ entries: aliases }),
  );
  const venues = Object.fromEntries(
    [...aliases, { rawVenue: "Unknown Complex Room" }].map((entry, i) => [
      `venue-${i}`,
      {
        venue: entry.rawVenue,
        eventIds: [`event-${i}`],
        stages: { resolve: { status: "pending" } },
      },
    ]),
  );
  write(run, "orchestrator-state.json", JSON.stringify({ venues }));
  write(
    run,
    "normalized/events.json",
    JSON.stringify({
      records: aliases.map((entry, i) => ({
        id: `event-${i}`,
        occurrenceId: `event-${i}`,
        identityAnchor: `event-${i}`,
        publishedEventId: `event-${i}`,
        parentActivityId: "shared-activity",
        title: "Room performance",
        venue: entry.rawVenue,
        address: "1 Complex Road, #02-01",
        schedule: {
          kind: "exact",
          start: "2026-11-16T10:00:00+08:00",
          end: "2026-11-16T11:00:00+08:00",
        },
        lifecycleState: "active",
        publicPlacement: "off_map",
        mappingStatus: "pending_review",
        sources: [
          {
            source: "SISTIC",
            sourceId: `event-${i}`,
            sourceUrl: `https://www.sistic.com.sg/event-details/${i}`,
          },
        ],
      })),
    }),
  );
  write(
    run,
    "normalized/location-enrichment.json",
    JSON.stringify({
      records: [
        { eventId: "event-0", postalCodes: ["123456"], units: ["#02-01"] },
        { eventId: "event-1", postalCodes: ["123456", "654321"] },
        {
          eventId: "event-2",
          postalCodes: ["123456"],
          addressCandidates: ["New Venue, 1 Complex Road, Singapore 123456"],
        },
        {
          eventId: "event-3",
          postalCodes: ["123456"],
          addressCandidates: ["New Venue, 1 Complex Road, Singapore 123456"],
        },
        {
          eventId: "event-4",
          coordinateCandidates: [{ lat: 1.31, lng: 103.81 }],
        },
        { eventId: "event-5", postalCodes: ["123456"] },
        { eventId: "event-6", postalCodes: ["123456"] },
        {
          eventId: "event-7",
          postalCodes: ["123456"],
          addressCandidates: ["1 Complex Road, Singapore 123456"],
        },
      ],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../scripts/resolve-venues-locally.mjs", import.meta.url),
      ),
      "--run",
      "room-fixture",
      "--db",
      f.dbPath,
    ],
    {
      env: {
        ...process.env,
        EVENT_PIPELINE_OUTPUT_ROOT: outputRoot,
        EVENT_PIPELINE_ASSET_ROOT: f.assetRoot,
        EVENT_PIPELINE_ALIAS_REGISTRY: aliasPath,
        CI_EXTERNAL_SERVICES: "forbidden",
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(
    fs.readFileSync(path.join(run, "local-venue-resolution.json")),
  ).results;
  assert.equal(rows[0].status, "candidate_matched");
  assert.deepEqual(rows[0].building.gmlIds, ["gml-a"]);
  assert.deepEqual(rows[0].building.sourceTiles, alias.sourceTiles);
  assert.equal(rows[1].status, "needs_review");
  assert.equal(rows[1].building, null);
  assert.match(rows[1].reason, /conflicts with the approved alias/);
  assert.equal(rows[2].status, "needs_review");
  assert.match(rows[2].reason, /conflicts with the approved alias/);
  for (const row of rows.slice(3, 6)) {
    assert.equal(row.status, "needs_review");
    assert.equal(row.building, null);
    assert.match(row.reason, /conflicts with the approved alias/);
  }
  assert.equal(rows[6].status, "candidate_matched");
  assert.deepEqual(rows[6].building.gmlIds, ["gml-new"]);
  assert.equal(rows[7].status, "needs_review");
  assert.equal(rows[7].building, null);

  // Feed the actual resolver's approved binding through the snapshot seam;
  // the conflicting sibling remains unresolved and cannot acquire its geometry.
  const resolved = rows[0];
  const ref = "stages/room.json";
  write(
    run,
    ref,
    JSON.stringify({
      result: {
        poiId: "trusted-hall",
        canonicalVenue: resolved.alias.canonicalVenue,
        coordinates: {
          lat: resolved.building.latitude,
          lng: resolved.building.longitude,
        },
        acceptedGmlNames: resolved.alias.acceptedGmlNames,
        sourceTiles: resolved.building.sourceTiles.map(
          ({ tilePath, batchIds }) => ({ path: tilePath, batchIds }),
        ),
      },
    }),
  );
  venues["venue-0"].stages.resolve = { status: "success", outputRef: ref };
  venues["venue-1"].stages.resolve = {
    status: "unresolved",
    resolutionStatus: "needs_review",
  };
  delete venues["venue-2"];
  delete venues["venue-3"];
  await prepareFrontendSnapshot({
    runDir: run,
    run: {
      runId: "room-fixture",
      window: {
        start: "2026-11-15T00:00:00+08:00",
        end: "2026-11-22T23:59:59+08:00",
      },
    },
    state: {
      runId: "room-fixture",
      sources: { SISTIC: { status: "success" } },
      venues,
    },
    currentPois: [],
    currentLandmarks: [],
  });
  const landmarks = JSON.parse(
    fs.readFileSync(path.join(run, "frontend/approved-landmarks.json")),
  ).records;
  assert.equal(landmarks.length, 1);
  assert.equal(landmarks[0].id, "trusted-hall");
  assert.deepEqual(
    landmarks[0].events.map((item) => item.id),
    ["event-0"],
  );
  assert.equal(landmarks[0].events[0].address, "1 Complex Road, #02-01");
  const catalogue = JSON.parse(
    fs.readFileSync(path.join(run, "frontend/approved-events.json")),
  );
  assert.ok(catalogue.offMap.some(({ id }) => id === "event-1"));
});

test("actual resolver CLI holds exact-name/address/pin/admin candidates while reusing only complete approved aliases", (t) => {
  const f = approvedIndexFixture(t),
    outputRoot = path.join(f.root, "runs"),
    runId = "fixture";
  const alias = approvedAlias();
  const aliases = [
    alias,
    { ...alias, rawVenue: "Name-only Alias", gmlIds: [] },
    {
      ...alias,
      rawVenue: "Incomplete Binding",
      sourceTiles: [{ tilePath: "tiles/1/2/3_4.b3dm", batchIds: [99] }],
    },
  ];
  const aliasPath = write(
    f.root,
    "aliases.json",
    JSON.stringify({ entries: aliases }),
  );
  const names = [
    "Trusted Venue",
    "New Venue",
    "Precise Pin",
    "Name-only Alias",
    "Incomplete Binding",
    "Admin Venue",
  ];
  const venues = Object.fromEntries(
    names.map((venue, index) => [
      `venue-${index}`,
      {
        venue,
        eventIds: [`event-${index}`],
        stages: { resolve: { status: "pending" } },
      },
    ]),
  );
  const run = path.join(outputRoot, runId);
  write(run, "orchestrator-state.json", JSON.stringify({ venues }));
  write(
    run,
    "normalized/events.json",
    JSON.stringify({
      records: names.map((venue, i) => ({ id: `event-${i}`, venue })),
    }),
  );
  write(
    run,
    "normalized/location-enrichment.json",
    JSON.stringify({
      records: [
        {
          eventId: "event-2",
          addressCandidates: ["New Venue Road"],
          coordinateCandidates: [
            {
              lat: 1.31,
              lng: 103.81,
              source: "official-provider",
              recordRef: "official-pin",
            },
          ],
        },
      ],
    }),
  );
  const adminPath = write(
    f.root,
    "admin.sqlite",
    "must not be opened or migrated in approved-only scope",
  );
  const args = [
    fileURLToPath(
      new URL("../scripts/resolve-venues-locally.mjs", import.meta.url),
    ),
    "--run",
    runId,
    "--db",
    f.dbPath,
  ];
  const env = {
    ...process.env,
    EVENT_PIPELINE_OUTPUT_ROOT: outputRoot,
    EVENT_PIPELINE_ASSET_ROOT: f.assetRoot,
    EVENT_PIPELINE_ALIAS_REGISTRY: aliasPath,
    ADMIN_DATABASE_PATH: adminPath,
    CI_EXTERNAL_SERVICES: "forbidden",
  };
  const result = spawnSync(process.execPath, args, {
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(
    fs.readFileSync(path.join(run, "local-venue-resolution.json")),
  );
  assert.equal(report.coverage.scope, "approved-source-objects");
  assert.equal(report.coverage.globalCoverage, false);
  assert.deepEqual(report.summary, {
    total: 6,
    candidateMatched: 1,
    needsReview: 5,
    notFound: 0,
  });
  assert.equal(report.results[0].building.latitude, alias.coordinates.lat);
  for (const row of report.results.slice(1)) {
    assert.equal(row.reasonCode, "index_coverage_unavailable");
    assert.equal(row.coverage.fingerprint, report.coverage.fingerprint);
    assert.equal(row.publicPlacement, null);
    assert.equal(row.offMapSubtype, null);
    assert.deepEqual(row.locationEvidence.recoveryEvidence, []);
  }
  assert.equal(
    fs.readFileSync(adminPath, "utf8"),
    "must not be opened or migrated in approved-only scope",
  );
  report.results[1].coverage = {
    ...report.coverage,
    fingerprint: "stale-index",
  };
  report.results[2].branchEvidenceHash = "stale-event-evidence";
  write(run, "local-venue-resolution.json", JSON.stringify(report));
  const refreshed = spawnSync(process.execPath, [...args, "--ids", "venue-0"], {
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(refreshed.status, 0, refreshed.stderr);
  const current = JSON.parse(
    fs.readFileSync(path.join(run, "local-venue-resolution.json")),
  );
  assert.equal(current.results.length, 4);
  assert.equal(
    current.results.some((row) => ["venue-1", "venue-2"].includes(row.venueId)),
    false,
  );
  // The same exact-name candidate retains its previous behavior in legacy mode.
  const legacy = new Database(f.dbPath);
  legacy.prepare("DELETE FROM metadata WHERE key='onemap_index_scope'").run();
  legacy.close();
  fs.rmSync(adminPath);
  const downgraded = spawnSync(
    process.execPath,
    [...args, "--ids", "venue-1"],
    { env, encoding: "utf8", timeout: 30000 },
  );
  assert.notEqual(downgraded.status, 0);
  assert.match(downgraded.stderr, /coverage/i);
  const originalLegacySchema = new Database(f.dbPath);
  originalLegacySchema.prepare("DELETE FROM metadata").run();
  originalLegacySchema.close();
  const strippedProof = spawnSync(
    process.execPath,
    [...args, "--ids", "venue-1"],
    { env, encoding: "utf8", timeout: 30000 },
  );
  assert.notEqual(strippedProof.status, 0);
  assert.match(strippedProof.stderr, /coverage/i);
  const originalLegacyRows = new Database(f.dbPath);
  originalLegacyRows
    .prepare("UPDATE places SET source_id=gml_id,tags_json='{}'")
    .run();
  originalLegacyRows.close();
  const legacyResult = spawnSync(
    process.execPath,
    [...args, "--ids", "venue-1"],
    { env, encoding: "utf8", timeout: 30000 },
  );
  assert.equal(legacyResult.status, 0, legacyResult.stderr);
  const legacyReport = JSON.parse(
    fs.readFileSync(path.join(run, "local-venue-resolution.json")),
  );
  assert.equal(
    legacyReport.results.find((row) => row.venueId === "venue-1").status,
    "candidate_matched",
  );
});
