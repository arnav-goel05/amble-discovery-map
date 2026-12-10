import { expect, test } from "playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareFrontendSnapshot } from "../scripts/event-frontend-snapshot.mjs";

let snapshot;
test.beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venue-approval-browser-"));
  try {
    fs.mkdirSync(path.join(dir, "normalized"));
    fs.mkdirSync(path.join(dir, "stages"));
    const event = (id, venue, title) => ({
      id,
      occurrenceId: id,
      identityAnchor: id,
      publishedEventId: id,
      parentActivityId: `parent:${id}`,
      parentListingId: `fixture:${id}`,
      title,
      venue,
      venueName: venue,
      address: "397 Beach Road",
      dateText: "16 Dec 2026",
      schedule: {
        kind: "exact",
        start: "2026-12-16T10:00:00+08:00",
        end: "2026-12-16T11:00:00+08:00",
      },
      lifecycleState: "active",
      publicPlacement: "off_map",
      mappingStatus: "pending_review",
      sources: [{ source: "Fixture", sourceId: id }],
    });
    const approved = event("approved", "Foochow Room A", "Approved Room Event");
    const second = event("second", "Foochow Room B", "Approved Sibling Event");
    const pending = event(
      "pending",
      "Complex Hall",
      "Unresolved Building Event",
    );
    const fixed = event("fixed", "Exact Garden", "Fixed Point Event");
    const area = event("area", "Wide Park", "Approximate Area Event");
    fs.writeFileSync(
      path.join(dir, "normalized/events.json"),
      JSON.stringify({ records: [approved, second, pending, fixed, area] }),
    );
    const resolution = {
      poiId: "fixture-parent",
      canonicalVenue: "Foochow Building",
      coordinates: { lng: 103.8579, lat: 1.2858 },
      acceptedGmlNames: ["FOOCHOW BUILDING"],
      sourceTiles: [{ path: "tiles/1/2/3_4.b3dm", batchIds: [1] }],
    };
    const venues = {};
    for (const item of [approved, second]) {
      const ref = `stages/${item.id}.json`;
      fs.writeFileSync(
        path.join(dir, ref),
        JSON.stringify({ result: resolution }),
      );
      venues[item.id] = {
        venue: item.venue,
        eventIds: [item.id],
        stages: { resolve: { status: "success", outputRef: ref } },
      };
    }
    for (const [item, kind, coordinates] of [
      [fixed, "fixed_point", { lng: 103.858, lat: 1.286 }],
      [area, "area", { lng: 103.859, lat: 1.287 }],
    ]) {
      const ref = `stages/${item.id}.json`;
      fs.writeFileSync(
        path.join(dir, ref),
        JSON.stringify({
          result: {
            approvedLocationId: item.id,
            canonicalVenue: item.venue,
            locationKind: kind,
            coordinates,
            publicPlacement: "mapped",
            mappingStatus: "approved",
          },
        }),
      );
      venues[item.id] = {
        venue: item.venue,
        eventIds: [item.id],
        stages: { resolve: { status: "success", outputRef: ref } },
      };
    }
    venues.pending = {
      venue: pending.venue,
      eventIds: [pending.id],
      stages: {
        resolve: { status: "unresolved", resolutionStatus: "needs_review" },
      },
    };
    await prepareFrontendSnapshot({
      runDir: dir,
      run: {
        runId: "browser-fixture",
        window: {
          start: "2026-12-15T00:00:00+08:00",
          end: "2026-12-22T23:59:59+08:00",
        },
      },
      state: {
        runId: "browser-fixture",
        sources: { Fixture: { status: "success" } },
        venues,
      },
      currentPois: [],
      currentLandmarks: [],
    });
    const read = (name) =>
      JSON.parse(fs.readFileSync(path.join(dir, "frontend", name), "utf8"))
        .records;
    snapshot = {
      snapshotId: "browser-fixture",
      pois: [],
      landmarks: read("approved-public-landmarks.json"),
      activities: read("approved-activities.json"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
for (const [name, viewport] of [
  ["desktop", { width: 1440, height: 900 }],
  ["phone", { width: 390, height: 844 }],
]) {
  test(`${name} discovery shows only approved sibling occurrences`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date("2026-12-15T04:00:00Z"));
    await page.addInitScript((value) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
    }, snapshot);
    await page.goto("/#17/1.2858/103.8579/0/45");
    const rows = page.locator(".event-discovery__row");
    await expect(rows.filter({ hasText: "Approved Room Event" })).toBeVisible();
    await expect(
      rows.filter({ hasText: "Approved Sibling Event" }),
    ).toBeVisible();
    await expect(
      rows.filter({ hasText: "Unresolved Building Event" }),
    ).toHaveCount(0);
  });
}

for (const [name, viewport] of [
  ["desktop", { width: 1440, height: 900 }],
  ["phone", { width: 390, height: 844 }],
]) {
  test(`${name} shows staged point and area details and filters`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime(new Date("2026-12-15T04:00:00Z"));
    await page.addInitScript((value) => {
      globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
    }, snapshot);
    await page.goto("/#17/1.2858/103.8579/0/45");
    const search = page.getByRole("searchbox", { name: "Search event names" });
    await expect(
      page.locator(".event-discovery__row", { hasText: "Fixed Point Event" }),
    ).toBeVisible();
    await expect(
      page.locator(".event-discovery__row", {
        hasText: "Approximate Area Event",
      }),
    ).toContainText("Approximate location");
    await search.fill("Fixed Point Event");
    await expect(
      page.locator(".event-discovery__row", {
        hasText: "Approximate Area Event",
      }),
    ).toHaveCount(0);
    await page
      .locator(".event-discovery__row", { hasText: "Fixed Point Event" })
      .click();
    await expect(
      page.getByRole("dialog", { name: /Fixed Point Event/i }),
    ).toBeVisible();
    await expect(
      page.locator(".landmark-event-panel__directions"),
    ).toBeVisible();
    await expect(
      page.locator(".landmark-event-panel__directions"),
    ).toHaveAttribute("href", /103\.858/);
    if (name === "phone")
      expect(await page.evaluate(() => Boolean(window._map))).toBe(false);
    await page.getByRole("button", { name: "Back to events" }).click();
    await search.fill("");
    await page
      .locator(".event-discovery__row", { hasText: "Approximate Area Event" })
      .click();
    await expect(
      page.getByRole("dialog", { name: /Approximate Area Event/i }),
    ).toContainText("Approximate location");
    await expect(
      page.locator(".landmark-event-panel__directions"),
    ).toBeHidden();
  });
}

test("desktop staged points mount map markers without building highlights and respond to filters", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date("2026-12-15T04:00:00Z"));
  await page.addInitScript((value) => {
    globalThis.__EVENT_PIPELINE_SNAPSHOT__ = value;
  }, snapshot);
  await page.goto("/#17/1.2858/103.8579/0/45");
  await expect
    .poll(
      () => page.locator("body").getAttribute("data-poi-highlight-manager"),
      { timeout: 30000 },
    )
    .toBe("combined");
  const point = page.locator("#fixed-event-pill");
  const area = page.locator("#area-event-pill");
  await expect(point).toHaveCount(1, { timeout: 45000 });
  await expect(area).toHaveCount(1);
  const highlight = await page
    .locator("body")
    .getAttribute("data-poi-full-opacity");
  expect((highlight ?? "").split(",")).not.toContain("fixed");
  expect((highlight ?? "").split(",")).not.toContain("area");
  await expect(area).toContainText("Approximate location");
  await page
    .getByRole("searchbox", { name: "Search event names" })
    .fill("Fixed Point Event");
  await expect(point).not.toHaveClass(/is-hidden/);
  await expect(area).toHaveClass(/is-hidden/);
});
