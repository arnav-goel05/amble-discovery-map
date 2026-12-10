import eventArtwork from "./lib/event-artwork.cjs";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertProviderAllowed,
  loadProviderPolicy,
} from "./lib/provider-policy.mjs";
import {
  createTinyfishFetchClient,
  canonicalRenderedUrl,
} from "./lib/event-sources/tinyfish-fetch.mjs";
import { renderedAdapterFor } from "./lib/event-sources/index.mjs";
import { createAuthorityCaptureIndex } from "./lib/event-sources/authority-capture.mjs";
import { confirmDiscoveryRecord } from "./lib/event-sources/authority-confirmation.mjs";
import { parseAuthorityDetail } from "./lib/event-sources/rendered-adapter-utils.mjs";
import {
  createDirectHtmlFetchClient,
  createTimeOutListingAdmission,
} from "./lib/event-sources/direct-html-fetch.mjs";
import { createLayeredDetailFetchClient } from "./lib/event-sources/layered-detail-fetch.mjs";
import { applyEventFieldCompleteness } from "./lib/event-sources/event-field-extraction.mjs";
import {
  assertAuthorityUrlAllowed,
  loadEventAuthorityRegistry,
} from "./lib/provider-policy.mjs";
import {
  assessActivityInclusion,
  normalizeSchedule,
} from "./lib/event-sources/activity-policy.mjs";
import {
  explicitContinuousSchedule,
  officialProductAuthorityRefs,
  parseEnumeratedSchedule,
} from "./lib/event-sources/schedule-semantics.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");

function atomicWrite(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, value);
  renameSync(temporary, path);
}

const writeJson = (path, value) =>
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
const pointer = (value, path) =>
  path === ""
    ? value
    : path
        .slice(1)
        .split("/")
        .reduce(
          (current, token) =>
            current?.[token.replaceAll("~1", "/").replaceAll("~0", "~")],
          value,
        );
const first = (value, paths) =>
  paths
    .map((path) => pointer(value, path))
    .find((item) => item !== undefined && item !== null && item !== "");
const text = (value) =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const asArray = (value) => (Array.isArray(value) ? value : []);
const addFieldCompletenessCounts = (target, record) => {
  for (const [field, assessment] of Object.entries(
    record?.fieldCompleteness ?? {},
  )) {
    target[field] ??= {
      present: 0,
      not_published_by_source: 0,
      extraction_failed: 0,
    };
    if (assessment?.status in target[field])
      target[field][assessment.status] += 1;
  }
};

function occurrenceAccounting(asOf) {
  let occurrencesEmitted = 0;
  let eligiblePreDedup = 0;
  const reasons = {};
  return {
    add(fixture) {
      for (const occurrence of fixture.performances.length
        ? fixture.performances
        : [fixture]) {
        occurrencesEmitted += 1;
        const reason =
          occurrence.schedule?.evidenceReasonCode ??
          fixture.schedule?.evidenceReasonCode ??
          "schedule_reason_unclassified";
        reasons[reason] = (reasons[reason] ?? 0) + 1;
        if (
          !fixture.reasonCode &&
          fixture.mode !== "online" &&
          text(fixture.venue) &&
          assessActivityInclusion({ ...fixture, ...occurrence }, { asOf })
            .eligible
        )
          eligiblePreDedup += 1;
      }
    },
    counts() {
      return {
        occurrencesEmitted,
        eligiblePreDedup,
        excludedOccurrences: occurrencesEmitted - eligiblePreDedup,
        scheduleReasonCounts: Object.fromEntries(
          Object.entries(reasons).sort(([a], [b]) => a.localeCompare(b)),
        ),
      };
    },
  };
}
const failedExtractionRecord = (detailUrl) =>
  applyEventFieldCompleteness(
    { detailUrl },
    {
      evidenceHash: sha(detailUrl),
      extractionFailed: true,
    },
  );
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const DEFAULT_PROVIDER_POLICY = fileURLToPath(
  new URL("../data/provider-policy.json", import.meta.url),
);
const DEFAULT_AUTHORITY_REGISTRY = fileURLToPath(
  new URL("../data/event-authority-registry.json", import.meta.url),
);

export async function requestWithRetry(
  transport,
  request,
  {
    maxAttempts = 3,
    timeoutMs = 15_000,
    initialBackoffMs = 500,
    maximumBackoffMs = 4_000,
    sleep = (delay) => new Promise((resolve) => setTimeout(resolve, delay)),
  } = {},
) {
  let lastError = null;
  let response = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    try {
      let timeout;
      response = await Promise.race([
        Promise.resolve().then(() =>
          transport({ ...request, signal: controller.signal }),
        ),
        new Promise((_, reject) => {
          timeout = setTimeout(() => {
            const error = Object.assign(new Error("request timed out"), {
              code: "request_timeout",
            });
            reject(error);
            controller.abort(error);
          }, timeoutMs);
        }),
      ]).finally(() => clearTimeout(timeout));
      if (
        response?.ok ||
        !RETRYABLE_STATUSES.has(response?.status) ||
        attempt === maxAttempts
      )
        return { response, attempts: attempt };
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts)
        throw Object.assign(
          new Error(
            `Request failed after ${attempt} attempts: ${error.message}`,
          ),
          { code: error.code ?? "request_failed", attempts: attempt },
        );
    }
    await sleep(
      Math.min(maximumBackoffMs, initialBackoffMs * 2 ** (attempt - 1)),
    );
  }
  if (response) return { response, attempts: maxAttempts };
  throw lastError ?? new Error("Request failed");
}

export function validateOfficialReference(source, requestedUrl, response) {
  if (!response?.ok)
    throw new Error(
      `Official event reference returned status ${response?.status ?? "unknown"}`,
    );
  const domains = source?.officialDomains ?? [];
  const requested = new URL(requestedUrl);
  const destination = new URL(response.url || requestedUrl);
  const approved = (hostname) =>
    domains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
    );
  if (!approved(requested.hostname.toLowerCase()))
    throw new Error(
      `Official event reference uses unapproved domain ${requested.hostname}`,
    );
  if (!approved(destination.hostname.toLowerCase()))
    throw new Error(
      `Official event reference redirect uses unapproved domain ${destination.hostname}`,
    );
  return {
    requestedUrl: requested.href,
    finalUrl: destination.href,
    status: response.status,
  };
}

export function validateAuthoritativeListingOutboundReference(
  requestedUrl,
  response,
) {
  if (!response?.ok)
    throw new Error(
      `Authoritative listing outbound reference returned status ${response?.status ?? "unknown"}`,
    );
  const requested = new URL(canonicalRenderedUrl(requestedUrl));
  const destination = new URL(
    canonicalRenderedUrl(response.url || requestedUrl),
  );
  const requestedHost = requested.hostname.toLowerCase(),
    destinationHost = destination.hostname.toLowerCase();
  const sameDomainFamily =
    requestedHost === destinationHost ||
    requestedHost.endsWith(`.${destinationHost}`) ||
    destinationHost.endsWith(`.${requestedHost}`);
  if (!sameDomainFamily)
    throw new Error(
      `Authoritative listing outbound redirect changed domain from ${requestedHost} to ${destinationHost}`,
    );
  return {
    requestedUrl: requested.href,
    finalUrl: destination.href,
    status: response.status,
  };
}

export function validateSourcePolicy(
  source,
  policy = loadProviderPolicy(DEFAULT_PROVIDER_POLICY),
) {
  if (
    !source?.providerId ||
    !source?.owner ||
    !source?.adapterId ||
    !source?.version
  ) {
    throw new Error(
      `${source?.name ?? "Source"} has incomplete provider or adapter identity`,
    );
  }
  const provider = assertProviderAllowed(policy, source.providerId);
  if (
    source.costClass !== provider.costClass ||
    source.owner !== provider.owner
  ) {
    throw new Error(
      `${source.name} provider ownership or cost classification does not match approved policy`,
    );
  }
  if (
    !Array.isArray(source.officialDomains) ||
    !source.officialDomains.length
  ) {
    throw new Error(`${source.name} has no approved official domains`);
  }
  for (const domain of source.officialDomains) {
    assertProviderAllowed(policy, source.providerId, {
      url: `https://${domain}/`,
    });
  }
  for (const url of [
    source.listing?.url,
    ...asArray(source.listing?.urls),
    source.detail?.url,
  ]) {
    assertProviderAllowed(policy, source.providerId, { url });
  }
  if (source.retrieval) {
    const retrieval = assertProviderAllowed(
      policy,
      source.retrieval.providerId,
      { url: "https://api.fetch.tinyfish.ai" },
    );
    if (retrieval.costClass !== "free")
      throw new Error(`${source.name} retrieval provider must remain free`);
  }
  return provider;
}

export function sourceRecordProvenance({
  run,
  source,
  retrievedAt,
  listingRef,
  responseRef,
  officialReferenceRef = null,
  officialReference = null,
  detailUrl,
}) {
  return {
    adapterId: source.adapterId,
    adapterVersion: source.version,
    adapterDefinitionHash: sha(
      JSON.stringify({
        adapterId: source.adapterId,
        version: source.version,
        listing: source.listing,
        detail: source.detail,
      }),
    ),
    providerId: source.providerId,
    providerOwner: source.owner,
    providerCostClass: source.costClass,
    sourceRole: source.sourceRole ?? "authoritative",
    operatingMode:
      source.operatingMode ??
      (source.enabled === false ? "disabled" : "required"),
    retrievalProviderId: source.retrieval?.providerId ?? source.providerId,
    sourceName: source.name,
    sourceUrl: detailUrl,
    retrievedAt,
    requestedWindow: { ...run.window, timezone: "Asia/Singapore" },
    provenance: {
      method: "GET",
      parentListingRef: listingRef,
      responseRef,
      officialReferenceRef,
      officialReference,
    },
  };
}

export function canonicalDetailUrl(value, base) {
  const url = new URL(value, base);
  url.hash = "";
  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  if (
    (url.protocol === "https:" && url.port === "443") ||
    (url.protocol === "http:" && url.port === "80")
  )
    url.port = "";
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  const retained = [...url.searchParams].filter(
    ([key]) => !/^utm_/i.test(key) && !/^(?:gclid|fbclid)$/i.test(key),
  );
  retained.sort(([ak, av], [bk, bv]) =>
    ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
  );
  url.search = "";
  for (const [key, item] of retained) url.searchParams.append(key, item);
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error(`Unsupported detail URL protocol: ${url.protocol}`);
  return url.href;
}

function modeFrom(value, venue) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (normalized.includes("hybrid")) return "hybrid";
  if (normalized === "online" || normalized.includes("online only"))
    return "online";
  if (normalized.includes("physical") || normalized.includes("onsite") || venue)
    return "physical";
  return "unknown";
}

function performancesFrom(detail, fallback = {}) {
  const candidates = first(detail, [
    "/performances",
    "/schedules",
    "/event_dates",
    "/EventDates",
    "/PerformanceDates",
  ]);
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  return candidates.map((item) => ({
    startDateTime: text(
      first(item, [
        "/startDateTime",
        "/start_datetime",
        "/start_date",
        "/StartDateTime",
        "/StartDate",
      ]),
    ),
    endDateTime: text(
      first(item, [
        "/endDateTime",
        "/end_datetime",
        "/end_date",
        "/EndDateTime",
        "/EndDate",
      ]),
    ),
    dateText:
      text(
        first(item, ["/dateText", "/date", "/event_date", "/DisplayDate"]),
      ) ??
      fallback.dateText ??
      null,
    timeText:
      text(
        first(item, ["/timeText", "/time", "/event_time", "/DisplayTime"]),
      ) ??
      fallback.timeText ??
      null,
    schedule:
      item?.schedule && typeof item.schedule === "object"
        ? structuredClone(item.schedule)
        : {
            kind: "exact",
            evidenceReasonCode: "structured_performance_exact",
          },
  }));
}

const MONTHS = new Map(
  [
    "jan",
    "feb",
    "mar",
    "apr",
    "may",
    "jun",
    "jul",
    "aug",
    "sep",
    "oct",
    "nov",
    "dec",
  ].map((month, index) => [month, index + 1]),
);
const WEEKDAYS = new Map([
  ["sun", 0],
  ["sunday", 0],
  ["mon", 1],
  ["monday", 1],
  ["tue", 2],
  ["tues", 2],
  ["tuesday", 2],
  ["wed", 3],
  ["wednesday", 3],
  ["thu", 4],
  ["thur", 4],
  ["thurs", 4],
  ["thursday", 4],
  ["fri", 5],
  ["friday", 5],
  ["sat", 6],
  ["saturday", 6],
]);

function catchDate(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const iso = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const named = value.trim().match(/^(\d{1,2})[\s/]([A-Za-z]{3})[\s/](\d{4})/);
  if (!named) return null;
  const month = MONTHS.get(named[2].toLowerCase());
  return month
    ? `${named[3]}-${String(month).padStart(2, "0")}-${String(Number(named[1])).padStart(2, "0")}`
    : null;
}

function catchTime(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const iso = value.trim().match(/T(\d{2}):(\d{2})/);
  if (iso) return `${iso[1]}:${iso[2]}`;
  const match = value.trim().match(/(\d{1,2}):(\d{2})(?:\s*([ap]m))?$/i);
  if (!match) return null;
  let hour = Number(match[1]);
  if (match[3]) {
    if (hour === 12) hour = 0;
    if (match[3].toLowerCase() === "pm") hour += 12;
  }
  return `${String(hour).padStart(2, "0")}:${match[2]}`;
}

function catchDateTime(dateValue, timeValue) {
  const date = catchDate(dateValue);
  const time = catchTime(timeValue) ?? "00:00";
  return date ? `${date}T${time}:00+08:00` : null;
}

function catchCalendarDate(value) {
  return new Date(`${value}T00:00:00Z`);
}

function catchDateString(value) {
  return value.toISOString().slice(0, 10);
}

function catchScheduleDates(rangeStart, rangeEnd, dayValues, window) {
  const normalizedDays = asArray(dayValues)
    .map((value) => String(value).trim().toLowerCase())
    .filter(Boolean);
  if (!normalizedDays.length) return [];
  const daily = normalizedDays.some(
    (value) => value === "daily" || value === "every day",
  );
  const weekdays = new Set(
    normalizedDays
      .map((value) => WEEKDAYS.get(value))
      .filter((value) => value !== undefined),
  );
  if (!daily && !weekdays.size) return [];
  const windowStart = catchDate(window?.start) ?? rangeStart;
  const windowEnd = catchDate(window?.end) ?? rangeEnd;
  const start = catchCalendarDate(
    rangeStart > windowStart ? rangeStart : windowStart,
  );
  const end = catchCalendarDate(rangeEnd < windowEnd ? rangeEnd : windowEnd);
  const dates = [];
  for (
    const date = start;
    date <= end;
    date.setUTCDate(date.getUTCDate() + 1)
  ) {
    if (daily || weekdays.has(date.getUTCDay()))
      dates.push(catchDateString(date));
    if (dates.length >= 1000) break;
  }
  return dates;
}

function catchOccurrence(date, startClock, endClock, fullDay = false) {
  if (fullDay)
    return {
      startDateTime: null,
      endDateTime: null,
      dateText: date,
      timeText: "Full day",
    };
  return {
    startDateTime: catchDateTime(date, startClock),
    endDateTime: catchDateTime(date, endClock ?? startClock),
    dateText: date,
    timeText: [startClock, endClock].filter(Boolean).join(" - ") || null,
  };
}

function catchPerformances(detail, window) {
  const rangeStart = catchDate(detail.EventStartDate);
  const rangeEnd = catchDate(detail.EventEndDate) ?? rangeStart;
  const schedules = asArray(detail.LstDateTime);
  const performances = schedules.flatMap((item) => {
    const explicitStartDate =
      catchDate(item.StartTime) ?? catchDate(item.SetDate);
    const explicitEndDate = catchDate(item.EndTime) ?? explicitStartDate;
    if (explicitStartDate) {
      const startClock = catchTime(item.StartTime) ?? catchTime(item.StartHour);
      const endClock = catchTime(item.EndTime) ?? catchTime(item.EndHour);
      if (item.IsFullDayEvent && explicitStartDate === explicitEndDate)
        return [catchOccurrence(explicitStartDate, null, null, true)];
      return [
        {
          startDateTime: catchDateTime(explicitStartDate, startClock),
          endDateTime: catchDateTime(explicitEndDate, endClock ?? startClock),
          dateText:
            explicitStartDate === explicitEndDate
              ? explicitStartDate
              : `${explicitStartDate} to ${explicitEndDate}`,
          timeText: [startClock, endClock].filter(Boolean).join(" - ") || null,
        },
      ];
    }
    if (!rangeStart) return [];
    const startClock = catchTime(item.StartHour);
    const endClock = catchTime(item.EndHour);
    const recurringDates = catchScheduleDates(
      rangeStart,
      rangeEnd,
      item.SetDayArr,
      window,
    );
    if (recurringDates.length)
      return recurringDates.map((date) =>
        catchOccurrence(date, startClock, endClock, item.IsFullDayEvent),
      );
    return [
      {
        startDateTime: catchDateTime(rangeStart, startClock),
        endDateTime: catchDateTime(rangeEnd, endClock ?? startClock),
        dateText:
          rangeStart === rangeEnd ? rangeStart : `${rangeStart} to ${rangeEnd}`,
        timeText:
          [startClock, endClock].filter(Boolean).join(" - ") ||
          (item.IsFullDayEvent ? "Full day" : null),
      },
    ];
  });
  if (performances.length) {
    const datesWithTimedOccurrences = new Set(
      performances
        .filter((performance) => performance.startDateTime)
        .map((performance) => performance.dateText),
    );
    return performances.filter(
      (performance) =>
        performance.timeText !== "Full day" ||
        !datesWithTimedOccurrences.has(performance.dateText),
    );
  }
  if (!rangeStart) return [];
  const startClock = catchTime(detail.EventStartDate);
  const endClock = catchTime(detail.EventEndDate);
  return [
    {
      startDateTime: catchDateTime(rangeStart, startClock),
      endDateTime: catchDateTime(rangeEnd, endClock ?? startClock),
      dateText:
        rangeStart === rangeEnd ? rangeStart : `${rangeStart} to ${rangeEnd}`,
      timeText: [startClock, endClock].filter(Boolean).join(" - ") || null,
    },
  ];
}

function detailUrlForListing(source, listing) {
  if (!listing || typeof listing !== "object" || Array.isArray(listing))
    return { invalid: "missing_detail_url" };
  if (source.adapterId === "sistic-official-listing-v1") {
    const alias = text(listing.alias);
    if (!alias) return { invalid: "missing_detail_url" };
    return {
      publicUrl: canonicalDetailUrl(
        `/event-details/${alias}`,
        "https://www.sistic.com.sg",
      ),
    };
  }
  const rawPath = text(listing.Url) ?? text(listing.URL) ?? text(listing.Link);
  if (!rawPath) return { invalid: "missing_detail_url" };
  try {
    const publicUrl = canonicalDetailUrl(rawPath, "https://www.catch.sg");
    const slug = decodeURIComponent(
      new URL(publicUrl).pathname.split("/").filter(Boolean).at(-1) ?? "",
    );
    if (!slug || slug.startsWith("*")) return { invalid: "invalid_detail_url" };
    return { publicUrl };
  } catch {
    return { invalid: "invalid_detail_url" };
  }
}

function sisticNotesText(value) {
  return String(value ?? "")
    .replace(/<br\s*\/?\s*>|<\/p>|<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function sisticDate(value) {
  const match = String(value ?? "").match(
    /\b(\d{1,2})\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(20\d{2})\b/i,
  );
  const month = MONTHS.get(match?.[2]?.slice(0, 3).toLowerCase());
  if (!match || !month) return null;
  const date = `${match[3]}-${String(month).padStart(2, "0")}-${String(
    Number(match[1]),
  ).padStart(2, "0")}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  return parsed.getUTCFullYear() === Number(match[3]) &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === Number(match[1])
    ? date
    : null;
}

function sisticClockMatches(value) {
  return [
    ...String(value ?? "").matchAll(
      /\b(\d{1,2})(?:([:.])(\d{2}))?\s*(am|pm)\b/gi,
    ),
  ].flatMap((match) => {
    let hour = Number(match[1]);
    const minute = Number(match[3] ?? 0);
    const meridiem = match[4].toLowerCase();
    if (hour < 1 || hour > 12 || minute > 59) return [];
    if (hour === 12) hour = 0;
    if (meridiem === "pm") hour += 12;
    return [
      {
        index: match.index,
        endIndex: match.index + match[0].length,
        iso: `${String(hour).padStart(2, "0")}:${String(minute).padStart(
          2,
          "0",
        )}`,
        display: match[0].replace(/\s+/g, " ").trim(),
      },
    ];
  });
}

function parseSisticEventDateNotes(notes, dateText) {
  const lines = sisticNotesText(notes);
  const fallbackDates = [
    ...String(dateText ?? "").matchAll(
      /\b\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+20\d{2}\b/gi,
    ),
  ];
  const fallbackDate =
    fallbackDates.length === 1 &&
    !/\b(?:to|until|through)\b|\s[-–—]\s/i.test(dateText ?? "")
      ? sisticDate(fallbackDates[0][0])
      : null;
  const performances = [];
  const timeLabels = [];
  for (const line of lines) {
    const clocks = sisticClockMatches(line);
    if (!clocks.length) continue;
    const date = sisticDate(line) ?? fallbackDate;
    const separator =
      clocks.length >= 2 ? line.slice(clocks[0].endIndex, clocks[1].index) : "";
    const isRange =
      clocks.length === 2 && /^\s*(?:[-–—]|to)\s*$/i.test(separator);
    timeLabels.push(
      isRange
        ? `${clocks[0].display} - ${clocks[1].display}`
        : clocks.map(({ display }) => display).join(" & "),
    );
    if (!date) continue;
    if (isRange) {
      performances.push({
        startDateTime: `${date}T${clocks[0].iso}:00+08:00`,
        endDateTime: `${date}T${clocks[1].iso}:00+08:00`,
        dateText: date,
        timeText: `${clocks[0].display} - ${clocks[1].display}`,
        schedule: {
          kind: "exact",
          evidenceReasonCode: "sistic_event_date_notes_parsed",
        },
      });
      continue;
    }
    for (const clock of clocks)
      performances.push({
        startDateTime: `${date}T${clock.iso}:00+08:00`,
        endDateTime: null,
        dateText: date,
        timeText: clock.display,
        schedule: {
          kind: "exact",
          evidenceReasonCode: "sistic_event_date_notes_parsed",
        },
      });
  }
  return {
    timeText: [...new Set(timeLabels)].join("; ") || null,
    performances: [
      ...new Map(
        performances.map((performance) => [
          `${performance.startDateTime}\0${performance.endDateTime ?? ""}`,
          performance,
        ]),
      ).values(),
    ],
  };
}

export function mapSisticDetail(detail, listing, detailUrl, listingPage) {
  const venueValue =
    first(detail, ["/venue_name/name", "/venue_name", "/venue/name"]) ??
    first(listing, ["/venue_name/name", "/venue_name"]);
  const venue = text(
    typeof venueValue === "object" ? venueValue.name : venueValue,
  );
  const sourceLatitude = Number(
    first(detail, ["/venue_name/latitude", "/venue/latitude", "/latitude"]),
  );
  const sourceLongitude = Number(
    first(detail, ["/venue_name/longitude", "/venue/longitude", "/longitude"]),
  );
  const sourceCoordinates =
    Number.isFinite(sourceLatitude) && Number.isFinite(sourceLongitude)
      ? { lat: sourceLatitude, lng: sourceLongitude }
      : null;
  const dateText =
    text(first(detail, ["/event_date", "/date_text"])) ??
    text(first(listing, ["/event_date"]));
  const notesSchedule = parseSisticEventDateNotes(
    first(detail, ["/event_date_notes", "/date_notes"]),
    dateText,
  );
  const fixture = {
    adapterVersion: "1.1",
    listingPage,
    detailUrl,
    sourceId: text(detail.alias) ?? text(listing.alias),
    title: text(detail.title) ?? text(listing.title),
    mode: modeFrom(first(detail, ["/event_format", "/format", "/mode"]), venue),
    dateText,
    timeText:
      notesSchedule.timeText ??
      text(first(detail, ["/event_time", "/time_text"])),
    venue,
    address: text(
      first(detail, ["/venue_name/address", "/venue_address", "/address"]),
    ),
    sourceCoordinates,
    category: text(first(detail, ["/category/name", "/category", "/genre"])),
    price: text(first(detail, ["/price", "/price_range", "/ticket_price"])),
    description: text(first(detail, ["/description", "/synopsis"])),
    artworkUrl: eventArtwork.sisticArtwork(detail, listing),
    organizer: text(first(detail, ["/organizer", "/promoter", "/presenter"])),
    authorityRefs: officialProductAuthorityRefs({
      source: "SISTIC",
      sourceId: text(detail.alias) ?? text(listing.alias),
      detailUrl,
    }),
    performances: [],
  };
  fixture.performances = performancesFrom(detail, fixture);
  if (!fixture.performances.length && notesSchedule.performances.length)
    fixture.performances = notesSchedule.performances;
  if (/^various venues$/i.test(fixture.venue ?? "")) {
    const description = String(fixture.description ?? "")
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, " ");
    const year = fixture.dateText?.match(/\b(20\d{2})\b/)?.[1];
    const monthNumbers = {
      jan: "01",
      feb: "02",
      mar: "03",
      apr: "04",
      may: "05",
      jun: "06",
      jul: "07",
      aug: "08",
      sep: "09",
      oct: "10",
      nov: "11",
      dec: "12",
    };
    const occurrences = [
      ...description.matchAll(
        /(?:^|\n)\s*([^\n]+?)\s*\n\s*Date:\s*(\d{1,2})\s+([A-Za-z]+)[^\n]*\n\s*Time:\s*(\d{1,2})(?::?(\d{2}))?h?\s*\n\s*Venue:\s*([^\n]+)/gi,
      ),
    ]
      .map((match) => {
        const month = monthNumbers[match[3].slice(0, 3).toLowerCase()];
        if (!year || !month) return null;
        const hour = match[4].padStart(2, "0"),
          minute = (match[5] ?? "00").padStart(2, "0");
        const date = `${year}-${month}-${match[2].padStart(2, "0")}`;
        return {
          title: text(match[1]),
          venue: text(match[6]),
          startDateTime: `${date}T${hour}:${minute}:00+08:00`,
          endDateTime: null,
          dateText: date,
          timeText: `${hour}:${minute}`,
        };
      })
      .filter(Boolean);
    if (occurrences.length >= 2) fixture.performances = occurrences;
  }
  if (!fixture.performances.length) {
    const structuredStart = text(detail.start_date) ?? text(listing.start_date);
    const structuredEnd = text(detail.end_date) ?? text(listing.end_date);
    const enumerated = parseEnumeratedSchedule(fixture.dateText);
    if (explicitContinuousSchedule(fixture.dateText))
      fixture.performances = [
        {
          startDateTime: structuredStart,
          endDateTime: structuredEnd,
          dateText: fixture.dateText,
          timeText: fixture.timeText,
          schedule: {
            kind: "range",
            evidenceReasonCode: "continuous_range_confirmed",
          },
        },
      ];
    else if (enumerated.performances.length)
      fixture.performances = enumerated.performances;
    else if (structuredStart && enumerated.reasonCode === "not_enumerated")
      fixture.performances = [
        {
          startDateTime: structuredStart,
          endDateTime: structuredEnd,
          dateText: fixture.dateText,
          timeText: fixture.timeText,
          schedule: {
            kind: "exact",
            evidenceReasonCode: "structured_performance_exact",
          },
        },
      ];
    else
      fixture.performances = [
        {
          startDateTime: null,
          endDateTime: null,
          dateText: fixture.dateText,
          timeText: fixture.timeText,
          schedule: {
            kind: "selectable",
            finalKnownOccurrence:
              text(detail.end_date) ?? text(listing.end_date),
            evidenceReasonCode:
              enumerated.reasonCode === "date_range" ||
              enumerated.reasonCode === "not_enumerated"
                ? "schedule_dates_not_expanded"
                : "ambiguous_date_time_association",
          },
        },
      ];
  }
  return fixture;
}

export function mapCatchDetail(
  detail,
  listing,
  detailUrl,
  listingPage,
  window = null,
) {
  const venue =
    text(
      first(detail, [
        "/Location",
        "/Venue",
        "/EventVenue",
        "/Address/Location",
      ]),
    ) ?? text(first(listing, ["/Info/Location", "/Location"]));
  const startDate = catchDate(detail.EventStartDate);
  const endDate = catchDate(detail.EventEndDate) ?? startDate;
  const dateText =
    text(first(detail, ["/DisplayEventDate", "/EventDate", "/DateText"])) ??
    (startDate
      ? startDate === endDate
        ? startDate
        : `${startDate} to ${endDate}`
      : null) ??
    text(first(listing, ["/Info/EventDate", "/EventDate"]));
  const fixture = {
    adapterVersion: "1.1",
    listingPage,
    detailUrl,
    sourceId: new URL(detailUrl).pathname,
    recordType:
      detail.MembershipExclusivesPromo &&
      /^\s*(?:[•*-]\s*)?offer\b/i.test(
        String(detail.AdmissionRule ?? "")
          .replace(/<[^>]+>/g, " ")
          .trim(),
      )
        ? "membership_offer"
        : "event",
    title:
      text(first(detail, ["/DisplayEventTitle", "/Title"])) ??
      text(first(listing, ["/Title", "/Name"])),
    mode: modeFrom(
      first(detail, ["/EventFormat", "/Format"]) ??
        first(listing, ["/Info/EventFormat"]),
      venue,
    ),
    dateText,
    timeText: text(
      first(detail, ["/DisplayEventTime", "/EventTime", "/TimeText"]),
    ),
    venue,
    address:
      text(detail.Address) ??
      text(detail.VenueAddress) ??
      text(detail.LocationAddress),
    category:
      text(first(detail, ["/Category", "/EventCategory"])) ??
      text(first(listing, ["/Info/Category"])),
    price:
      text(first(detail, ["/Price", "/DisplayPrice"])) ??
      text(first(listing, ["/Info/Price"])),
    description: text(
      first(detail, ["/Description", "/Synopsis", "/EventDescription"]),
    ),
    organizer: text(
      first(detail, ["/Organizer", "/Presenter", "/PresentedBy"]),
    ),
    artworkUrl: eventArtwork.catchArtwork(detail, listing),
    authorityRefs: officialProductAuthorityRefs({
      source: "Catch.sg",
      bookingUrl: text(
        first(detail, ["/BookingUrl", "/BookingURL", "/TicketUrl"]),
      ),
      detailUrl,
    }),
    performances: [],
  };
  fixture.performances = catchPerformances(detail, window);
  return fixture;
}

function interval(record) {
  const start = Date.parse(record.startDateTime ?? record.dateText ?? "");
  const end = Date.parse(
    record.endDateTime ?? record.startDateTime ?? record.dateText ?? "",
  );
  return Number.isFinite(start)
    ? { start, end: Number.isFinite(end) ? end : start }
    : null;
}

export function classifyFixture(fixture, window) {
  if (!fixture.sourceId) return "missing_source_id";
  if (!fixture.title) return "missing_title";
  if (!fixture.detailUrl) return "missing_detail_url";
  return null;
}

async function defaultTransport(request) {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
  });
  const rawText = await response.text();
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    body = null;
  }
  return {
    status: response.status,
    ok: response.ok,
    url: response.url,
    body,
    text: rawText,
  };
}

function requestForListing(source, window, pageIndex) {
  if (source.adapterId === "catch-official-listing-v1") {
    return {
      url: source.listing.url,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        "filter[pageIndex]": String(pageIndex),
        "filter[PageSize]": String(source.listing.pageSize),
        pathUrl: "https://www.catch.sg/Event",
      }).toString(),
    };
  }
  const url = new URL(source.listing.url);
  Object.entries({
    first: (pageIndex - 1) * source.listing.pageSize,
    limit: source.listing.pageSize,
    sort_type: "date",
    sort_order: "ASC",
    index: "global",
    client: 1,
  }).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  return { url: url.href, method: "GET" };
}

async function requestDetail(source, listing, transport, publicUrl) {
  if (source.adapterId === "sistic-official-listing-v1") {
    const alias = text(listing.alias);
    if (!alias) return { invalid: "missing_detail_url" };
    const url = new URL(source.detail.url);
    url.searchParams.set("client", "1");
    url.searchParams.set("code", alias);
    publicUrl =
      publicUrl ??
      canonicalDetailUrl(
        `/event-details/${alias}`,
        "https://www.sistic.com.sg",
      );
    const response = await transport({ url: url.href, method: "GET" });
    if (!response.ok) return { publicUrl, response };
    const officialResponse = await transport({ url: publicUrl, method: "GET" });
    return { publicUrl, response, officialResponse };
  }
  if (!publicUrl) {
    const rawPath =
      text(listing.Url) ?? text(listing.URL) ?? text(listing.Link);
    if (!rawPath) return { invalid: "missing_detail_url" };
    publicUrl = canonicalDetailUrl(rawPath, "https://www.catch.sg");
  }
  const bootstrap = await transport({ url: publicUrl, method: "GET" });
  if (!bootstrap.ok)
    return {
      blocked: {
        reasonCode: externalBlockerCodeForStatus(bootstrap.status),
        httpStatus: bootstrap.status,
        message: `Catch detail bootstrap returned HTTP ${bootstrap.status}`,
      },
    };
  const eventPageID = bootstrap.text.match(
    /event-detail-page-id=["']([^"']+)["']/i,
  )?.[1];
  if (!eventPageID)
    return {
      blocked: {
        reasonCode: "layout_contract_changed",
        message:
          "Catch detail bootstrap no longer exposes event-detail-page-id",
      },
    };
  const body = new URLSearchParams({
    pathUrl: publicUrl,
    eventPageID,
    articlePageSize: "6",
    photosPageSize: "8",
    isPhotosPaginated: "false",
    articlePageIndex: "1",
    photosPageIndex: "1",
  });
  return {
    publicUrl,
    officialResponse: bootstrap,
    response: await transport({
      url: source.detail.url,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    }),
  };
}

function tinyfishResult(batch, requestedUrl) {
  const canonical = canonicalRenderedUrl(requestedUrl);
  const result =
    batch.results.find((item) => {
      try {
        return (
          canonicalRenderedUrl(
            item.url ?? item.requested_url ?? item.requestedUrl,
          ) === canonical
        );
      } catch {
        return false;
      }
    }) ?? (batch.results.length === 1 ? batch.results[0] : null);
  const error = batch.errors.find((item) => {
    try {
      return (
        canonicalRenderedUrl(
          item.url ?? item.requested_url ?? item.requestedUrl,
        ) === canonical
      );
    } catch {
      return false;
    }
  });
  return { result, error };
}

function externalBlockerCodeForStatus(status) {
  if (status === 401 || status === 403) return "authentication_or_captcha";
  if (status === 429) return "persistent_rate_limit";
  if (status >= 400 && status < 500) return "provider_policy_invalid";
  return "source_unavailable";
}

function httpStatusOfProviderError(value) {
  const status = Number(
    value?.status ??
      value?.httpStatus ??
      value?.http_status ??
      value?.status_code,
  );
  return Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

const RENDERED_BLOCKER_CODES = new Set([
  "authentication_or_captcha",
  "layout_contract_changed",
  "pagination_inaccessible",
  "persistent_rate_limit",
  "source_unavailable",
  "provider_policy_invalid",
  "retrieval_credential_missing",
  "official_reference_invalid",
  "adapter_missing",
]);

function renderedBlockerReason(value, fallback = "source_unavailable") {
  if (value?.code === "robots_disallowed") return "provider_policy_invalid";
  if (RENDERED_BLOCKER_CODES.has(value?.code)) return value.code;
  const status = httpStatusOfProviderError(value);
  return status ? externalBlockerCodeForStatus(status) : fallback;
}

function validateRenderedResult(source, requestedUrl, result) {
  const finalUrl = canonicalRenderedUrl(
    result?.final_url ?? result?.finalUrl ?? result?.url ?? requestedUrl,
  );
  return validateOfficialReference(source, requestedUrl, {
    ok: true,
    status: 200,
    url: finalUrl,
  });
}

async function collectDiscoveryDetails({
  runDir,
  run,
  source,
  adapter,
  client,
  pages,
  detailUrls,
  detailListingRecords = new Map(),
  artifactRefs,
  now,
  logger = () => {},
  corroborationRecords = [],
}) {
  const registry = loadEventAuthorityRegistry(DEFAULT_AUTHORITY_REGISTRY);
  const retrievalDefinitionHash = sha(JSON.stringify(source.retrieval));
  const captureIndex = createAuthorityCaptureIndex({
    runDir,
    runId: run.runId,
    window: run.window,
    retrievalDefinitionHash,
  });
  const sourceRecordRefs = [],
    processedSourceRecordRefs = [],
    invalidSourceRecordRefs = [],
    invalidReasonCodes = {},
    confirmationOutcomeCounts = {},
    fieldCompletenessCounts = {};
  const confirmationRefs = [],
    authorityRefs = [];
  const detailFailures = [];
  const captureDetailFailure = ({
    detailUrl,
    error,
    reasonCode,
    httpStatus,
  }) => {
    const retrievedAt = now();
    const fixtureRef = `raw/${source.adapterId}/discoveries/${sha(detailUrl)}.failure.json`;
    const recordRef = `${fixtureRef}#/records/0`;
    writeJson(join(runDir, fixtureRef), {
      schemaVersion: "1.0",
      runId: run.runId,
      createdAt: retrievedAt,
      source: { name: source.name, role: source.sourceRole },
      counts: { records: 1 },
      records: [
        {
          ...failedExtractionRecord(detailUrl),
          recordType: "retrieval_failure",
          sourceId: `failure:${sha(detailUrl)}`,
          detailUrl,
          reasonCode,
          httpStatus: httpStatus ?? null,
        },
      ],
    });
    addFieldCompletenessCounts(
      fieldCompletenessCounts,
      failedExtractionRecord(detailUrl),
    );
    artifactRefs.push(fixtureRef);
    sourceRecordRefs.push(recordRef);
    invalidSourceRecordRefs.push(recordRef);
    invalidReasonCodes[recordRef] = reasonCode;
    detailFailures.push({
      detailUrl,
      reasonCode,
      httpStatus: httpStatus ?? null,
    });
    logger({
      action: "discovery_detail_failed",
      sourceName: source.name,
      entityId: detailUrl,
      reasonCode,
      httpStatus: httpStatus ?? null,
      error: error?.message ?? String(error ?? reasonCode),
      evidenceRef: fixtureRef,
    });
  };
  for (const detailUrl of [...detailUrls].sort()) {
    let batch;
    try {
      batch = await client.fetchBatch([detailUrl], {
        sourceName: source.name,
        stage: "discovery_detail",
        entityId: detailUrl,
      });
    } catch (error) {
      captureDetailFailure({
        detailUrl,
        error,
        reasonCode: renderedBlockerReason(error),
        httpStatus: Number.isInteger(error.status) ? error.status : null,
      });
      continue;
    }
    const { result, error } = tinyfishResult(batch, detailUrl);
    if (error || !result) {
      captureDetailFailure({
        detailUrl,
        error:
          error ??
          new Error(`${source.name} discovery detail returned no result`),
        reasonCode: renderedBlockerReason(error),
        httpStatus: httpStatusOfProviderError(error),
      });
      continue;
    }
    let finalUrl;
    try {
      finalUrl = validateRenderedResult(source, detailUrl, result).finalUrl;
    } catch (validationError) {
      captureDetailFailure({
        detailUrl,
        error: validationError,
        reasonCode: "official_reference_invalid",
      });
      continue;
    }
    const listingRecord =
      detailListingRecords.get(detailUrl)?.record ??
      detailListingRecords.get(finalUrl)?.record ??
      null;
    let discovery;
    try {
      discovery = adapter.detail(result, source, finalUrl, { listingRecord });
    } catch (error) {
      captureDetailFailure({
        detailUrl,
        error,
        reasonCode: "layout_contract_changed",
      });
      continue;
    }
    const hash = sha(discovery.discoveryRecordId),
      retrievedAt = now();
    logger({
      action: "discovery_detail_parsed",
      sourceName: source.name,
      entityId: discovery.discoveryRecordId,
      hasTitle: Boolean(discovery.claims?.title),
      hasSchedule: Boolean(discovery.claims?.dateText),
      hasVenue: Boolean(discovery.claims?.venue),
      outboundLinks: discovery.outboundLinks?.length ?? 0,
      adapterReasonCode: discovery.reasonCode ?? null,
    });
    const responseRef = `raw/${source.adapterId}/discoveries/${hash}.response.json`,
      fixtureRef = `raw/${source.adapterId}/discoveries/${hash}.json`;
    discovery.evidenceRefs = [responseRef];
    writeJson(join(runDir, responseRef), {
      schemaVersion: "1.0",
      result,
      payloadHash: batch.payloadHash,
      retrievedAt,
    });
    const decision = await confirmDiscoveryRecord({
      discovery,
      registry,
      sourceMode: source.operatingMode,
      policyVersion: source.confirmation.policyVersion,
      directRecords: corroborationRecords.filter(
        (record) => record.sourceRole !== "discovery",
      ),
      editorialPeers: corroborationRecords.filter(
        (record) => record.sourceRole === "discovery",
      ),
      fetchAuthority: async (approved) => {
        const existing = captureIndex.reusable(approved.url);
        let authorityResult,
          alreadyCollected = Boolean(existing);
        if (existing)
          authorityResult = JSON.parse(
            readFileSync(join(runDir, existing.captureRef), "utf8"),
          );
        else {
          captureIndex.reserve(approved.url);
          const authorityBatch = await client.fetchBatch([approved.url], {
            sourceName: source.name,
            stage: "authority_confirmation",
            entityId: discovery.discoveryRecordId,
          });
          const selected = tinyfishResult(authorityBatch, approved.url);
          if (selected.error || !selected.result)
            throw new Error("Authority retrieval failed");
          const authorityFinalUrl = canonicalRenderedUrl(
            selected.result.final_url ??
              selected.result.finalUrl ??
              selected.result.url ??
              approved.url,
          );
          assertAuthorityUrlAllowed(registry, authorityFinalUrl);
          const completed = captureIndex.complete(approved.url, {
            payload: selected.result,
            payloadHash: authorityBatch.payloadHash,
            finalUrl: authorityFinalUrl,
          });
          authorityResult = selected.result;
          authorityRefs.push(completed.captureRef);
          alreadyCollected = false;
        }
        const canonicalUrl = canonicalRenderedUrl(
          authorityResult.final_url ??
            authorityResult.finalUrl ??
            authorityResult.url ??
            approved.url,
        );
        const parsed = parseAuthorityDetail(authorityResult, {
          source: { version: "1.0" },
          detailUrl: canonicalUrl,
        });
        const performances = parsed.performances.length
          ? parsed.performances
          : parsed.dateText
            ? [
                {
                  authorityOccurrenceId: `${approved.authorityId}:${canonicalUrl}#${parsed.dateText}`,
                  dateText: parsed.dateText,
                  timeText: parsed.timeText,
                },
              ]
            : [];
        return {
          authorityRecordId: `${approved.authorityId}:${canonicalUrl}`,
          canonicalUrl,
          title: parsed.title,
          dateText: parsed.dateText,
          venue: parsed.venue,
          claims: {
            title: parsed.title,
            dateText: parsed.dateText,
            timeText: parsed.timeText,
            venue: parsed.venue,
            address: parsed.address,
            description: parsed.description,
            category: parsed.category,
            price: parsed.price,
            organizer: parsed.organizer,
            availability: parsed.availability,
            url: parsed.officialUrl ?? canonicalUrl,
          },
          fieldCompleteness: parsed.fieldCompleteness,
          performances: performances.map((performance, index) => ({
            authorityOccurrenceId:
              performance.authorityOccurrenceId ??
              `${approved.authorityId}:${canonicalUrl}#${performance.startDateTime ?? index + 1}`,
            ...performance,
          })),
          alreadyCollected,
        };
      },
    });
    const eligibleDecision = [
      "authority_confirmed",
      "already_collected_authority",
      "direct_reused",
      "editorial_sufficient",
    ].includes(decision.decision);
    logger({
      action: "discovery_confirmation_decided",
      sourceName: source.name,
      entityId: discovery.discoveryRecordId,
      decision: decision.decision,
      evidenceLevel: decision.evidenceLevel ?? null,
      eligible: eligibleDecision,
    });
    const discoveryClaims = discovery.claims ?? {};
    const discoveryPerformances = Array.isArray(discovery.performances)
      ? discovery.performances
      : [];
    const claims = { ...discoveryClaims };
    for (const [fieldName, value] of Object.entries(
      decision.authorityClaims ?? {},
    ))
      if (value !== null && value !== undefined && value !== "")
        claims[fieldName] = value;
    const venue = claims.venue ?? null;
    const offMapSubtype = /secret|tba|to be announced/i.test(venue ?? "")
      ? "secret_tba"
      : /multiple|various venues|locations/i.test(venue ?? "")
        ? "multiple_locations"
        : "geometry_unavailable";
    Object.assign(discovery, {
      confirmationIds: [decision.confirmationId],
      terminalStatus: eligibleDecision
        ? decision.decision
        : decision.decision === "authority_fetch_failed"
          ? "authority_retrieval_failed"
          : decision.decision === "schedule_unverified" ||
              decision.decision.includes("review") ||
              decision.decision.includes("ambiguous") ||
              decision.decision.includes("conflict") ||
              decision.decision.includes("incomplete")
            ? "review"
            : "rejected",
      evidenceDecision: decision.decision,
      reasonCode: eligibleDecision ? null : decision.decision,
      sourceId: discovery.discoveryRecordId,
      title: claims.title,
      dateText: claims.dateText,
      timeText: claims.timeText,
      venue,
      address: claims.address ?? null,
      description: claims.description ?? null,
      category: claims.category ?? null,
      price: claims.price ?? null,
      organizer: claims.organizer ?? null,
      availability: claims.availability ?? "unknown",
      officialUrl: claims.url ?? discovery.detailUrl,
      scope: claims.scope ?? "Singapore",
      performances: discoveryPerformances,
      schedule: discoveryPerformances.length
        ? normalizeSchedule({
            kind: discoveryPerformances.length > 1 ? "recurring" : "exact",
            start: discoveryPerformances[0]?.startDateTime ?? null,
            end:
              discoveryPerformances.at(-1)?.endDateTime ??
              discoveryPerformances.at(-1)?.startDateTime ??
              null,
            displayText:
              claims.timeText && claims.dateText
                ? `${claims.dateText} · ${claims.timeText}`
                : (claims.dateText ?? claims.timeText ?? null),
            evidenceReasonCode: "editorial_detail_schedule_parsed",
          })
        : normalizeSchedule({
            kind: claims.dateText
              ? /anytime|choose|select/i.test(claims.dateText)
                ? "anytime"
                : "exact"
              : "unverified",
            displayText: claims.dateText ?? null,
          }),
      publicPlacement: venue ? "off_map" : "none",
      mappingStatus:
        venue && offMapSubtype === "geometry_unavailable"
          ? "pending_review"
          : venue
            ? "not_required"
            : "pending_review",
      offMapSubtype: venue ? offMapSubtype : null,
      lifecycleState: eligibleDecision ? "active" : "held",
      evidenceLevel:
        decision.evidenceLevel ??
        (eligibleDecision
          ? "direct_corroborated"
          : "editorial_evidence_incomplete"),
      primaryEvidenceId:
        decision.primaryEvidenceId ?? discovery.discoveryRecordId,
      sourceContributions: [
        {
          sourceRecordId: discovery.discoveryRecordId,
          sourceName: source.name,
          evidenceLevel: decision.evidenceLevel,
          freshness: "current",
          fields: Object.entries(discovery.fieldCompleteness ?? {})
            .filter(([, assessment]) => assessment.status === "present")
            .map(([field]) => field),
          evidenceRefs: discovery.evidenceRefs,
        },
      ],
    });
    if (decision.authorityFieldCompleteness)
      discovery.fieldCompleteness = {
        ...(discovery.fieldCompleteness ?? {}),
        ...Object.fromEntries(
          Object.entries(decision.authorityFieldCompleteness).filter(
            ([, assessment]) => assessment.status === "present",
          ),
        ),
      };
    addFieldCompletenessCounts(fieldCompletenessCounts, discovery);
    writeJson(join(runDir, fixtureRef), {
      schemaVersion: "1.0",
      runId: run.runId,
      createdAt: retrievedAt,
      source: {
        name: source.name,
        role: source.sourceRole,
        mode: source.operatingMode,
      },
      counts: { records: 1 },
      records: [discovery],
    });
    const decisionRef = `raw/${source.adapterId}/confirmations/${hash}.json`;
    writeJson(join(runDir, decisionRef), decision);
    artifactRefs.push(responseRef, fixtureRef, decisionRef);
    confirmationRefs.push(decisionRef);
    const recordRef = `${fixtureRef}#/records/0`;
    sourceRecordRefs.push(recordRef);
    processedSourceRecordRefs.push(recordRef);
    confirmationOutcomeCounts[decision.decision] =
      (confirmationOutcomeCounts[decision.decision] ?? 0) + 1;
  }
  const indexRef = "raw/authority/index.json";
  if (!artifactRefs.includes(indexRef)) artifactRefs.push(indexRef);
  return {
    status: detailFailures.length ? "blocked" : "success",
    sourceRole: "discovery",
    operatingMode: source.operatingMode,
    counts: {
      pages: pages.length,
      sourceRecordsReceived: sourceRecordRefs.length,
      invalidSourceRecords: invalidSourceRecordRefs.length,
      processedSourceRecords: processedSourceRecordRefs.length,
      discoveryRecordsReceived: sourceRecordRefs.length,
      occurrencesEmitted: processedSourceRecordRefs.length,
      excludedOccurrences: [...Object.entries(confirmationOutcomeCounts)]
        .filter(
          ([decision]) =>
            ![
              "authority_confirmed",
              "already_collected_authority",
              "direct_reused",
              "editorial_sufficient",
            ].includes(decision),
        )
        .reduce((sum, [, count]) => sum + count, 0),
      eligiblePreDedup: [
        "authority_confirmed",
        "already_collected_authority",
        "direct_reused",
        "editorial_sufficient",
      ].reduce(
        (sum, decision) => sum + (confirmationOutcomeCounts[decision] ?? 0),
        0,
      ),
      confirmationOutcomeCounts,
      fieldCompleteness: fieldCompletenessCounts,
      authorityCaptures: authorityRefs.length,
    },
    completion: {
      paginationComplete: true,
      pagesVisited: pages.map(({ ref }) => ref),
      sourceRecordsDiscovered: sourceRecordRefs.length,
      providerReportedTotal: null,
      derivedTotal: sourceRecordRefs.length,
      providerTotalEvidence: null,
      terminalEvidence: pages.at(-1)?.terminalEvidence,
      pageRecordCounts: pages.map(({ count }) => count),
      detailUrlsDiscovered: detailUrls.size,
      detailPagesCaptured: processedSourceRecordRefs.length,
      detailFailures: detailFailures.length,
      zeroResultConfirmed: detailUrls.size === 0,
    },
    sourceRecordRefs,
    invalidSourceRecordRefs,
    processedSourceRecordRefs,
    invalidReasonCodes,
    confirmationRefs,
    authorityRefs,
    artifactRefs,
    blockerReasonCode: detailFailures[0]?.reasonCode ?? null,
    httpStatus: detailFailures[0]?.httpStatus ?? null,
    error: detailFailures.length
      ? `${detailFailures.length} discovery detail retrievals were isolated`
      : null,
  };
}

export async function collectRenderedSource({
  runDir,
  run,
  source,
  renderedClient = null,
  listingAdmission = null,
  listingCapture = null,
  detailCaptures = null,
  now = () => new Date().toISOString(),
  logger = () => {},
  corroborationRecords = [],
}) {
  const adapter = renderedAdapterFor(source.adapterId);
  if (!adapter)
    return {
      status: "blocked",
      blockerReasonCode: "adapter_missing",
      error: `No rendered adapter for ${source.adapterId}`,
    };
  let client = renderedClient;
  let admission = null;
  try {
    if (source.adapterId === "time-out-singapore-discovery-v1")
      admission =
        listingAdmission ??
        createTimeOutListingAdmission({
          ...source.directHtml,
          officialDomains: source.officialDomains,
          logger,
        });
    if (!client) {
      const fallbackClient = createTinyfishFetchClient({
        ...source.retrieval,
        logger,
      });
      const directBounds = source.directHtml;
      client = directBounds?.enabled
        ? createLayeredDetailFetchClient({
            directClient: createDirectHtmlFetchClient({
              ...directBounds,
              officialDomains: source.officialDomains,
              logger,
            }),
            fallbackClient,
            logger,
          })
        : fallbackClient;
    }
  } catch (error) {
    return {
      status: "blocked",
      blockerReasonCode: error.code ?? "retrieval_policy_invalid",
      error: error.message,
    };
  }
  const slug = source.adapterId.replace(/-v\d+$/, ""),
    artifactRefs = [],
    pages = [],
    surfaceOutcomes = [],
    detailUrls = new Set(),
    detailListingRecords = new Map(),
    listingRecords = [],
    fieldCompletenessCounts = {};
  let listingAppearances = 0;
  const recordSurfaceFailure = (pageUrl, reasonCode, error, extras = {}) => {
    const outcome = {
      listingSurface: canonicalRenderedUrl(pageUrl),
      status: "blocked",
      appearances: extras.appearances ?? 0,
      uniquePointers: extras.uniquePointers ?? 0,
      newUniquePointers: extras.newUniquePointers ?? 0,
      duplicatesCollapsed: extras.duplicatesCollapsed ?? 0,
      reasonCode,
      httpStatus: extras.httpStatus ?? httpStatusOfProviderError(error),
      evidenceRef: extras.evidenceRef ?? null,
      error: error?.message ?? String(error),
    };
    surfaceOutcomes.push(outcome);
    logger({
      action: "listing_surface_blocked",
      sourceName: source.name,
      listingSurface: outcome.listingSurface,
      reasonCode,
      httpStatus: outcome.httpStatus,
    });
    return outcome;
  };
  const listingQueue = [
    ...new Map(
      [source.listing.url, ...asArray(source.listing.urls)].map((url) => [
        canonicalRenderedUrl(url),
        url,
      ]),
    ).values(),
  ];
  const queuedListingUrls = new Set(listingQueue.map(canonicalRenderedUrl)),
    visitedListingUrls = new Set(),
    nextListingPages = new Map();
  for (
    let pageIndex = 1;
    pageIndex <= source.listing.paginationCeiling && listingQueue.length;
    pageIndex += 1
  ) {
    const pageUrl = listingQueue.shift();
    visitedListingUrls.add(canonicalRenderedUrl(pageUrl));
    logger({
      action: "listing_surface_started",
      sourceName: source.name,
      pageIndex,
      listingSurface: pageUrl,
      remainingSurfaces: listingQueue.length,
    });
    let batch;
    let admittedListing = null;
    try {
      if (admission) admittedListing = await admission.validate(pageUrl);
      if (pageIndex === 1 && listingCapture?.result) {
        batch = {
          results: [listingCapture.result],
          errors: [],
          payloadHash:
            listingCapture.payloadHash ??
            sha(JSON.stringify(listingCapture.result)),
        };
        logger({
          action: "listing_capture_reused",
          sourceName: source.name,
          pageIndex,
          requestedUrl: pageUrl,
          payloadHash: batch.payloadHash,
        });
      } else {
        batch = await client.fetchBatch([pageUrl], {
          sourceName: source.name,
          stage: "listing",
          pageIndex,
          requestOptions: source.listing.retrieval,
        });
      }
    } catch (error) {
      recordSurfaceFailure(pageUrl, renderedBlockerReason(error), error);
      continue;
    }
    const { result, error } = tinyfishResult(batch, pageUrl);
    if (error || !result) {
      recordSurfaceFailure(
        pageUrl,
        renderedBlockerReason(error),
        error ??
          new Error(`${source.name} listing retrieval returned no result`),
        { httpStatus: httpStatusOfProviderError(error) },
      );
      continue;
    }
    try {
      const reference = validateRenderedResult(source, pageUrl, result);
      if (
        admittedListing?.finalUrl &&
        canonicalRenderedUrl(reference.finalUrl) !==
          canonicalRenderedUrl(admittedListing.finalUrl)
      )
        throw new Error(
          "Time Out rendered destination differs from its admitted redirect target",
        );
    } catch (validationError) {
      recordSurfaceFailure(
        pageUrl,
        "official_reference_invalid",
        validationError,
      );
      continue;
    }
    const pageRef = `raw/${slug}/listings/page-${String(pageIndex).padStart(4, "0")}.json`;
    writeJson(join(runDir, pageRef), {
      schemaVersion: "1.0",
      requestedUrl: pageUrl,
      payloadHash: batch.payloadHash,
      result,
    });
    artifactRefs.push(pageRef);
    const parsed = adapter.listing(result, source, pageUrl, {
      runWindow: run.window,
    });
    const uniqueBefore = detailUrls.size + listingRecords.length;
    for (const detailUrl of parsed.detailUrls) detailUrls.add(detailUrl);
    for (const item of asArray(parsed.detailItems)) {
      const canonicalUrl = canonicalRenderedUrl(item.url);
      detailUrls.add(canonicalUrl);
      const prior = detailListingRecords.get(canonicalUrl);
      detailListingRecords.set(canonicalUrl, {
        record: {
          ...item.record,
          ...Object.fromEntries(
            Object.entries(prior?.record ?? {}).filter(
              ([, value]) => value != null,
            ),
          ),
        },
        referenceKind:
          prior?.referenceKind ?? item.referenceKind ?? "source_detail",
        listingRef: prior?.listingRef ?? pageRef,
      });
    }
    for (const record of asArray(parsed.records))
      listingRecords.push({ record, listingRef: pageRef, listingUrl: pageUrl });
    const appearances =
      parsed.appearances ??
      parsed.detailUrls.length +
        asArray(parsed.detailItems).length +
        asArray(parsed.records).length;
    listingAppearances += appearances;
    const uniquePointers =
        new Set([
          ...parsed.detailUrls,
          ...asArray(parsed.detailItems).map(({ url }) => url),
        ]).size + asArray(parsed.records).length,
      newUniquePointers =
        detailUrls.size + listingRecords.length - uniqueBefore,
      duplicatesCollapsed = Math.max(0, appearances - newUniquePointers);
    pages.push({
      ref: pageRef,
      count:
        new Set([
          ...parsed.detailUrls,
          ...asArray(parsed.detailItems).map(({ url }) => url),
        ]).size + asArray(parsed.records).length,
      terminalEvidence: parsed.evidence,
      zeroResultConfirmed: parsed.zeroResultConfirmed === true,
    });
    logger({
      action: "listing_parsed",
      sourceName: source.name,
      pageIndex,
      listingSurface: pageUrl,
      listingAppearances: appearances,
      detailUrls: parsed.detailUrls.length,
      detailItems: asArray(parsed.detailItems).length,
      listingRecords: asArray(parsed.records).length,
      terminalEvidence: parsed.evidence,
    });
    const discoveredListingUrls = [
      ...asArray(parsed.listingUrls),
      ...(!parsed.complete && parsed.nextUrl ? [parsed.nextUrl] : []),
    ];
    if (!parsed.complete && !parsed.nextUrl) {
      recordSurfaceFailure(
        pageUrl,
        "pagination_inaccessible",
        new Error(
          `${source.name} listing pagination did not reach a terminal state`,
        ),
        {
          appearances,
          uniquePointers,
          newUniquePointers,
          duplicatesCollapsed,
          evidenceRef: pageRef,
        },
      );
      continue;
    }
    if (!parsed.complete) {
      const current = canonicalRenderedUrl(pageUrl);
      const next = canonicalRenderedUrl(parsed.nextUrl);
      let successor = next;
      while (successor && successor !== current)
        successor = nextListingPages.get(successor);
      if (successor === current) {
        recordSurfaceFailure(
          pageUrl,
          "pagination_inaccessible",
          new Error(
            `${source.name} listing pagination contains a next-page cycle`,
          ),
          {
            appearances,
            uniquePointers,
            newUniquePointers,
            duplicatesCollapsed,
            evidenceRef: pageRef,
          },
        );
        continue;
      }
      nextListingPages.set(current, next);
    }
    let discoveredReferenceInvalid = null;
    for (const discoveredUrl of discoveredListingUrls) {
      let canonicalUrl;
      try {
        canonicalUrl = canonicalRenderedUrl(discoveredUrl);
        validateOfficialReference(source, canonicalUrl, {
          ok: true,
          status: 200,
          url: canonicalUrl,
        });
      } catch (validationError) {
        discoveredReferenceInvalid = validationError;
        continue;
      }
      if (
        visitedListingUrls.has(canonicalUrl) ||
        queuedListingUrls.has(canonicalUrl)
      )
        continue;
      listingQueue.push(canonicalUrl);
      queuedListingUrls.add(canonicalUrl);
      logger({
        action: "listing_surface_queued",
        sourceName: source.name,
        pageIndex,
        listingSurface: canonicalUrl,
        discoveredFrom: pageUrl,
      });
    }
    if (discoveredReferenceInvalid)
      recordSurfaceFailure(
        pageUrl,
        "official_reference_invalid",
        discoveredReferenceInvalid,
        {
          appearances,
          uniquePointers,
          newUniquePointers,
          duplicatesCollapsed,
          evidenceRef: pageRef,
        },
      );
    else {
      surfaceOutcomes.push({
        listingSurface: canonicalRenderedUrl(pageUrl),
        status: "success",
        appearances,
        uniquePointers,
        newUniquePointers,
        duplicatesCollapsed,
        reasonCode: null,
        httpStatus: null,
        evidenceRef: pageRef,
      });
      logger({
        action: "listing_surface_complete",
        sourceName: source.name,
        listingSurface: canonicalRenderedUrl(pageUrl),
        listingAppearances: appearances,
        uniquePointers,
        newUniquePointers,
        duplicatesCollapsed,
        evidenceRef: pageRef,
      });
    }
  }
  while (listingQueue.length)
    recordSurfaceFailure(
      listingQueue.shift(),
      "pagination_inaccessible",
      new Error(
        `${source.name} listing surfaces exceeded the configured ceiling`,
      ),
    );
  const surfaceFailures = surfaceOutcomes.filter(
    ({ status }) => status === "blocked",
  );
  const surfaceAccounting = {
    listingAppearances,
    uniqueSourcePointers: detailUrls.size + listingRecords.length,
    listingDuplicatesCollapsed: Math.max(
      0,
      listingAppearances - detailUrls.size - listingRecords.length,
    ),
  };
  const attachSurfaceAccounting = (result) => ({
    ...result,
    counts: { ...result.counts, ...surfaceAccounting },
    completion: { ...result.completion, surfaceOutcomes },
  });
  if (surfaceFailures.length) {
    const first = surfaceFailures[0];
    return {
      status: source.operatingMode === "pilot" ? "pilot_failed" : "blocked",
      sourceRole: source.sourceRole,
      operatingMode: source.operatingMode,
      blockerReasonCode: first.reasonCode,
      httpStatus: first.httpStatus,
      error: `${surfaceFailures.length} of ${surfaceOutcomes.length} listing surfaces blocked; first: ${first.error}`,
      counts: { pages: pages.length, ...surfaceAccounting },
      completion: {
        paginationComplete: false,
        pagesVisited: pages.map(({ ref }) => ref),
        surfaceOutcomes,
      },
      artifactRefs,
    };
  }
  if (
    detailUrls.size === 0 &&
    listingRecords.length === 0 &&
    pages.at(-1)?.zeroResultConfirmed !== true
  ) {
    return {
      status: "blocked",
      blockerReasonCode: "layout_contract_changed",
      error: `${source.name} listing exposed no detail records and no explicit zero-result evidence`,
    };
  }
  const expansionInvalidRecordRefs = [],
    expansionInvalidReasonCodes = {};
  if (adapter.detailLinks && detailUrls.size > 0) {
    const expanded = new Set();
    for (const seedUrl of [...detailUrls].sort()) {
      let batch;
      try {
        batch = await client.fetchBatch([seedUrl], {
          sourceName: source.name,
          stage: "detail_index",
          entityId: seedUrl,
        });
      } catch (error) {
        return {
          status: "blocked",
          blockerReasonCode: renderedBlockerReason(error),
          error: error.message,
        };
      }
      const { result, error } = tinyfishResult(batch, seedUrl);
      const seedRef = `raw/${slug}/detail-index/${sha(seedUrl)}.json`;
      writeJson(join(runDir, seedRef), {
        schemaVersion: "1.0",
        requestedUrl: seedUrl,
        payloadHash: batch.payloadHash,
        seed: { url: seedUrl, result: result ?? null, error: error ?? null },
      });
      artifactRefs.push(seedRef);
      const seedRecordRef = `${seedRef}#/seed`;
      if (error || !result) {
        expansionInvalidRecordRefs.push(seedRecordRef);
        expansionInvalidReasonCodes[seedRecordRef] = "detail_index_unavailable";
        continue;
      }
      try {
        validateRenderedResult(source, seedUrl, result);
      } catch (validationError) {
        return {
          status: "blocked",
          blockerReasonCode: "official_reference_invalid",
          error: validationError.message,
        };
      }
      const occurrenceLinks = adapter.detailLinks(result, source, seedUrl);
      if (!occurrenceLinks.length) {
        expansionInvalidRecordRefs.push(seedRecordRef);
        expansionInvalidReasonCodes[seedRecordRef] = "missing_occurrence_link";
        continue;
      }
      for (const detailUrl of occurrenceLinks) expanded.add(detailUrl);
    }
    if (expanded.size === 0)
      return {
        status: "blocked",
        blockerReasonCode: "layout_contract_changed",
        error: `${source.name} detail indexes exposed no occurrence links`,
      };
    detailUrls.clear();
    for (const detailUrl of expanded) detailUrls.add(detailUrl);
  }
  if (source.sourceRole === "discovery")
    return attachSurfaceAccounting(
      await collectDiscoveryDetails({
        runDir,
        run,
        source,
        adapter,
        client,
        pages,
        detailUrls,
        detailListingRecords,
        artifactRefs,
        now,
        logger,
        corroborationRecords,
      }),
    );
  const sourceRecordRefs = [...expansionInvalidRecordRefs],
    invalidSourceRecordRefs = [...expansionInvalidRecordRefs],
    processedSourceRecordRefs = [],
    invalidReasonCodes = { ...expansionInvalidReasonCodes };
  const occurrences = occurrenceAccounting(run.window.start);
  const detailFailures = [];
  const captureDetailFailure = ({
    detailUrl,
    error,
    reasonCode,
    httpStatus = null,
  }) => {
    const retrievedAt = now();
    const fixtureRef = `raw/${slug}/details/${sha(detailUrl)}.json`;
    const recordRef = `${fixtureRef}#/records/0`;
    writeJson(join(runDir, fixtureRef), {
      schemaVersion: "1.0",
      runId: run.runId,
      createdAt: retrievedAt,
      source: {
        name: source.name,
        role: source.sourceRole,
        mode: source.operatingMode,
      },
      counts: { records: 1 },
      records: [
        {
          ...failedExtractionRecord(detailUrl),
          recordType: "retrieval_failure",
          sourceId: `failure:${sha(detailUrl)}`,
          detailUrl,
          reasonCode,
          httpStatus,
        },
      ],
    });
    addFieldCompletenessCounts(
      fieldCompletenessCounts,
      failedExtractionRecord(detailUrl),
    );
    artifactRefs.push(fixtureRef);
    sourceRecordRefs.push(recordRef);
    invalidSourceRecordRefs.push(recordRef);
    invalidReasonCodes[recordRef] = reasonCode;
    detailFailures.push({ detailUrl, reasonCode, httpStatus });
    logger({
      action: "detail_failed",
      sourceName: source.name,
      entityId: detailUrl,
      reasonCode,
      httpStatus,
      error: error?.message ?? String(error ?? reasonCode),
      evidenceRef: fixtureRef,
    });
  };
  const captureOutboundListingFallback = ({
    detailUrl,
    listingEvidence,
    batch,
    result = null,
    error = null,
    reasonCode,
  }) => {
    const hash = sha(detailUrl),
      retrievedAt = now();
    const responseRef = `raw/${slug}/details/${hash}.outbound-fallback.response.json`;
    const fixtureRef = `raw/${slug}/details/${hash}.json`;
    const officialReferenceRef = `raw/${slug}/details/${hash}.listing-official.json`;
    const listingUrl = canonicalRenderedUrl(source.listing.url);
    writeJson(join(runDir, responseRef), {
      schemaVersion: "1.0",
      requestedUrl: detailUrl,
      result,
      error,
      payloadHash: batch?.payloadHash ?? null,
      reasonCode,
    });
    writeJson(join(runDir, officialReferenceRef), {
      schemaVersion: "1.0",
      requestedUrl: listingUrl,
      finalUrl: listingUrl,
      status: 200,
      contentHash: listingEvidence.record.rawDocumentHash,
      retrievedAt,
    });
    const fixture = applyEventFieldCompleteness(
      {
        ...listingEvidence.record,
        detailUrl,
        ...sourceRecordProvenance({
          run,
          source,
          retrievedAt,
          listingRef: listingEvidence.listingRef,
          responseRef,
          officialReferenceRef,
          officialReference: {
            requestedUrl: listingUrl,
            finalUrl: listingUrl,
            status: 200,
          },
          detailUrl,
        }),
      },
      {
        evidenceHash: listingEvidence.record.rawDocumentHash,
        evidenceRef: listingEvidence.listingRef,
        extractionFailed: true,
      },
    );
    writeJson(join(runDir, fixtureRef), {
      schemaVersion: "1.0",
      runId: run.runId,
      createdAt: retrievedAt,
      source: {
        name: source.name,
        role: source.sourceRole,
        mode: source.operatingMode,
      },
      counts: { records: 1 },
      records: [fixture],
    });
    artifactRefs.push(responseRef, officialReferenceRef, fixtureRef);
    const recordRef = `${fixtureRef}#/records/0`;
    sourceRecordRefs.push(recordRef);
    processedSourceRecordRefs.push(recordRef);
    occurrences.add(fixture);
    addFieldCompletenessCounts(fieldCompletenessCounts, fixture);
    logger({
      action: "detail_outbound_fallback_applied",
      sourceName: source.name,
      entityId: detailUrl,
      reasonCode,
      listingRef: listingEvidence.listingRef,
      responseRef,
    });
  };
  if (listingRecords.length) {
    const retrievedAt = now(),
      listingDetailUrl = canonicalRenderedUrl(source.listing.url),
      listingHash = sha(listingDetailUrl);
    const fixtureRef = `raw/${slug}/details/${listingHash}.json`,
      officialReferenceRef = `raw/${slug}/details/${listingHash}.official.json`;
    writeJson(join(runDir, officialReferenceRef), {
      schemaVersion: "1.0",
      requestedUrl: source.listing.url,
      finalUrl: source.listing.url,
      status: 200,
      contentHash: sha(
        JSON.stringify(
          listingRecords.map(({ record }) => record.rawDocumentHash),
        ),
      ),
      retrievedAt,
    });
    artifactRefs.push(officialReferenceRef);
    const fixtures = listingRecords.map(({ record, listingRef, listingUrl }) =>
      applyEventFieldCompleteness(
        {
          ...record,
          detailUrl: canonicalRenderedUrl(listingUrl),
          ...sourceRecordProvenance({
            run,
            source,
            retrievedAt,
            listingRef,
            responseRef: listingRef,
            officialReferenceRef,
            officialReference: {
              requestedUrl: listingUrl,
              finalUrl: listingUrl,
              status: 200,
            },
            detailUrl: canonicalRenderedUrl(listingUrl),
          }),
        },
        {
          evidenceHash: record.rawDocumentHash,
          evidenceRef: listingRef,
        },
      ),
    );
    writeJson(join(runDir, fixtureRef), {
      schemaVersion: "1.0",
      runId: run.runId,
      createdAt: retrievedAt,
      source: {
        name: source.name,
        role: source.sourceRole,
        mode: source.operatingMode,
      },
      counts: { records: fixtures.length },
      records: fixtures,
    });
    artifactRefs.push(fixtureRef);
    fixtures.forEach((fixture, index) => {
      addFieldCompletenessCounts(fieldCompletenessCounts, fixture);
      const recordRef = `${fixtureRef}#/records/${index}`;
      sourceRecordRefs.push(recordRef);
      if (!fixture.sourceId || !fixture.title) {
        invalidSourceRecordRefs.push(recordRef);
        invalidReasonCodes[recordRef] = !fixture.sourceId
          ? "missing_stable_identity"
          : "missing_title";
      } else {
        processedSourceRecordRefs.push(recordRef);
        occurrences.add(fixture);
      }
    });
    logger({
      action: "listing_records_captured",
      sourceName: source.name,
      records: fixtures.length,
      fixtureRef,
    });
  }
  for (const detailUrl of [...detailUrls].sort()) {
    const listingEvidence = detailListingRecords.get(detailUrl) ?? null;
    let batch;
    try {
      const savedCapture =
        detailCaptures instanceof Map
          ? detailCaptures.get(detailUrl)
          : detailCaptures?.[detailUrl];
      if (savedCapture) {
        batch = {
          results: savedCapture.result ? [savedCapture.result] : [],
          errors: savedCapture.error ? [savedCapture.error] : [],
          payloadHash:
            savedCapture.payloadHash ?? sha(JSON.stringify(savedCapture)),
        };
        logger({
          action: "detail_capture_reused",
          sourceName: source.name,
          entityId: detailUrl,
          payloadHash: batch.payloadHash,
        });
      } else {
        batch = await client.fetchBatch([detailUrl], {
          sourceName: source.name,
          stage: "detail",
          entityId: detailUrl,
        });
      }
    } catch (error) {
      if (listingEvidence?.referenceKind === "authoritative_listing_outbound") {
        captureOutboundListingFallback({
          detailUrl,
          listingEvidence,
          batch: null,
          error: {
            code: renderedBlockerReason(error),
            message: error.message,
          },
          reasonCode: renderedBlockerReason(error),
        });
        continue;
      }
      captureDetailFailure({
        detailUrl,
        error,
        reasonCode: renderedBlockerReason(error),
        httpStatus: Number.isInteger(error.status) ? error.status : null,
      });
      continue;
    }
    const { result, error } = tinyfishResult(batch, detailUrl);
    if (error || !result) {
      if (listingEvidence?.referenceKind === "authoritative_listing_outbound") {
        captureOutboundListingFallback({
          detailUrl,
          listingEvidence,
          batch,
          result,
          error,
          reasonCode: renderedBlockerReason(error),
        });
        continue;
      }
      captureDetailFailure({
        detailUrl,
        error:
          error ??
          new Error(`${source.name} detail retrieval returned no result`),
        reasonCode: "source_unavailable",
        httpStatus: httpStatusOfProviderError(error),
      });
      continue;
    }
    const finalUrl = canonicalRenderedUrl(
      result.final_url ?? result.finalUrl ?? result.url ?? detailUrl,
    );
    try {
      const validator =
        listingEvidence?.referenceKind === "authoritative_listing_outbound"
          ? validateAuthoritativeListingOutboundReference
          : (requestedUrl, response) =>
              validateOfficialReference(source, requestedUrl, response);
      validator(detailUrl, { ok: true, status: 200, url: finalUrl });
    } catch (validationError) {
      if (listingEvidence?.referenceKind === "authoritative_listing_outbound") {
        captureOutboundListingFallback({
          detailUrl,
          listingEvidence,
          batch,
          result,
          reasonCode: "official_reference_invalid",
        });
        continue;
      }
      captureDetailFailure({
        detailUrl,
        error: validationError,
        reasonCode: "official_reference_invalid",
      });
      continue;
    }
    const finalListingEvidence =
      listingEvidence ?? detailListingRecords.get(finalUrl) ?? null;
    const listingRecord = finalListingEvidence?.record ?? null;
    let fixtures;
    try {
      fixtures = adapter.details
        ? adapter.details(result, source, finalUrl, { listingRecord })
        : [adapter.detail(result, source, finalUrl, { listingRecord })];
    } catch (error) {
      captureDetailFailure({
        detailUrl,
        error,
        reasonCode: "layout_contract_changed",
      });
      continue;
    }
    const hash = sha(finalUrl),
      retrievedAt = now();
    const responseRef = `raw/${slug}/details/${hash}.response.json`,
      fixtureRef = `raw/${slug}/details/${hash}.json`,
      officialReferenceRef = `raw/${slug}/details/${hash}.official.json`;
    writeJson(join(runDir, responseRef), {
      schemaVersion: "1.0",
      result,
      payloadHash: batch.payloadHash,
    });
    writeJson(join(runDir, officialReferenceRef), {
      schemaVersion: "1.0",
      requestedUrl: detailUrl,
      finalUrl,
      status: 200,
      contentHash: sha(
        JSON.stringify(fixtures.map(({ rawDocumentHash }) => rawDocumentHash)),
      ),
      retrievedAt,
    });
    for (const fixture of fixtures)
      Object.assign(
        fixture,
        sourceRecordProvenance({
          run,
          source,
          retrievedAt,
          listingRef:
            finalListingEvidence?.listingRef ??
            pages.find(({ ref }) => ref)?.ref,
          responseRef,
          officialReferenceRef,
          officialReference: { requestedUrl: detailUrl, finalUrl, status: 200 },
          detailUrl: finalUrl,
        }),
      );
    writeJson(join(runDir, fixtureRef), {
      schemaVersion: "1.0",
      runId: run.runId,
      createdAt: retrievedAt,
      source: {
        name: source.name,
        role: source.sourceRole,
        mode: source.operatingMode,
      },
      counts: { records: fixtures.length },
      records: fixtures,
    });
    artifactRefs.push(responseRef, officialReferenceRef, fixtureRef);
    fixtures.forEach((fixture, index) => {
      addFieldCompletenessCounts(fieldCompletenessCounts, fixture);
      const recordRef = `${fixtureRef}#/records/${index}`;
      sourceRecordRefs.push(recordRef);
      if (fixture.listingFallbackFields?.length)
        logger({
          action: "detail_listing_fallback_applied",
          sourceName: source.name,
          entityId: finalUrl,
          fields: fixture.listingFallbackFields,
        });
      if (!fixture.sourceId || !fixture.title) {
        invalidSourceRecordRefs.push(recordRef);
        invalidReasonCodes[recordRef] = !fixture.sourceId
          ? "missing_stable_identity"
          : "missing_title";
      } else {
        processedSourceRecordRefs.push(recordRef);
        occurrences.add(fixture);
      }
    });
  }
  return attachSurfaceAccounting({
    status: detailFailures.length ? "blocked" : "success",
    sourceRole: source.sourceRole,
    operatingMode: source.operatingMode,
    counts: {
      pages: pages.length,
      sourceRecordsReceived: sourceRecordRefs.length,
      invalidSourceRecords: invalidSourceRecordRefs.length,
      processedSourceRecords: processedSourceRecordRefs.length,
      ...occurrences.counts(),
      fieldCompleteness: fieldCompletenessCounts,
    },
    completion: {
      paginationComplete: true,
      pagesVisited: pages.map(({ ref }) => ref),
      sourceRecordsDiscovered: sourceRecordRefs.length,
      providerReportedTotal: null,
      derivedTotal: sourceRecordRefs.length,
      providerTotalEvidence: null,
      terminalEvidence: pages.at(-1)?.terminalEvidence,
      pageRecordCounts: pages.map(({ count }) => count),
      detailUrlsDiscovered: detailUrls.size + (listingRecords.length ? 1 : 0),
      detailPagesCaptured: new Set(
        processedSourceRecordRefs.map((ref) => ref.split("#")[0]),
      ).size,
      detailFailures: detailFailures.length,
      zeroResultConfirmed:
        detailUrls.size === 0 && listingRecords.length === 0
          ? pages.at(-1)?.zeroResultConfirmed === true
          : false,
    },
    sourceRecordRefs,
    invalidSourceRecordRefs,
    processedSourceRecordRefs,
    invalidReasonCodes,
    artifactRefs,
    blockerReasonCode: detailFailures[0]?.reasonCode ?? null,
    httpStatus: detailFailures[0]?.httpStatus ?? null,
    error: detailFailures.length
      ? `${detailFailures.length} detail retrievals were isolated`
      : null,
  });
}

export async function collectSource({
  runDir,
  run,
  source,
  transport = defaultTransport,
  renderedClient = null,
  logger = () => {},
  now = () => new Date().toISOString(),
  paginationCeiling = 50,
  requestPolicy = {},
  corroborationRecords = [],
}) {
  try {
    validateSourcePolicy(source);
  } catch (error) {
    return {
      status: "blocked",
      blockerReasonCode: "provider_policy_invalid",
      error: error.message,
    };
  }
  if (source.retrieval?.providerId === "tinyfish-fetch")
    return collectRenderedSource({
      runDir,
      run,
      source,
      renderedClient,
      logger,
      now,
      corroborationRecords,
    });
  const resilientTransport = async (request) =>
    (await requestWithRetry(transport, request, requestPolicy)).response;
  const slug = source.adapterId.split("-")[0];
  const pages = [],
    listings = [];
  let providerTotal = null,
    pageTotal = null;
  for (let pageIndex = 1; pageIndex <= paginationCeiling; pageIndex += 1) {
    let response;
    try {
      response = await resilientTransport(
        requestForListing(source, run.window, pageIndex),
      );
    } catch (error) {
      return {
        status: "blocked",
        blockerReasonCode: "source_unavailable",
        error: `${source.name} listing page ${pageIndex} request failed after ${error.attempts} attempts`,
      };
    }
    if (!response.ok || !response.body)
      return {
        status: "blocked",
        blockerReasonCode: response.ok
          ? "layout_contract_changed"
          : externalBlockerCodeForStatus(response.status),
        httpStatus: response.status,
        error: response.ok
          ? `${source.name} listing returned no JSON body`
          : `${source.name} listing returned HTTP ${response.status}`,
      };
    const pageRef = `raw/${slug}/listings/page-${String(pageIndex).padStart(4, "0")}.json`;
    writeJson(join(runDir, pageRef), response.body);
    const records = pointer(response.body, source.listing.recordsPointer);
    const total = pointer(response.body, source.listing.totalPointer);
    if (!Array.isArray(records) || !Number.isInteger(total))
      return {
        status: "blocked",
        blockerReasonCode: "layout_contract_changed",
        error: `${source.name} listing response no longer matches configured pointers`,
      };
    if (providerTotal === null) providerTotal = total;
    else if (providerTotal !== total)
      return {
        status: "blocked",
        blockerReasonCode: "layout_contract_changed",
        error: `${source.name} provider total changed during pagination`,
      };
    pages.push({ ref: pageRef, count: records.length });
    listings.push(
      ...records.map((record, index) => ({
        record,
        pageIndex,
        listingRef: `${pageRef}#${source.listing.recordsPointer}/${index}`,
      })),
    );
    const reportedPageTotal = source.listing.pageTotalPointer
      ? pointer(response.body, source.listing.pageTotalPointer)
      : Math.ceil(total / source.listing.pageSize);
    if (
      !Number.isInteger(reportedPageTotal) ||
      reportedPageTotal < (total === 0 ? 0 : 1) ||
      (pageTotal !== null && pageTotal !== reportedPageTotal)
    )
      return {
        status: "blocked",
        blockerReasonCode: "layout_contract_changed",
        error: `${source.name} provider page count is invalid or changed during pagination`,
      };
    pageTotal = reportedPageTotal;
    if (pageIndex >= pageTotal) break;
  }
  if (pages.length < pageTotal || listings.length !== providerTotal)
    return {
      status: "blocked",
      blockerReasonCode: "pagination_inaccessible",
      error: `${source.name} pagination returned ${listings.length} of ${providerTotal} records`,
    };

  const artifactRefs = pages.map(({ ref }) => ref),
    sourceRecordRefs = [],
    invalidSourceRecordRefs = [],
    processedSourceRecordRefs = [],
    invalidReasonCodes = {},
    fieldCompletenessCounts = {};
  const seenDetailUrls = new Set();
  const occurrences = occurrenceAccounting(run.window.start);
  const detailFailures = [];
  const recordDetailFailure = (
    listingRef,
    detailUrl,
    reasonCode,
    httpStatus = null,
    message = null,
  ) => {
    sourceRecordRefs.push(listingRef);
    invalidSourceRecordRefs.push(listingRef);
    invalidReasonCodes[listingRef] = reasonCode;
    detailFailures.push({ reasonCode, httpStatus, message });
    logger({
      action: "detail_failed",
      stage: "detail",
      entityId: detailUrl,
      reasonCode,
      httpStatus,
      error: message,
      evidenceRef: listingRef,
    });
  };
  for (const listing of listings) {
    const detailUrl = detailUrlForListing(source, listing.record);
    if (detailUrl.invalid) {
      sourceRecordRefs.push(listing.listingRef);
      invalidSourceRecordRefs.push(listing.listingRef);
      invalidReasonCodes[listing.listingRef] = detailUrl.invalid;
      continue;
    }
    if (seenDetailUrls.has(detailUrl.publicUrl)) {
      sourceRecordRefs.push(listing.listingRef);
      invalidSourceRecordRefs.push(listing.listingRef);
      invalidReasonCodes[listing.listingRef] = "duplicate_detail_url";
      continue;
    }
    seenDetailUrls.add(detailUrl.publicUrl);
    let detail;
    try {
      detail = await requestDetail(
        source,
        listing.record,
        resilientTransport,
        detailUrl.publicUrl,
      );
    } catch (error) {
      recordDetailFailure(
        listing.listingRef,
        detailUrl.publicUrl,
        "source_unavailable",
        null,
        `detail request failed after ${error.attempts} attempts`,
      );
      continue;
    }
    if (detail.blocked) {
      recordDetailFailure(
        listing.listingRef,
        detailUrl.publicUrl,
        detail.blocked.reasonCode,
        detail.blocked.httpStatus,
        detail.blocked.message,
      );
      continue;
    }
    if (detail.invalid) {
      sourceRecordRefs.push(listing.listingRef);
      invalidSourceRecordRefs.push(listing.listingRef);
      invalidReasonCodes[listing.listingRef] = detail.invalid;
      continue;
    }
    if (!detail.response.ok || !detail.response.body) {
      recordDetailFailure(
        listing.listingRef,
        detailUrl.publicUrl,
        detail.response.ok
          ? "layout_contract_changed"
          : externalBlockerCodeForStatus(detail.response.status),
        detail.response.status,
        detail.response.ok
          ? "detail response returned no JSON body"
          : `detail returned HTTP ${detail.response.status}`,
      );
      continue;
    }
    let officialReference;
    try {
      officialReference = validateOfficialReference(
        source,
        detail.publicUrl,
        detail.officialResponse,
      );
    } catch (error) {
      recordDetailFailure(
        listing.listingRef,
        detailUrl.publicUrl,
        "official_reference_invalid",
        null,
        error.message,
      );
      continue;
    }
    const rawDetail = pointer(detail.response.body, source.detail.dataPointer);
    if (
      !rawDetail ||
      typeof rawDetail !== "object" ||
      Array.isArray(rawDetail)
    ) {
      recordDetailFailure(
        listing.listingRef,
        detailUrl.publicUrl,
        "layout_contract_changed",
        detail.response.status,
        "detail response no longer matches the configured JSON pointer",
      );
      continue;
    }
    const fixture =
      source.adapterId === "catch-official-listing-v1"
        ? mapCatchDetail(
            rawDetail,
            listing.record,
            detail.publicUrl,
            listing.pageIndex,
            null,
          )
        : mapSisticDetail(
            rawDetail,
            listing.record,
            detail.publicUrl,
            listing.pageIndex,
          );
    const hash = sha(detail.publicUrl),
      responseRef = `raw/${slug}/details/${hash}.response.json`,
      fixtureRef = `raw/${slug}/details/${hash}.json`;
    const officialReferenceRef = `raw/${slug}/details/${hash}.official.json`;
    const retrievedAt = now();
    Object.assign(
      fixture,
      sourceRecordProvenance({
        run,
        source,
        retrievedAt,
        listingRef: listing.listingRef,
        responseRef,
        officialReferenceRef,
        officialReference,
        detailUrl: detail.publicUrl,
      }),
    );
    Object.assign(
      fixture,
      applyEventFieldCompleteness(fixture, {
        evidenceHash: sha(JSON.stringify(rawDetail)),
        evidenceRef: responseRef,
      }),
    );
    addFieldCompletenessCounts(fieldCompletenessCounts, fixture);
    writeJson(join(runDir, responseRef), detail.response.body);
    writeJson(join(runDir, officialReferenceRef), {
      schemaVersion: "1.0",
      retrievedAt,
      ...officialReference,
      contentHash: sha(
        detail.officialResponse?.text ??
          JSON.stringify(detail.officialResponse?.body ?? null),
      ),
    });
    writeJson(join(runDir, fixtureRef), {
      schemaVersion: "1.0",
      runId: run.runId,
      createdAt: retrievedAt,
      source: source.name,
      counts: { records: 1 },
      records: [fixture],
    });
    artifactRefs.push(responseRef, officialReferenceRef, fixtureRef);
    const recordRef = `${fixtureRef}#/records/0`,
      reason = classifyFixture(fixture, run.window);
    sourceRecordRefs.push(recordRef);
    if (reason) {
      invalidSourceRecordRefs.push(recordRef);
      invalidReasonCodes[recordRef] = reason;
    } else {
      processedSourceRecordRefs.push(recordRef);
      occurrences.add(fixture);
    }
  }
  return {
    status: detailFailures.length ? "blocked" : "success",
    counts: {
      pages: pages.length,
      sourceRecordsReceived: providerTotal,
      invalidSourceRecords: invalidSourceRecordRefs.length,
      processedSourceRecords: processedSourceRecordRefs.length,
      ...occurrences.counts(),
      listingAppearances: listings.length,
      uniqueSourcePointers: seenDetailUrls.size,
      listingDuplicatesCollapsed: Object.values(invalidReasonCodes).filter(
        (reason) => reason === "duplicate_detail_url",
      ).length,
      fieldCompleteness: fieldCompletenessCounts,
    },
    completion: {
      paginationComplete: true,
      pagesVisited: pages.map(({ ref }) => ref),
      sourceRecordsDiscovered: providerTotal,
      providerReportedTotal: providerTotal,
      providerTotalEvidence: {
        artifactRef: pages[0].ref,
        jsonPointer: source.listing.totalPointer,
      },
      pageRecordCounts: pages.map(({ count }) => count),
      detailUrlsDiscovered: seenDetailUrls.size,
      detailPagesCaptured: new Set(
        processedSourceRecordRefs.map((ref) => ref.split("#")[0]),
      ).size,
      detailFailures: detailFailures.length,
      zeroResultConfirmed: providerTotal === 0,
    },
    sourceRecordRefs,
    invalidSourceRecordRefs,
    processedSourceRecordRefs,
    invalidReasonCodes,
    artifactRefs,
    blockerReasonCode: detailFailures[0]?.reasonCode ?? null,
    httpStatus: detailFailures[0]?.httpStatus ?? null,
    error: detailFailures.length
      ? `${detailFailures.length} detail retrievals were isolated; first: ${detailFailures[0].message ?? detailFailures[0].reasonCode}`
      : null,
  };
}
