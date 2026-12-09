import assert from "node:assert/strict";
import test from "node:test";
import { geometryDependencyClosure } from "../scripts/lib/event-pipeline/geometry-dependencies.mjs";

test("restoration includes shared noop owners transitively while unaffected noops remain unchanged", () => {
  const records = [
    { id: "changed", tiles: { "tiles/1/1/1_0.b3dm": [0] } },
    {
      id: "noop-a",
      tiles: { "tiles/1/1/1_0.b3dm": [1], "tiles/2/2/2_0.b3dm": [0] },
    },
    { id: "noop-b", tiles: { "tiles/2/2/2_0.b3dm": [1] } },
    { id: "unaffected", tiles: { "tiles/9/9/9_0.b3dm": [0] } },
  ];
  const result = geometryDependencyClosure(
    records,
    ["changed"],
    ["1/1/1_0.b3dm"],
  );
  assert.deepEqual(
    result.records.map((poi) => poi.id),
    ["changed", "noop-a", "noop-b"],
  );
  assert.deepEqual(result.dependencyPoiIds, ["noop-a", "noop-b"]);
  assert.deepEqual(result.affectedSourceUris, ["1/1/1_0.b3dm", "2/2/2_0.b3dm"]);
  assert.equal(records[1].id, "noop-a");
});

test("expired selection restoration triggers remaining noop geometry owners without resurrecting the expired owner", () => {
  const remaining = {
    id: "still-active",
    tiles: { "tiles/1/1/1_0.b3dm": [1] },
  };
  const result = geometryDependencyClosure([remaining], [], ["1/1/1_0.b3dm"]);
  assert.deepEqual(result.dependencyPoiIds, [remaining.id]);
  assert.deepEqual(result.records, [remaining]);
});
