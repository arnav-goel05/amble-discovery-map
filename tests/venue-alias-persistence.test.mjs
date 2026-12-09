import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { normalizeApprovedResolutionIdentity } from "../scripts/event-pipeline.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const ids = ["fixture-building-a", "fixture-building-b"];

test("approved identity normalization keeps explicit multipart sets and valid primary identities", () => {
  assert.deepEqual(
    normalizeApprovedResolutionIdentity({ gmlIds: ids, gmlId: null }),
    { gmlIds: ids, gmlId: null },
  );
  assert.equal(
    normalizeApprovedResolutionIdentity({ gmlIds: ids, gmlId: ids[1] }).gmlId,
    ids[1],
  );
  assert.equal(
    normalizeApprovedResolutionIdentity({
      gmlIds: ids,
      gmlId: "outside-selected-set",
    }).gmlId,
    null,
  );
  assert.deepEqual(
    normalizeApprovedResolutionIdentity({ acceptedGmlIds: ids }).gmlIds,
    ids,
  );
  assert.deepEqual(
    normalizeApprovedResolutionIdentity({ gmlId: ids[0] }).gmlIds,
    [ids[0]],
  );
  for (const value of [
    { gmlIds: "wrong" },
    { acceptedGmlIds: [null] },
    { gmlIds: [""] },
  ])
    assert.throws(
      () => normalizeApprovedResolutionIdentity(value),
      /valid explicit/,
    );
});

test("actual isolated engine CLI persists every source-proven GML identity, pin, tiles and provenance", (t) => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "venue-alias-persistence-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Copy code only. No real runs, source cache, registry or snapshot are read.
  fs.cpSync(path.join(ROOT, "scripts"), path.join(root, "scripts"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(root, "data"));
  for (const ref of [
    "package.json",
    "pull_data.md",
    "data/event-pipeline-config.json",
    "data/provider-policy.json",
    "data/building-asset-release.json",
  ])
    fs.copyFileSync(path.join(ROOT, ref), path.join(root, ref));
  fs.writeFileSync(
    path.join(root, "data/approved-pois.js"),
    "export const APPROVED_POIS = [];\n",
  );
  fs.writeFileSync(
    path.join(root, "data/approved-landmarks.js"),
    "export const APPROVED_LANDMARKS = [];\n",
  );
  const aliasPath = path.join(root, "data/venue-alias-registry.json");
  writeJson(aliasPath, { schemaVersion: "1.0", entries: [] });
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules\noutputs/\n");
  fs.symlinkSync(
    path.join(ROOT, "node_modules"),
    path.join(root, "node_modules"),
    "dir",
  );
  const tilePath = "tiles/1/2/3_4.b3dm";
  const batch = Buffer.from(
    JSON.stringify({
      "gml:id": ids,
      "gml:name": ["Fixture Hall", "Fixture Annex"],
    }),
  );
  const header = Buffer.alloc(28);
  header.write("b3dm");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + batch.length, 8);
  header.writeUInt32LE(batch.length, 20);
  const rawPath = path.join(root, "public/poi-tiles/source/1/2/3_4.b3dm");
  fs.mkdirSync(path.dirname(rawPath), { recursive: true });
  fs.writeFileSync(rawPath, Buffer.concat([header, batch]));
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@local",
    "commit",
    "-qm",
    "fixture code",
  );
  const env = {
    ...process.env,
    EVENT_PIPELINE_OUTPUT_ROOT: path.join(root, "outputs/runs"),
    EVENT_PIPELINE_VENUE_INDEX: path.join(root, "outputs/nonexistent.sqlite"),
    EVENT_PIPELINE_ALIAS_REGISTRY: aliasPath,
    EVENT_PIPELINE_RESOLUTION_CACHE: path.join(root, "outputs/cache.json"),
  };
  const cli = (...args) =>
    spawnSync(process.execPath, ["scripts/event-pipeline.mjs", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 20000,
    });
  const cases = [
    { gmlIds: ids, gmlId: null },
    { acceptedGmlIds: ids, gmlId: "outside-selected-set" },
    { gmlId: ids[0] },
    { acceptedGmlIds: [...ids, "not-present-in-fixture-source"] },
  ];
  for (const [index, identity] of cases.entries()) {
    const started = cli("start", "--date", `2099-01-0${index + 1}`);
    assert.equal(started.status, 3, started.stderr);
    const runId = JSON.parse(started.stdout).runId;
    const runDir = path.join(root, "outputs/runs", runId);
    const statePath = path.join(runDir, "orchestrator-state.json");
    const state = readJson(statePath);
    const venue = `fixture-venue-${index}`;
    state.normalization.status = "success";
    state.resolutionPreparation = {
      status: "success",
      artifactRefs: [],
      error: null,
    };
    state.venues = {
      [venue]: {
        venue: `Fixture Venue ${index}`,
        eventIds: ["fixture-event"],
        stages: Object.fromEntries(
          ["resolve", "highlight", "pill", "panel"].map((stage) => [
            stage,
            { status: "pending", outputRef: null, error: null },
          ]),
        ),
      },
    };
    writeJson(statePath, state);
    writeJson(path.join(runDir, "normalized/events.json"), { records: [] });
    const sourceTiles = [
      { path: tilePath, batchIds: index === 2 ? [0] : [0, 1] },
    ];
    const evidence = [
      {
        type: "fixture_exact_source_binding",
        detail: "Fixture raw B3DM identities verified",
      },
    ];
    const coordinates = { lng: 103.8, lat: 1.3 };
    const result = {
      stage: "resolve",
      status: "success",
      inputRefs: ["fixture-event"],
      outputRefs: ["stages/result.json"],
      error: null,
      result: {
        resolutionStatus: "approved",
        inputVenue: `Fixture Venue ${index}`,
        canonicalVenue: "Fixture Hall",
        poiId: `fixture-hall-${index}`,
        ...identity,
        acceptedGmlNames: ["Fixture Hall", "Fixture Annex"],
        sourceTiles,
        coordinates,
        evidence,
        inputEventIds: ["fixture-event"],
      },
    };
    const resultPath = path.join(runDir, "fixture-result.json");
    writeJson(resultPath, result);
    const beforeRegistry = fs.readFileSync(aliasPath);
    const recorded = cli(
      "record-stage",
      "--run",
      runId,
      "--venue",
      venue,
      "--stage",
      "resolve",
      "--result",
      resultPath,
    );
    if (index === 3) {
      assert.equal(recorded.status, 1);
      assert.match(recorded.stderr, /do not cover every selected GML identity/);
      assert.deepEqual(fs.readFileSync(aliasPath), beforeRegistry);
      continue;
    }
    assert.equal(recorded.status, 3, recorded.stderr);
    const persisted = readJson(aliasPath).entries.find(
      (entry) => entry.rawVenue === `Fixture Venue ${index}`,
    );
    assert.deepEqual(persisted.gmlIds, index === 2 ? [ids[0]] : ids);
    assert.equal(persisted.gmlId, index === 2 ? ids[0] : null);
    assert.deepEqual(persisted.sourceTiles, sourceTiles);
    assert.deepEqual(persisted.coordinates, coordinates);
    assert.deepEqual(persisted.evidence, evidence);
    assert.deepEqual(
      persisted.acceptedGmlNames,
      result.result.acceptedGmlNames,
    );
    const stage = readJson(path.join(runDir, "stages", venue, "resolve.json"));
    assert.deepEqual(stage.result.gmlIds, persisted.gmlIds);
    assert.equal(stage.result.gmlId, persisted.gmlId);
  }
});
