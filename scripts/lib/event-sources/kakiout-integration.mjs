import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertAuthorityUrlAllowed } from "../provider-policy.mjs";
import { createDirectHtmlFetchClient } from "./direct-html-fetch.mjs";
import { canonicalRenderedUrl } from "./tinyfish-fetch.mjs";
import { collectKakioutLeads } from "./kakiout-leads.mjs";
import {
  parseAuthorityDetail,
  jsonLdEvent,
  readableText,
  renderedDocument,
} from "./rendered-adapter-utils.mjs";
import { assessDirectSourceRecord } from "../../event-normalizer.mjs";

const sourceName = "Kakiout";
const sha = (value) => createHash("sha256").update(value).digest("hex");
const normalized = (value) =>
  readableText(String(value ?? ""))
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const singaporeDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Singapore",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
function calendarDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value))
    return null;
  if (
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
    Number.isFinite(Date.parse(value))
  )
    return singaporeDate.format(new Date(value));
  return value.slice(0, 10);
}

function canonicalLink(value) {
  try {
    return canonicalRenderedUrl(value);
  } catch {
    return null;
  }
}

function singaporeTimestamp(value) {
  if (typeof value !== "string") return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  const iso = /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : value + "+08:00";
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

export function indexCatalogueOverlap(knownEvents) {
  const candidates = knownEvents
    .filter(
      (event) =>
        event.sourceName !== sourceName &&
        !(
          event.sources?.length &&
          event.sources.every(({ source }) => source === sourceName)
        ),
    )
    .map((event) => {
      const start = calendarDay(
        event.startDateTime ?? event.schedule?.start ?? event.dateText,
      );
      return {
        title: normalized(event.title),
        venue: normalized(event.venue),
        qualifiedTitle: /[|:]/.test(event.title),
        start,
        end: calendarDay(event.endDateTime ?? event.schedule?.end) ?? start,
        links: [
          event.officialUrl,
          event.eventUrl,
          event.detailUrl,
          ...(event.sources ?? []).map(({ sourceUrl }) => sourceUrl),
        ]
          .filter(Boolean)
          .map(canonicalLink)
          .filter(Boolean),
      };
    });
  return (lead) => overlapsCatalogue(lead, candidates);
}

export const intersectsKnownEvent = (lead, knownEvents) =>
  indexCatalogueOverlap(knownEvents)(lead);

function overlapsCatalogue(lead, candidates) {
  const title = normalized(lead.title);
  const venue = normalized(lead.venue);
  const links = new Set(lead.referenceUrls.map(canonicalLink).filter(Boolean));
  const firstDay = calendarDay(lead.startsAt);
  const lastDay = calendarDay(lead.endsAt ?? lead.startsAt);
  return candidates.some((event) => {
    if (event.start && (event.start > lastDay || event.end < firstDay))
      return false;
    const sameLink = event.links.some((url) => links.has(url));
    const priorTitle = event.title;
    const priorVenue = event.venue;
    const shorterTitle = title.length <= priorTitle.length ? title : priorTitle;
    const longerTitle = shorterTitle === title ? priorTitle : title;
    const similarTitle =
      shorterTitle.length >= 10 &&
      longerTitle.endsWith(` ${shorterTitle}`) &&
      !/[|:]/.test(lead.title) &&
      !event.qualifiedTitle;
    const sameVenue =
      venue &&
      priorVenue &&
      (venue.includes(priorVenue) || priorVenue.includes(venue));
    const alreadyCovered = priorTitle === title || (similarTitle && sameVenue);
    // A shared URL can cover several sessions, and uncertain matches should remain for review.
    return sameLink || alreadyCovered;
  });
}

export function kakioutSourceRecord(lead, description) {
  const startDate = calendarDay(lead.startsAt);
  const endDate = calendarDay(lead.endsAt ?? lead.startsAt);
  const range = startDate !== endDate;
  const venue = typeof lead.venue === "string" ? lead.venue.trim() : null;
  return {
    sourceId: `kakiout:${lead.sourceEventId}`,
    detailUrl: lead.sourceUrl,
    title: lead.title,
    description,
    startDateTime: lead.startsAt,
    endDateTime: lead.endsAt,
    dateText: range ? `${startDate} to ${endDate}` : startDate,
    venue,
    address: typeof lead.venueAddress === "string" ? lead.venueAddress : null,
    mode: venue ? "physical" : "unknown",
    schedule: {
      kind: range ? "range" : "exact",
      start: lead.startsAt,
      end: lead.endsAt,
    },
  };
}

export function verifyKakioutAuthority(lead, result, authorityType) {
  const event = jsonLdEvent(renderedDocument(result));
  if (
    /cancelled|canceled|postponed|rescheduled|movedonline/i.test(
      event?.eventStatus ?? "",
    )
  )
    return null;
  const parsed = parseAuthorityDetail(result, {
    source: { version: "1.0" },
    detailUrl: result.final_url ?? result.url,
  });
  if (
    parsed.mode === "online" ||
    !parsed.venue ||
    normalized(parsed.title) !== normalized(lead.title)
  )
    return null;
  if (
    authorityType === "authorized_ticketing" &&
    !/\bsingapore\b/i.test(parsed.address ?? "") &&
    !/^sg$|^singapore$/i.test(event?.location?.address?.addressCountry ?? "")
  )
    return null;
  const leadStart = calendarDay(lead.startsAt);
  const leadEnd = calendarDay(lead.endsAt ?? lead.startsAt);
  const occurrences = parsed.performances.length
    ? parsed.performances
    : [parsed];
  const matching = occurrences.flatMap((occurrence) => {
    const start = singaporeTimestamp(
      occurrence.startDateTime ?? occurrence.dateText,
    );
    const end = singaporeTimestamp(occurrence.endDateTime);
    if (
      !start ||
      calendarDay(start) !== leadStart ||
      (calendarDay(end) ?? calendarDay(start)) !== leadEnd
    )
      return [];
    if (end && Date.parse(end) < Date.parse(start)) return [];
    if (
      !lead.startsAt.includes("T00:00:00") &&
      (!start.includes("T") || Date.parse(start) !== Date.parse(lead.startsAt))
    )
      return [];
    return [
      {
        startDateTime: start.includes("T") ? start : null,
        endDateTime: end?.includes("T") ? end : null,
        ...(leadStart !== leadEnd
          ? {
              schedule: {
                kind: "range",
                start,
                end,
                finalKnownOccurrence: end,
              },
            }
          : {}),
        dateText:
          start === (end ?? start) ||
          calendarDay(start) === calendarDay(end ?? start)
            ? calendarDay(start)
            : `${calendarDay(start)} to ${calendarDay(end)}`,
        timeText: occurrence.timeText ?? null,
      },
    ];
  });
  if (matching.length !== 1) return null;
  return { parsed, performance: matching[0] };
}

export async function collectKakioutForPublication({
  runDir,
  run,
  definition,
  source,
  requestPolicy,
  registry,
  knownEvents = [],
  fetchImpl,
  authorityClient,
  now = () => new Date().toISOString(),
  logger,
}) {
  const allowListingEvidence =
    source.editorialPolicy?.allowSufficientEditorialOnly === true;
  const catalogueOverlap = indexCatalogueOverlap(knownEvents);
  const previouslyCorroborated = new Set(
    knownEvents
      .filter(
        (event) =>
          event.sourceName === sourceName &&
          event.evidenceLevel === "direct_corroborated",
      )
      .map((event) => event.parentEventId),
  );
  const root = `raw/${source.adapterId}`;
  const artifactRefs = [];
  function write(ref, value) {
    const path = join(runDir, ref);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path + ".tmp", JSON.stringify(value) + "\n");
    renameSync(path + ".tmp", path);
    artifactRefs.push(ref);
  }
  const pages = [];
  const pointers = new Map();
  const descriptions = new Map();
  const collection = await collectKakioutLeads({
    source: definition,
    window: run.collectionWindow,
    requestPolicy,
    fetchImpl,
    onPage({ page, url, response }) {
      const ref = `${root}/listings/page-${String(page).padStart(4, "0")}.json`;
      write(ref, { requestedUrl: url, response });
      pages.push({ ref, count: response.data.length });
      response.data.forEach((record, index) => {
        pointers.set(record.id, `${ref}#/response/data/${index}`);
        descriptions.set(record.id, record.summary?.en);
      });
    },
  });
  const client =
    authorityClient ??
    createDirectHtmlFetchClient({
      officialDomains: registry.entries.flatMap(({ domains }) => domains),
      validateTarget: (url) => assertAuthorityUrlAllowed(registry, url),
      respectRobots: true,
      strictRobots: true,
      timeoutMs: 8000,
      logger,
    });
  const captures = new Map();
  function retrieve(url) {
    if (!captures.has(url))
      captures.set(
        url,
        (async () => {
          const batch = await client.fetchBatch([url], {
            sourceName,
            stage: "authority_confirmation",
          });
          const result = batch.results[0];
          const ref = `${root}/authorities/${sha(url)}.json`;
          const finalUrl = result?.final_url ?? result?.url;
          const authority = finalUrl
            ? assertAuthorityUrlAllowed(registry, finalUrl)
            : null;
          write(ref, {
            requestedUrl: url,
            finalUrl: finalUrl ?? null,
            authorityId: authority?.authorityId ?? null,
            checkedAt: now(),
            responseHash:
              result?.contentHash ??
              (result ? sha(JSON.stringify(result)) : null),
            error: batch.errors[0]?.code ?? null,
            response: result ?? null,
          });
          return { result, authority, ref };
        })(),
      );
    return captures.get(url);
  }
  async function assess(lead) {
    const evidenceRefs = [];
    if (catalogueOverlap(lead))
      return { decision: "possible_catalogue_overlap", evidenceRefs };
    const record = kakioutSourceRecord(
      lead,
      descriptions.get(lead.sourceEventId),
    );
    const assessListing = () => {
      const assessment = assessDirectSourceRecord(
        sourceName,
        record,
        run.window.start,
      );
      return {
        decision:
          assessment.outcome === "eligible"
            ? "editorial_sufficient"
            : (assessment.reason ?? "date_review"),
        evidenceRefs,
        record,
      };
    };
    if (allowListingEvidence && !previouslyCorroborated.has(record.sourceId))
      return assessListing();
    for (const url of [
      ...new Set(lead.referenceUrls.map(canonicalLink).filter(Boolean)),
    ]) {
      try {
        assertAuthorityUrlAllowed(registry, url);
      } catch {
        continue;
      }
      const { result, authority, ref } = await retrieve(url);
      evidenceRefs.push(ref);
      if (!result) continue;
      const verified = verifyKakioutAuthority(
        lead,
        result,
        authority.authorityType,
      );
      if (
        verified &&
        catalogueOverlap({
          ...lead,
          title: verified.parsed.title,
          venue: verified.parsed.venue,
          referenceUrls: [authority.url, ...lead.referenceUrls],
        })
      )
        return { decision: "possible_catalogue_overlap", evidenceRefs };
      if (verified)
        return {
          decision: "authority_confirmed",
          authority,
          evidenceRefs,
          ...verified,
        };
    }
    if (allowListingEvidence) return assessListing();
    return {
      decision: evidenceRefs.length
        ? "authority_evidence_incomplete"
        : "authority_domain_review",
      evidenceRefs,
    };
  }
  const invalidReasonCodes = Object.fromEntries(
    collection.excluded.map(({ sourceEventId, reason }) => [
      pointers.get(sourceEventId),
      reason,
    ]),
  );
  const processedSourceRecordRefs = [];
  const confirmationRefs = [];
  const confirmationOutcomeCounts = {};
  // Bound concurrent authority retrievals and share every canonical URL within the run.
  for (let index = 0; index < collection.leads.length; index += 4) {
    const leads = collection.leads.slice(index, index + 4);
    const assessments = await Promise.all(leads.map(assess));
    for (const [offset, lead] of leads.entries()) {
      const { decision, authority, evidenceRefs, parsed, performance, record } =
        assessments[offset];
      const sourceId = `kakiout:${lead.sourceEventId}`;
      const listingRef = pointers.get(lead.sourceEventId);
      const ref = `${root}/discoveries/${lead.sourceEventId}.json`;
      const confirmationRef = `${root}/confirmations/${lead.sourceEventId}.json`;
      const publishable =
        decision === "authority_confirmed" ||
        decision === "editorial_sufficient";
      const confirmed = decision === "authority_confirmed";
      const { description, ...listingClaims } = record ?? {};
      const references = [listingRef, ...evidenceRefs, confirmationRef];
      write(confirmationRef, {
        discoveryRecordId: sourceId,
        decision,
        authorityId: authority?.authorityId ?? null,
        canonicalFinalUrl: authority?.url ?? null,
        evidenceRefs,
        claims: confirmed
          ? { title: parsed.title, venue: parsed.venue, ...performance }
          : null,
      });
      write(ref, {
        schemaVersion: "1.0",
        runId: run.runId,
        createdAt: now(),
        counts: { records: 1 },
        records: [
          {
            ...listingClaims,
            recordType: "discovery",
            discoveryRecordId: sourceId,
            sourceId,
            title: confirmed ? parsed.title : lead.title,
            detailUrl: lead.sourceUrl,
            venue: confirmed ? parsed.venue : (listingClaims.venue ?? null),
            address: confirmed
              ? parsed.address
              : (listingClaims.address ?? null),
            mode: confirmed ? parsed.mode : (listingClaims.mode ?? "unknown"),
            officialUrl: authority?.url ?? null,
            verifiedEventUrl: authority?.url ?? null,
            dateText: performance?.dateText ?? listingClaims.dateText ?? null,
            performances: confirmed ? [performance] : [],
            reasonCode: publishable ? null : decision,
            lifecycleState: publishable ? "active" : "held",
            evidenceLevel: confirmed
              ? "direct_corroborated"
              : publishable
                ? "editorial_authoritative"
                : "editorial_evidence_incomplete",
            primaryEvidenceId:
              authority?.url ?? (publishable ? sourceId : null),
            authorityRefs: evidenceRefs,
            sourceContributions: [
              {
                sourceName,
                sourceRecordId: sourceId,
                freshness: "current",
                fields: publishable ? ["title", "schedule", "location"] : [],
                evidenceRefs: references,
              },
            ],
          },
        ],
      });
      confirmationRefs.push(confirmationRef);
      processedSourceRecordRefs.push(`${ref}#/records/0`);
      confirmationOutcomeCounts[decision] =
        (confirmationOutcomeCounts[decision] ?? 0) + 1;
    }
  }
  const invalidSourceRecordRefs = Object.keys(invalidReasonCodes);
  const eligible =
    (confirmationOutcomeCounts.authority_confirmed ?? 0) +
    (confirmationOutcomeCounts.editorial_sufficient ?? 0);
  return {
    status: "success",
    sourceRole: "discovery",
    counts: {
      pages: pages.length,
      sourceRecordsReceived: collection.counts.received,
      discoveryRecordsReceived: collection.counts.received,
      invalidSourceRecords: invalidSourceRecordRefs.length,
      processedSourceRecords: processedSourceRecordRefs.length,
      occurrencesEmitted: processedSourceRecordRefs.length,
      excludedOccurrences: processedSourceRecordRefs.length - eligible,
      eligiblePreDedup: eligible,
      confirmationOutcomeCounts,
      authorityCaptures: captures.size,
    },
    completion: {
      paginationComplete: true,
      pagesVisited: pages.map(({ ref }) => ref),
      sourceRecordsDiscovered: collection.counts.received,
      providerReportedTotal: collection.counts.received,
      providerTotalEvidence: {
        artifactRef: pages[0].ref,
        jsonPointer: "/response/meta/total",
      },
      pageRecordCounts: pages.map(({ count }) => count),
      zeroResultConfirmed: collection.counts.received === 0,
    },
    sourceRecordRefs: [
      ...processedSourceRecordRefs,
      ...invalidSourceRecordRefs,
    ],
    processedSourceRecordRefs,
    invalidSourceRecordRefs,
    invalidReasonCodes,
    confirmationRefs,
    artifactRefs,
  };
}
