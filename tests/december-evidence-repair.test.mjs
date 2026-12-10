import assert from "node:assert/strict";
import test from "node:test";
import { repairDecemberEvidence } from "../scripts/lib/event-pipeline/december-evidence-repair.mjs";

test("rejects missing, altered or substituted evidence before any transformation", () => {
  for (const passEvidenceBytes of [
    undefined,
    Buffer.from("{}"),
    Buffer.from(""),
  ])
    assert.throws(
      () => repairDecemberEvidence({ events: [], passEvidenceBytes }),
      /evidence_mismatch/,
    );
});
