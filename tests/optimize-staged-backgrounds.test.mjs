import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { syntheticTile } from "./fixtures/background-lite-local/fixture.mjs";
import { optimizeStagedBackgrounds } from "../scripts/lib/event-pipeline/optimize-staged-backgrounds.mjs";
import { verifyBackgroundLiteIntegrity } from "../scripts/lib/background-lite-run.mjs";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const write = (file, bytes) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    Buffer.isBuffer(bytes) ? bytes : JSON.stringify(bytes),
  );
};
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "stage-background-policy-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runDir = path.join(root, "run"),
    assetsRoot = path.join(runDir, "frontend/assets"),
    uri = "1/1/1_0.b3dm";
  const bg = await syntheticTile({
    dimensions: [1024, 768],
    ids: ["background"],
    ...options,
  });
  const pristine = await syntheticTile({
    dimensions: [1024, 768],
    ids: ["highlight", "background"],
    names: ["Highlighted", "Background"],
  });
  const poi = await syntheticTile({
    dimensions: [1024, 768],
    ids: ["highlight"],
  });
  const bgFile = path.join(assetsRoot, "optimized-tiles", uri),
    poiFile = path.join(assetsRoot, "public/poi-tiles/highlight/fragment.b3dm"),
    pristineFile = path.join(root, "pristine.b3dm"),
    manifestFile = path.join(
      assetsRoot,
      "public/poi-tiles/highlight/extraction-manifest.json",
    );
  write(bgFile, bg);
  write(poiFile, poi);
  write(pristineFile, pristine);
  write(manifestFile, {
    poiId: "highlight",
    tiles: [
      {
        sourceTile: `tiles/${uri}`,
        backgroundSha256: hash(bg),
        poiSha256: hash(poi),
        poiFile: "fragment.b3dm",
      },
    ],
  });
  return {
    root,
    runDir,
    assetsRoot,
    uri,
    bg,
    bgFile,
    poi,
    poiFile,
    pristine,
    pristineFile,
    manifestFile,
    pois: [{ id: "highlight", tiles: { [`tiles/${uri}`]: [0] } }],
    sourceEvidence: {
      records: [
        {
          sourceTile: `tiles/${uri}`,
          sourceSha256: hash(pristine),
          gmlIds: ["highlight", "background"],
        },
      ],
    },
  };
}

test("stage policy reuses exact128/q55 implementation and preserves POI/pristine plus every retained geometry byte", async (t) => {
  const f = await fixture(t),
    report = await optimizeStagedBackgrounds(f),
    output = fs.readFileSync(f.bgFile),
    record = report.records[0];
  assert.equal(report.policyId, "dcd5d769566da97b");
  assert.equal(report.policy.backgroundOpacity, 0.3);
  assert.equal(record.sourceDimensions[0].width, 1024);
  assert.equal(record.outputDimensions[0].width, 128);
  assert.equal(record.outputDimensions[0].height, 96);
  assert.deepEqual(verifyBackgroundLiteIntegrity(f.bg, output), {
    identityPreserved: true,
    retainedBuffersPreserved: true,
    dracoPreserved: true,
    geometryPreserved: true,
  });
  assert.equal(record.outputSha256, hash(output));
  assert.equal(record.sourceSha256, hash(f.bg));
  assert.deepEqual(fs.readFileSync(f.poiFile), f.poi);
  assert.deepEqual(fs.readFileSync(f.pristineFile), f.pristine);
  assert.equal(
    JSON.parse(fs.readFileSync(f.manifestFile)).tiles[0].backgroundSha256,
    hash(output),
  );
  const repeated = await optimizeStagedBackgrounds(f);
  assert.equal(repeated.records[0].reused, true);
  assert.deepEqual(fs.readFileSync(f.bgFile), output);
});

test("highlighted identities, ambiguous texture ownership, source hash drift and unpinned receipts fail closed", async (t) => {
  const highlighted = await fixture(t, { ids: ["highlight"] });
  await assert.rejects(
    optimizeStagedBackgrounds(highlighted),
    /current highlighted GML/,
  );
  const ambiguous = await fixture(t, { ambiguousTexture: true });
  await assert.rejects(optimizeStagedBackgrounds(ambiguous), /Ambiguous/);
  assert.deepEqual(fs.readFileSync(ambiguous.bgFile), ambiguous.bg);
  const stale = await fixture(t);
  fs.appendFileSync(stale.bgFile, "tamper");
  await assert.rejects(optimizeStagedBackgrounds(stale), /input hash/);
  const staleManifest = await fixture(t);
  await optimizeStagedBackgrounds(staleManifest);
  const manifest = JSON.parse(fs.readFileSync(staleManifest.manifestFile));
  manifest.tiles[0].backgroundSha256 = "0".repeat(64);
  fs.writeFileSync(staleManifest.manifestFile, JSON.stringify(manifest));
  await assert.rejects(
    optimizeStagedBackgrounds(staleManifest),
    /manifest hash is stale/,
  );
  const receipt = await fixture(t);
  await optimizeStagedBackgrounds(receipt);
  fs.appendFileSync(
    path.join(receipt.runDir, "checkpoints/background-optimization.json"),
    " ",
  );
  await assert.rejects(optimizeStagedBackgrounds(receipt), /not pinned/);
});

test("meaningful alpha remains alpha-capable under the accepted policy", async (t) => {
  const f = await fixture(t, { colour: { r: 42, g: 110, b: 178, alpha: 0.5 } }),
    report = await optimizeStagedBackgrounds(f);
  assert.equal(report.records[0].outputDimensions[0].format, "png");
  assert.equal(report.records[0].outputDimensions[0].hasAlpha, true);
  assert.deepEqual(fs.readFileSync(f.poiFile), f.poi);
});

test("symlinked background directories cannot redirect stage-only optimization into pristine storage", async (t) => {
  const f = await fixture(t),
    directory = path.join(f.assetsRoot, "optimized-tiles"),
    outside = path.join(f.root, "outside-backgrounds");
  fs.renameSync(directory, outside);
  fs.symlinkSync(outside, directory, "dir");
  await assert.rejects(optimizeStagedBackgrounds(f), /outside staged assets/);
  assert.deepEqual(fs.readFileSync(path.join(outside, f.uri)), f.bg);
});
