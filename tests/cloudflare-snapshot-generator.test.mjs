import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  temporaryState,
  approvedSnapshot,
} from "./helpers/baseline-fixtures.mjs";
import {
  activateStagedSnapshot,
  loadApprovedSnapshot,
  stageImmutableSnapshot,
} from "../scripts/lib/approved-snapshot.mjs";
import { loadActivePoiCatalogue } from "../scripts/build-combined-poi-tileset.mjs";
import { loadActiveHighlightInputs } from "../scripts/lib/highlight-overlay-build.mjs";
import {
  cloudflareSnapshotSourceRoot,
  generateCloudflareSnapshot,
} from "../scripts/generate-cloudflare-snapshot.mjs";

function fixture(context) {
  const state = temporaryState("amble-cloudflare-generator-");
  context.after(state.cleanup);
  const fixtureManifest = JSON.parse(
    fs.readFileSync(
      new URL("./fixtures/geometry-release/manifest.json", import.meta.url),
    ),
  );
  const bytes = Buffer.from(fixtureManifest.objects[0].base64, "base64");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const reference = `geometry/${sha256}.b3dm`;
  const sourcePath = path.join(state.root, "source.b3dm");
  fs.writeFileSync(sourcePath, bytes);
  const staged = stageImmutableSnapshot({
    root: state.root,
    snapshot: approvedSnapshot({
      landmarksRef: "landmarks.json",
      poisRef: "pois.json",
      tilesetRef: "tileset.json",
      internalEventsRef: "internal-events.json",
      activitiesRef: "activities.json",
      backgroundTilesetRef: "background-tileset.json",
      geometryAssetsRef: "geometry-assets.json",
    }),
    artifacts: {
      "landmarks.json": "[]\n",
      "pois.json": "[]\n",
      "tileset.json": JSON.stringify({
        root: { content: { uri: reference } },
        extras: { venueCount: 0, venueIds: [] },
      }),
      "background-tileset.json": JSON.stringify({ root: {} }),
      "activities.json": JSON.stringify({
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
      }),
      "internal-events.json": '{"mapped":[],"offMap":[]}\n',
      "geometry-assets.json": JSON.stringify({
        schemaVersion: "snapshot-geometry-assets-v1",
        snapshotId: "snapshot-fixture",
        assets: [{ path: reference, sha256, bytes: bytes.length }],
      }),
    },
    geometryAssets: [
      { path: reference, sha256, bytes: bytes.length, sourcePath },
    ],
    commitEligibility: { eligible: true },
  });
  activateStagedSnapshot({ root: state.root, staged });
  const directory = path.join(state.root, "data/snapshots/snapshot-fixture");
  const output = path.join(state.root, "generated.mjs");
  return { ...state, directory, reference, output };
}

test("public Worker generation succeeds without private catalogue while full admission rejects it", async (context) => {
  const state = fixture(context);
  fs.unlinkSync(path.join(state.directory, "internal-events.json"));
  assert.throws(
    () => loadApprovedSnapshot({ root: state.root }),
    /internal-events.json/,
  );
  const result = await generateCloudflareSnapshot(state);
  assert.equal(result.geometryObjectCount, 1);
  const { APPROVED_SNAPSHOT: payload } = await import(
    pathToFileURL(state.output)
  );
  assert.equal(payload.pointer.snapshotId, "snapshot-fixture");
  assert.ok(!Object.hasOwn(payload.assets, "internal-events.json"));
  assert.ok(!Object.hasOwn(payload.assets, state.reference));
  const plan = JSON.parse(
    fs.readFileSync(
      path.join(
        state.root,
        "outputs/snapshot-geometry-publication/snapshot-fixture/plan.json",
      ),
    ),
  );
  assert.equal(plan.uploaded, false);
  assert.equal(plan.objects.length, 1);
});

test("public Worker generation rejects tampered public JSON without overwriting its output", async (context) => {
  const state = fixture(context);
  fs.writeFileSync(state.output, "previous build");
  fs.writeFileSync(path.join(state.directory, "pois.json"), "[{}]\n");
  await assert.rejects(generateCloudflareSnapshot(state), /hash mismatch/);
  assert.equal(fs.readFileSync(state.output, "utf8"), "previous build");
});

test("public Worker generation still rejects tampered geometry bytes", async (context) => {
  const state = fixture(context);
  fs.writeFileSync(
    path.join(state.directory, state.reference),
    Buffer.alloc(
      fs.statSync(path.join(state.directory, state.reference)).size,
      2,
    ),
  );
  await assert.rejects(
    generateCloudflareSnapshot(state),
    /geometry.*hash mismatch/i,
  );
  assert.equal(fs.existsSync(state.output), false);
});

test("ordinary fixture CI selects only the prepared fixture snapshot", () => {
  const projectRoot = path.resolve(import.meta.dirname, "..");
  assert.equal(cloudflareSnapshotSourceRoot({}), projectRoot);
  for (const env of [
    { PLAYWRIGHT_GEOMETRY_FIXTURE: "1" },
    { CI_EXTERNAL_SERVICES: "forbidden" },
  ])
    assert.equal(
      cloudflareSnapshotSourceRoot(env),
      path.join(projectRoot, "outputs/ci-geometry"),
    );
});

test("connected main compilation consumes verified JSON without ignored geometry and rejects wrong revisions", async (context) => {
  const state = fixture(context);
  execFileSync("git", ["init", "-b", "main"], {
    cwd: state.root,
    stdio: "ignore",
  });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    ],
    { cwd: state.root, stdio: "ignore" },
  );
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: state.root,
    encoding: "utf8",
  }).trim();
  const env = {
    WORKERS_CI: "1",
    WORKERS_CI_BRANCH: "main",
    WORKERS_CI_COMMIT_SHA: sha,
  };
  fs.unlinkSync(path.join(state.directory, state.reference));
  fs.unlinkSync(path.join(state.directory, "internal-events.json"));
  const result = await generateCloudflareSnapshot({ ...state, env });
  assert.equal(result.geometryObjectCount, 1);
  assert.equal(result.geometryVerification, "canonical-exact-sha-release-gate");
  assert.equal(
    fs.existsSync(
      path.join(state.root, "outputs/snapshot-geometry-publication"),
    ),
    false,
  );
  for (const overrides of [
    { WORKERS_CI_BRANCH: "develop" },
    { WORKERS_CI_COMMIT_SHA: "0".repeat(40) },
    { WORKERS_CI_COMMIT_SHA: "" },
  ])
    await assert.rejects(
      generateCloudflareSnapshot({ ...state, env: { ...env, ...overrides } }),
      /promoted/,
    );
  fs.writeFileSync(path.join(state.directory, "pois.json"), "[{}]\n");
  await assert.rejects(
    generateCloudflareSnapshot({ ...state, env }),
    /hash mismatch/,
  );
});

test("geometry build inputs remain hash-verified without private reconciliation data", (context) => {
  const state = fixture(context);
  fs.unlinkSync(path.join(state.directory, "internal-events.json"));
  assert.deepEqual(loadActivePoiCatalogue(state.root).pois, []);
  assert.deepEqual(loadActiveHighlightInputs({ root: state.root }).pois, []);
  fs.writeFileSync(path.join(state.directory, "pois.json"), "[{}]\n");
  assert.throws(() => loadActivePoiCatalogue(state.root), /hash mismatch/);
  assert.throws(
    () => loadActiveHighlightInputs({ root: state.root }),
    /hash mismatch/,
  );
});
