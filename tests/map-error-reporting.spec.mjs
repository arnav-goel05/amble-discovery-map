import { expect, test } from "playwright/test";

test("real map AJAX errors cannot log resource credentials or query strings", async ({
  page,
}) => {
  const messages = [];
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type()))
      messages.push(message.text());
  });
  await page.goto("/?emptyApprovedSnapshot&skipIntro=1");
  await expect.poll(() => page.evaluate(() => Boolean(window._map))).toBe(true);
  const result = await page.evaluate(async () => {
    const { mapResourceError } =
      await import("/tests/fixtures/map-error-events.js");
    const map = window._map;
    const previousCount = Number(document.body.dataset.mapErrorCount || 0);
    const event = mapResourceError(
      "https://fake-user:fake-password@example.invalid/tile.png?key=fake-public-key&token=fake-query-secret",
    );
    const rawIncludesKey = event.error.message.includes("fake-public-key");
    map.fire(event);
    map.fire(event);
    return {
      rawIncludesKey,
      countDelta: Number(document.body.dataset.mapErrorCount) - previousCount,
    };
  });
  expect(result).toEqual({ rawIncludesKey: true, countDelta: 2 });
  expect(messages.join("\n")).not.toMatch(
    /fake-user|fake-password|fake-public-key|fake-query-secret|example\.invalid|\?key=/,
  );
  expect(
    messages.filter(
      (text) => text === "A map resource could not load. Reload to try again.",
    ),
  ).toHaveLength(1);
});
