import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { geometryDependencyClosure } from "../scripts/lib/event-pipeline/geometry-dependencies.mjs";
import { normalizeRestorationSourceUri } from "../scripts/restore-poi-backgrounds.mjs";
const helper = new URL(
  "../scripts/restore-poi-backgrounds.mjs",
  import.meta.url,
).href;
const snapshot = new URL(
  "../scripts/event-frontend-snapshot.mjs",
  import.meta.url,
).href;
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof value === "object" ? JSON.stringify(value) : value,
  );
};
const fixture = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "restoration-partition-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

test("restoration partitions approved sources without reading or fetching skipped overlap and retains full closure seed", (t) => {
  const root = fixture(t),
    uriA = "1/1/1_0.b3dm",
    uriB = "2/2/2_0.b3dm";
  write(
    path.join(root, "public/poi-tiles/source", uriB),
    "unchanged raw fixture bytes",
  );
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {restorePoiBackgrounds} from ${JSON.stringify(helper)};globalThis.fetch=()=>{throw Error('Unexpected provider call')};const result=await restorePoiBackgrounds({pois:[{tiles:{'tiles/${uriA}':[0],'optimized-tiles/${uriB}':[0]}}],skipSourceUris:['optimized-tiles/${uriA}','tiles/9/9/9_0.b3dm'],outputRoot:'stage'});process.stdout.write(JSON.stringify(result));`,
    ],
    { cwd: root, encoding: "utf8", timeout: 10000 },
  );
  assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(child.stdout);
  assert.deepEqual(report.sourceTiles, [uriA, uriB]);
  assert.deepEqual(report.skippedSourceUris, [uriA]);
  assert.deepEqual(report.copiedSourceUris, [uriB]);
  assert.equal(report.restored, 1);
  assert.equal(report.downloaded, 0);
  assert.equal(
    fs.existsSync(path.join(root, "stage/optimized-tiles", uriA)),
    false,
  );
  assert.equal(
    fs.readFileSync(path.join(root, "stage/optimized-tiles", uriB), "utf8"),
    "unchanged raw fixture bytes",
  );
  const noop = { id: "active-noop", tiles: { [`tiles/${uriA}`]: [1] } };
  assert.deepEqual(
    geometryDependencyClosure([noop], [], report.sourceTiles).dependencyPoiIds,
    [noop.id],
  );
  assert.equal(
    new Set([...report.copiedSourceUris, ...report.skippedSourceUris]).size,
    report.sourceTiles.length,
  );
});

test("skip source normalization never accepts URLs or traversal", () => {
  assert.equal(
    normalizeRestorationSourceUri("tiles/1/2/3_0.b3dm"),
    "1/2/3_0.b3dm",
  );
  assert.equal(
    normalizeRestorationSourceUri("optimized-tiles/1/2/3_0.b3dm"),
    "1/2/3_0.b3dm",
  );
  for (const uri of [
    "https://example.com/1/2/3_0.b3dm",
    "../1/2/3_0.b3dm",
    "/1/2/3_0.b3dm",
    "tiles/1/../../3.b3dm",
  ])
    assert.throws(
      () => normalizeRestorationSourceUri(uri),
      /Invalid restoration/,
    );
});

test("moving a building event to a point restores its source and defers a shared active source", (t) => {
  const root = fixture(t),
    runDir = path.join(root, "run"),
    A = "1/1/1_0.b3dm",
    B = "2/2/2_0.b3dm";
  write(
    path.join(root, "public/poi-tiles/source", B),
    "disjoint retired raw fixture",
  );
  const event = {
    id: "keep-event",
    title: "Keep show",
    venue: "Keep",
    dateText: "2 Jan 2099",
    sources: [],
    lifecycleState: "active",
  };
  const moved = {
    ...event,
    id: "moved-event",
    title: "Moved show",
    venue: "New point",
  };
  write(path.join(runDir, "normalized/events.json"), {
    records: [event, moved],
  });
  write(path.join(runDir, "stages/moved/resolve.json"), {
    result: {
      approvedLocationId: "new-point",
      locationKind: "fixed_point",
      canonicalVenue: "New point",
      coordinates: { lng: 103.81, lat: 1.31 },
    },
  });
  write(path.join(runDir, "stages/keep/resolve.json"), {
    result: {
      resolutionStatus: "approved",
      poiId: "keep",
      canonicalVenue: "Keep",
      acceptedGmlNames: ["KEEP"],
      coordinates: { lng: 103.8, lat: 1.3 },
      sourceTiles: [{ path: `tiles/${A}`, batchIds: [1] }],
      inputEventIds: [event.id],
    },
  });
  const currentPois = [
    {
      id: "gone",
      label: "GONE",
      data: "poi-tiles/gone/tileset.json",
      names: ["GONE"],
      tiles: { [`tiles/${A}`]: [0], [`tiles/${B}`]: [0] },
    },
    {
      id: "keep",
      label: "KEEP",
      data: "poi-tiles/keep/tileset.json",
      names: ["KEEP"],
      tiles: { [`tiles/${A}`]: [1] },
    },
  ];
  const args = {
    runDir,
    state: {
      venues: {
        moved: {
          venue: "New point",
          eventIds: [moved.id],
          stages: {
            resolve: {
              status: "success",
              outputRef: "stages/moved/resolve.json",
            },
          },
        },
        keep: {
          venue: "Keep",
          eventIds: [event.id],
          stages: {
            resolve: {
              status: "success",
              outputRef: "stages/keep/resolve.json",
            },
          },
        },
      },
    },
    run: {
      runId: "fixture",
      window: {
        start: "2099-01-01T00:00:00+08:00",
        end: "2099-01-08T23:59:59+08:00",
      },
    },
    currentPois,
    currentLandmarks: [
      {
        id: "gone",
        events: [moved],
      },
      { id: "keep", anchor: { lng: 103.8, lat: 1.3 }, events: [event] },
    ],
  };
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {prepareFrontendSnapshot} from ${JSON.stringify(snapshot)};globalThis.fetch=()=>{throw Error('Unexpected provider call')};const plan=await prepareFrontendSnapshot(${JSON.stringify(args)});process.stdout.write(JSON.stringify(plan));`,
    ],
    { cwd: root, encoding: "utf8", timeout: 10000 },
  );
  assert.equal(child.status, 0, child.stderr);
  const plan = JSON.parse(child.stdout);
  assert.deepEqual(plan.restoredSourceUris, [A, B]);
  assert.deepEqual(plan.restoration, {
    copiedSourceUris: [B],
    deferredSourceUris: [A],
  });
  const landmarks = JSON.parse(
    fs.readFileSync(path.join(runDir, "frontend/approved-landmarks.json")),
  ).records;
  const pois = JSON.parse(
    fs.readFileSync(path.join(runDir, "frontend/approved-pois.json")),
  ).records;
  assert.deepEqual(
    landmarks
      .find((item) => item.id === "new-point")
      .events.map((item) => item.id),
    [moved.id],
  );
  assert.ok(!landmarks.some((item) => item.id === "gone"));
  assert.deepEqual(
    pois.map((item) => item.id),
    ["keep"],
  );
  assert.equal(
    fs.readFileSync(
      path.join(runDir, "frontend/assets/optimized-tiles", B),
      "utf8",
    ),
    "disjoint retired raw fixture",
  );
  assert.equal(
    plan.classifications.find((item) => item.poiId === "keep").highlightAction,
    "noop",
  );
  const closure = geometryDependencyClosure(
    [currentPois[1]],
    [],
    plan.restoredSourceUris,
  );
  assert.deepEqual(closure.dependencyPoiIds, ["keep"]);
});
