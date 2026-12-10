import { readFileSync } from "node:fs";
import { migrateSourceDefinition } from "../../scripts/verify-event-source-adapters.mjs";

const config = JSON.parse(
  readFileSync(
    new URL("../../data/event-pipeline-config.json", import.meta.url),
    "utf8",
  ),
);
const definition = config.sources.find(
  ({ adapterId }) => adapterId === "time-out-singapore-discovery-v1",
);

export const timeOutSourceFixture = migrateSourceDefinition({
  ...definition,
  evidenceRole: "editorial",
  operatingState: "enabled",
  precedence: null,
});
