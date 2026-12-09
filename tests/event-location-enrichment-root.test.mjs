import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
const ROOT = fileURLToPath(new URL("../", import.meta.url));
test("location enrichment honors a custom pipeline output root without accessing another run", (t) => {
  const output = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "amble-enrichment-root-")),
  );
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const runId = "custom-output-root-fixture",
    runDir = path.join(output, runId);
  fs.mkdirSync(path.join(runDir, "normalized"), { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "orchestrator-state.json"),
    JSON.stringify({
      venues: {
        venue: {
          eventIds: ["event-a"],
          stages: { resolve: { status: "pending" } },
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(runDir, "normalized/events.json"),
    JSON.stringify({
      records: [
        {
          id: "event-a",
          venue: "Fixture Venue",
          address: "1 Empress Place Singapore 179555",
          sources: [],
        },
      ],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts/enrich-event-locations.mjs"), "--run", runId],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, EVENT_PIPELINE_OUTPUT_ROOT: output },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const enriched = JSON.parse(
    fs.readFileSync(
      path.join(runDir, "normalized/location-enrichment.json"),
      "utf8",
    ),
  );
  assert.equal(enriched.records.length, 1);
  assert.equal(enriched.records[0].eventId, "event-a");
  assert.ok(enriched.records[0].postalCodes.includes("179555"));
  assert.equal(
    fs.existsSync(path.join(ROOT, "outputs/event-pipeline", runId)),
    false,
  );
});
