import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fixtureRenderRelease } from "./helpers/render-base-fixture.mjs";
import { Accessor, Document, NodeIO } from "@gltf-transform/core";
import { buildApprovedSourceVenueIndex } from "../scripts/lib/onemap-approved-source-index.mjs";
import { reconcileNormalizedVenueBranches } from "../scripts/event-pipeline.mjs";
import { loadApprovedSnapshot } from "../scripts/lib/approved-snapshot.mjs";
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const write = (root, ref, value) => {
  const file = path.join(root, ref);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
};
const json = (root, ref, value) =>
  write(root, ref, JSON.stringify(value, null, 2));
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const git = (root, ...args) =>
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
async function rawTile() {
  const doc = new Document(),
    buffer = doc.createBuffer(),
    mesh = doc.createMesh();
  for (let batch = 0; batch < 2; batch++) {
    const accessor = (type, array) =>
      doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
    mesh.addPrimitive(
      doc
        .createPrimitive()
        .setAttribute(
          "POSITION",
          accessor(
            Accessor.Type.VEC3,
            new Float32Array([
              batch * 3,
              0,
              0,
              batch * 3 + 1,
              0,
              0,
              batch * 3,
              1,
              0,
            ]),
          ),
        )
        .setAttribute(
          "_BATCHID",
          accessor(
            Accessor.Type.SCALAR,
            new Float32Array([batch, batch, batch]),
          ),
        )
        .setIndices(accessor(Accessor.Type.SCALAR, new Uint16Array([0, 1, 2]))),
    );
  }
  doc.createScene().addChild(doc.createNode().setMesh(mesh));
  const glb = Buffer.from(await new NodeIO().writeBinary(doc));
  const pad = (value, offset = 0) => {
    const b = Buffer.from(JSON.stringify(value));
    return Buffer.concat([
      b,
      Buffer.alloc((8 - ((offset + b.length) % 8)) % 8, 32),
    ]);
  };
  const feature = pad({ BATCH_LENGTH: 2 }, 28),
    batch = pad({
      "gml:id": ["gml-approved", "gml-other"],
      "gml:name": ["Trusted Hall", "Other Building"],
      Latitude: [1.285844, 1.2859],
      Longitude: [103.857897, 103.858],
    });
  const header = Buffer.alloc(28);
  header.write("b3dm");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + feature.length + batch.length + glb.length, 8);
  header.writeUInt32LE(feature.length, 12);
  header.writeUInt32LE(batch.length, 20);
  return Buffer.concat([header, feature, batch, glb]);
}

test(
  "approved-only CLI publishes the known venue and truthfully holds an unknown venue through actual geometry/build/browser gates",
  {
    skip: process.env.SKIP_EVENT_PIPELINE_BROWSER_TESTS === "1",
    timeout: 300_000,
  },
  async (t) => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "coverage-publication-")),
    );
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    // Copy current code into an isolated checkout. No real run/index/cache is read.
    const files = execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd: ROOT },
    )
      .toString()
      .split("\0")
      .filter(Boolean);
    for (const ref of files) {
      if (
        ref.startsWith("outputs/") ||
        ref.startsWith("docs/") ||
        ref.startsWith(".git/") ||
        ref === "data/approved-snapshot.json"
      )
        continue;
      const source = path.join(ROOT, ref);
      if (!fs.existsSync(source) || !fs.lstatSync(source).isFile()) continue;
      const destination = path.join(root, ref);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(source, destination);
    }
    fs.cpSync(
      path.join(ROOT, "node_modules"),
      path.join(root, "node_modules"),
      {
        recursive: true,
        verbatimSymlinks: true,
        mode: fs.constants.COPYFILE_FICLONE,
        filter: (source) => !/[\\/]\.vite(?:-temp)?(?:[\\/]|$)/.test(source),
      },
    );
    execFileSync(
      process.execPath,
      ["scripts/prepare-ci-geometry-fixture.mjs"],
      { cwd: root, stdio: "pipe" },
    );
    const currentPois = json(root, "outputs/current-pois.json", {
        records: [],
      }),
      currentLandmarks = json(root, "outputs/current-landmarks.json", {
        records: [],
      });
    const uri = "1/2/3_4.b3dm",
      bytes = await rawTile(),
      canonicalRoot = path.join(root, "public/poi-tiles/source");
    write(canonicalRoot, uri, bytes);
    write(root, `outputs/capture/tiles/${uri}`, bytes);
    const evidencePath = json(root, "data/poi-source-identity-evidence.json", {
      schemaVersion: "poi-source-identity-evidence-v1",
      records: [
        {
          sourceTile: `tiles/${uri}`,
          sourceSha256: hash(bytes),
          gmlIds: ["gml-approved", "gml-other"],
        },
      ],
    });
    const capturePath = json(root, "outputs/capture/capture.json", {
      schemaVersion: "onemap-approved-source-capture-v1",
      status: "complete",
      scope: "approved-source-objects",
      approvedEvidence: {
        path: evidencePath,
        sha256: hash(fs.readFileSync(evidencePath)),
      },
      sourceRoot: "./tiles",
      entries: [
        {
          sourceUri: uri,
          sourceSha256: hash(bytes),
          byteLength: bytes.length,
          requestUrl: `https://www.onemap.gov.sg/omapi/tilesets/sg_noterrain_tiles/${uri}`,
          etag: '"fixture"',
          fetchedAt: "2026-11-15T00:00:00Z",
          fullSourceSha256Verified: true,
        },
      ],
      counts: { expectedObjects: 1, capturedObjects: 1 },
    });
    const dbPath = path.join(root, "outputs/index.sqlite");
    buildApprovedSourceVenueIndex({
      capturePath,
      evidencePath,
      canonicalRoot,
      output: dbPath,
    });
    const aliasPath = json(root, "data/venue-alias-registry.json", {
      schemaVersion: "1.0",
      entries: [
        {
          status: "approved",
          rawVenue: "Trusted Venue",
          canonicalVenue: "Trusted Hall",
          acceptedGmlNames: ["Trusted Hall"],
          gmlIds: ["gml-approved"],
          coordinates: { lat: 1.285844, lng: 103.857897 },
          sourceTiles: [{ tilePath: `tiles/${uri}`, batchIds: [0] }],
        },
      ],
    });
    const region = [
      (103.857 / 180) * Math.PI,
      (1.285 / 180) * Math.PI,
      (103.859 / 180) * Math.PI,
      (1.287 / 180) * Math.PI,
      0,
      50,
    ];
    json(root, "optimized-tiles/tileset.json", {
      asset: { version: "1.0" },
      geometricError: 20,
      root: { boundingVolume: { region }, geometricError: 0, content: { uri } },
    });
    const renderReleasePath = fixtureRenderRelease(
      root,
      read(path.join(root, "optimized-tiles/tileset.json")),
    );
    fs.copyFileSync(
      path.join(root, "optimized-tiles/tileset.json"),
      path.join(canonicalRoot, "tileset.json"),
    );
    // The immutable base is a valid but unseparated tile: semantic noops must
    // still repair it when it contains the currently highlighted building.
    write(root, `optimized-tiles/releases/1111111111111111/${uri}`, bytes);
    // Published background deliberately cannot supply the target GML. Extraction
    // must read the independent pristine source cache to produce the new highlight.
    write(
      root,
      `optimized-tiles/${uri}`,
      "pruned background has no target GML",
    );
    write(
      root,
      "fixture-deny-network.mjs",
      "globalThis.fetch = async () => { throw new Error('Fixture forbids provider requests'); };\n",
    );
    fs.appendFileSync(
      path.join(root, ".gitignore"),
      "\nnode_modules\noutputs/\n",
    );
    git(root, "init", "-q");
    git(root, "add", ".");
    git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "isolated publication fixture",
    );
    const env = {
      ...process.env,
      EVENT_PIPELINE_OUTPUT_ROOT: path.join(root, "outputs/event-pipeline"),
      EVENT_PIPELINE_FRONTEND_ROOT: root,
      EVENT_PIPELINE_ASSET_ROOT: root,
      EVENT_PIPELINE_VENUE_INDEX: dbPath,
      EVENT_PIPELINE_ALIAS_REGISTRY: aliasPath,
      EVENT_PIPELINE_RESOLUTION_CACHE: path.join(root, "outputs/cache.json"),
      EVENT_PIPELINE_CURRENT_POIS: currentPois,
      EVENT_PIPELINE_CURRENT_LANDMARKS: currentLandmarks,
      PLAYWRIGHT_GEOMETRY_FIXTURE: "1",
      PLAYWRIGHT_WORKERS: "1",
      PLAYWRIGHT_RETRIES: "0",
      CI_EXTERNAL_SERVICES: "forbidden",
      EVENT_PIPELINE_RENDER_RELEASE: renderReleasePath,
      NODE_OPTIONS: `--import=${path.join(root, "fixture-deny-network.mjs")}`,
    };
    const invoke = (...args) =>
      spawnSync(
        process.execPath,
        [path.join(root, "scripts/event-pipeline.mjs"), ...args],
        {
          cwd: root,
          env,
          encoding: "utf8",
          timeout: 240_000,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
    const started = invoke("start", "--date", "2026-11-15");
    assert.equal(started.status, 3, started.stderr);
    const { runId } = JSON.parse(started.stdout),
      runDir = path.join(root, "outputs/event-pipeline", runId),
      statePath = path.join(runDir, "orchestrator-state.json");
    const events = [
      {
        id: "known-event",
        venue: "Trusted Venue",
        title: "Approved Hall Show",
      },
      { id: "unknown-event", venue: "Unknown Venue", title: "Unknown Show" },
    ].map((event) => ({
      ...event,
      occurrenceId: event.id,
      identityAnchor: event.id,
      publishedEventId: event.id,
      parentActivityId: `activity:${event.id}`,
      parentListingId: `listing:${event.id}`,
      dateText: "16 Nov 2026",
      startAt: "2026-11-16T12:00:00+08:00",
      endAt: "2026-11-16T13:00:00+08:00",
      lifecycleState: "active",
      publicPlacement: "off_map",
      mappingStatus: "pending_review",
      sources: [
        {
          source: "Catch.sg",
          sourceUrl: `https://catch.sg/fixture/${event.id}`,
          recordRef: `sources/catch-fixture.json#/${event.id}`,
        },
      ],
    }));
    events.push({
      ...events[1],
      id: "held-event",
      occurrenceId: "held-event",
      identityAnchor: "held-event",
      publishedEventId: "held-event",
      parentActivityId: "activity:held-event",
      parentListingId: "listing:held-event",
      lifecycleState: "held",
      publicPlacement: "none",
    });
    const branches = events.slice(0, 2).map((event, i) => ({
      id: i ? "unknown" : "known",
      venue: event.venue,
      eventIds: [event.id],
    }));
    const state = read(statePath);
    for (const source of Object.values(state.sources))
      source.status = "success";
    state.sources.SISTIC.status = "blocked";
    state.sources.SISTIC.error =
      "Fixture source outage; no collection attempted";
    state.normalization = {
      status: "success",
      sourceReconciliation: { accounted: true },
      counts: {
        eligiblePreDedup: 3,
        duplicateCollapsed: 0,
        acceptedPostDedup: 3,
        acceptedPrimary: 3,
      },
      artifactRefs: ["normalized/events.json"],
      venueBranches: branches,
      error: null,
    };
    state.venues = reconcileNormalizedVenueBranches({}, branches).venues;
    state.deduplication = {
      status: "success",
      counts: {},
      artifactRefs: [],
      blockingReviews: [],
      error: null,
    };
    json(runDir, "normalized/events.json", { records: events });
    json(runDir, "normalized/date-reviews.json", {
      schemaVersion: "3.0",
      records: [],
    });
    json(runDir, "orchestrator-state.json", state);
    const prepared = invoke("prepare-venues", "--run", runId);
    assert.equal(prepared.status, 3, prepared.stderr + prepared.stdout);
    const resolved = invoke("resolve-local", "--run", runId);
    assert.equal(resolved.status, 3, resolved.stderr + resolved.stdout);
    const after = read(statePath);
    assert.equal(after.venues.known.stages.resolve.status, "success");
    assert.equal(after.venues.unknown.stages.resolve.status, "unresolved");
    const held = read(
      path.join(runDir, after.venues.unknown.stages.resolve.outputRef),
    );
    assert.equal(held.result.reasonCode, "index_coverage_unavailable");
    assert.equal(held.result.resolutionStatus, "needs_review");
    assert.equal(held.result.webResearch, undefined);
    assert.equal(held.result.notMappableEvidence, undefined);
    // Establish the exact same semantic frontend records as the current
    // catalogue. No source capture is reused: all provider fetches remain denied.
    const planned = invoke("plan-frontend", "--run", runId);
    assert.equal(planned.status, 0, planned.stderr + planned.stdout);
    json(
      root,
      "outputs/current-pois.json",
      read(path.join(runDir, "frontend/approved-pois.json")),
    );
    json(
      root,
      "outputs/current-landmarks.json",
      read(path.join(runDir, "frontend/approved-landmarks.json")),
    );
    const unchanged = invoke("plan-frontend", "--run", runId);
    assert.equal(unchanged.status, 0, unchanged.stderr + unchanged.stdout);
    assert.equal(
      read(path.join(runDir, "frontend/plan.json")).classifications[0]
        .highlightAction,
      "noop",
    );
    const completed = invoke("advance", "--run", runId);
    assert.equal(completed.status, 0, completed.stderr + completed.stdout);
    const result = JSON.parse(completed.stdout),
      verification = read(path.join(runDir, "verification.json"));
    assert.equal(result.complete, true);
    assert.equal(result.status, "success", JSON.stringify(verification));
    for (const gate of [
      "extraction",
      "poiSeparation",
      "build",
      "eventUi",
      "browser",
    ])
      assert.equal(
        verification[gate].status,
        "success",
        JSON.stringify(verification),
      );
    const repairedPlan = read(path.join(runDir, "frontend/plan.json"));
    assert.equal(repairedPlan.classifications[0].highlightAction, "noop");
    assert.equal(repairedPlan.geometryChanged, true);
    assert.deepEqual(
      repairedPlan.geometryDependencies.effectiveBackgroundRepairSourceUris,
      [uri],
    );
    assert.equal(
      read(path.join(runDir, "frontend/extraction-approved-pois.json")).records
        .length,
      1,
    );
    assert.deepEqual(
      read(path.join(runDir, "frontend/effective-background-audit.json"))
        .mismatchSourceUris,
      [uri],
    );
    const active = loadApprovedSnapshot({ root }),
      pois = read(path.join(active.directory, active.poisRef));
    assert.equal(pois.length, 1);
    assert.equal(pois[0].id, "trusted-hall");
    const catalogue = read(
      path.join(active.directory, active.internalEventsRef),
    );
    const publicActivities = read(
      path.join(active.directory, active.activitiesRef),
    );
    assert.equal(
      publicActivities.records.some(
        (activity) => activity.title === "Approved Hall Show",
      ),
      true,
    );
    const publicUnknown = publicActivities.records.find(
      (activity) => activity.title === "Unknown Show",
    );
    assert.equal(
      publicUnknown.venueGroups.every(
        (group) =>
          group.publicPlacement === "off_map" &&
          group.mappingStatus === "pending_review" &&
          group.coordinates === null,
      ),
      true,
    );
    assert.equal(
      [...catalogue.mapped, ...catalogue.offMap].some(
        (event) => event.id === "held-event",
      ),
      false,
    );
    const unknown = catalogue.offMap.find(
      (event) => event.id === "unknown-event",
    );
    assert.equal(unknown.mappingStatus, "pending_review");
    assert.equal(unknown.coordinates, null);
    assert.equal(
      catalogue.mapped.some((e) => e.id === "known-event"),
      true,
    );
    assert.equal(
      catalogue.mapped.some((e) => e.id === "unknown-event"),
      false,
    );
    assert.equal(
      fs.readFileSync(path.join(canonicalRoot, uri)).equals(bytes),
      true,
    );
  },
);
