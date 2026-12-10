import test from "node:test";
import { createApprovedPointSnapshot } from "./helpers/approved-point-snapshot-fixture.mjs";

test("evidence-bound point and area pass resolver, stage acceptance, and immutable snapshot", async (t) => {
  await createApprovedPointSnapshot(t);
});
