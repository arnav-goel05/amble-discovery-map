import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { assertPublicUrl, canonicalRenderedUrl } from "./tinyfish-fetch.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");

async function boundedText(response, maximumResponseBytes, signal = null) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maximumResponseBytes) {
    await abortable(response.body?.cancel?.(), signal);
    throw Object.assign(new Error("Direct HTML response exceeded size limit"), {
      code: "response_too_large",
    });
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await abortable(response.text(), signal);
    if (Buffer.byteLength(text) > maximumResponseBytes)
      throw Object.assign(
        new Error("Direct HTML response exceeded size limit"),
        { code: "response_too_large" },
      );
    return text;
  }
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumResponseBytes) {
        await abortable(reader.cancel(), signal);
        throw Object.assign(
          new Error("Direct HTML response exceeded size limit"),
          { code: "response_too_large" },
        );
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    // Cleanup must not extend the configured admission deadline.
    Promise.resolve(reader.cancel()).catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

function linksFromHtml(html, baseUrl) {
  const links = [];
  for (const match of html.matchAll(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
  )) {
    try {
      links.push({
        url: new URL(match[1], baseUrl).href,
        text:
          match[2]
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim() || null,
      });
    } catch {
      // Invalid page links do not invalidate otherwise usable event evidence.
    }
  }
  return links;
}

function titleFromHtml(html) {
  return (
    html
      .match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]
      ?.replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim() || null
  );
}

function allowedHost(url, officialDomains) {
  const hostname = new URL(url).hostname.toLowerCase();
  return officialDomains.some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
  );
}

async function assertDirectPublicUrl(value, resolver) {
  await assertPublicUrl(value, { resolver });
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password)
    throw Object.assign(
      new Error("Direct target must be credential-free HTTPS"),
      {
        code: "unsafe_destination",
      },
    );
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if (url.port === "443") url.port = "";
  return url.href;
}

async function abortable(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function robotsAllows(text, path, userAgent) {
  let applies = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const user = line.match(/^user-agent\s*:\s*(.+)$/i)?.[1]?.trim();
    if (user) {
      applies =
        user === "*" || userAgent.toLowerCase().includes(user.toLowerCase());
      continue;
    }
    const disallow = line.match(/^disallow\s*:\s*(.*)$/i)?.[1]?.trim();
    if (applies && disallow && path.startsWith(disallow)) return false;
  }
  return true;
}

// Conservative admission policy: an applicable Disallow is terminal, including
// multi-agent groups and wildcard rules. Allow exceptions do not override it.
function strictRobotsAllows(text, pathname, userAgent) {
  let agents = [],
    rules = [];
  const groups = [];
  const flush = () => {
    if (agents.length) groups.push({ agents, rules });
    agents = [];
    rules = [];
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const agent = line.match(/^user-agent\s*:\s*(.+)$/i)?.[1]?.trim();
    if (agent) {
      if (rules.length) flush();
      agents.push(agent.toLowerCase());
      continue;
    }
    const rule = line.match(/^(allow|disallow)\s*:\s*(.*)$/i);
    if (rule && agents.length)
      rules.push({ kind: rule[1].toLowerCase(), path: rule[2].trim() });
  }
  flush();
  return !groups.some(
    (group) =>
      group.agents.some(
        (agent) => agent === "*" || userAgent.toLowerCase().includes(agent),
      ) &&
      group.rules.some((rule) => {
        if (rule.kind !== "disallow" || !rule.path) return false;
        const end = rule.path.endsWith("$");
        const expression = (end ? rule.path.slice(0, -1) : rule.path)
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*");
        return new RegExp("^" + expression + (end ? "$" : "")).test(pathname);
      }),
  );
}

export function createDirectHtmlFetchClient({
  officialDomains = [],
  fetchImpl = globalThis.fetch,
  resolver = lookup,
  logger = () => {},
  timeoutMs = 20_000,
  maximumResponseBytes = 5 * 1024 * 1024,
  maximumRedirects = 5,
  respectRobots = false,
  strictRobots = false,
  admissionOnly = false,
  validateTarget = null,
  userAgent = "OneMapEventPipeline/1.0 (+public event indexing)",
} = {}) {
  if (
    !officialDomains.length ||
    timeoutMs < 1 ||
    maximumResponseBytes < 1 ||
    maximumRedirects < 0
  )
    throw new Error("Invalid direct HTML retrieval bounds");
  const pageCache = new Map();
  const robotsCache = new Map();

  async function request(url, { signal } = {}) {
    const canonical = await abortable(
      assertDirectPublicUrl(url, resolver),
      signal,
    );
    if (!allowedHost(canonical, officialDomains))
      throw Object.assign(
        new Error("Direct target is outside official source domains"),
        { code: "official_domain_rejected" },
      );
    return abortable(
      fetchImpl(canonical, {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": userAgent,
        },
        signal,
      }),
      signal,
    );
  }

  async function checkRobots(url, signal) {
    if (!respectRobots) return;
    const parsed = new URL(url);
    const origin = parsed.origin;
    if (!robotsCache.has(origin)) {
      try {
        const response = await request(`${origin}/robots.txt`, { signal });
        if (
          strictRobots &&
          !response.ok &&
          ![404, 410].includes(response.status)
        ) {
          await abortable(response.body?.cancel?.(), signal);
          throw Object.assign(new Error("Robots policy is unavailable"), {
            code: "robots_unavailable",
            status: response.status,
          });
        }
        if (!response.ok)
          await abortable(
            response.body?.cancel?.(),
            strictRobots ? signal : null,
          );
        const contentType =
          response.headers?.get?.("content-type")?.toLowerCase() ?? "";
        if (
          strictRobots &&
          response.ok &&
          /(?:text\/html|application\/xhtml\+xml)/.test(contentType)
        ) {
          await abortable(response.body?.cancel?.(), signal);
          throw Object.assign(new Error("Robots policy returned HTML"), {
            code: "robots_unavailable",
            status: response.status,
          });
        }
        const policy = response.ok
          ? await boundedText(
              response,
              Math.min(maximumResponseBytes, 512 * 1024),
              strictRobots ? signal : null,
            )
          : "";
        if (
          strictRobots &&
          /<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(policy)
        )
          throw Object.assign(new Error("Robots policy returned HTML"), {
            code: "robots_unavailable",
            status: response.status,
          });
        robotsCache.set(origin, policy);
      } catch (error) {
        if (!strictRobots) throw error;
        const failure = Object.assign(
          new Error("Robots policy is unavailable"),
          {
            code: "robots_unavailable",
            status: error.status ?? null,
          },
        );
        robotsCache.set(origin, failure);
        throw failure;
      }
    }
    if (robotsCache.get(origin) instanceof Error) throw robotsCache.get(origin);
    if (
      !(strictRobots ? strictRobotsAllows : robotsAllows)(
        robotsCache.get(origin),
        strictRobots ? parsed.pathname + parsed.search : parsed.pathname,
        userAgent,
      )
    )
      throw Object.assign(
        new Error("Direct retrieval disallowed by robots.txt"),
        { code: "robots_disallowed" },
      );
  }

  async function fetchOne(input, context) {
    const requestedUrl = canonicalRenderedUrl(input);
    if (pageCache.has(requestedUrl)) {
      logger({
        action: "direct_html_cache_reused",
        sourceName: context.sourceName,
        stage: context.stage,
        entityId: context.entityId,
        urlHash: sha(requestedUrl),
      });
      return pageCache.get(requestedUrl);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let current = requestedUrl;
    try {
      for (let redirect = 0; redirect <= maximumRedirects; redirect += 1) {
        logger({
          action: "direct_html_attempt",
          sourceName: context.sourceName,
          stage: context.stage,
          entityId: context.entityId,
          redirect,
          urlHash: sha(current),
        });
        if (validateTarget) validateTarget(current);
        await checkRobots(current, controller.signal);
        const response = await request(current, { signal: controller.signal });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await abortable(response.body?.cancel?.(), controller.signal);
          if (redirect === maximumRedirects)
            throw Object.assign(
              new Error("Direct HTML redirect limit exceeded"),
              { code: "redirect_limit_exceeded" },
            );
          const location = response.headers.get("location");
          if (!location)
            throw Object.assign(
              new Error("Direct HTML redirect omitted location"),
              { code: "invalid_redirect" },
            );
          current = new URL(location, current).href;
          continue;
        }
        if (!response.ok) {
          await abortable(response.body?.cancel?.(), controller.signal);
          throw Object.assign(
            new Error(`Direct HTML returned HTTP ${response.status}`),
            {
              code:
                response.status === 401 || response.status === 403
                  ? "bot_blocked"
                  : "source_unavailable",
              status: response.status,
            },
          );
        }
        if (admissionOnly) {
          await abortable(response.body?.cancel?.(), controller.signal);
          const admitted = { url: requestedUrl, final_url: current };
          pageCache.set(requestedUrl, admitted);
          return admitted;
        }
        const contentType =
          response.headers.get("content-type")?.toLowerCase() ?? "";
        if (
          contentType &&
          !contentType.includes("text/html") &&
          !contentType.includes("application/xhtml+xml")
        )
          throw Object.assign(new Error("Direct response was not HTML"), {
            code: "unsupported_content_type",
          });
        const html = await boundedText(response, maximumResponseBytes);
        const result = {
          url: requestedUrl,
          final_url: current,
          text: html,
          title: titleFromHtml(html),
          links: linksFromHtml(html, current),
          format: "html",
          retrievalMethod: "direct_html",
          contentHash: sha(html),
        };
        pageCache.set(requestedUrl, result);
        logger({
          action: "direct_html_complete",
          sourceName: context.sourceName,
          stage: context.stage,
          entityId: context.entityId,
          bytes: Buffer.byteLength(html),
          contentHash: result.contentHash,
        });
        return result;
      }
    } finally {
      clearTimeout(timer);
    }
    throw new Error("Direct HTML retrieval terminated unexpectedly");
  }

  async function fetchBatch(urls, context = {}) {
    const results = [];
    const errors = [];
    for (const url of [...new Set(urls)].sort()) {
      try {
        results.push(await fetchOne(url, context));
      } catch (error) {
        const normalized =
          error.name === "AbortError"
            ? Object.assign(new Error("Direct HTML request timed out"), {
                code: "timeout",
              })
            : error;
        errors.push({
          url,
          code: normalized.code ?? "source_unavailable",
          status: normalized.status ?? null,
          message: normalized.message,
        });
        logger({
          action: "direct_html_failed",
          sourceName: context.sourceName,
          stage: context.stage,
          entityId: context.entityId,
          reasonCode: normalized.code ?? "source_unavailable",
          httpStatus: normalized.status ?? null,
        });
      }
    }
    return {
      urls,
      results,
      errors,
      payloadHash: sha(
        JSON.stringify(
          results.map(({ url, final_url, contentHash }) => ({
            url,
            final_url,
            contentHash,
          })),
        ),
      ),
    };
  }
  return { fetchBatch };
}

// Time Out admission establishes robots/access and the actual redirect target;
// it deliberately does not consume HTML or claim markup/collection success.
export function createTimeOutListingAdmission(config = {}) {
  const listingPath =
    /^\/(?:things-to-do\/(?:the-time-out-singapore-hotlist|things-to-do-in-singapore-this-weekend|the-best-things-to-do-in-singapore-in-(?:january|february|march|april|may|june|july|august|september|october|november|december))|art\/the-best-art-exhibitions-in-singapore|music\/upcoming-concerts-in-singapore)$/;
  const validateTarget = (value) => {
    const url = new URL(value);
    const path =
      url.hostname === "www.timeout.com"
        ? url.pathname === "/singapore" || url.pathname === "/singapore/"
          ? "/"
          : url.pathname.startsWith("/singapore/")
            ? url.pathname.slice("/singapore".length)
            : null
        : url.hostname === "www.timeout.sg"
          ? url.pathname
          : null;
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      path == null ||
      (path !== "/" && !listingPath.test(path))
    )
      throw Object.assign(
        new Error("Unapproved Time Out Singapore listing target"),
        { code: "official_domain_rejected" },
      );
  };
  const client = createDirectHtmlFetchClient({
    ...config,
    respectRobots: true,
    strictRobots: true,
    admissionOnly: true,
    validateTarget,
  });
  return {
    async validate(url, context = {}) {
      validateTarget(url);
      const result = await client.fetchBatch([url], context);
      if (result.errors.length) {
        const error = result.errors[0];
        throw Object.assign(new Error(error.message), {
          code: error.code,
          status: error.status,
        });
      }
      return { requestedUrl: url, finalUrl: result.results[0].final_url };
    },
  };
}
