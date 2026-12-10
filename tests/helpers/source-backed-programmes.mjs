import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRun } from "../../scripts/event-normalizer.mjs";
import { projectEventActivities } from "../../scripts/lib/event-pipeline/activity-projection.mjs";
import { projectPublicActivityCatalogue } from "../../scripts/lib/public-event-catalogue.cjs";
// The SSO page gives the times; the artist's calendar assigns each date to a hall:
// https://www.sso.org.sg/whats-on/mozart-prokofiev-brahms-francois-leleux
// https://francoisleleux.com/calendar/
// WBAS distinguishes the NUS workshop range from the Esplanade public concert:
// https://www.wbas.org.sg/iybf ; SISTIC lists the concert at https://www.sistic.com.sg/events/wbas1226
// Fixture URLs are real source-wide links, not invented performance-specific ticket links.
export const sso =
  "https://www.sso.org.sg/whats-on/mozart-prokofiev-brahms-francois-leleux";
export const wbas = "https://www.wbas.org.sg/iybf";
export const mozart = [
  {
    venue: "Yong Siew Toh Conservatory Concert Hall",
    startDateTime: "2027-02-27T19:30:00+08:00",
    detailUrl: sso,
  },
  {
    venue: "School of the Arts, Singapore (SOTA) Concert Hall",
    startDateTime: "2027-02-28T16:00:00+08:00",
    detailUrl: sso,
  },
];
export const festival = [
  {
    venue: "UTown, National University of Singapore",
    startDateTime: "2026-12-15",
    endDateTime: "2026-12-19",
    detailUrl: wbas,
  },
  {
    venue: "Esplanade Concert Hall",
    dateText: "21 Dec 2026",
    detailUrl: "https://www.sistic.com.sg/events/wbas1226",
  },
];
export function normalize(title, performances, start, end, url) {
  const dir = mkdtempSync(join(tmpdir(), "source-programmes-"));
  try {
    mkdirSync(join(dir, "raw"));
    writeFileSync(
      join(dir, "raw/source.json"),
      JSON.stringify({
        schemaVersion: "1.0",
        counts: { records: 1 },
        records: [
          {
            adapterVersion: "1.0",
            sourceId: title,
            title,
            detailUrl: url,
            mode: "physical",
            performances,
          },
        ],
      }),
    );
    normalizeRun({
      runDir: dir,
      state: {
        sources: {
          "Time Out Singapore": {
            status: "success",
            invalidSourceRecordRefs: [],
            processedSourceRecordRefs: ["raw/source.json#/records/0"],
          },
        },
      },
      run: { runId: "fixture", window: { start, end } },
    });
    return JSON.parse(readFileSync(join(dir, "normalized/events.json")))
      .records;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export function approve(events) {
  return events.map((event, i) => ({
    ...event,
    mappingStatus: "approved",
    publicPlacement: "mapped",
    coordinates: { lat: 1.3 + i * 0.01, lng: 103.8 },
    approvedLocationId: `fixture-venue-${i}`,
    venueOccurrences: [
      {
        approvedLocationId: `fixture-venue-${i}`,
        publishedVenueName: event.venue,
        mappingStatus: "approved",
        publicPlacement: "mapped",
        coordinates: { lat: 1.3 + i * 0.01, lng: 103.8 },
      },
    ],
  }));
}
export function publicActivity(events) {
  const projection = projectEventActivities({
    events: approve(events),
    runId: "fixture",
  });
  return projectPublicActivityCatalogue(projection.activities).records[0];
}
