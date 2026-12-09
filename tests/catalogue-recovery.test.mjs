import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  temporaryState,
  approvedSnapshot,
} from "./helpers/baseline-fixtures.mjs";
import {
  activateStagedSnapshot,
  stageImmutableSnapshot,
  loadApprovedSnapshot,
} from "../scripts/lib/approved-snapshot.mjs";
import {
  missingCatalogueBaseline,
  assertCatalogueRecoverySources,
} from "../scripts/lib/event-pipeline/catalogue-recovery.mjs";
import {
  loadCurrentApprovedData,
  prepareFrontendSnapshot,
  commitFrontendSnapshot,
} from "../scripts/event-frontend-snapshot.mjs";

function fixture(root, id = "old-snapshot", overrides = {}) {
  const staged = stageImmutableSnapshot({
    root,
    snapshot: approvedSnapshot({
      snapshotId: id,
      landmarksRef: "landmarks.json",
      poisRef: "pois.json",
      tilesetRef: "tileset.json",
      activitiesRef: "activities.json",
      internalEventsRef: "internal-events.json",
      ...overrides,
    }),
    artifacts: {
      "landmarks.json": "[]\n",
      "pois.json": "[]\n",
      "tileset.json": "{}\n",
      ...(Object.hasOwn(overrides, "activitiesRef")
        ? {}
        : {
            "activities.json":
              '{"schemaVersion":"1.0","counts":{"activities":1,"sessions":0,"venueGroups":0,"sourceOffers":1,"mappedActivities":0,"offMapActivities":1},"records":[{"activityId":"public-only-anchor","title":"Unverified prior programme","scheduleSummary":{"kind":"unverified"},"sourceOffers":[{"offerId":"old-offer","source":"Direct","url":"https://example.test/old"}]}]}\n',
          }),
      "internal-events.json": '{"mapped":[],"offMap":[]}\n',
    },
    commitEligibility: { eligible: true },
  });
  activateStagedSnapshot({ root, staged });
  return join(root, "data/snapshots", id);
}

test("recovery admits only a missing private catalogue and pins unchanged public evidence", () => {
  const temp = temporaryState();
  try {
    const directory = fixture(temp.root);
    assert.throws(
      () => missingCatalogueBaseline(temp.root),
      /requires a missing private/,
    );
    rmSync(join(directory, "internal-events.json"));
    assert.throws(
      () => loadCurrentApprovedData(temp.root),
      /missing: internal-events/,
    );
    const { proof } = missingCatalogueBaseline(temp.root);
    const data = loadCurrentApprovedData(temp.root, proof);
    assert.deepEqual(data.events.mapped, []);
    assert.deepEqual(data.events.offMap, []);
    assert.equal(
      data.events.recoveryHolds.records[0].activityId,
      "public-only-anchor",
    );
    assert.equal(data.events.recoveryHolds.records[0].lifecycleState, "held");
    assert.equal(data.activities, null);
    assert.equal(proof.snapshotId, "old-snapshot");
    assert.match(proof.missingSha256, /^[a-f0-9]{64}$/);
    assert.throws(
      () =>
        loadCurrentApprovedData(temp.root, {
          ...proof,
          manifestHash: "0".repeat(64),
        }),
      /baseline changed/,
    );
    writeFileSync(join(directory, "pois.json"), "[{}]\n");
    assert.throws(
      () => loadCurrentApprovedData(temp.root, proof),
      /hash mismatch/,
    );
  } finally {
    temp.cleanup();
  }
});

test("recovery refuses a legacy baseline without a public activity review inventory", () => {
  const temp = temporaryState();
  try {
    const directory = fixture(temp.root, "legacy", {
      activitiesRef: undefined,
    });
    rmSync(join(directory, "internal-events.json"));
    assert.throws(
      () => missingCatalogueBaseline(temp.root),
      /activity public baseline|missing: internal-events/,
    );
  } finally {
    temp.cleanup();
  }
});

test("a corrupt private catalogue cannot use missing-catalogue recovery", () => {
  const temp = temporaryState();
  try {
    const directory = fixture(temp.root);
    writeFileSync(join(directory, "internal-events.json"), "{}\n");
    assert.throws(() => missingCatalogueBaseline(temp.root), /hash mismatch/);
  } finally {
    temp.cleanup();
  }
});

test("fresh-only recovery refuses source outages including editorial and pilot sources", () => {
  for (const operatingMode of ["required", "pilot"]) {
    const state = {
      catalogueRecovery: {},
      sources: {
        Direct: { status: "success" },
        Editorial: { status: "blocked", operatingMode },
      },
    };
    assert.throws(
      () => assertCatalogueRecoverySources(state),
      /every enabled source.*Editorial/,
    );
    state.sources.Editorial.status = "success";
    assert.doesNotThrow(() => assertCatalogueRecoverySources(state));
  }
});

test("offline recovery publishes a new strict catalogue only after gates and rolls back failed activation", async () => {
  const temp = temporaryState();
  try {
    const directory = fixture(temp.root);
    rmSync(join(directory, "internal-events.json"));
    const { proof } = missingCatalogueBaseline(temp.root);
    const pointer = readFileSync(
      join(temp.root, "data/approved-snapshot.json"),
      "utf8",
    );
    const runDir = join(temp.root, "run");
    mkdirSync(join(runDir, "normalized"), { recursive: true });
    writeFileSync(join(runDir, "normalized/events.json"), '{"records":[]}\n');
    const state = {
      catalogueRecovery: proof,
      sources: { Direct: { status: "success" } },
      venues: {},
    };
    const run = {
      runId: "recovered-snapshot",
      timezone: "Asia/Singapore",
      window: {
        start: "2026-12-10T00:00:00+08:00",
        end: "2026-12-17T23:59:59+08:00",
      },
    };
    const approved = loadCurrentApprovedData(temp.root, proof);
    const plan = await prepareFrontendSnapshot({
      runDir,
      state,
      run,
      currentPois: approved.pois,
      currentLandmarks: approved.landmarks,
      currentEventsCatalogue: approved.events,
    });
    const args = { runDir, root: temp.root, state, run };
    assert.throws(() => commitFrontendSnapshot(args), /unverified/);
    plan.status = "verified";
    writeFileSync(join(runDir, "frontend/plan.json"), JSON.stringify(plan));
    assert.throws(
      () =>
        commitFrontendSnapshot({
          ...args,
          preparePublication: () => ({
            beforeActivate() {
              throw new Error("test activation rejected");
            },
          }),
        }),
      /activation rejected/,
    );
    assert.equal(
      readFileSync(join(temp.root, "data/approved-snapshot.json"), "utf8"),
      pointer,
    );
    // Failed immutable candidate remains diagnostic evidence; retry uses a new id.
    run.runId = "recovered-snapshot-2";
    commitFrontendSnapshot(args);
    const active = loadApprovedSnapshot({ root: temp.root });
    assert.equal(active.snapshotId, "recovered-snapshot-2");
    assert.equal(active.previousSnapshotId, "old-snapshot");
    assert.deepEqual(active.eventPipelineProvenance.catalogueRecovery, proof);
    assert.equal(
      readFileSync(join(directory, "manifest.json"), "utf8").includes(
        proof.missingSha256,
      ),
      true,
    );
    const rebuilt = JSON.parse(
      readFileSync(join(active.directory, active.internalEventsRef), "utf8"),
    );
    assert.equal(
      rebuilt.recoveryHolds.records[0].activityId,
      "public-only-anchor",
    );
    assert.deepEqual(rebuilt.recoveryHolds.records[0].publicEvidence, {
      activityId: "public-only-anchor",
      title: "Unverified prior programme",
      scheduleSummary: { kind: "unverified" },
      sourceOffers: [
        {
          offerId: "old-offer",
          source: "Direct",
          url: "https://example.test/old",
        },
      ],
    });
    assert.deepEqual(rebuilt.mapped, []);
    assert.deepEqual(rebuilt.offMap, []);
    const nextApproved = loadCurrentApprovedData(temp.root);
    const nextRunDir = join(temp.root, "next-run");
    mkdirSync(join(nextRunDir, "normalized"), { recursive: true });
    writeFileSync(
      join(nextRunDir, "normalized/events.json"),
      '{"records":[]}\n',
    );
    const nextState = { sources: state.sources, venues: {} };
    await prepareFrontendSnapshot({
      runDir: nextRunDir,
      state: nextState,
      run: { ...run, runId: "normal-follow-up" },
      currentPois: nextApproved.pois,
      currentLandmarks: nextApproved.landmarks,
      currentEventsCatalogue: nextApproved.events,
    });
    const nextCatalogue = JSON.parse(
      readFileSync(join(nextRunDir, "frontend/approved-events.json"), "utf8"),
    );
    assert.deepEqual(nextCatalogue.recoveryHolds, rebuilt.recoveryHolds);
  } finally {
    temp.cleanup();
  }
});
