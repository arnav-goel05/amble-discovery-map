import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRun } from "../scripts/event-normalizer.mjs";
import { finalizeDeduplication } from "../scripts/lib/event-sources/deduplicate.mjs";
import {
  bindApprovedSourceLocations,
  prepareFrontendSnapshot,
} from "../scripts/event-frontend-snapshot.mjs";
import { computeVenueEvidenceHash } from "../scripts/lib/event-pipeline/evidence-hash.mjs";

const registry = JSON.parse(
  readFileSync(
    new URL("../data/venue-alias-registry.json", import.meta.url),
    "utf8",
  ),
);
const alias = registry.entries.find(
  (entry) =>
    entry.rawVenue === "OLA-OLA" &&
    entry.status === "approved" &&
    entry.gmlIds?.length &&
    !entry.verifiedAddress,
);
const pin = alias.coordinates;
const tiles = alias.sourceTiles;
const run = {
  runId: "fixture",
  window: {
    start: "2026-12-10T00:00:00+08:00",
    end: "2026-12-31T23:59:59+08:00",
  },
};
const read = (dir, name) => JSON.parse(readFileSync(join(dir, name), "utf8"));

test("source binding compares array and object coordinates exactly", () => {
  const objectPin = Array.isArray(pin) ? { lng: pin[0], lat: pin[1] } : pin;
  const arrayPin = [objectPin.lng, objectPin.lat];
  const bind = (entries, locationCoordinates) => {
    const event = {
      sourceContributions: [
        { fieldValues: { location: { venue: alias.rawVenue } } },
      ],
    };
    bindApprovedSourceLocations(
      event,
      { approvedLocationId: alias.poiId, coordinates: locationCoordinates },
      entries,
    );
    return event.sourceContributions[0].fieldValues.approvedLocation;
  };
  const arrayAlias = { ...alias, coordinates: arrayPin };
  const objectAlias = { ...alias, coordinates: objectPin };
  assert.ok(bind([arrayAlias, objectAlias], objectPin));
  assert.ok(bind([objectAlias], arrayPin));
  assert.equal(
    bind([arrayAlias], [arrayPin[0] + 0.001, arrayPin[1]]),
    undefined,
  );
  assert.equal(
    bind(
      [
        arrayAlias,
        {
          ...objectAlias,
          coordinates: { ...objectPin, lat: objectPin.lat + 0.001 },
        },
      ],
      objectPin,
    ),
    undefined,
  );
  assert.equal(bind([arrayAlias], {}), undefined);
});

test("a missing verified address is not approval for a new source address", () => {
  const event = {
    venue: alias.rawVenue,
    sourceContributions: [
      {
        fieldValues: {
          location: { venue: alias.rawVenue, address: "A competing address" },
        },
      },
    ],
  };
  bindApprovedSourceLocations(
    event,
    { approvedLocationId: alias.poiId, coordinates: pin },
    [alias],
  );
  assert.equal(
    event.sourceContributions[0].fieldValues.approvedLocation,
    undefined,
  );
});

test("normalized independent source observations bind through resolution and survive a partial outage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "source-binding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "raw"));
  const sources = {};
  for (const source of ["A", "B"]) {
    const ref = `raw/${source}.json`;
    writeFileSync(
      join(dir, ref),
      JSON.stringify({
        records: [
          {
            sourceId: "show",
            title: "Festival performance",
            detailUrl: `https://${source.toLowerCase()}.test/show`,
            mode: "physical",
            venue: alias.rawVenue,
            address: "1 Main Road",
            performances: [{ dateText: "20 Dec 2026", timeText: "10:00" }],
            sourceContributions: [
              {
                sourceName: source,
                sourceRecordId: `${source}:show`,
                fields: ["title", "schedule", "location"],
                freshness: "current",
              },
            ],
          },
        ],
      }),
    );
    sources[source] = {
      status: "success",
      processedSourceRecordRefs: [`${ref}#/records/0`],
      invalidSourceRecordRefs: [],
    };
  }
  normalizeRun({ runDir: dir, state: { sources }, run });
  const normalized = read(dir, "normalized/events.json").records;
  assert.equal(normalized.length, 2);
  assert.ok(
    normalized.every(
      (e) =>
        e.sourceContributions[0].fieldValues.location.venue === alias.rawVenue,
    ),
  );
  const resolution = {
    resolutionStatus: "approved",
    poiId: alias.poiId,
    coordinates: pin,
    canonicalVenue: "Parent Building",
    acceptedGmlNames: ["Parent Building"],
    sourceTiles: tiles,
  };
  const resolutions = Object.fromEntries(
    normalized.map((e) => [e.venueId, resolution]),
  );
  const merged = finalizeDeduplication({
    events: normalized,
    resolutions,
  }).events;
  assert.equal(merged.length, 1);
  writeFileSync(
    join(dir, "normalized/events.json"),
    JSON.stringify({ records: merged }),
  );
  mkdirSync(join(dir, "stages"));
  writeFileSync(
    join(dir, "stages/resolve.json"),
    JSON.stringify({ result: resolution }),
  );
  const state = {
    runId: "fixture",
    sources,
    venues: {
      branch: {
        venue: alias.rawVenue,
        eventIds: [merged[0].id],
        stages: {
          resolve: { status: "success", outputRef: "stages/resolve.json" },
        },
      },
    },
  };
  writeFileSync(
    join(dir, "local-venue-resolution.json"),
    JSON.stringify({
      results: [
        {
          venueId: "branch",
          status: "candidate_matched",
          alias,
          eventIds: [merged[0].id],
          branchEvidenceHash: computeVenueEvidenceHash({
            venue: alias.rawVenue,
            eventIds: [merged[0].id],
            events: merged,
          }),
        },
      ],
    }),
  );
  await prepareFrontendSnapshot({
    runDir: dir,
    state,
    run,
    currentPois: [],
    currentLandmarks: [],
    approvedAliases: [alias],
  });
  const catalogue = read(dir, "frontend/approved-events.json");
  assert.equal(catalogue.mapped.length, 1);
  assert.equal(
    catalogue.mapped[0].sourceContributions.filter(
      (c) => c.fieldValues.approvedLocation,
    ).length,
    2,
  );
  const landmarks = read(dir, "frontend/approved-landmarks.json").records;
  const pois = read(dir, "frontend/approved-pois.json").records;
  writeFileSync(
    join(dir, "normalized/events.json"),
    JSON.stringify({ records: [] }),
  );
  state.venues = {};
  state.sources = { A: { status: "success" }, B: { status: "failed" } };
  await prepareFrontendSnapshot({
    runDir: dir,
    state,
    run,
    currentPois: pois,
    currentLandmarks: landmarks,
    currentEventsCatalogue: catalogue,
    approvedAliases: [alias],
  });
  const carried = read(dir, "frontend/approved-events.json");
  assert.equal(carried.mapped.length, 1, JSON.stringify(carried.locationHolds));
  assert.deepEqual(
    carried.mapped[0].sources.map((s) => s.source),
    ["B"],
  );
  assert.equal(carried.mapped[0].freshness, "stale");
  assert.equal(
    carried.activities.records[0].venueGroups[0].approvedLocationId,
    alias.poiId,
  );
  const conflict = {
    ...alias,
    poiId: "building-two",
    gmlId: "gml-two",
    coordinates: { lng: 103.81, lat: 1.3 },
  };
  await prepareFrontendSnapshot({
    runDir: dir,
    state,
    run,
    currentPois: [],
    currentLandmarks: landmarks,
    currentEventsCatalogue: catalogue,
    approvedAliases: [alias, conflict],
  });
  const held = read(dir, "frontend/approved-events.json");
  assert.equal(held.mapped.length, 0);
  assert.equal(held.locationHolds[0].reasonCode, "unattributed_location");
});
