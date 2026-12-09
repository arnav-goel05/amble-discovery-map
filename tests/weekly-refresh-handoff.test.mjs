import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  approvedSnapshot,
  temporaryState,
} from "./helpers/baseline-fixtures.mjs";
import {
  computeSnapshotContentHash,
  hashFile,
  writeActiveSnapshotPointer,
} from "../scripts/lib/approved-snapshot.mjs";
import { createWeeklyReleaseHandoff } from "../scripts/lib/weekly-refresh-handoff.mjs";
import { defaultRunCommand } from "../scripts/lib/weekly-refresh-control.mjs";

function preparedCandidate(root) {
  const directory = path.join(root, "data/snapshots/snapshot-fixture");
  fs.mkdirSync(directory, { recursive: true });
  const assets = {
    "landmarks.json": [],
    "pois.json": [],
    "tileset.json": {},
    "activities.json": {
      schemaVersion: "1.0",
      snapshotId: "snapshot-fixture",
      generatedAt: "2026-07-14T00:00:00.000Z",
      counts: {
        activities: 0,
        sessions: 0,
        venueGroups: 0,
        sourceOffers: 0,
        mappedActivities: 0,
        offMapActivities: 0,
      },
      records: [],
    },
  };
  for (const [name, content] of Object.entries(assets))
    fs.writeFileSync(path.join(directory, name), JSON.stringify(content));
  const base = approvedSnapshot({
    landmarksRef: "landmarks.json",
    poisRef: "pois.json",
    tilesetRef: "tileset.json",
    activitiesRef: "activities.json",
    artifactHashes: Object.fromEntries(
      Object.keys(assets).map((name) => [
        name,
        hashFile(path.join(directory, name)),
      ]),
    ),
  });
  const manifest = { ...base, contentHash: computeSnapshotContentHash(base) };
  const manifestPath = path.join(directory, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  writeActiveSnapshotPointer({
    root,
    snapshotId: manifest.snapshotId,
    manifestPath,
  });
  const summary = {
    runId: "event-ok",
    status: "success",
    finalizedAt: "2026-07-14T00:00:00.000Z",
    verification: {
      status: "success",
      ...Object.fromEntries(
        ["poiSeparation", "build", "eventUi", "browser"].map((name) => [
          name,
          { status: "success" },
        ]),
      ),
    },
    publication: {
      decision: "publish",
      activeSnapshotId: manifest.snapshotId,
      candidateSnapshotId: manifest.snapshotId,
    },
  };
  const summaryPath = path.join(
    root,
    "outputs/event-pipeline/event-ok/status.json",
  );
  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
  fs.writeFileSync(summaryPath, JSON.stringify(summary));
  return { directory, summary, summaryPath, manifest };
}

const input = (root) => ({
  root,
  env: {},
  events: { runId: "event-ok" },
  now: () => new Date("2026-07-15T00:00:00.000Z"),
});

test("release handoff verifies the active snapshot and records pending owner release without publishing", () => {
  const state = temporaryState("weekly-handoff-");
  try {
    const candidate = preparedCandidate(state.root);
    const before = fs.readFileSync(
      path.join(state.root, "data/approved-snapshot.json"),
      "utf8",
    );
    const report = createWeeklyReleaseHandoff(input(state.root));
    assert.equal(report.status, "awaiting_explicit_release");
    assert.equal(report.snapshotId, candidate.manifest.snapshotId);
    assert.equal(report.contentHash, candidate.manifest.contentHash);
    assert.equal(report.production.status, "not_released");
    assert.equal(report.production.candidateCommitSha, null);
    assert.equal(
      fs.readFileSync(
        path.join(state.root, "data/approved-snapshot.json"),
        "utf8",
      ),
      before,
    );
    assert.equal(
      fs.existsSync(
        path.join(state.root, "cloudflare/generated-approved-snapshot.mjs"),
      ),
      false,
    );
  } finally {
    state.cleanup();
  }
});

test("handoff rejects corrupt assets, failed gates, stale snapshots and mismatched publication", () => {
  for (const failure of ["corrupt", "gate", "stale", "identity"]) {
    const state = temporaryState("weekly-handoff-invalid-");
    try {
      const candidate = preparedCandidate(state.root);
      let options = input(state.root);
      if (failure === "corrupt")
        fs.writeFileSync(
          path.join(candidate.directory, "activities.json"),
          "{}",
        );
      if (failure === "gate")
        candidate.summary.verification.browser.status = "failed";
      if (failure === "identity")
        candidate.summary.publication.activeSnapshotId = "different";
      if (failure === "stale")
        options = { ...options, now: () => new Date("2026-11-14T00:00:00Z") };
      fs.writeFileSync(
        candidate.summaryPath,
        JSON.stringify(candidate.summary),
      );
      assert.throws(() => createWeeklyReleaseHandoff(options));
    } finally {
      state.cleanup();
    }
  }
});

test("bounded command execution reports timeout and output overflow without provider calls", () => {
  const common = {
    command: process.execPath,
    cwd: process.cwd(),
    env: {},
    timeoutMs: 100,
    maxOutputBytes: 1024,
  };
  const timedOut = defaultRunCommand({
    ...common,
    args: ["-e", "setInterval(()=>{},1000)"],
  });
  assert.equal(timedOut.errorCode, "ETIMEDOUT");
  const outputLimited = defaultRunCommand({
    ...common,
    timeoutMs: 1000,
    args: [
      "-e",
      "process.stdout.write('x'.repeat(65536));setInterval(()=>{},1000)",
    ],
  });
  assert.equal(outputLimited.errorCode, "ENOBUFS");
});
