import { expect, test } from "playwright/test";

// Cases derived from upstream advisories, using independent inert payloads:
// https://github.com/cure53/DOMPurify/security/advisories/GHSA-cg2g-xh64-v4q7
// https://github.com/cure53/DOMPurify/security/advisories/GHSA-mrv2-3pqr-j5jr
// No template evaluator, external resource, or application provider is invoked.
test("installed DOMPurify neutralizes template fragments merged inside attached shadow roots", async ({
  page,
}) => {
  await page.goto("/test-harness.html");
  const result = await page.evaluate(async () => {
    const { default: purifier } =
      await import("/node_modules/dompurify/dist/purify.es.mjs");
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.append(
      document.createTextNode("$"),
      document.createElement("object"),
      document.createTextNode("{19*23}"),
    );
    purifier.sanitize(host, { IN_PLACE: true, SAFE_FOR_TEMPLATES: true });
    shadow.normalize();
    return {
      version: purifier.version,
      text: shadow.textContent,
      forbidden: shadow.querySelectorAll("object,script").length,
    };
  });
  expect(result.version).toMatch(/^3\.(?:[5-9]|[1-9]\d)\.\d+$/);
  expect(result.text).not.toContain("${19*23}");
  expect(result.forbidden).toBe(0);
});

for (const removedRelationship of ["parent", "sibling"]) {
  test(`installed DOMPurify disarms an IN_PLACE hook's detached ${removedRelationship} subtree`, async ({
    page,
  }) => {
    await page.goto("/test-harness.html");
    const result = await page.evaluate(async (relationship) => {
      const { default: purifier } =
        await import("/node_modules/dompurify/dist/purify.es.mjs");
      globalThis.__purifyHandlerExecutions = 0;
      const root = document.createElement("div");
      const detached = document.createElement("section");
      const trigger = document.createElement("span");
      trigger.id = "purify-hook-trigger";
      const image = document.createElement("img");
      image.setAttribute(
        "onerror",
        "globalThis.__purifyHandlerExecutions += 1",
      );
      if (relationship === "parent") {
        detached.append(trigger, image);
        root.append(detached);
      } else {
        detached.append(image);
        root.append(trigger, detached);
      }
      purifier.addHook("uponSanitizeElement", (node) => {
        if (node === trigger) detached.remove();
      });
      try {
        purifier.sanitize(root, { IN_PLACE: true });
        image.dispatchEvent(new Event("error"));
        return {
          handler: image.getAttribute("onerror"),
          executions: globalThis.__purifyHandlerExecutions,
          detached: !root.contains(detached),
        };
      } finally {
        purifier.removeAllHooks();
      }
    }, removedRelationship);
    expect(result.detached).toBe(true);
    expect(result.handler).toBeNull();
    expect(result.executions).toBe(0);
  });
}

// https://github.com/advisories/GHSA-hrxw-jjj6-2g2j
// Inert arithmetic checks parse stability without a template engine or execution.
test("installed DOMPurify keeps split template braces inert after nested forms are reparsed", async ({
  page,
}) => {
  await page.goto("/test-harness.html");
  const result = await page.evaluate(async () => {
    const { default: purifier } =
      await import("/node_modules/dompurify/dist/purify.es.mjs");
    const clean = purifier.sanitize(
      "<form><div>{</form><form>{19*23}</form>}",
      { SAFE_FOR_TEMPLATES: true },
    );
    const reparsed = document.createElement("div");
    reparsed.innerHTML = clean;
    return { text: reparsed.textContent, html: reparsed.innerHTML };
  });
  expect(result.text).not.toContain("{{19*23}}");
  expect(result.html).not.toContain("{{19*23}}");
});
