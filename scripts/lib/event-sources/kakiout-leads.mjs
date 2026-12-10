import { requestWithRetry } from "../../event-source-collector.mjs";
import { readBoundedResponseText } from "./tinyfish-fetch.mjs";

const attribution = "Kakiout (kakiout.com)";
const maximumResponseBytes = 8 * 1024 * 1024;

function publicLink(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function timestamp(value) {
  return typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? Date.parse(value)
    : NaN;
}

function classifyLead(event, window, city) {
  const sourceUrl = publicLink(event.url);
  const title =
    typeof event.title?.en === "string" ? event.title.en.trim() : "";
  const start = timestamp(event.starts_at);
  const end = timestamp(event.ends_at ?? event.starts_at);
  const sourceEventId = event.id;
  const rejected = (reason) => ({ sourceEventId, sourceUrl, reason });
  if (
    event.city !== city ||
    !title ||
    !sourceUrl ||
    new URL(sourceUrl).origin !== "https://kakiout.com"
  )
    return rejected("invalid_listing");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    return rejected("invalid_dates");
  if (start >= Date.parse(window.end) + 1_000 || end < Date.parse(window.start))
    return rejected("outside_month");
  if (event.status !== "published") return rejected("not_published");
  const references = Array.isArray(event.references) ? event.references : [];
  return {
    sourceEventId,
    sourceUrl,
    title,
    startsAt: event.starts_at,
    endsAt: event.ends_at ?? null,
    venue: event.venue?.name?.en ?? null,
    venueAddress: event.venue?.address ?? null,
    providerVerifiedAt: event.last_verified_at ?? null,
    referenceUrls: [
      ...new Set(
        [
          ...references.map((reference) => publicLink(reference?.url)),
          publicLink(event.ticket_url),
        ].filter((url) => url && new URL(url).hostname !== "kakiout.com"),
      ),
    ],
  };
}

export async function collectKakioutLeads({
  source,
  window,
  requestPolicy,
  fetchImpl = globalThis.fetch,
  onPage,
}) {
  const { endpoint, city, pageSize, paginationCeiling } = source;
  if (
    city !== "singapore" ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 100 ||
    !Number.isInteger(paginationCeiling) ||
    paginationCeiling < 1 ||
    paginationCeiling > 20
  )
    throw new Error("Invalid Kakiout discovery configuration");
  const pageUrl = (page) => {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      city,
      from: window.start.slice(0, 10),
      to: window.end.slice(0, 10),
      per_page: pageSize,
      page,
    }).toString();
    url.searchParams.sort();
    return url.href;
  };
  const leads = [];
  const excluded = [];
  const seen = new Set();
  let total;
  let pages = 1;
  let requests = 0;
  for (let page = 1; page <= pages; page += 1) {
    const url = pageUrl(page);
    const { response, attempts } = await requestWithRetry(
      async ({ signal }) => {
        const response = await fetchImpl(url, {
          signal,
          redirect: "error",
          headers: { accept: "application/json" },
        });
        if (!response.ok) {
          await response.body?.cancel();
          return { ok: false, status: response.status };
        }
        return {
          ok: true,
          body: await readBoundedResponseText(
            response,
            maximumResponseBytes,
            "Kakiout",
          ),
        };
      },
      {},
      requestPolicy,
    );
    requests += attempts;
    if (!response.ok)
      throw new Error(
        `Kakiout returned HTTP ${response.status} on page ${page}`,
      );
    const { data, meta, links } = JSON.parse(response.body);
    if (
      !Number.isSafeInteger(meta?.total) ||
      meta.total < 0 ||
      meta.current_page !== page ||
      meta.per_page !== pageSize ||
      (total !== undefined && meta.total !== total)
    )
      throw new Error(`Invalid Kakiout pagination metadata on page ${page}`);
    total = meta.total;
    pages = Math.max(1, Math.ceil(total / pageSize));
    if (pages > paginationCeiling)
      throw new Error(
        `Kakiout reports ${pages} pages, beyond the configured ceiling`,
      );
    if (
      meta.last_page !== pages ||
      !Array.isArray(data) ||
      data.length !== Math.min(pageSize, total - (page - 1) * pageSize)
    )
      throw new Error(`Incomplete Kakiout response on page ${page}`);
    const next = typeof links?.next === "string" ? new URL(links.next) : null;
    next?.searchParams.sort();
    if (
      (page < pages && next?.href !== pageUrl(page + 1)) ||
      (page === pages && links?.next !== null)
    )
      throw new Error(`Unexpected next link from Kakiout on page ${page}`);
    for (const event of data) {
      if (
        !Number.isSafeInteger(event?.id) ||
        event.id <= 0 ||
        seen.has(event.id)
      )
        throw new Error(
          `Invalid or repeated Kakiout listing ID on page ${page}`,
        );
      seen.add(event.id);
      const record = classifyLead(event, window, city);
      if (record.reason) excluded.push(record);
      else leads.push(record);
    }
    onPage?.({ page, url, response: { data, meta, links } });
  }
  return {
    source: "kakiout",
    attribution,
    window,
    city,
    counts: {
      received: total,
      leads: leads.length,
      excluded: excluded.length,
      pages,
      requests,
    },
    leads,
    excluded,
  };
}
