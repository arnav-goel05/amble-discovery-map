import { expect, test } from "playwright/test";
import { SEARCH_EXAMPLES } from "../activity-scenes/search-examples.js";

const inputSelector = "#landmark-event-search-input";
test.setTimeout(90_000);

test("idle search types all ten examples, erases faster, and loops without submitting", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/?view=map");
  const input = page.locator(inputSelector);
  await expect(input).toBeVisible({ timeout: 30_000 });
  await page.evaluate((selector) => {
    const input = document.querySelector(selector);
    window.__exampleFrames = [];
    new MutationObserver(() => {
      window.__exampleFrames.push({
        text: input.placeholder,
        time: performance.now(),
      });
    }).observe(input, { attributes: true, attributeFilter: ["placeholder"] });
  }, inputSelector);
  await page.clock.runFor(50_000);
  const frames = await page.evaluate(() => window.__exampleFrames);
  const completed = frames
    .filter(({ text }) => SEARCH_EXAMPLES.includes(text))
    .map(({ text }) => text);
  expect(completed.slice(0, 10)).toEqual(SEARCH_EXAMPLES);
  expect(completed[10]).toBe(SEARCH_EXAMPLES[0]);
  const full = frames.findIndex(({ text }) => text === SEARCH_EXAMPLES[0]);
  const erased = frames.findIndex(({ text }, i) => i > full && text === "");
  const firstDeletion = frames[full + 1];
  expect(firstDeletion.text).toBe(SEARCH_EXAMPLES[0].slice(0, -1));
  expect(frames[erased].time - firstDeletion.time).toBeLessThan(650);
  await expect(input).toHaveValue("");
  await expect(input).toHaveAttribute("aria-expanded", "false");
  await expect(input).toHaveAccessibleName("Filter events");
});

test("search examples yield to typing, contextual prompts and selected filters", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/?view=map");
  const input = page.locator(inputSelector);
  await expect(input).toBeVisible({ timeout: 30_000 });
  await input.fill("workshops");
  const prompt = await input.getAttribute("placeholder");
  await page.clock.runFor(5_000);
  await expect(input).toHaveValue("workshops");
  await expect(input).toHaveAttribute("placeholder", prompt);
  await input.fill("");
  await page.locator('[data-filter-dimension="where"]').click();
  await expect(input).toHaveAttribute("placeholder", "Search Where");
  await page.clock.runFor(5_000);
  await expect(input).toHaveAttribute("placeholder", "Search Where");
  await input.press("Escape");
  await page
    .locator(".maplibregl-canvas")
    .click({ position: { x: 100, y: 500 } });
  await page.clock.runFor(1_500);
  expect(await input.getAttribute("placeholder")).not.toBe("Add filter");
  await input.focus();
  await page.locator('[data-filter-dimension="price"]').click();
  await page.locator('[data-filter-option-id="price:free"]').click();
  await input.press("Escape");
  await page
    .locator(".maplibregl-canvas")
    .click({ position: { x: 100, y: 500 } });
  await page.clock.runFor(5_000);
  await expect(
    page.locator('[data-filter-token-id="price:free"]'),
  ).toBeVisible();
  await expect(input).toHaveAttribute("placeholder", "Add filter");
});

test("reduced motion keeps a useful static example on desktop and compact layouts", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.install();
  await page.goto("/?view=map");
  const input = page.locator(inputSelector);
  await expect(input).toBeVisible({ timeout: 30_000 });
  await expect(input).toHaveAttribute("placeholder", SEARCH_EXAMPLES[0]);
  await page
    .locator(".maplibregl-canvas")
    .click({ position: { x: 100, y: 500 } });
  await expect(input).toHaveAttribute("placeholder", SEARCH_EXAMPLES[0]);
  await page.clock.runFor(15_000);
  await expect(input).toHaveAttribute("placeholder", SEARCH_EXAMPLES[0]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(input).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await input.focus();
  await expect(input).toHaveAttribute("placeholder", "Add filter");
});
