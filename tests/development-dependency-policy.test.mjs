import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { verifyDevelopmentDependencies } from "../scripts/verify-development-dependencies.mjs";

const read = (name) =>
  JSON.parse(fs.readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

test("the complete lockfile rejects vulnerable nested copies and removal of required tooling", () => {
  const manifest = read("package.json");
  const lock = read("package-lock.json");
  assert.ok(verifyDevelopmentDependencies(manifest, lock).checkedCopies >= 10);
  for (const [name, version] of Object.entries({
    dompurify: "3.4.18",
    "cross-spawn": "7.1.0",
    glob: "14.0.5",
    ws: "8.22.2",
    sharp: "0.34.5",
    vite: "8.1.5",
    undici: "7.30.0",
    "fast-copy": "3.0.2",
    "fast-uri": "3.1.8",
    "js-yaml": "4.3.1",
    nanoid: "3.3.17",
    postcss: "8.5.22",
    "source-map-js": "1.2.1",
    "brace-expansion": "2.1.6",
  })) {
    const changed = structuredClone(lock);
    changed.packages[`node_modules/example/node_modules/${name}`] = { version };
    assert.throws(
      () => verifyDevelopmentDependencies(manifest, changed),
      /Known affected dependency/,
    );
  }
  const withoutTool = structuredClone(manifest);
  delete withoutTool.devDependencies["3d-tiles-tools"];
  assert.throws(
    () => verifyDevelopmentDependencies(withoutTool, lock),
    /Required development tool missing/,
  );
  const duplicate = structuredClone(manifest);
  duplicate.optionalDependencies["3d-tiles-tools"] =
    "https://example.invalid/tools?main";
  assert.throws(
    () => verifyDevelopmentDependencies(duplicate, lock),
    /single registry/,
  );
  for (const [name, versions] of Object.entries({
    "brace-expansion": ["3.0.0", "4.0.0", "6.0.0"],
    vite: ["8.2.0", "8.3.0"],
    undici: ["8.0.0", "8.12.1"],
  })) {
    for (const version of versions) {
      const changed = structuredClone(lock);
      changed.packages[`node_modules/example/node_modules/${name}`] = {
        version,
      };
      assert.throws(
        () => verifyDevelopmentDependencies(manifest, changed),
        /Unreviewed dependency branch/,
      );
    }
  }
  const floatingTool = structuredClone(manifest);
  floatingTool.devDependencies["3d-tiles-tools"] =
    "https://example.invalid/tools?main";
  assert.throws(
    () => verifyDevelopmentDependencies(floatingTool, lock),
    /exact registry version/,
  );
  const foreignSource = structuredClone(lock);
  foreignSource.packages["node_modules/3d-tiles-tools"].resolved =
    "https://example.invalid/tool.tgz";
  assert.throws(
    () => verifyDevelopmentDependencies(manifest, foreignSource),
    /registry provenance/,
  );
});
