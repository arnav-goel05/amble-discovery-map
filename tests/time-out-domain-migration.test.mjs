import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  readPipelineConfig,
  singaporeWindow,
} from "../scripts/event-pipeline.mjs";
import {
  collectRenderedSource,
  validateSourcePolicy,
  validateOfficialReference,
} from "../scripts/event-source-collector.mjs";
import { timeOutSingaporeAdapter as adapter } from "../scripts/lib/event-sources/time-out-singapore.mjs";
import { classifyAuthorityLink } from "../scripts/lib/event-sources/authority-confirmation.mjs";
import {
  createDirectHtmlFetchClient,
  createTimeOutListingAdmission,
} from "../scripts/lib/event-sources/direct-html-fetch.mjs";
const source = readPipelineConfig().sources.find(
  (s) => s.name === "Time Out Singapore",
);
const old = "https://www.timeout.com/singapore",
  current = "https://www.timeout.sg";
const migrate = (url) => url.replace(old, current);
const card = (ordinal, url, title = "Fixture performance") =>
  `<article data-testid="tile-zone-large-list_testID"><a href="${url}" data-testid="tile-link_testID"><h3 data-testid="tile-title_testID">${ordinal}. ${title}</h3></a><span>Until 30 Nov 2026</span></article>`;
test("verified migration is allowlisted without changing provider cost, bounds or old five surfaces", () => {
  assert.doesNotThrow(() => validateSourcePolicy(source));
  assert.deepEqual(source.officialDomains, ["timeout.com", "www.timeout.sg"]);
  assert.equal(source.costClass, "free");
  assert.equal(source.directHtml.maximumRedirects, 5);
  assert.equal(source.listing.urls.length + 1, 5);
  assert.equal(source.listing.paginationCeiling, 6);
  assert.doesNotThrow(() =>
    validateOfficialReference(source, source.listing.url, {
      ok: true,
      status: 200,
      url: migrate(source.listing.url),
    }),
  );
  for (const host of [
    "timeout.sg.attacker.test",
    "unapproved-timeout.sg",
    "timeout.com.attacker.test",
  ])
    assert.throws(
      () =>
        validateOfficialReference(source, source.listing.url, {
          ok: true,
          status: 200,
          url: `https://${host}/things-to-do/event`,
        }),
      /unapproved domain/,
    );
});
test("redirected pages resolve relative current-host links while foreign/cross-city links and incomplete numbering stay rejected", () => {
  const parsed = adapter.listing(
    {
      url: source.listing.url,
      final_url: migrate(source.listing.url),
      text: `<h2>Best events in Singapore this week</h2>${card(1, "/news/fixture-event")}${card(2, old + "/news/second-event")}${card(3, "https://www.timeout.com/london/news/foreign")}${card(3, "https://attacker.test/news/foreign")}<h2>Recommended</h2>${card(1, "/news/recommendation")}`,
    },
    source,
    source.listing.url,
  );
  assert.equal(parsed.complete, true);
  assert.deepEqual(
    parsed.detailItems.map((i) => i.url),
    [current + "/news/fixture-event", old + "/news/second-event"],
  );
  const missing = adapter.listing(
    {
      final_url: migrate(source.listing.url),
      text: `<h2>Best events in Singapore this week</h2>${card(2, "/news/event")}`,
    },
    source,
    source.listing.url,
  );
  assert.equal(missing.complete, false);
  assert.equal(missing.detailItems.length, 0);
  const changed = adapter.listing(
    {
      final_url: migrate(source.listing.url),
      text: "<h2>A completely different layout</h2>" + card(1, "/news/event"),
    },
    source,
    source.listing.url,
  );
  assert.equal(changed.complete, false);
  const wrong = adapter.listing(
    {
      final_url:
        "https://www.timeout.com/london/things-to-do/the-time-out-singapore-hotlist",
      text: "",
    },
    source,
    source.listing.url,
  );
  assert.equal(wrong.complete, false);
});
test("legacy source/activity identity and session references survive migration while fetched provenance stays current", () => {
  const detail = {
    title: "Fixture performance",
    text: "### Dates and times\nMonday, 16 Nov 2026\n7pm to 9pm\n### Details\n**Address**: National Gallery Singapore\n: 1 St Andrew's Road\n: Singapore",
  };
  const previous = adapter.detail(
      detail,
      source,
      old + "/art/fixture-performance",
    ),
    next = adapter.detail(detail, source, current + "/art/fixture-performance");
  assert.equal(next.discoveryRecordId, previous.discoveryRecordId);
  assert.deepEqual(next.schedule.sessionRefs, previous.schedule.sessionRefs);
  assert.equal(next.detailUrl, current + "/art/fixture-performance");
  assert.equal(next.claims.url, next.detailUrl);
  assert.equal(
    classifyAuthorityLink(current + "/news/editorial-self-corroboration", {})
      .decision,
    "invalid_authority_link",
  );
});
test("all configured five surfaces plus discovered month remain mandatory and overlapping migrated details fetch once", async (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "timeout-migration-fixture-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const month =
      old + "/things-to-do/the-best-things-to-do-in-singapore-in-november",
    detail = current + "/news/shared-fixture",
    calls = [];
  const fetchBatch = async ([url]) => {
    calls.push(url);
    let result;
    if (url === current + "/")
      result = {
        url,
        final_url: url,
        text: "Singapore",
        links: [{ url: month, text: "THIS MONTH" }],
      };
    else if (url === detail)
      result = {
        url,
        title: "Fixture performance",
        text: "Until 30 Nov 2026\n### Details\n**Address**: National Gallery Singapore\n: 1 St Andrew's Road\n: Singapore",
      };
    else {
      const heading = url.includes("hotlist")
        ? "Best events in Singapore this week"
        : url.includes("weekend")
          ? "What's on in Singapore this weekend"
          : url.includes("exhibitions")
            ? "Best art exhibitions in Singapore"
            : url.includes("concerts")
              ? "What's in 2026"
              : "November's best activities";
      result = {
        url,
        final_url: migrate(url),
        text: `<h2>${heading}</h2>${card(1, "/news/shared-fixture")}<h2>Recommendations</h2>`,
      };
    }
    return { results: [result], errors: [], payloadHash: "fixture-hash" };
  };
  const collected = await collectRenderedSource({
    listingAdmission: { validate: async () => ({ allowed: true }) },
    runDir: root,
    run: { runId: "fixture", window: singaporeWindow("2026-11-15") },
    source,
    renderedClient: { fetchBatch },
  });
  assert.equal(collected.status, "success");
  assert.equal(collected.counts.pages, 6);
  assert.equal(collected.counts.listingAppearances, 5);
  assert.equal(collected.counts.uniqueSourcePointers, 1);
  assert.equal(calls.filter((url) => url === detail).length, 1);
  assert.equal(collected.completion.surfaceOutcomes.length, 6);
  const blocked = await collectRenderedSource({
    listingAdmission: { validate: async () => ({ allowed: true }) },
    runDir: path.join(root, "blocked"),
    run: { runId: "blocked", window: singaporeWindow("2026-11-15") },
    source,
    renderedClient: {
      fetchBatch: async (urls) =>
        urls[0].includes("exhibitions")
          ? {
              results: [
                {
                  url: urls[0],
                  final_url: migrate(urls[0]),
                  text: "Publisher layout no longer has a bounded numbered section",
                },
              ],
              errors: [],
              payloadHash: "changed",
            }
          : fetchBatch(urls),
    },
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.completion.surfaceOutcomes.length, 6);
});
test("cross-host redirects retain redirect limits and respect destination robots before fetching its page", async () => {
  const requested = source.listing.url,
    destination = migrate(requested),
    calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === old.replace("/singapore", "") + "/robots.txt")
      return new Response("User-agent: *\nAllow: /");
    if (url === current + "/robots.txt")
      return new Response("User-agent: *\nDisallow: /things-to-do/");
    if (url === requested)
      return new Response(null, {
        status: 301,
        headers: { location: destination },
      });
    throw Error("Destination page must not be fetched");
  };
  const client = createDirectHtmlFetchClient({
    ...source.directHtml,
    officialDomains: source.officialDomains,
    resolver: async () => [{ address: "93.184.216.34" }],
    fetchImpl,
  });
  const result = await client.fetchBatch([requested]);
  assert.equal(result.results.length, 0);
  assert.equal(result.errors[0].code, "robots_disallowed");
  assert.equal(calls.includes(destination), false);
  assert.equal(calls.includes(current + "/robots.txt"), true);
  const looping = createDirectHtmlFetchClient({
    officialDomains: source.officialDomains,
    maximumRedirects: 1,
    resolver: async () => [{ address: "93.184.216.34" }],
    fetchImpl: async () =>
      new Response(null, { status: 301, headers: { location: destination } }),
  });
  const loop = await looping.fetchBatch([requested]);
  assert.equal(loop.errors[0].code, "redirect_limit_exceeded");
});
test("current-month traversal requires the explicit Singapore run month and rejects stale or ambiguous publisher navigation", () => {
  const homepage = current + "/",
    route = (month) =>
      `${current}/things-to-do/the-best-things-to-do-in-singapore-in-${month}`;
  const parse = (links, window) =>
    adapter.listing(
      { url: homepage, text: "Singapore", links },
      source,
      homepage,
      { runWindow: window },
    );
  const november = singaporeWindow("2026-11-15");
  assert.equal(
    parse([{ url: route("october"), text: "THIS MONTH" }], november).complete,
    false,
  );
  assert.equal(
    parse([{ url: route("november"), text: "THIS MONTH" }], undefined).complete,
    false,
  );
  assert.equal(
    parse([{ url: route("november"), text: "THIS MONTH" }], november).complete,
    true,
  );
  assert.equal(
    parse(
      [
        { url: route("november"), text: "THIS MONTH" },
        { url: route("november") + "?variant=1", text: "THIS MONTH" },
      ],
      november,
    ).complete,
    false,
  );
  const staleSurface = adapter.listing(
    {
      url: route("october"),
      text: `<h2>October's best activities</h2>${card(1, "/news/event")}`,
    },
    source,
    route("october"),
    { runWindow: november },
  );
  assert.equal(staleSurface.complete, false);
  assert.equal(
    parse([{ url: route("november"), text: "THIS MONTH" }], {
      start: "2026-10-31T16:00:00Z",
    }).complete,
    true,
  );
});
test("Time Out caches a denied destination robots host across all five surfaces before any paid render or reused capture", async (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "timeout-admission-collection-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  let renders = 0;
  const admission = createTimeOutListingAdmission({
    ...source.directHtml,
    officialDomains: source.officialDomains,
    resolver: async () => [{ address: "93.184.216.34" }],
    fetchImpl: async (url) => {
      calls.push(url);
      if (url === "https://www.timeout.com/robots.txt")
        return new Response("User-agent: *\nAllow: /");
      if (url === current + "/robots.txt")
        return new Response("Unavailable", { status: 403 });
      if (url.startsWith(old + "/"))
        return new Response(null, {
          status: 301,
          headers: { location: migrate(url) },
        });
      throw Error("Denied destination must never be fetched");
    },
  });
  const result = await collectRenderedSource({
    runDir: root,
    run: { runId: "denied", window: singaporeWindow("2026-11-15") },
    source,
    listingAdmission: admission,
    listingCapture: {
      result: {
        url: source.listing.url,
        final_url: migrate(source.listing.url),
        text: `<h2>Best events in Singapore this week</h2>${card(1, "/news/should-not-be-reused")}`,
      },
    },
    renderedClient: {
      fetchBatch: async () => {
        renders++;
        throw Error("Paid renderer must not be called");
      },
    },
  });
  assert.equal(result.status, "blocked");
  assert.equal(renders, 0);
  assert.equal(result.completion.surfaceOutcomes.length, 5);
  assert.equal(
    calls.filter((url) => url === current + "/robots.txt").length,
    1,
  );
  assert.equal(result.counts.listingAppearances, 0);
});
test("non-Time-Out listing transport does not invoke the strict Time Out admission", async (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "other-source-admission-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const other = readPipelineConfig().sources.find(
    (s) => s.adapterId === "fever-singapore-rendered-v1",
  );
  let rendered = 0;
  await collectRenderedSource({
    runDir: root,
    run: { runId: "other", window: singaporeWindow("2026-11-15") },
    source: other,
    listingAdmission: {
      validate: async () => {
        throw Error("Time Out admission must not run");
      },
    },
    renderedClient: {
      fetchBatch: async ([url]) => {
        rendered++;
        return {
          results: [{ url, text: "No fixture cards" }],
          errors: [],
          payloadHash: "fixture",
        };
      },
    },
  });
  assert.equal(rendered, 1);
});
test("a rendered Time Out capture cannot silently redirect beyond its pre-admitted destination", async (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "timeout-capture-destination-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await collectRenderedSource({
    runDir: root,
    run: { runId: "unexpected-target", window: singaporeWindow("2026-11-15") },
    source,
    listingAdmission: {
      validate: async (url) => ({ requestedUrl: url, finalUrl: migrate(url) }),
    },
    renderedClient: {
      fetchBatch: async ([url]) => ({
        results: [
          {
            url,
            final_url: current + "/news/not-the-admitted-surface",
            text: `<h2>Best events in Singapore this week</h2>${card(1, "/news/event")}`,
          },
        ],
        errors: [],
        payloadHash: "unexpected-target",
      }),
    },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.counts.listingAppearances, 0);
  assert.ok(
    result.completion.surfaceOutcomes.every(
      (outcome) => outcome.reasonCode === "official_reference_invalid",
    ),
  );
});
