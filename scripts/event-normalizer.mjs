import eventArtwork from "./lib/event-artwork.cjs";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  assessActivityInclusion,
  inferOffMapSubtype,
  isOrdinaryAttractionAdmission,
  normalizeSchedule,
} from "./lib/event-sources/activity-policy.mjs";
import { isStructuralVenueLabel } from "./lib/event-pipeline/venue-values.mjs";
import {
  assessEventDateQuality,
  createDateReviewItem,
  failedDateAssessment,
  summarizeDateReviews,
} from "./lib/event-pipeline/date-quality-audit.mjs";
import { projectEventActivities } from "./lib/event-pipeline/activity-projection.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const normalizeText = (value = "") =>
  String(value)
    .normalize("NFKC")
    .toLocaleLowerCase("en-SG")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
const codePointCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function buildActivityHierarchy(input = {}) {
  const parentActivityId =
    input.parentActivityId ??
    `activity:${sha(JSON.stringify([input.sourceName, input.sourceRecordId, normalizeText(input.title)])).slice(0, 24)}`;
  const sessions = (input.sessions ?? []).map((session, index) => ({
    sessionId:
      session.sessionId ??
      `session:${sha(JSON.stringify([parentActivityId, session.sourceSessionId ?? index, session.schedule ?? input.schedule])).slice(0, 24)}`,
    parentActivityId,
    sourceSessionIds: [session.sourceSessionId].filter(Boolean),
    schedule: normalizeSchedule(session.schedule ?? input.schedule, session),
    availability: session.availability ?? "unknown",
    accessRestriction: session.accessRestriction ?? null,
    venueOccurrenceIds: [],
    evidenceRefs: session.evidenceRefs ?? [],
    venueKey: session.venueKey ?? null,
  }));
  const venues = input.venues ?? [];
  const reliablePairs =
    sessions.length > 0 &&
    sessions.every(
      (session) =>
        session.venueKey &&
        venues.some((venue) => venue.venueKey === session.venueKey),
    );
  let venueOccurrences;
  if (venues.length > 1 && !reliablePairs) {
    venueOccurrences = [
      {
        venueOccurrenceId: `venue-occurrence:${sha(JSON.stringify([parentActivityId, "multiple_locations"])).slice(0, 24)}`,
        parentActivityId,
        sessionIds: sessions.map(({ sessionId }) => sessionId),
        publishedVenueName: "Multiple locations",
        address: null,
        postalCode: null,
        unit: null,
        publicPlacement: "off_map",
        mappingStatus: "not_required",
        offMapSubtype: "multiple_locations",
        approvedLocationId: null,
      },
    ];
  } else {
    const selected = venues.length
      ? venues
      : [{ name: input.venue ?? null, address: input.address ?? null }];
    venueOccurrences = selected
      .filter((venue) => venue.name)
      .map((venue, index) => {
        const linkedSessions = reliablePairs
          ? sessions.filter((session) => session.venueKey === venue.venueKey)
          : sessions;
        const venueOccurrenceId =
          venue.venueOccurrenceId ??
          `venue-occurrence:${sha(JSON.stringify([parentActivityId, venue.venueKey ?? venue.name ?? index])).slice(0, 24)}`;
        for (const session of linkedSessions)
          session.venueOccurrenceIds.push(venueOccurrenceId);
        const name = venue.name ?? venue.publishedVenueName;
        const normalizedName = normalizeText(name);
        const subtype =
          inferOffMapSubtype({ ...input, ...venue, venue: name }) ??
          (/\bsecret\b|\btba\b|\bto be announced\b/.test(normalizedName)
            ? "secret_tba"
            : /\bvarious venues\b|\bmultiple locations\b/.test(normalizedName)
              ? "multiple_locations"
              : /\bmobile\b|\broute\b|\bmoving\b/.test(normalizedName)
                ? "mobile_route"
                : /\bpark\b|\bdistrict\b|\barea\b/.test(normalizedName) &&
                    !venue.address
                  ? "broad_area"
                  : null);
        return {
          venueOccurrenceId,
          parentActivityId,
          sessionIds: linkedSessions.map(({ sessionId }) => sessionId),
          publishedVenueName: name,
          address: venue.address ?? null,
          postalCode: venue.postalCode ?? null,
          unit: venue.unit ?? null,
          publicPlacement:
            subtype === "broad_area" || subtype === "geometry_unavailable"
              ? "off_map"
              : "none",
          mappingStatus:
            subtype === "broad_area" || subtype === "geometry_unavailable"
              ? "not_required"
              : "pending_review",
          offMapSubtype: subtype,
          approvedLocationId: venue.approvedLocationId ?? null,
        };
      });
  }
  return {
    parentActivityId,
    schedule: normalizeSchedule(input.schedule, input),
    sessions,
    venueOccurrences,
  };
}

function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
}

function parseBoundary(value, endOfDay = false) {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const human = text.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/);
  const isoDate = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const normalized = human
    ? `${human[1]} ${human[2]} ${human[3]} ${endOfDay ? "23:59:59" : "00:00:00"} +0800`
    : isoDate
      ? `${text}T${endOfDay ? "23:59:59" : "00:00:00"}+08:00`
      : text;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

function interval(record) {
  let start = parseBoundary(record.startDateTime);
  let end = parseBoundary(record.endDateTime, true);
  if (start === null && typeof record.dateText === "string") {
    const parts = record.dateText.split(/\s+to\s+/i);
    start = parseBoundary(parts[0]);
    end = parseBoundary(parts.at(-1), true);
  }
  return start === null ? null : { start, end: end ?? start };
}

function envelope(runId, source, records) {
  return {
    schemaVersion: "3.0",
    runId,
    createdAt: new Date().toISOString(),
    source,
    counts: { records: records.length },
    records,
  };
}

export function migrateNormalizedArtifactV2(artifact) {
  if (artifact?.schemaVersion === "3.0") return structuredClone(artifact);
  if (
    !artifact ||
    !["1.0", "2.0"].includes(artifact.schemaVersion) ||
    !Array.isArray(artifact.records)
  )
    throw new Error("A v1/v2 normalized artifact is required");
  return {
    ...artifact,
    schemaVersion: "3.0",
    migratedFromSchemaVersion: artifact.schemaVersion,
    records: artifact.records.map((record) => {
      const parentActivityId =
        record.parentActivityId ??
        record.parentListingId ??
        record.parentEventId ??
        record.id;
      const schedule = normalizeSchedule(record.schedule, record);
      const publishedEventId =
        record.publishedEventId ?? record.identityAnchor ?? record.id;
      return {
        ...record,
        schemaVersion: "3.0",
        parentActivityId,
        publishedEventId,
        schedule,
        sessions: record.sessions ?? [],
        venueOccurrences: record.venueOccurrences ?? [],
        publicPlacement:
          record.publicPlacement ?? (record.venueVerified ? "mapped" : "none"),
        mappingStatus:
          record.mappingStatus ??
          (record.venueVerified ? "approved" : "pending_review"),
        lifecycleState:
          record.lifecycleState ??
          (record.reviewStatus === "eligible" && record.venueVerified
            ? "active"
            : "held"),
        freshness: record.freshness ?? "current",
        fieldFreshness: record.fieldFreshness ?? {
          title: "current",
          schedule: "current",
          location: "current",
        },
        sourceContributions:
          record.sourceContributions ??
          (record.sources ?? []).map((source) => ({
            sourceRecordId: `${source.source}:${source.sourceId}`,
            freshness: "current",
            fields: ["title", "schedule", "location"],
          })),
      };
    }),
  };
}

function sourceOccurrenceId(record, performance, index) {
  const providerId =
    performance.sourceOccurrenceId ?? performance.sourceSessionId;
  if (typeof providerId === "string" && providerId.trim()) {
    // Providers sometimes reuse a session identifier for simultaneous
    // activations at different venues. Scope it consistently, even when only
    // one activation appears in a later capture.
    const venue = normalizeText(performance.venue ?? record.venue ?? "");
    return `${record.sourceId}#provider-${providerId.trim()}${venue ? `#venue-${sha(venue).slice(0, 12)}` : ""}`;
  }
  if (performance.startDateTime) {
    const base = `${record.sourceId}#${performance.startDateTime}`;
    // A timestamp identifies a showing only within a venue. This must not
    // depend on which siblings happen to be present in this capture.
    const venue = normalizeText(performance.venue ?? record.venue ?? "");
    const scoped = venue ? `${base}#venue-${sha(venue).slice(0, 12)}` : base;
    const detail = [
      performance.endDateTime ?? null,
      performance.detailUrl ?? performance.officialUrl ?? null,
    ];
    return detail.some(Boolean)
      ? `${scoped}#detail-${sha(JSON.stringify(detail)).slice(0, 12)}`
      : scoped;
  }
  const dateText = performance.dateText ?? record.dateText;
  const parsed = parseBoundary(String(dateText ?? "").split(/\s+to\s+/i)[0]);
  const date =
    parsed === null
      ? null
      : new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Singapore",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(parsed));
  const discriminator = sha(
    JSON.stringify({
      date: date ?? normalizeText(dateText ?? ""),
      time: normalizeText(performance.timeText ?? record.timeText ?? ""),
      venue: normalizeText(performance.venue ?? record.venue ?? ""),
      schedule: performance.schedule ?? null,
      end: performance.endDateTime ?? null,
      detailUrl: performance.detailUrl ?? performance.officialUrl ?? null,
    }),
  ).slice(0, 16);
  return `${record.sourceId}#${date ? `${date}#` : ""}occ-${discriminator}`;
}

const qualifiedOccurrenceId = (sourceName, sourceId) =>
  `${sourceName}:${sourceId}`;

export function visibleContentHash(event) {
  return sha(
    JSON.stringify({
      title: event.title,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      dateText: event.dateText,
      timeText: event.timeText,
      venueId: event.venueId,
      venueName: event.venueName,
      address: event.address,
      category: event.category,
      price: event.price,
      description: event.description,
      organizer: event.organizer,
      officialUrl: event.officialUrl,
      sourceOccurrenceIds: event.sourceOccurrenceIds,
    }),
  );
}

function occurrenceSchedule(record, performance) {
  const hasOccurrenceSchedule =
    performance.schedule != null ||
    performance.startDateTime != null ||
    performance.endDateTime != null ||
    performance.dateText != null;
  return normalizeSchedule(
    hasOccurrenceSchedule ? (performance.schedule ?? {}) : record.schedule,
    { ...record, ...performance, _concretePerformance: hasOccurrenceSchedule },
  );
}

function canonicalEvent(sourceName, recordRef, record, performance, index) {
  const sourceId = sourceOccurrenceId(record, performance, index);
  const occurrenceId = qualifiedOccurrenceId(sourceName, sourceId);
  const parentListingId = `${sourceName}:${record.sourceId}`;
  const schedule = occurrenceSchedule(record, performance);
  const startsAt = schedule.start;
  const endsAt = schedule.end;
  const rawVenue = (performance.venue ?? record.venue)?.trim() || null;
  const address = (performance.address ?? record.address)?.trim() || null;
  const locationRecovery =
    performance.locationRecovery ?? record.locationRecovery ?? null;
  const rejectedVenueValue = isStructuralVenueLabel(rawVenue) ? rawVenue : null;
  const venue = rejectedVenueValue ? address : rawVenue;
  const hierarchy = buildActivityHierarchy({
    sourceName,
    sourceRecordId: record.sourceId,
    title: record.title,
    description: record.description,
    sourceCoordinates:
      performance.sourceCoordinates ?? record.sourceCoordinates,
    schedule: record.schedule,
    sessions: [
      {
        sourceSessionId: sourceOccurrenceId(record, performance, index),
        schedule: normalizeSchedule(performance.schedule, {
          ...record,
          ...performance,
          _concretePerformance: true,
        }),
        availability: performance.availability ?? record.availability,
        accessRestriction:
          performance.accessRestriction ?? record.accessRestriction,
        venueKey: isStructuralVenueLabel(performance.venue ?? record.venue)
          ? (performance.address ?? record.address ?? null)
          : (performance.venue ?? record.venue),
      },
    ],
    venues: [
      {
        venueKey: isStructuralVenueLabel(performance.venue ?? record.venue)
          ? (performance.address ?? record.address ?? null)
          : (performance.venue ?? record.venue),
        name: isStructuralVenueLabel(performance.venue ?? record.venue)
          ? (performance.address ?? record.address ?? null)
          : (performance.venue ?? record.venue),
        address: performance.address ?? record.address,
        postalCode: performance.postalCode ?? record.postalCode,
        sourceCoordinates:
          performance.sourceCoordinates ?? record.sourceCoordinates,
        offMapSubtype: performance.offMapSubtype ?? record.offMapSubtype,
      },
    ],
  });
  return {
    schemaVersion: "3.0",
    id: occurrenceId,
    occurrenceId,
    identityAnchor: occurrenceId,
    publishedEventId: occurrenceId,
    parentActivityId: hierarchy.parentActivityId,
    parentListingId,
    authorityRefs: [
      ...new Set(
        [
          ...(record.authorityRefs ?? []),
          ...(performance.authorityRefs ?? []),
        ].filter(Boolean),
      ),
    ].sort(),
    sourceParentActivities: [
      {
        source: sourceName,
        parentActivityId: hierarchy.parentActivityId,
        parentListingId,
      },
    ],
    mergedEventId: null,
    sourceName,
    sourceEventId: sourceId,
    sourceOccurrenceIds: [occurrenceId],
    stableSourceOccurrenceIds:
      performance.sourceOccurrenceId || performance.sourceSessionId
        ? [
            ...new Set([
              occurrenceId,
              qualifiedOccurrenceId(
                sourceName,
                `${record.sourceId}#provider-${String(performance.sourceOccurrenceId ?? performance.sourceSessionId).trim()}`,
              ),
            ]),
          ]
        : [],
    title:
      typeof (performance.title ?? record.title) === "string"
        ? (performance.title ?? record.title).trim()
        : "",
    startsAt,
    endsAt,
    startDateTime: startsAt,
    endDateTime: endsAt,
    dateText: performance.dateText ?? record.dateText ?? null,
    timeText: performance.timeText ?? record.timeText ?? null,
    allDay: /^full day$/i.test(performance.timeText ?? record.timeText ?? ""),
    timezone: "Asia/Singapore",
    venueId: null,
    venueName: venue,
    venue,
    venueVerified: false,
    address,
    addressEvidence:
      (performance.address ?? record.address)
        ? [
            {
              value: performance.address ?? record.address,
              recordRef: locationRecovery?.evidenceUrls?.[0] ?? recordRef,
              method: locationRecovery
                ? "tinyfish_search_verified"
                : "source_record",
            },
          ]
        : [],
    coordinates: null,
    locationEvidenceIssue: rejectedVenueValue
      ? {
          reasonCode: "structural_venue_label",
          observedValue: rejectedVenueValue,
          action: address ? "replaced_with_address" : "discarded",
        }
      : null,
    category: record.category ?? null,
    price: record.price ?? null,
    description: performance.description ?? record.description ?? null,
    organizer: record.organizer ?? null,
    officialUrl:
      performance.officialUrl ??
      performance.detailUrl ??
      record.officialUrl ??
      record.detailUrl ??
      null,
    eventUrl:
      performance.officialUrl ??
      performance.detailUrl ??
      record.officialUrl ??
      record.detailUrl ??
      null,
    fieldCompleteness: record.fieldCompleteness ?? null,
    extractionContractVersion: record.extractionContractVersion ?? null,
    isOnline: record.mode === "online",
    parentEventId: record.sourceId,
    contentHash: null,
    provenanceRefs: [
      recordRef,
      ...(locationRecovery?.artifactRef ? [locationRecovery.artifactRef] : []),
      ...(locationRecovery?.evidenceUrls ?? []),
    ],
    reviewStatus:
      startsAt || performance.dateText || record.dateText
        ? "eligible"
        : "undated_review",
    schedule,
    sessions: hierarchy.sessions,
    venueOccurrences: hierarchy.venueOccurrences,
    offMapSubtype:
      hierarchy.venueOccurrences.find(
        (item) => item.publicPlacement === "off_map",
      )?.offMapSubtype ?? null,
    publicPlacement:
      (["secret_tba", "mobile_route"].includes(record.offMapSubtype)
        ? null
        : record.publicPlacement) ??
      (hierarchy.venueOccurrences.some(
        (item) => item.publicPlacement === "off_map",
      )
        ? "off_map"
        : "none"),
    mappingStatus:
      record.mappingStatus ??
      (!venue ||
      hierarchy.venueOccurrences.some(
        (item) => item.mappingStatus === "pending_review",
      )
        ? "pending_review"
        : "not_required"),
    lifecycleState:
      record.lifecycleState ??
      (!venue || schedule.kind === "unverified" ? "held" : "active"),
    freshness: "current",
    fieldFreshness: {
      title: "current",
      schedule: "current",
      location: "current",
    },
    supportingDiscoveryIds:
      record.supportingDiscoveryIds ??
      (record.recordType === "discovery" ? [record.discoveryRecordId] : []),
    evidenceLevel: record.evidenceLevel ?? "direct",
    primaryEvidenceId: record.primaryEvidenceId ?? occurrenceId,
    sourceContributions: (
      record.sourceContributions ?? [
        {
          sourceRecordId: occurrenceId,
          freshness: "current",
          fields: ["title", "schedule", "location"],
          fieldValues: {
            title:
              typeof (performance.title ?? record.title) === "string"
                ? (performance.title ?? record.title).trim()
                : "",
            description: performance.description ?? record.description ?? null,
            category: record.category ?? null,
            price: record.price ?? null,
            organizer: record.organizer ?? null,
            location: { venue, venueName: venue, address },
            occurrence: {
              startsAt,
              endsAt,
              startDateTime: startsAt,
              endDateTime: endsAt,
              dateText: performance.dateText ?? record.dateText ?? null,
              timeText: performance.timeText ?? record.timeText ?? null,
              allDay: /^full day$/i.test(
                performance.timeText ?? record.timeText ?? "",
              ),
              schedule,
            },
            sessions: hierarchy.sessions,
            venueOccurrences: hierarchy.venueOccurrences,
          },
        },
      ]
    ).map((contribution) => {
      // The input record is one source's observation. Do not attribute its
      // values to contributions from a different source or to unspecified
      // fields in an editorial observation.
      if (
        (contribution.sourceName && contribution.sourceName !== sourceName) ||
        (!contribution.sourceName &&
          (record.sourceContributions?.length ?? 1) > 1)
      )
        return contribution;
      const fields = new Set(contribution.fields ?? []);
      const values = { ...(contribution.fieldValues ?? {}) };
      if (fields.has("title"))
        values.title ??=
          typeof (performance.title ?? record.title) === "string"
            ? (performance.title ?? record.title).trim()
            : "";
      for (const field of ["description", "category", "price", "organizer"])
        if (fields.has(field))
          values[field] ??=
            (field === "description" ? performance.description : undefined) ??
            record[field] ??
            null;
      if (fields.has("location")) {
        values.location ??= { venue, venueName: venue, address };
        values.venueOccurrences ??= hierarchy.venueOccurrences;
      }
      if (fields.has("schedule")) {
        values.occurrence ??= {
          startsAt,
          endsAt,
          startDateTime: startsAt,
          endDateTime: endsAt,
          dateText: performance.dateText ?? record.dateText ?? null,
          timeText: performance.timeText ?? record.timeText ?? null,
          allDay: /^full day$/i.test(
            performance.timeText ?? record.timeText ?? "",
          ),
          schedule,
        };
        values.sessions ??= hierarchy.sessions;
      }
      return { ...contribution, fieldValues: values };
    }),
    sources: [
      {
        source: sourceName,
        sourceId,
        sourceUrl:
          performance.officialUrl ??
          performance.detailUrl ??
          record.detailUrl ??
          null,
        ...((performance.verifiedEventUrl ??
        (performance.detailUrl || performance.officialUrl
          ? null
          : record.verifiedEventUrl))
          ? {
              verifiedEventUrl:
                performance.verifiedEventUrl ?? record.verifiedEventUrl,
            }
          : {}),
        ...(eventArtwork.eventArtworkUrl(record.artworkUrl)
          ? { artworkUrl: eventArtwork.eventArtworkUrl(record.artworkUrl) }
          : {}),
        recordRef,
        authorityRefs: record.authorityRefs ?? [],
      },
    ],
  };
}

function normalizationReason(record, event) {
  const title = normalizeText(event.title),
    schedule = normalizeText(
      [record.dateText, event.dateText, event.timeText]
        .filter(Boolean)
        .join(" "),
    );
  if (
    isOrdinaryAttractionAdmission({
      ...record,
      title: event.title,
      description: record.description,
      generalAdmission:
        record.generalAdmission === true ||
        /\b(?:general|standard|regular) admission\b/.test(
          normalizeText([title, record.description].join(" ")),
        ),
      continuouslyAvailable:
        record.continuouslyAvailable === true ||
        /\b(?:daily|opening hours|normal operations)\b/.test(schedule),
      permanentFixedAttraction:
        record.permanentFixedAttraction === true ||
        /\bpermanent(?: fixed)? attraction\b/.test(
          normalizeText(record.description),
        ),
    })
  )
    return "ordinary_attraction_admission";
  if (
    /\b(?:johor|kuala lumpur|malaysia|batam|bintan|indonesia)\b/.test(
      normalizeText([event.venue, event.address].filter(Boolean).join(" ")),
    )
  )
    return "outside_singapore";
  return null;
}

function exclusionReason(record, event, recordType, asOf) {
  const policy = assessActivityInclusion(
    { ...record, ...event, schedule: event.schedule },
    { asOf },
  );
  const priorReason = [
    "secret_tba",
    "mobile_route",
    "missing_venue",
    "structural_venue_label",
  ].includes(record.reasonCode)
    ? null
    : record.reasonCode;
  return (
    priorReason ??
    normalizationReason(record, event) ??
    (recordType === "membership_offer"
      ? "membership_offer"
      : !event.title
        ? "missing_title"
        : record.mode === "online"
          ? "online"
          : !policy.eligible
            ? policy.reasonCode
            : null)
  );
}

export function assessDirectSourceRecord(sourceName, record, asOf) {
  const event = canonicalEvent(sourceName, null, record, record, 0);
  const reason = exclusionReason(
    record,
    event,
    record.recordType ?? "event",
    asOf,
  );
  if (reason) return { outcome: "excluded", reason };
  const assessment = assessEventDateQuality(event, { asOf });
  return assessment.status === "questionable"
    ? {
        outcome: "date_review",
        reasons: assessment.reasons.map(({ code }) => code),
      }
    : { outcome: "eligible" };
}

function sameEvent(a, b, eligible) {
  const ai = interval(a),
    bi = interval(b);
  const sameProviderOccurrence =
    a.stableSourceOccurrenceIds?.length &&
    b.stableSourceOccurrenceIds?.length &&
    a.stableSourceOccurrenceIds.some((id) =>
      b.stableSourceOccurrenceIds.includes(id),
    );
  const sameSingaporeDay =
    String(a.startsAt ?? a.dateText ?? "").slice(0, 10) ===
    String(b.startsAt ?? b.dateText ?? "").slice(0, 10);
  const coarseDayEvidence =
    a.allDay ||
    b.allDay ||
    [a, b].some(
      (event) =>
        event.schedule?.startPrecision !== "time" &&
        !event.timeText &&
        /^\d{4}-\d{2}-\d{2}(?:T00:00:00\+08:00)?$/.test(
          String(event.startsAt ?? event.dateText ?? ""),
        ),
    );
  // A day-wide observation can describe multiple sessions. Only attach it
  // to a timed occurrence when the source establishes a relationship and
  // there is at most one concrete schedule in that relationship.
  const related = (x, y) =>
    x.parentListingId === y.parentListingId ||
    Boolean(x.eventUrl && y.eventUrl && x.eventUrl === y.eventUrl);
  const relatedTimedSchedules = new Set(
    (coarseDayEvidence && related(a, b) && !sameProviderOccurrence
      ? eligible
      : []
    )
      .filter(
        (event) =>
          event.sourceName === a.sourceName &&
          related(a, event) &&
          related(b, event) &&
          normalizeText(event.title) === normalizeText(a.title) &&
          normalizeText(event.venue) === normalizeText(a.venue) &&
          String(event.startsAt ?? event.dateText ?? "").slice(0, 10) ===
            String(a.startsAt ?? a.dateText ?? "").slice(0, 10) &&
          schedulePrecision(event) >= 4,
      )
      .map((event) =>
        JSON.stringify([event.startsAt, event.endsAt, event.timeText]),
      ),
  );
  const safeCoarseMatch =
    coarseDayEvidence &&
    (sameProviderOccurrence ||
      (related(a, b) && relatedTimedSchedules.size <= 1));
  return (
    (!coarseDayEvidence || safeCoarseMatch) &&
    normalizeText(a.title) === normalizeText(b.title) &&
    normalizeText(a.venue) === normalizeText(b.venue) &&
    ai &&
    bi &&
    !(
      a.stableSourceOccurrenceIds?.length &&
      b.stableSourceOccurrenceIds?.length &&
      !a.stableSourceOccurrenceIds.some((id) =>
        b.stableSourceOccurrenceIds.includes(id),
      )
    ) &&
    !(a.endsAt && b.endsAt && a.endsAt !== b.endsAt && !coarseDayEvidence) &&
    !(
      a.eventUrl &&
      b.eventUrl &&
      a.eventUrl !== b.eventUrl &&
      a.parentListingId === b.parentListingId &&
      !sameProviderOccurrence
    ) &&
    // Two concrete performances from the same source are siblings when
    // their starts or stated times differ, even if their intervals overlap.
    !(
      a.startsAt &&
      b.startsAt &&
      a.startsAt !== b.startsAt &&
      !coarseDayEvidence
    ) &&
    !(
      a.timeText &&
      b.timeText &&
      !coarseDayEvidence &&
      normalizeText(a.timeText) !== normalizeText(b.timeText)
    ) &&
    ((ai.start <= bi.end && bi.start <= ai.end) ||
      (coarseDayEvidence && sameSingaporeDay))
  );
}

function schedulePrecision(event) {
  const explicitClock =
    !event.allDay &&
    (event.schedule?.startPrecision === "time" ||
      (event.schedule?.startPrecision !== "date" &&
        (/\b\d{1,2}(?::\d{2})\b/.test(event.timeText ?? "") ||
          /T\d{2}:\d{2}/.test(event.startsAt ?? ""))));
  return (
    Number(explicitClock) * 4 +
    Number(Boolean(event.startsAt)) * 2 +
    Number(Boolean(event.endsAt))
  );
}

function mergedId(sources) {
  const identity = [
    ...new Map(
      sources.map(({ source, sourceId }) => [
        `${source}\0${sourceId}`,
        { source, sourceId },
      ]),
    ).values(),
  ].sort(
    (a, b) =>
      codePointCompare(a.source, b.source) ||
      codePointCompare(a.sourceId, b.sourceId),
  );
  return `merged:${sha(JSON.stringify(identity))}`;
}

export function normalizeRun({
  runDir,
  state,
  run,
  assessDateQuality = assessEventDateQuality,
}) {
  const eligible = [],
    dateReviews = [],
    excluded = [],
    invalid = [],
    decisions = [],
    diagnostics = [];
  const recoveryPath = join(runDir, "normalized/missing-venue-recovery.json");
  const recoveryOverlay = existsSync(recoveryPath)
    ? JSON.parse(readFileSync(recoveryPath, "utf8"))
    : null;
  if (
    recoveryOverlay &&
    (recoveryOverlay.schemaVersion !== "1.0" ||
      recoveryOverlay.runId !== run.runId ||
      !Array.isArray(recoveryOverlay.records))
  )
    throw new Error("Invalid missing-venue recovery overlay");
  const recoveryRecords = recoveryOverlay?.records ?? [];
  for (const recovery of recoveryRecords) {
    if (
      recovery.outcome === "recovered" &&
      ((!recovery.venue && !recovery.address) ||
        !Array.isArray(recovery.evidenceUrls) ||
        recovery.evidenceUrls.length === 0 ||
        recovery.evidenceUrls.some((url) => {
          try {
            return new URL(url).protocol !== "https:";
          } catch {
            return true;
          }
        }))
    )
      throw new Error("Recovered venue requires HTTPS authoritative evidence");
  }
  const recoveryByOccurrence = new Map(
    recoveryRecords.map((record) => [
      `${record.sourceName}\u0000${record.recordRef}\u0000${record.occurrenceIndex}`,
      record,
    ]),
  );
  const sourceReclassifications = {};
  const sourceOrder = new Map(
    Object.keys(state.sources).map((name, index) => [name, index]),
  );
  const sourceAccounting = Object.fromEntries(
    Object.keys(state.sources).map((name) => [
      name,
      {
        occurrencesEmitted: 0,
        excludedOccurrences: 0,
        dateReviewOccurrences: 0,
        eligiblePreDedup: 0,
        duplicateCollapsed: 0,
        acceptedPrimary: 0,
      },
    ]),
  );
  for (const [sourceName, source] of Object.entries(state.sources)) {
    const fullyAccounted =
      source.status === "success" ||
      (source.status === "blocked" &&
        Number.isInteger(source.counts?.sourceRecordsReceived));
    if (!fullyAccounted) continue;
    if (source.operatingMode === "pilot") {
      sourceReclassifications[sourceName] = [];
      continue;
    }
    const reclassifiedRefs =
      source.status === "success"
        ? (source.invalidSourceRecordRefs ?? []).filter((recordRef) => {
            const reason = source.invalidReasonCodes?.[recordRef];
            return (
              ["invalid_date", "invalid_mode"].includes(reason) &&
              recordRef.includes("#/records/") &&
              existsSync(join(runDir, recordRef.split("#")[0]))
            );
          })
        : [];
    if (source.status === "success")
      sourceReclassifications[sourceName] = reclassifiedRefs;
    for (const recordRef of source.invalidSourceRecordRefs ?? []) {
      if (reclassifiedRefs.includes(recordRef)) continue;
      invalid.push({
        reasonCode:
          source.invalidReasonCodes?.[recordRef] ?? "invalid_source_record",
        sourceRecordRef: recordRef,
      });
    }
    for (const recordRef of [
      ...(source.processedSourceRecordRefs ?? []),
      ...reclassifiedRefs,
    ]) {
      const [artifact, pointer] = recordRef.split("#");
      const document = JSON.parse(readFileSync(join(runDir, artifact), "utf8"));
      const index = Number(pointer.match(/^\/records\/(\d+)$/)?.[1]);
      const record = document.records?.[index];
      if (!record)
        throw new Error(
          `Processed source record does not resolve: ${recordRef}`,
        );
      let recordType = record.recordType ?? "event";
      if (recordType === "event" && artifact.startsWith("raw/catch/details/")) {
        const responsePath = join(
          runDir,
          artifact.replace(/\.json$/, ".response.json"),
        );
        if (existsSync(responsePath)) {
          const response =
            JSON.parse(readFileSync(responsePath, "utf8")).data ?? {};
          const admission = String(response.AdmissionRule ?? "")
            .replace(/<[^>]+>/g, " ")
            .trim();
          if (
            response.MembershipExclusivesPromo &&
            /^\s*(?:[•*-]\s*)?offer\b/i.test(admission)
          )
            recordType = "membership_offer";
        }
      }
      const applyRecovery = (value, performanceIndex) => {
        const recovery = recoveryByOccurrence.get(
          `${sourceName}\u0000${recordRef}\u0000${performanceIndex}`,
        );
        if (recovery?.outcome !== "recovered") return value;
        return {
          ...value,
          venue: recovery.venue ?? recovery.address ?? value.venue,
          address: recovery.address ?? value.address,
          locationRecovery: {
            method: "tinyfish_search_verified",
            artifactRef: `normalized/missing-venue-recovery.json#/records/${recoveryRecords.indexOf(recovery)}`,
            evidenceUrls: recovery.evidenceUrls ?? [],
            queryHash: recovery.queryHash,
          },
        };
      };
      const effectiveRecord = record.performances?.length
        ? {
            ...record,
            performances: record.performances.map(applyRecovery),
          }
        : applyRecovery(record, 0);
      const performances = effectiveRecord.performances?.length
        ? effectiveRecord.performances
        : [effectiveRecord];
      performances.forEach((performance, performanceIndex) => {
        sourceAccounting[sourceName].occurrencesEmitted += 1;
        const event = canonicalEvent(
          sourceName,
          recordRef,
          effectiveRecord,
          performance,
          performanceIndex,
        );
        if (event.locationEvidenceIssue)
          diagnostics.push({
            stage: "normalization",
            sourceName,
            sourceRecordRef: recordRef,
            occurrenceIndex: performanceIndex,
            ...event.locationEvidenceIssue,
          });
        const reasonCode = exclusionReason(
          { ...effectiveRecord, ...performance },
          event,
          recordType,
          run.window.start,
        );
        if (reasonCode) {
          sourceAccounting[sourceName].excludedOccurrences += 1;
          excluded.push({
            reasonCode,
            sourceRecordRef: recordRef,
            occurrenceIndex: performanceIndex,
            event,
          });
        } else {
          if (!event.venue && !event.address)
            diagnostics.push({
              stage: "normalization",
              sourceName,
              sourceRecordRef: recordRef,
              occurrenceIndex: performanceIndex,
              reasonCode: "missing_venue",
              action: "eligible_for_venue_research",
            });
          let dateAssessment;
          try {
            dateAssessment = assessDateQuality(event, {
              asOf: run.window.start,
            });
          } catch {
            dateAssessment = failedDateAssessment(event, {
              asOf: run.window.start,
            });
            diagnostics.push({
              stage: "normalization",
              sourceName,
              sourceRecordRef: recordRef,
              occurrenceIndex: performanceIndex,
              reasonCode: "date_assessment_failed",
              action: "held_for_review",
            });
          }
          if (dateAssessment.status === "questionable") {
            sourceAccounting[sourceName].dateReviewOccurrences += 1;
            dateReviews.push(
              createDateReviewItem(event, dateAssessment, {
                asOf: run.window.start,
                sourceRecordRef: recordRef,
                occurrenceIndex: performanceIndex,
              }),
            );
            return;
          }
          sourceAccounting[sourceName].eligiblePreDedup += 1;
          eligible.push(event);
        }
      });
    }
  }

  const events = [];
  for (const candidate of eligible) {
    const existing = events.find(
      (event) =>
        event.sourceName === candidate.sourceName &&
        sameEvent(event, candidate, eligible),
    );
    if (!existing) {
      candidate.mergedEventId = mergedId(candidate.sources);
      events.push(candidate);
      decisions.push({
        inputIds: candidate.sourceOccurrenceIds,
        outputId: candidate.occurrenceId,
        mergedEventId: candidate.mergedEventId,
        decision: "retained",
        evidence: "unique title, venue, and interval",
        primarySource: candidate.sources[0].source,
      });
      continue;
    }
    sourceAccounting[candidate.sourceName].duplicateCollapsed += 1;
    const combinedSources = [
      ...new Map(
        [...existing.sources, ...candidate.sources].map((source) => [
          JSON.stringify([
            source.source,
            source.sourceId,
            source.sourceUrl,
            source.verifiedEventUrl,
            source.recordRef,
          ]),
          source,
        ]),
      ).values(),
    ];
    const combinedOccurrenceIds = [
      ...existing.sourceOccurrenceIds,
      ...candidate.sourceOccurrenceIds,
    ];
    const combinedStableOccurrenceIds = [
      ...(existing.stableSourceOccurrenceIds ?? []),
      ...(candidate.stableSourceOccurrenceIds ?? []),
    ];
    const combinedProvenanceRefs = [
      ...existing.provenanceRefs,
      ...candidate.provenanceRefs,
    ];
    const combinedParentActivities = [
      ...(existing.sourceParentActivities ?? []),
      ...(candidate.sourceParentActivities ?? []),
    ];
    const combinedContributions = [
      ...existing.sourceContributions,
      ...candidate.sourceContributions,
    ];
    const previousMergedEventId = existing.mergedEventId;
    const retained =
      schedulePrecision(candidate) > schedulePrecision(existing)
        ? Object.assign(existing, candidate)
        : existing;
    retained.sources = combinedSources;
    retained.sourceOccurrenceIds = combinedOccurrenceIds;
    retained.stableSourceOccurrenceIds = [
      ...new Set(combinedStableOccurrenceIds),
    ];
    retained.provenanceRefs = combinedProvenanceRefs;
    retained.sourceParentActivities = combinedParentActivities;
    retained.sourceContributions = combinedContributions;
    retained.mergedEventId = mergedId(combinedSources);
    decisions.push({
      inputIds: [previousMergedEventId, ...candidate.sourceOccurrenceIds],
      outputId: retained.occurrenceId,
      mergedEventId: retained.mergedEventId,
      decision: "merged",
      evidence:
        "normalized title and venue match with overlapping interval; retained the most precise schedule",
      primarySource: combinedSources.toSorted(
        (a, b) => sourceOrder.get(a.source) - sourceOrder.get(b.source),
      )[0].source,
    });
  }
  events.sort(
    (a, b) =>
      (interval(a)?.start ?? Infinity) - (interval(b)?.start ?? Infinity) ||
      codePointCompare(a.id, b.id),
  );
  for (const event of events) {
    event.sources.sort(
      (a, b) =>
        sourceOrder.get(a.source) - sourceOrder.get(b.source) ||
        codePointCompare(a.sourceId, b.sourceId),
    );
    event.sourceOccurrenceIds = [
      ...new Set(
        event.sources.map((source) =>
          qualifiedOccurrenceId(source.source, source.sourceId),
        ),
      ),
    ];
    event.provenanceRefs = [
      ...new Set([
        ...event.sources.map((source) => source.recordRef),
        ...(event.provenanceRefs ?? []),
      ]),
    ];
    event.occurrenceId = event.sourceOccurrenceIds[0];
    event.id = event.occurrenceId;
    event.sourceName = event.sources[0].source;
    event.sourceEventId = event.sources[0].sourceId;
    event.parentListingId = `${event.sourceName}:${event.parentEventId}`;
    event.sourceParentActivities = [
      ...new Map(
        (event.sourceParentActivities ?? []).map((parent) => [
          `${parent.source}\0${parent.parentActivityId ?? ""}\0${parent.parentListingId ?? ""}`,
          parent,
        ]),
      ).values(),
    ].sort(
      (a, b) =>
        sourceOrder.get(a.source) - sourceOrder.get(b.source) ||
        codePointCompare(a.parentActivityId ?? "", b.parentActivityId ?? ""),
    );
    event.mergedEventId = mergedId(event.sources);
    event.eventUrl =
      event.sources
        .map((source) => source.verifiedEventUrl ?? source.sourceUrl)
        .find((url) => {
          try {
            return ["http:", "https:"].includes(new URL(url).protocol);
          } catch {
            return false;
          }
        }) ?? null;
    event.officialUrl = event.eventUrl;
    sourceAccounting[event.sources[0].source].acceptedPrimary += 1;
  }

  const venues = new Map(),
    branchIds = new Map();
  for (const event of events) {
    if (
      (event.publicPlacement === "off_map" &&
        event.mappingStatus !== "pending_review") ||
      event.lifecycleState !== "active"
    ) {
      event.venueId = null;
      event.contentHash = visibleContentHash(event);
      continue;
    }
    const key = normalizeText(event.venue);
    if (!venues.has(key)) {
      const hash = sha(key);
      let id = `venue-${hash.slice(0, 16)}`;
      if (branchIds.has(id) && branchIds.get(id) !== key) {
        const previousKey = branchIds.get(id);
        const previous = venues.get(previousKey);
        branchIds.delete(id);
        previous.id = `venue-${sha(previousKey)}`;
        branchIds.set(previous.id, previousKey);
        id = `venue-${hash}`;
      }
      branchIds.set(id, key);
      venues.set(key, { id, venue: event.venue, eventIds: [] });
    }
    venues.get(key).eventIds.push(event.id);
    event.venueId = venues.get(key).id;
    event.contentHash = visibleContentHash(event);
  }
  const activityProjection = projectEventActivities({
    events,
    runId: run.runId,
    generatedAt: run.startedAt ?? run.window?.start ?? new Date().toISOString(),
  });
  const artifactRefs = [
    "normalized/events.json",
    "normalized/activities.json",
    "normalized/activity-grouping-reviews.json",
    "normalized/activity-grouping-decisions.json",
    "normalized/parent-activity-grouping.json",
    "normalized/date-reviews.json",
    "normalized/excluded.json",
    "normalized/invalid.json",
    "normalized/dedup-decisions.json",
  ];
  atomicJson(
    join(runDir, "normalized/events.json"),
    envelope(run.runId, null, events),
  );
  atomicJson(
    join(runDir, "normalized/activities.json"),
    activityProjection.activities,
  );
  atomicJson(
    join(runDir, "normalized/activity-grouping-reviews.json"),
    activityProjection.reviews,
  );
  atomicJson(
    join(runDir, "normalized/activity-grouping-decisions.json"),
    activityProjection.decisions,
  );
  atomicJson(
    join(runDir, "normalized/parent-activity-grouping.json"),
    activityProjection.parentGrouping,
  );
  atomicJson(
    join(runDir, "normalized/date-reviews.json"),
    envelope(run.runId, null, dateReviews),
  );
  atomicJson(
    join(runDir, "normalized/excluded.json"),
    envelope(run.runId, null, excluded),
  );
  atomicJson(
    join(runDir, "normalized/invalid.json"),
    envelope(run.runId, null, invalid),
  );
  atomicJson(
    join(runDir, "normalized/dedup-decisions.json"),
    envelope(run.runId, null, decisions),
  );
  return {
    status: "success",
    artifactRefs,
    counts: {
      eligiblePreDedup: eligible.length,
      dateReviewOccurrences: dateReviews.length,
      duplicateCollapsed: eligible.length - events.length,
      acceptedPostDedup: events.length,
      acceptedPrimary: events.length,
      activities: activityProjection.activities.counts.activities,
      activitySessions: activityProjection.activities.counts.sessions,
      activityVenueGroups: activityProjection.activities.counts.venueGroups,
      sourceOffers: activityProjection.activities.counts.sourceOffers,
      activityGroupingReviews: activityProjection.reviews.counts.records,
      parentGroupingCandidates:
        activityProjection.parentGrouping.counts.candidates,
      parentGroupingMerges:
        activityProjection.parentGrouping.counts.mergedParents,
      parentGroupingReviews: activityProjection.parentGrouping.counts.reviews,
    },
    venueBranches: [...venues.values()],
    sourceAccounting,
    diagnostics,
    dateQuality: {
      assessed: eligible.length + dateReviews.length,
      plausible: eligible.length,
      ...summarizeDateReviews(dateReviews),
    },
    sourceReclassifications,
    evidence: {
      uniqueActivities: activityProjection.activities.counts.activities,
      levels: Object.fromEntries(
        [...new Set(events.map((event) => event.evidenceLevel ?? "direct"))]
          .sort()
          .map((level) => [
            level,
            events.filter(
              (event) => (event.evidenceLevel ?? "direct") === level,
            ).length,
          ]),
      ),
      upgrades: {},
    },
    sourceReconciliation: {
      accounted: Object.values(state.sources).every((source) =>
        ["success", "blocked", "failed", "pilot_failed", "disabled"].includes(
          source.status,
        ),
      ),
      statuses: Object.fromEntries(
        Object.entries(state.sources).map(([name, source]) => [
          name,
          source.status,
        ]),
      ),
    },
  };
}

export { interval as normalizedEventInterval, normalizeText };
