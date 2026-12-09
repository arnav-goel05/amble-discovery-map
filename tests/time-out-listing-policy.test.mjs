import assert from "node:assert/strict";
import test from "node:test";
import {
  createTimeOutListingAdmission,
  createDirectHtmlFetchClient,
} from "../scripts/lib/event-sources/direct-html-fetch.mjs";
import { createLayeredDetailFetchClient } from "../scripts/lib/event-sources/layered-detail-fetch.mjs";
const old =
  "https://www.timeout.com/singapore/things-to-do/the-time-out-singapore-hotlist";
const next =
  "https://www.timeout.sg/things-to-do/the-time-out-singapore-hotlist";
const config = {
  officialDomains: ["timeout.com", "www.timeout.sg"],
  resolver: async () => [{ address: "93.184.216.34" }],
};
const robots = (url) => url.endsWith("/robots.txt");

test("admission checks every actual redirect host and cancels page bodies without consuming HTML", async () => {
  const calls = [];
  let canceled = 0;
  const admission = createTimeOutListingAdmission({
    ...config,
    fetchImpl: async (url, options) => {
      calls.push(url);
      assert.equal(options.redirect, "manual");
      if (robots(url)) return new Response("User-agent: *\nAllow: /");
      const body = new ReadableStream({
        cancel() {
          canceled++;
        },
      });
      return url === old
        ? new Response(body, { status: 301, headers: { location: next } })
        : new Response(body);
    },
  });
  assert.deepEqual(await admission.validate(old), {
    requestedUrl: old,
    finalUrl: next,
  });
  assert.deepEqual(calls, [
    "https://www.timeout.com/robots.txt",
    old,
    "https://www.timeout.sg/robots.txt",
    next,
  ]);
  assert.equal(canceled, 2);
  await admission.validate(old);
  assert.equal(calls.length, 4);
});

test("unavailable destination robots fail closed and cache the terminal host outcome across listing surfaces", async () => {
  for (const status of [301, 403, 429, 500, 503]) {
    const calls = [];
    const admission = createTimeOutListingAdmission({
      ...config,
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === "https://www.timeout.com/robots.txt")
          return new Response("User-agent: *\nAllow: /");
        if (url === "https://www.timeout.sg/robots.txt")
          return new Response(null, { status });
        if (url === old)
          return new Response(null, {
            status: 301,
            headers: { location: next },
          });
        throw Error("Page must not be fetched after unavailable robots");
      },
    });
    await assert.rejects(admission.validate(old), {
      code: "robots_unavailable",
      status,
    });
    await assert.rejects(
      admission.validate(
        "https://www.timeout.sg/music/upcoming-concerts-in-singapore",
      ),
      { code: "robots_unavailable", status },
    );
    assert.equal(
      calls.filter((url) => url === "https://www.timeout.sg/robots.txt").length,
      1,
    );
    assert.equal(calls.includes(next), false);
  }
});

test("absent robots404/410 allow admission while declared disallow prevents page access", async () => {
  for (const status of [404, 410]) {
    const calls = [];
    const admission = createTimeOutListingAdmission({
      ...config,
      fetchImpl: async (url) => {
        calls.push(url);
        return robots(url) ? new Response(null, { status }) : new Response();
      },
    });
    await admission.validate(next);
    assert.equal(calls.includes(next), true);
  }
  const calls = [];
  const admission = createTimeOutListingAdmission({
    ...config,
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response("User-agent: *\nDisallow: /things-to-do/");
    },
  });
  await assert.rejects(admission.validate(next), { code: "robots_disallowed" });
  assert.equal(calls.includes(next), false);
});

test("unverified hosts, cities, paths, ports and redirects reject without a paid client", async () => {
  const invalid = [
    "https://timeout.sg/",
    "https://sub.www.timeout.sg/",
    "https://www.timeout.com/london/",
    "https://www.timeout.sg/news/event",
    "https://www.timeout.sg/singapore/things-to-do/the-time-out-singapore-hotlist",
    "http://www.timeout.sg/",
    "https://www.timeout.sg:444/",
    "https://www.timeout.sg/?token=x",
  ];
  const admission = createTimeOutListingAdmission({
    ...config,
    fetchImpl: async () => assert.fail("invalid target must not be fetched"),
  });
  for (const url of invalid)
    await assert.rejects(admission.validate(url), {
      code: "official_domain_rejected",
    });
  const redirected = createTimeOutListingAdmission({
    ...config,
    fetchImpl: async (url) =>
      robots(url)
        ? new Response("User-agent: *\nAllow: /")
        : new Response(null, {
            status: 301,
            headers: { location: "https://attacker.test/" },
          }),
  });
  await assert.rejects(redirected.validate(old), {
    code: "official_domain_rejected",
  });
});

test("redirect ceiling and robots response byte bounds remain enforced", async () => {
  const admission = createTimeOutListingAdmission({
    ...config,
    maximumRedirects: 1,
    fetchImpl: async (url) =>
      robots(url)
        ? new Response("User-agent: *\nAllow: /")
        : new Response(null, { status: 301, headers: { location: next } }),
  });
  await assert.rejects(admission.validate(old), {
    code: "redirect_limit_exceeded",
  });
  const oversized = createTimeOutListingAdmission({
    ...config,
    maximumResponseBytes: 8,
    fetchImpl: async () => new Response("User-agent: *\nAllow: /"),
  });
  await assert.rejects(oversized.validate(next), {
    code: "robots_unavailable",
  });
});

test("robots failures are terminal for TimeOut direct details and cannot trigger paid fallback", async () => {
  for (const code of ["robots_unavailable", "robots_disallowed"]) {
    const client = createLayeredDetailFetchClient({
      directClient: {
        fetchBatch: async () => ({
          results: [],
          errors: [{ url: next, code }],
          payloadHash: "blocked",
        }),
      },
      fallbackClient: {
        fetchBatch: async () =>
          assert.fail("robots policy must not trigger paid fallback"),
      },
    });
    const result = await client.fetchBatch([next], {
      stage: "discovery_detail",
    });
    assert.equal(result.errors[0].code, code);
  }
  const calls = [];
  const direct = createDirectHtmlFetchClient({
    ...config,
    respectRobots: true,
    strictRobots: true,
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response(null, { status: 403 });
    },
  });
  const response = await direct.fetchBatch([next], { stage: "detail" });
  assert.equal(response.errors[0].code, "robots_unavailable");
  assert.deepEqual(calls, ["https://www.timeout.sg/robots.txt"]);
});

test("ordinary provider listings keep their existing fallback transport", async () => {
  let directCalls = 0,
    fallbackCalls = 0;
  const client = createLayeredDetailFetchClient({
    directClient: {
      fetchBatch: async () => {
        directCalls++;
        return { results: [], errors: [] };
      },
    },
    fallbackClient: {
      fetchBatch: async () => {
        fallbackCalls++;
        return { results: [], errors: [], payloadHash: "fixture" };
      },
    },
  });
  await client.fetchBatch(["https://example.test/"], { stage: "listing" });
  assert.equal(directCalls, 0);
  assert.equal(fallbackCalls, 1);
});

test("admission timeout also bounds a stalled DNS lookup or fetch implementation", async () => {
  for (const stalled of ["dns", "fetch"]) {
    const admission = createTimeOutListingAdmission({
      ...config,
      timeoutMs: 15,
      resolver:
        stalled === "dns" ? async () => new Promise(() => {}) : config.resolver,
      fetchImpl: async () => new Promise(() => {}),
    });
    await assert.rejects(admission.validate(next), {
      code: "robots_unavailable",
    });
  }
});

test("strict admission honors multi-agent and wildcard Disallow groups conservatively", async () => {
  for (const directives of [
    "User-agent: OneMapEventPipeline\nUser-agent: AnotherBot\nDisallow: /things-to-do/",
    "User-agent: *\nDisallow: /*hotlist$",
    "User-agent: *\nDisallow: /things-to-do/\nAllow: /things-to-do/the-time-out-singapore-hotlist",
  ]) {
    const admission = createTimeOutListingAdmission({
      ...config,
      fetchImpl: async (url) => {
        assert.equal(robots(url), true);
        return new Response(directives);
      },
    });
    await assert.rejects(admission.validate(next), {
      code: "robots_disallowed",
    });
  }
});

test("a stalled robots response body cannot outlive admission deadline and is canceled", async () => {
  let canceled = false;
  const admission = createTimeOutListingAdmission({
    ...config,
    timeoutMs: 15,
    fetchImpl: async (url) => {
      assert.equal(robots(url), true);
      return new Response(
        new ReadableStream({
          cancel() {
            canceled = true;
          },
        }),
      );
    },
  });
  await assert.rejects(admission.validate(next), {
    code: "robots_unavailable",
  });
  assert.equal(canceled, true);
});

test("HTML/WAF robots responses fail closed, cache the terminal outcome and never fetch listing HTML", async () => {
  for (const [body, type] of [
    ["Please wait", "text/html"],
    ["<html><body>Challenge</body></html>", "text/plain"],
    ["<!doctype html><title>Blocked</title>", null],
  ]) {
    let calls = 0;
    const admission = createTimeOutListingAdmission({
      ...config,
      fetchImpl: async (url) => {
        calls++;
        assert.equal(robots(url), true);
        return new Response(body, {
          headers: type ? { "content-type": type } : {},
        });
      },
    });
    await assert.rejects(admission.validate(next), {
      code: "robots_unavailable",
    });
    await assert.rejects(
      admission.validate(
        "https://www.timeout.sg/music/upcoming-concerts-in-singapore",
      ),
      { code: "robots_unavailable" },
    );
    assert.equal(calls, 1);
  }
});

for (const code of ["robots_disallowed", "robots_unavailable"]) {
  test(`${code} remains terminal when raw input tracking differs from the canonical error URL`, async () => {
    const raw = next + "?utm_source=fixture";
    const client = createLayeredDetailFetchClient({
      directClient: {
        fetchBatch: async () => ({
          results: [],
          errors: [{ url: next, code }],
          payloadHash: "policy-blocked",
        }),
      },
      fallbackClient: {
        fetchBatch: async () =>
          assert.fail(
            "canonical policy failure must never trigger paid fallback",
          ),
      },
    });
    const result = await client.fetchBatch([raw], {
      stage: "discovery_detail",
    });
    assert.equal(result.errors[0].code, code);
  });
}
