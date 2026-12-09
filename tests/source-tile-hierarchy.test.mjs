import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  sourceHierarchyPath,
  readSourceTileHierarchy,
} from "../scripts/lib/source-tile-hierarchy.mjs";

const region = [0, 0, 1, 1, 0, 1];
const hierarchy = (uri) => ({
  asset: { version: "1.0" },
  root: {
    boundingVolume: { region },
    geometricError: 1,
    children: [
      { boundingVolume: { region }, geometricError: 0, content: { uri } },
    ],
  },
});
const fixture = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-hierarchy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};

test("canonical source metadata is independent of missing/pruned optimized rendering content", (t) => {
  const root = fixture(t),
    canonical = sourceHierarchyPath(root);
  write(
    path.join(root, "optimized-tiles/tileset.json"),
    hierarchy("1/2/99_0.b3dm"),
  );
  assert.throws(
    () => readSourceTileHierarchy(canonical, ["tiles/5/19/3_0.b3dm"]),
    /ENOENT/,
  );
  write(canonical, hierarchy("5/19/3_0.b3dm"));
  const result = readSourceTileHierarchy(canonical, ["tiles/5/19/3_0.b3dm"]);
  assert.equal(result.byUri.get("5/19/3_0.b3dm").geometricError, 0);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.equal(sourceHierarchyPath(root, canonical), canonical);
});

test("source metadata rejects omitted content, duplicate URIs and unsupported transforms", (t) => {
  const root = fixture(t),
    file = path.join(root, "source.json");
  const omitted = hierarchy("1/2/3_0.b3dm");
  omitted.root.extras = { omittedContentUris: ["5/19/3_0.b3dm"] };
  write(file, omitted);
  assert.throws(() => readSourceTileHierarchy(file), /Pruned/);
  const duplicate = hierarchy("1/2/3_0.b3dm");
  duplicate.root.children.push(duplicate.root.children[0]);
  write(file, duplicate);
  assert.throws(() => readSourceTileHierarchy(file), /duplicate/);
  const transformed = hierarchy("1/2/3_0.b3dm");
  transformed.root.transform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1];
  write(file, transformed);
  assert.throws(
    () => readSourceTileHierarchy(file),
    /explicit geometry support/,
  );
});

test("actual extractor rejects a missing source URI before decoding, fetching or touching existing work/output", (t) => {
  const root = fixture(t),
    source = write(path.join(root, "source.json"), hierarchy("1/2/3_0.b3dm"));
  const registry = write(path.join(root, "registry.json"), {
    records: [
      {
        id: "fixture",
        label: "Fixture",
        names: ["Fixture"],
        tiles: { "tiles/5/19/3_0.b3dm": [0] },
      },
    ],
  });
  const work = path.join(root, "work"),
    publish = path.join(root, "publish");
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, "sentinel"), "unchanged");
  const deny = path.join(root, "deny-network.mjs");
  fs.writeFileSync(
    deny,
    "globalThis.fetch = () => { throw new Error('Unexpected network request'); };\n",
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      deny,
      "scripts/extract-cbd-poi-tilesets.mjs",
      "--registry",
      registry,
      "--source-tileset",
      source,
      "--source-cache",
      path.join(root, "absent-raw-cache"),
      "--work-root",
      work,
      "--publish-root",
      publish,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Could not find tiles\/5\/19\/3_0.b3dm in pristine source hierarchy/,
  );
  assert.doesNotMatch(result.stderr, /Unexpected network request/);
  assert.equal(
    fs.readFileSync(path.join(work, "sentinel"), "utf8"),
    "unchanged",
  );
  assert.equal(fs.existsSync(publish), false);
});

test("ordinary CI preparation supplies independent canonical fixture hierarchy and raw tiles without production reads", (t) => {
  const root = fixture(t);
  fs.cpSync("scripts", path.join(root, "scripts"), { recursive: true });
  fs.copyFileSync("package.json", path.join(root, "package.json"));
  fs.mkdirSync(path.join(root, "tests/fixtures/geometry-release"), {
    recursive: true,
  });
  fs.copyFileSync(
    "tests/fixtures/geometry-release/manifest.json",
    path.join(root, "tests/fixtures/geometry-release/manifest.json"),
  );
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.copyFileSync(
    "data/building-asset-release.json",
    path.join(root, "data/building-asset-release.json"),
  );
  fs.mkdirSync(path.join(root, "public/poi-tiles"), { recursive: true });
  const result = spawnSync(
    process.execPath,
    ["scripts/prepare-ci-geometry-fixture.mjs"],
    { cwd: root, encoding: "utf8", timeout: 10000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const fixtureRoot = path.join(root, "outputs/ci-geometry");
  const source = readSourceTileHierarchy(sourceHierarchyPath(fixtureRoot), [
    "tiles/1/1/1_0.b3dm",
    "tiles/1/1/1_1.b3dm",
  ]);
  assert.equal(source.byUri.size, 2);
  for (const uri of source.byUri.keys())
    assert.equal(
      fs
        .readFileSync(path.join(fixtureRoot, "public/poi-tiles/source", uri))
        .toString("utf8", 0, 4),
      "b3dm",
    );
});
