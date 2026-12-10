import { createHash } from "node:crypto";
import {
  explicitContinuousSchedule,
  normalizeSingaporeTimestamp,
  parseClock,
} from "./schedule-semantics.mjs";

export const SCHEDULE_KINDS = new Set([
  "exact",
  "range",
  "recurring",
  "selectable",
  "anytime",
  "unverified",
]);
export const PUBLIC_PLACEMENTS = new Set(["mapped", "off_map", "none"]);
export const MAPPING_STATUSES = new Set([
  "approved",
  "not_required",
  "pending_review",
]);
export const LIFECYCLE_STATES = new Set([
  "active",
  "held",
  "archived",
  "excluded",
]);
export const FRESHNESS_STATES = new Set(["current", "stale"]);
export const OFF_MAP_SUBTYPES = new Set([
  "secret_tba",
  "multiple_locations",
  "mobile_route",
  "broad_area",
  "geometry_unavailable",
]);
export const EVIDENCE_LEVELS = new Set([
  "direct",
  "direct_corroborated",
  "editorial_authoritative",
  "editorial_evidence_incomplete",
  "evidence_conflict",
  "excluded",
]);

const sha = (value) => createHash("sha256").update(String(value)).digest("hex");
const clean = (value) =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const normalized = (value) =>
  String(value ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase("en-SG")
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
const stableId = (prefix, parts) =>
  `${prefix}:${sha(JSON.stringify(parts)).slice(0, 24)}`;
const validDate = (value, options) =>
  normalizeSingaporeTimestamp(clean(value), options);

function displayRange(value) {
  const source = clean(value)?.replace(/^\*+\s*/, "") ?? "";
  const parts = source.split(/\s+(?:to|[-–—])\s+/i);
  if (parts.length !== 2) return { start: null, end: null };
  const yearToken = source.match(/\b(20\d{2})\b|[’'](\d{2})\b/);
  const year = yearToken ? (yearToken[1] ?? `20${yearToken[2]}`) : null;
  const monthPattern =
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/i;
  const endMonth = parts[1].match(monthPattern)?.[1] ?? null;
  const complete = (part, fallbackMonth = null) => {
    let text = part
      .replace(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+/i, "")
      .replace(/\s*·.*$/, "")
      .trim();
    if (!monthPattern.test(text) && fallbackMonth)
      text = `${text} ${fallbackMonth}`;
    if (!/\b20\d{2}\b|[’']\d{2}\b/.test(text) && year) text = `${text} ${year}`;
    return text;
  };
  return {
    start: validDate(complete(parts[0], endMonth)),
    end: validDate(complete(parts[1]), { endOfDay: true }),
  };
}

export function normalizeSchedule(schedule = {}, record = {}) {
  const suppliedKind = clean(schedule.kind);
  let kind = SCHEDULE_KINDS.has(suppliedKind) ? suppliedKind : null;
  const displayText = clean(schedule.displayText ?? record.dateText);
  const unreliableText =
    /^(?:tba|tbc|to be (?:confirmed|announced|advised)|date to be confirmed|coming soon|details? forthcoming)$/i.test(
      displayText ?? "",
    );
  if (unreliableText) kind = "unverified";
  const range = displayRange(displayText);
  const fallbackTime = parseClock(displayText) ? displayText : record.timeText;
  let start =
    validDate(schedule.start ?? record.startDateTime, {
      fallbackTime,
    }) ??
    range.start ??
    validDate(record.dateText, {
      fallbackTime,
    });
  const clockRange = clean(record.timeText)?.match(
    /^(\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\d{1,2}:\d{2})\s*[-–—]\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\d{1,2}:\d{2})$/i,
  );
  const rangeStartClock = clockRange && parseClock(clockRange[1]);
  const rangeEndClock = clockRange && parseClock(clockRange[2]);
  const sharedMeridiemAmbiguous =
    clockRange &&
    /(?:am|pm)$/i.test(clockRange[2]) &&
    !/(?:am|pm)$/i.test(clockRange[1]);
  const explicitEnd = schedule.end ?? record.endDateTime;
  let end =
    validDate(schedule.end ?? record.endDateTime, {
      fallbackTime: schedule.kind === "exact" ? fallbackTime : null,
      endOfDay: schedule.kind === "range",
    }) ??
    range.end ??
    (!sharedMeridiemAmbiguous &&
    rangeStartClock &&
    rangeEndClock &&
    record.dateText
      ? validDate(record.dateText, { fallbackTime: rangeEndClock })
      : null);
  // Only a source clock range with no separate end date implies overnight.
  if (
    !explicitEnd &&
    !range.end &&
    rangeStartClock &&
    rangeEndClock &&
    !sharedMeridiemAmbiguous &&
    start &&
    end &&
    Date.parse(end) < Date.parse(start)
  ) {
    end = new Date(Date.parse(end) + 24 * 60 * 60 * 1000 + 8 * 60 * 60 * 1000)
      .toISOString()
      .replace(/\.000Z$/, "+08:00");
  }
  if (kind === "exact" && range.start && range.end && range.start !== range.end)
    kind = "range";
  const sessionRefs = [
    ...new Set((schedule.sessionRefs ?? []).filter(Boolean).map(String)),
  ].sort();
  if (!kind) {
    if (schedule.recurrence) kind = "recurring";
    else if (record._concretePerformance === true && start) kind = "exact";
    else if (sessionRefs.length || (record.performances?.length ?? 0) > 1)
      kind = "selectable";
    else if (
      start &&
      end &&
      start !== end &&
      explicitContinuousSchedule(displayText)
    )
      kind = "range";
    else if (start) kind = "exact";
    else if (
      record.anytime === true ||
      /\b(?:anytime|by appointment|choose (?:a |your )?date|selectable dates?)\b/i.test(
        schedule.displayText ?? record.dateText ?? "",
      )
    )
      kind = "anytime";
    else if (clean(schedule.displayText ?? record.dateText))
      kind = /\b(?:daily|weekly|every\s+\w+)\b/i.test(
        schedule.displayText ?? record.dateText,
      )
        ? "recurring"
        : "exact";
    else kind = "unverified";
  }
  if (["selectable", "unverified", "recurring", "anytime"].includes(kind)) {
    start = null;
    end = null;
  }
  const endInferred =
    schedule.endInferred === true ||
    (kind === "exact" &&
      Boolean(start) &&
      (!end || Date.parse(end) < Date.parse(start)));
  if (
    kind === "exact" &&
    start &&
    (!end || Date.parse(end) < Date.parse(start))
  )
    end = start;
  const rawStart = schedule.start ?? record.startDateTime ?? record.dateText;
  const precision =
    schedule.startPrecision ??
    (record.allDay === true ||
    (typeof rawStart === "string" &&
      !/T\d{2}:\d{2}/.test(rawStart) &&
      Boolean(validDate(rawStart)) &&
      !parseClock(`${rawStart} ${record.timeText ?? ""}`))
      ? "date"
      : typeof rawStart === "string" &&
          (/T\d{2}:\d{2}/.test(rawStart) ||
            Boolean(parseClock(`${rawStart} ${record.timeText ?? ""}`)))
        ? "time"
        : null);
  const rawEnd = schedule.end ?? record.endDateTime;
  const endPrecision =
    schedule.endPrecision ??
    (rawEnd && validDate(rawEnd) !== validDate(rawEnd, { endOfDay: true })
      ? "date"
      : null);
  let finalKnownOccurrence = validDate(
    schedule.finalKnownOccurrence ?? end ?? record.endDateTime,
    { endOfDay: true },
  );
  // Normalized date-only values may already contain a midnight timestamp.
  // Preserve their precision when calculating expiry, including after replay.
  const dateOnlyEnd =
    endPrecision === "date" ||
    (kind === "exact" && endInferred) ||
    (!endPrecision &&
      precision === "date" &&
      kind === "exact" &&
      (endInferred || end === start));
  if (dateOnlyEnd && finalKnownOccurrence) {
    const singaporeDay = new Date(
      Date.parse(finalKnownOccurrence) + 8 * 60 * 60 * 1000,
    )
      .toISOString()
      .slice(0, 10);
    finalKnownOccurrence = `${singaporeDay}T23:59:59.999+08:00`;
  }
  return {
    kind,
    start,
    ...(precision ? { startPrecision: precision } : {}),
    ...(endInferred ? { endInferred: true } : {}),
    ...(endPrecision ? { endPrecision } : {}),
    end: ["exact", "range"].includes(kind) ? (end ?? start) : null,
    recurrence: kind === "recurring" ? (schedule.recurrence ?? null) : null,
    sessionRefs,
    displayText,
    finalKnownOccurrence,
    ...(clean(schedule.evidenceReasonCode)
      ? { evidenceReasonCode: clean(schedule.evidenceReasonCode) }
      : {}),
  };
}

export function isOrdinaryAttractionAdmission(record = {}) {
  const title = normalized(record.title);
  const primaryProduct = normalized(
    record.primaryProduct ?? record.productType ?? record.category,
  );
  const description = normalized(
    [
      record.title,
      record.description,
      record.schedule?.displayText,
      record.dateText,
    ]
      .filter(Boolean)
      .join(" "),
  );
  const productText = [primaryProduct, title].filter(Boolean).join(" ");
  const fixedAttraction =
    /\b(?:permanent attraction|museum|heritage cent(?:re|er)|science cent(?:re|er)|experience studio|observation deck|theme park|waterpark|aquarium|zoo|bird park|planetarium|digital dome theatre|botanical garden)\b/;
  const generalEntry =
    record.generalAdmission === true ||
    /\b(?:general|standard|regular) admission\b|\b(?:admission|entry) (?:ticket|tickets|to|for)\b|\btickets? include(?:s|d)? admission\b/.test(
      description,
    );
  const continuous =
    record.continuouslyAvailable === true ||
    /\b(?:daily|opening hours|open every day|valid any day|various dates?|select (?:a |your )?dates?|choose (?:a |your )?date|monday (?:to|through|-) sunday|regular range)\b/.test(
      description,
    );
  const fixedPermanent =
    record.permanentFixedAttraction === true ||
    fixedAttraction.test(productText) ||
    (generalEntry && fixedAttraction.test(description)) ||
    /\bpermanent (?:fixed )?attraction\b/.test(description);
  const distinctProgramme =
    record.distinctProgramme === true ||
    /\b(?:special|seasonal|festival|limited run|workshop|guided tour|facilitated|masterclass|concert|performance|programme|photography walk|astronomy night)\b/.test(
      productText,
    );
  return (
    (generalEntry || fixedAttraction.test(productText)) &&
    continuous &&
    fixedPermanent &&
    !distinctProgramme
  );
}

export function assessActivityInclusion(
  record = {},
  { asOf = Date.now() } = {},
) {
  const schedule = normalizeSchedule(record.schedule, record);
  const physicalScope = normalized(
    [record.scope, record.venue, record.address].filter(Boolean).join(" "),
  );
  const final = Date.parse(schedule.finalKnownOccurrence ?? schedule.end ?? "");
  // These classifications require affirmative source evidence. A pickup
  // address, a generic tour title, or an old TBA label is not sufficient.
  const sourceDescription = normalized(record.description);
  const mobileRoute =
    record.mobileRouteConfirmed === true ||
    (/\bhop on hop off\b/.test(
      normalized([record.title, record.description].join(" ")),
    ) &&
      /\b(?:between|continuous loop|boarding points?|multiple stops?)\b/.test(
        sourceDescription,
      )) ||
    /\b(?:participants|guests|passengers|riders) (?:travel|walk|cycle|ride|journey) (?:along|through|between)\b/.test(
      sourceDescription,
    );
  const undisclosedVenue =
    record.locationDisclosure === "undisclosed" ||
    /\b(?:venue|location) (?:will (?:only )?be|is) (?:kept secret|undisclosed|revealed (?:only )?after booking)\b/.test(
      sourceDescription,
    );
  if (mobileRoute || undisclosedVenue)
    return {
      eligible: false,
      lifecycleState: "excluded",
      reasonCode: mobileRoute ? "mobile_route" : "undisclosed_venue",
      schedule,
    };
  if (record.purePromotion === true || record.recordType === "membership_offer")
    return {
      eligible: false,
      lifecycleState: "excluded",
      reasonCode: "pure_promotion",
      schedule,
    };
  if (record.mode === "online" || record.isOnline === true)
    return {
      eligible: false,
      lifecycleState: "excluded",
      reasonCode: "online_only",
      schedule,
    };
  if (
    record.scope === "overseas" ||
    /\b(?:johor|malaysia|indonesia|batam|bintan|kuala lumpur)\b/.test(
      physicalScope,
    )
  )
    return {
      eligible: false,
      lifecycleState: "excluded",
      reasonCode: "outside_sg",
      schedule,
    };
  if (isOrdinaryAttractionAdmission(record))
    return {
      eligible: false,
      lifecycleState: "excluded",
      reasonCode: "ordinary_attraction_admission",
      schedule,
    };
  if (Number.isFinite(final) && final < Number(new Date(asOf)))
    return {
      eligible: false,
      lifecycleState: "archived",
      reasonCode: "expired",
      schedule,
    };
  if (!clean(record.title))
    return {
      eligible: false,
      lifecycleState: "held",
      reasonCode: "missing_title",
      schedule,
    };
  if (schedule.kind === "unverified")
    return {
      eligible: true,
      lifecycleState: "held",
      reasonCode: "schedule_unverified",
      schedule,
    };
  return {
    eligible: true,
    lifecycleState: "active",
    reasonCode: schedule.kind === "anytime" ? "anytime" : "eligible_activity",
    schedule,
  };
}

export function assessEditorialSufficiency(record = {}, directRecords = []) {
  if (record.conflict === true)
    return {
      decision: "review",
      evidenceLevel: "evidence_conflict",
      reasonCode: "evidence_conflict",
    };
  if (record.purePromotion === true)
    return {
      decision: "exclude",
      evidenceLevel: "excluded",
      reasonCode: "pure_promotion",
    };
  if (directRecords.length)
    return {
      decision: "eligible",
      evidenceLevel: "direct_corroborated",
      reasonCode: "direct_corroborated",
      primaryEvidenceId: directRecords[0].sourceRecordId,
    };
  const schedule = normalizeSchedule(
    record.schedule ?? { kind: record.scheduleKind },
    record,
  );
  const specific =
    record.specific !== false &&
    Boolean(clean(record.title) ?? clean(record.claims?.title));
  const current = record.current !== false;
  const singapore =
    normalized(record.scope ?? record.claims?.scope) === "singapore";
  const placement = record.publicPlacement ?? record.location?.publicPlacement;
  const usableSchedule = schedule.kind !== "unverified";
  if (
    specific &&
    current &&
    singapore &&
    usableSchedule &&
    ["mapped", "off_map"].includes(placement)
  ) {
    return {
      decision: "eligible",
      evidenceLevel: "editorial_authoritative",
      reasonCode: "editorial_sufficient",
      primaryEvidenceId: record.sourceRecordId,
    };
  }
  return {
    decision: "review",
    evidenceLevel: "editorial_evidence_incomplete",
    reasonCode: "editorial_evidence_incomplete",
  };
}

export function assessLocationState(location = {}) {
  if (location.approvedLocationId && location.geometryApproved === true)
    return {
      publicPlacement: "mapped",
      mappingStatus: "approved",
      offMapSubtype: null,
      lifecycleState: "active",
      reasonCode: "building_approved",
    };
  if (OFF_MAP_SUBTYPES.has(location.offMapSubtype))
    return {
      publicPlacement: "off_map",
      mappingStatus: "not_required",
      offMapSubtype: location.offMapSubtype,
      lifecycleState: "active",
      reasonCode: location.offMapSubtype,
    };
  if (
    location.singaporeScopeReliable === true &&
    location.generalLocationUsable === true
  )
    return {
      publicPlacement: "off_map",
      mappingStatus: "pending_review",
      offMapSubtype: "geometry_unavailable",
      lifecycleState: "active",
      reasonCode: "location_conflict",
    };
  return {
    publicPlacement: "none",
    mappingStatus: "pending_review",
    offMapSubtype: null,
    lifecycleState: "held",
    reasonCode: "location_conflict",
  };
}

export function inferOffMapSubtype(record = {}) {
  if (OFF_MAP_SUBTYPES.has(record.offMapSubtype)) return record.offMapSubtype;
  const title = normalized(record.title);
  const venue = normalized(
    record.venue ?? record.venueName ?? record.publishedVenueName,
  );
  const description = normalized(record.description);
  const activityEvidence = [title, description].filter(Boolean).join(" ");
  const coordinates = record.sourceCoordinates ?? record.coordinates;
  const hasCoordinates =
    Number.isFinite(Number(coordinates?.lat)) &&
    Number.isFinite(Number(coordinates?.lng));
  const hasSingleMeetingPoint = Boolean(
    clean(record.address) || clean(record.postalCode) || hasCoordinates,
  );
  const routeInTitle =
    /\b(?:bike|bicycle|cycling|walking)\b.*\btour\b|\btour\b.*\b(?:bike|bicycle|cycling|walking)\b|\bpub crawl\b/.test(
      title,
    );
  const operatorCorroboratesTour =
    /\btour\b/.test(title) && /\btour\b/.test(venue) && title !== venue;
  const explicitMultiStopRoute =
    /\bhop on hop off\b/.test(activityEvidence) &&
    /\b(?:between|continuous loop|boarding points?|hop on points?|disembark|multiple stops?)\b/.test(
      activityEvidence,
    );
  if (
    explicitMultiStopRoute ||
    (!hasSingleMeetingPoint && (routeInTitle || operatorCorroboratesTour))
  )
    return "mobile_route";
  return null;
}

export function deriveEventFreshness(contributions = [], materialFields = []) {
  const fieldFreshness = Object.fromEntries(
    materialFields.map((field) => {
      const supporters = contributions.filter((item) =>
        item.fields?.includes(field),
      );
      return [
        field,
        supporters.some((item) => item.freshness === "current")
          ? "current"
          : "stale",
      ];
    }),
  );
  const freshness = Object.values(fieldFreshness).every(
    (value) => value === "current",
  )
    ? "current"
    : "stale";
  return {
    freshness,
    staleReason:
      freshness === "stale"
        ? (contributions.find((item) => item.freshness === "stale")
            ?.staleReason ?? "source_incomplete")
        : null,
    fieldFreshness,
  };
}

export function normalizeActivityContract(input = {}) {
  const sourceRecordIds = [
    ...new Set(
      [input.sourceRecordId, ...(input.sourceRecordIds ?? [])].filter(Boolean),
    ),
  ].sort();
  const parentActivityId =
    input.parentActivityId ??
    stableId("activity", [
      input.sourceName,
      sourceRecordIds,
      normalized(input.title),
    ]);
  const schedule = normalizeSchedule(input.schedule, input);
  const sessions = (input.sessions ?? []).map((session, index) => ({
    sessionId:
      session.sessionId ??
      stableId("session", [
        parentActivityId,
        session.sourceSessionId ?? index,
        session.schedule ?? schedule,
      ]),
    parentActivityId,
    sourceSessionIds: [session.sourceSessionId].filter(Boolean),
    schedule: normalizeSchedule(session.schedule ?? schedule, session),
    availability: session.availability ?? "unknown",
    accessRestriction: session.accessRestriction ?? null,
    evidenceRefs: session.evidenceRefs ?? [],
    venueOccurrenceIds: [],
  }));
  const venueOccurrences = (input.venueOccurrences ?? []).map(
    (venue, index) => ({
      venueOccurrenceId:
        venue.venueOccurrenceId ??
        stableId("venue-occurrence", [
          parentActivityId,
          venue.venueKey ?? venue.publishedVenueName ?? index,
        ]),
      parentActivityId,
      sessionIds: venue.sessionIds ?? [],
      publishedVenueName: clean(venue.publishedVenueName ?? venue.name),
      address: clean(venue.address),
      postalCode: clean(venue.postalCode),
      unit: clean(venue.unit),
      sourceCoordinates: venue.sourceCoordinates ?? null,
      publicPlacement: venue.publicPlacement ?? "none",
      mappingStatus: venue.mappingStatus ?? "pending_review",
      offMapSubtype: venue.offMapSubtype ?? null,
      approvedLocationId: venue.approvedLocationId ?? null,
      locationAssessmentId:
        venue.locationAssessmentId ??
        stableId("location-assessment", [parentActivityId, index, venue]),
    }),
  );
  const placement =
    venueOccurrences.length &&
    venueOccurrences.every((item) => item.publicPlacement === "mapped")
      ? "mapped"
      : venueOccurrences.some((item) => item.publicPlacement === "off_map")
        ? "off_map"
        : "none";
  const mappingStatus = venueOccurrences.some(
    (item) => item.mappingStatus === "pending_review",
  )
    ? "pending_review"
    : venueOccurrences.length &&
        venueOccurrences.every((item) => item.mappingStatus === "approved")
      ? "approved"
      : "not_required";
  const sourceContributions =
    input.sourceContributions ??
    sourceRecordIds.map((sourceRecordId) => ({
      sourceRecordId,
      freshness: "current",
      fields: ["title", "schedule", "location"],
    }));
  const freshnessState = deriveEventFreshness(
    sourceContributions,
    input.materialFields ?? ["title", "schedule", "location"],
  );
  const lifecycleState =
    input.lifecycleState ?? (placement === "none" ? "held" : "active");
  const activity = {
    schemaVersion: "3.0",
    parentActivityId,
    publishedEventId:
      input.publishedEventId ?? stableId("event", [parentActivityId]),
    sourceRecordIds,
    title: clean(input.title),
    schedule,
    sessions,
    venueOccurrences,
    sourceContributions,
    lifecycleState,
    publicPlacement: input.publicPlacement ?? placement,
    mappingStatus: input.mappingStatus ?? mappingStatus,
    freshness: input.freshness ?? freshnessState.freshness,
    staleReason: input.staleReason ?? freshnessState.staleReason,
    fieldFreshness: input.fieldFreshness ?? freshnessState.fieldFreshness,
    evidenceLevel: input.evidenceLevel ?? "direct",
    primaryEvidenceId: input.primaryEvidenceId ?? sourceRecordIds[0] ?? null,
  };
  validateActivityContract(activity);
  return activity;
}

export function validateActivityContract(activity) {
  if (
    activity?.schemaVersion !== "3.0" ||
    !activity.parentActivityId ||
    !activity.publishedEventId
  )
    throw new Error("Activity contract requires stable v3 identities");
  if (!SCHEDULE_KINDS.has(activity.schedule?.kind))
    throw new Error("Activity schedule kind is invalid");
  if (
    !PUBLIC_PLACEMENTS.has(activity.publicPlacement) ||
    !MAPPING_STATUSES.has(activity.mappingStatus) ||
    !LIFECYCLE_STATES.has(activity.lifecycleState) ||
    !FRESHNESS_STATES.has(activity.freshness)
  )
    throw new Error("Activity state dimensions are invalid");
  if (
    activity.publicPlacement === "mapped" &&
    activity.mappingStatus !== "approved"
  )
    throw new Error("Mapped activity requires approved mapping");
  if (
    activity.publicPlacement === "none" &&
    activity.lifecycleState === "active"
  )
    throw new Error("Active activity requires mapped or off-map placement");
  for (const venue of activity.venueOccurrences ?? []) {
    if (
      !PUBLIC_PLACEMENTS.has(venue.publicPlacement) ||
      !MAPPING_STATUSES.has(venue.mappingStatus)
    )
      throw new Error("Venue occurrence state is invalid");
    if (
      venue.publicPlacement === "mapped" &&
      (!venue.approvedLocationId || venue.mappingStatus !== "approved")
    )
      throw new Error(
        "Mapped venue occurrence requires approved location identity",
      );
    if (venue.offMapSubtype && !OFF_MAP_SUBTYPES.has(venue.offMapSubtype))
      throw new Error("Venue occurrence off-map subtype is invalid");
  }
  return activity;
}
