import { expect, test } from "playwright/test";

test("initial pills omit expired activities, preserve indexes and use eligible dates", async ({
  page,
}) => {
  await page.goto("/test-harness.html");
  const result = await page.evaluate(async () => {
    const { createLandmarkEventPillLayer } =
      await import("/activity-scenes/landmark-event-pill.js");
    let time = Date.parse("2026-11-14T04:00:00Z");
    let selected = null;
    const landmark = {
      id: "expiry-hall",
      label: "Expiry Hall",
      anchor: { lng: 103.8, lat: 1.3 },
    };
    const sessions = [
      {
        sessionId: "past-session",
        schedule: {
          kind: "exact",
          start: "2026-07-01T00:00:00Z",
          end: "2026-07-01T02:00:00Z",
        },
      },
      {
        sessionId: "future-session",
        schedule: {
          kind: "exact",
          start: "2026-11-15T00:00:00Z",
          end: "2026-11-15T02:00:00Z",
        },
      },
    ];
    const events = [
      {
        id: "expired-show",
        title: "Expired Show",
        startsAt: "2026-07-01T00:00:00Z",
        dateText: "1 Jul 2026",
      },
      {
        id: "activity:future-show",
        activityId: "activity:future-show",
        title: "Future Show",
        dateText: "2 sessions from July",
        sessions,
        venueGroups: [
          {
            venueGroupId: "g",
            label: "Expiry Hall",
            approvedLocationId: landmark.id,
            sessionIds: ["past-session", "future-session"],
          },
        ],
      },
    ];
    const layer = createLandmarkEventPillLayer({
      map: {
        getZoom: () => 17,
        project: () => ({ x: 200, y: 200 }),
        getCanvas: () => document.getElementById("map-focus"),
      },
      now: () => time,
      onSelect: (selection) => {
        selected = selection;
      },
    });
    const reconcile = () =>
      layer.reconcile({
        runStatus: "success",
        landmarks: [{ landmark, sourceEvents: events }],
      });
    reconcile();
    const initialTitle = document.querySelector(
      ".landmark-event-pill__title",
    ).textContent;
    document.querySelector(".landmark-event-pill__card").click();
    const selectedIndex = selected.selectedEventIndex;
    const selectedId = selected.sourceEvents[selectedIndex].id;
    const filtered = layer.setSearchQuery("Future Show");
    const date = filtered.results[0].date;
    time = Date.parse("2026-11-16T04:00:00Z");
    reconcile();
    const afterExpiryCount = document.querySelectorAll(
      ".landmark-event-pill",
    ).length;
    layer.destroy();
    return { initialTitle, selectedIndex, selectedId, date, afterExpiryCount };
  });
  expect(result).toEqual({
    initialTitle: "Future Show",
    selectedIndex: 1,
    selectedId: "activity:future-show",
    date: "15 Nov 2026",
    afterExpiryCount: 0,
  });
});

test("unavailable geographic context leaves discovery usable with clear feedback", async ({
  page,
}) => {
  await page.route(
    /\/data\/(discovery-areas|transit-context)\.geojson(?:\?|$)/,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("url") || url.searchParams.has("import"))
        return route.continue();
      return route.abort("failed");
    },
  );
  await page.goto("/");
  await expect(page.locator("body")).toHaveAttribute(
    "data-landmark-event-pills",
    "mounted",
  );
  await expect(page.locator("body")).toHaveAttribute(
    "data-map-context-state",
    "unavailable",
  );
  await expect(page.locator(".map-context-notice")).toBeVisible();
  await expect(
    page.getByRole("searchbox", { name: "Search event names" }),
  ).toBeVisible();
});

test("typed names submit directly and unmatched text shows an empty state", async ({
  page,
}) => {
  await page.goto("/test-harness.html");
  await page.evaluate(async () => {
    const [{ createEventDiscoveryModel }, { createLandmarkEventSearch }] =
      await Promise.all([
        import("/activity-scenes/events/event-discovery-model.js"),
        import("/activity-scenes/landmark-event-search.js"),
      ]);
    const model = createEventDiscoveryModel([
      {
        id: "test-hall",
        label: "Test Hall",
        events: [
          { id: "morgan", title: "Morgan Jay", schedule: { kind: "anytime" } },
          { id: "other", title: "Another Show", schedule: { kind: "anytime" } },
        ],
      },
    ]);
    window.__reliabilitySearch = createLandmarkEventSearch({
      discoveryModel: model,
    });
  });
  const input = page.getByRole("combobox", { name: "Filter events" });
  await input.fill("Morgan Jay");
  await input.press("Enter");
  const results = page.locator(".landmark-event-search__result");
  await expect(results).toHaveCount(1);
  await expect(results).toContainText("Morgan Jay");
  await expect(input).toHaveValue("");
  await input.fill("zzzznonexistent");
  await input.press("Enter");
  await expect(results).toHaveCount(0);
  await expect(page.locator("#landmark-event-search")).toHaveAttribute(
    "data-state",
    "empty",
  );
  await expect(page.locator("#landmark-event-search")).toContainText(
    "No matching events",
  );
  await page.evaluate(() => window.__reliabilitySearch.destroy());
});

test("map entry preserves the selected canonical activity and chooses an eligible local session", async ({
  page,
}) => {
  await page.goto("/test-harness.html");
  const snapshot = await page.evaluate(async () => {
    const { createLandmarkEventPanel } =
      await import("/activity-scenes/landmark-event-panel.js");
    const makeActivity = (id, title, date) => ({
      id,
      activityId: id,
      title,
      projectedSessionIds: [`session:${id}`],
      sessions: [
        {
          sessionId: `session:${id}`,
          schedule: {
            kind: "exact",
            start: `${date}T10:00:00+08:00`,
            end: `${date}T12:00:00+08:00`,
          },
          venueGroupIds: ["g"],
        },
      ],
      venueGroups: [
        {
          venueGroupId: "g",
          approvedLocationId: "hall",
          label: "Hall",
          sessionIds: [`session:${id}`],
        },
      ],
      sourceOffers: [],
    });
    const first = makeActivity("activity:first", "Earlier Show", "2026-11-15");
    const selected = makeActivity(
      "activity:selected",
      "Selected Show",
      "2026-11-20",
    );
    selected.sessions.unshift({
      sessionId: "expired",
      schedule: {
        kind: "exact",
        start: "2026-07-26T10:00:00+08:00",
        end: "2026-07-26T12:00:00+08:00",
      },
      venueGroupIds: ["g"],
    });
    selected.projectedSessionIds.unshift("expired");
    const panel = createLandmarkEventPanel({
      now: () => new Date("2026-11-14T12:00:00+08:00"),
    });
    window.__reliabilityPanel = panel;
    panel.open({
      landmark: { id: "hall", label: "Hall" },
      sourceEvents: [first, selected],
      selectedEventIndex: 1,
      trigger: document.getElementById("map-focus"),
    });
    return panel.snapshot();
  });
  await expect(page.locator(".landmark-event-panel__event-title")).toHaveText(
    "Selected Show",
  );
  expect(snapshot.selectedEventId).toBe("activity:selected");
  expect(snapshot.selectedOccurrenceId).toBe("session:activity:selected");
  expect(snapshot.occurrenceIds).not.toContain("expired");
  await page.evaluate(() => window.__reliabilityPanel.destroy());
});

test("phone service notices stack without covering detail actions and release their reserved space", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto("/test-harness.html");
  await page.evaluate(async () => {
    const [
      { createSnapshotStatus },
      { createGeometryLoadStatus },
      { attachMapNotice },
      { createRestaurantDetail },
    ] = await Promise.all([
      import("/activity-scenes/snapshot-status.js"),
      import("/map-layers/geometry-load-status.js"),
      import("/activity-scenes/shared/map-notice-stack.js"),
      import("/activity-scenes/restaurants/restaurant-detail.js"),
    ]);
    const snapshot = createSnapshotStatus();
    snapshot.update({ state: "unavailable" });
    const geometry = createGeometryLoadStatus();
    geometry.update({ failed: true });
    const contextNode = document.createElement("p");
    contextNode.className = "map-context-notice";
    contextNode.setAttribute("role", "status");
    contextNode.textContent =
      "Some area or transit information couldn't load. Reload to try again.";
    const context = attachMapNotice(contextNode);
    const detail = createRestaurantDetail();
    detail.open(
      {
        id: "notice-test",
        name: "Notice test kitchen",
        latitude: 1.285,
        longitude: 103.858,
      },
      document.getElementById("map-focus"),
    );
    window.__noticeTest = { snapshot, geometry, context, detail };
  });
  const stack = page.locator("#map-notice-stack");
  await expect(page.locator("html")).toHaveCSS("zoom", "0.85");
  const minimumGap = 7 * 0.85;
  await expect(stack.locator('[role="status"]')).toHaveCount(3);
  await expect
    .poll(() =>
      page.evaluate(() =>
        parseFloat(
          document.documentElement.style.getPropertyValue("--map-notice-inset"),
        ),
      ),
    )
    .toBeGreaterThan(76);
  const rects = await stack.locator('[role="status"]').evaluateAll((nodes) =>
    nodes.map((node) => {
      const { top, bottom } = node.getBoundingClientRect();
      return { top, bottom };
    }),
  );
  for (let index = 1; index < rects.length; index += 1)
    expect(rects[index].top).toBeGreaterThanOrEqual(
      rects[index - 1].bottom + minimumGap,
    );
  const stackBox = await stack.boundingBox();
  const detailBox = await page.locator("#restaurant-detail").boundingBox();
  expect(detailBox.y + detailBox.height).toBeLessThanOrEqual(
    stackBox.y - minimumGap,
  );
  expect(stackBox.height).toBeLessThanOrEqual(760 * 0.25 + 1);
  const back = page.getByRole("button", { name: "Back to restaurant results" });
  expect(
    await back.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      return button.contains(
        document.elementFromPoint(
          rect.x + rect.width / 2,
          rect.y + rect.height / 2,
        ),
      );
    }),
  ).toBe(true);
  await back.click();
  await expect(page.locator("#restaurant-detail")).toBeHidden();
  await page.evaluate(async () => {
    const { createLandmarkEventPanel } =
      await import("/activity-scenes/landmark-event-panel.js");
    const panel = createLandmarkEventPanel();
    panel.open({
      landmark: { id: "notice-hall", label: "Notice Hall" },
      sourceEvents: [
        {
          id: "notice-event",
          title: "Notice event",
          schedule: { kind: "anytime" },
        },
      ],
      trigger: document.getElementById("map-focus"),
    });
    window.__noticeTest.eventPanel = panel;
  });
  const eventBox = await page.locator(".landmark-event-panel").boundingBox();
  expect(eventBox.y + eventBox.height).toBeLessThanOrEqual(
    stackBox.y - minimumGap,
  );
  const closeEvent = page.getByRole("button", { name: "Close event details" });
  expect(
    await closeEvent.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      return button.contains(
        document.elementFromPoint(
          rect.x + rect.width / 2,
          rect.y + rect.height / 2,
        ),
      );
    }),
  ).toBe(true);
  await closeEvent.click();
  await page.evaluate(() => window.__noticeTest.eventPanel.destroy());
  await page.evaluate(() => {
    const { snapshot, geometry, context, detail } = window.__noticeTest;
    snapshot.update({ state: "fresh" });
    geometry.update({ ready: true });
    context.destroy();
    detail.destroy();
  });
  await expect(stack).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.documentElement.style.getPropertyValue("--map-notice-inset"),
      ),
    )
    .toBe("0px");
  await page.evaluate(() => window.__noticeTest.snapshot.destroy());
  await expect(stack).toHaveCount(0);
});
