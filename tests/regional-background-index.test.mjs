import assert from "node:assert/strict";
import test from "node:test";
import projection from "../scripts/lib/regional-background-index.cjs";

const { PROJECTION, regionalBackgroundIndex } = projection;
const url = new URL(
  `https://amble.example/api/snapshot/assets/approved/background-tileset.json?backgroundIndex=${PROJECTION}`,
);
const bounds = (west, south, east, north) => ({
  region: [west, south, east, north]
    .map((degrees) => (degrees * Math.PI) / 180)
    .concat(0, 80),
});

test("the opening index preserves nearby nodes and exposes deferred subtrees at the original snapshot path", () => {
  const near = {
    boundingVolume: bounds(103.85, 1.28, 103.86, 1.29),
    geometricError: 0,
    content: { uri: "/optimized-tiles/near.b3dm" },
  };
  const far = {
    boundingVolume: bounds(103.75, 1.3, 103.78, 1.33),
    geometricError: 40,
    children: [{ content: { uri: "/optimized-tiles/far.b3dm" } }],
  };
  const original = {
    asset: { version: "1.0" },
    geometricError: 100,
    root: { refine: "ADD", children: [near, far] },
  };
  const { root } = regionalBackgroundIndex(original, url);
  assert.deepEqual(root.children[0], near);
  assert.equal(root.children[1].children, undefined);
  const branchUrl = new URL(root.children[1].content.uri, url);
  assert.equal(branchUrl.pathname, url.pathname);
  assert.deepEqual(regionalBackgroundIndex(original, branchUrl), {
    ...original,
    geometricError: 40,
    root: { ...far, refine: "ADD" },
  });
  const unknownBranch = new URL(url);
  unknownBranch.searchParams.set("backgroundBranch", "1.0");
  assert.equal(regionalBackgroundIndex(original, unknownBranch), null);
  assert.equal(
    regionalBackgroundIndex(original, new URL(url.pathname, url)),
    original,
  );
});
