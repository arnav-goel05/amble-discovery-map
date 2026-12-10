import {
  createFilterOptionCatalog,
  matchesWhere,
  projectFilterTokens,
  reconcileFilterTokens,
} from "./event-filter-options.js";
import {
  createSessionProjector,
  isCurrentSession,
  sessionWindow,
  summarizeSessions,
} from "./event-session-projection.js";

const normalize = (value) =>
  String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");

const normalizeTitle = (value) =>
  displayText(value)
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

const displayText = (value) =>
  String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
const eventIdentity = (landmarkId, eventId) => `${landmarkId}::${eventId}`;
const eventCandidateIdentity = (landmarkId, eventId) =>
  `event:${landmarkId}:${eventId}`;

function candidateCoordinates(event, landmark) {
  const source = event?.coordinates || landmark?.anchor;
  const longitude = Number(Array.isArray(source) ? source[0] : source?.lng);
  const latitude = Number(Array.isArray(source) ? source[1] : source?.lat);
  return Number.isFinite(longitude) &&
    longitude >= -180 &&
    longitude <= 180 &&
    Number.isFinite(latitude) &&
    latitude >= -90 &&
    latitude <= 90
    ? [longitude, latitude]
    : null;
}

function candidateEvidence(event) {
  const references = [];
  for (const source of Array.isArray(event?.sources) ? event.sources : []) {
    for (const value of [
      source?.recordRef,
      source?.sourceUrl,
      source?.sourceId,
    ]) {
      if (
        typeof value === "string" &&
        value.trim() &&
        !references.includes(value.trim())
      )
        references.push(value.trim());
    }
  }
  for (const value of [event?.eventUrl, event?.sourceUrl]) {
    if (
      typeof value === "string" &&
      value.trim() &&
      !references.includes(value.trim())
    )
      references.push(value.trim());
  }
  return references;
}

function safeSourceOffers(occurrences) {
  const offers = new Map();
  for (const occurrence of occurrences)
    for (const source of occurrence.sourceEvent?.sources ?? []) {
      try {
        const url = new URL(source.sourceUrl ?? source.url);
        if (!["http:", "https:"].includes(url.protocol)) continue;
        url.hash = "";
        for (const key of [...url.searchParams.keys()])
          if (/^(?:utm_|fbclid$|gclid$)/i.test(key))
            url.searchParams.delete(key);
        url.searchParams.sort();
        const href = url.href.replace(/\?$/, "");
        const label =
          displayText(source.source) || url.hostname.replace(/^www\./, "");
        offers.set(`${label}\0${href}`, { label, url: href });
      } catch {
        // Invalid source links are intentionally unavailable in the public UI.
      }
    }
  return [...offers.values()].sort(
    (a, b) => a.label.localeCompare(b.label) || a.url.localeCompare(b.url),
  );
}

function activityResult(
  matchingOccurrences,
  allOccurrences,
  diagnostics = null,
  projectSessions = createSessionProjector(),
  nowMs = Date.now(),
) {
  const representative = matchingOccurrences[0] ?? allOccurrences[0];
  const canonicalActivity = representative.sourceEvent;
  if (
    canonicalActivity?.activityId === representative.activityId &&
    Array.isArray(canonicalActivity.sessions) &&
    Array.isArray(canonicalActivity.venueGroups)
  ) {
    const cached = projectSessions(canonicalActivity, diagnostics);
    const sessions = cached.sessions.filter((session) =>
      isCurrentSession(session, nowMs),
    );
    const eligibleIds = new Set(sessions.map((session) => session.sessionId));
    const matchingSessionIds = new Set(
      matchingOccurrences.flatMap(
        (occurrence) => occurrence.matchingSessionIds ?? [],
      ),
    );
    const venueGroups = cached.groups
      .map((group) => ({
        ...group,
        occurrences: group.occurrences.filter((session) =>
          eligibleIds.has(session.sessionId),
        ),
      }))
      .filter((group) => group.occurrences.length);
    const matchingSessions = matchingOccurrences.flatMap((occurrence) => {
      const groupId = occurrence.sourceEvent?.projectedVenueGroupId;
      const candidates = groupId
        ? (venueGroups.find((group) => group.venueGroupId === groupId)
            ?.occurrences ?? [])
        : sessions;
      const ids = new Set(occurrence.matchingSessionIds ?? []);
      return candidates.filter((session) =>
        ids.size
          ? ids.has(session.sessionId)
          : matchingSessionIds.has(session.sessionId),
      );
    });
    return {
      ...representative,
      ...canonicalActivity,
      freshness: matchingSessions.some(
        (session) => session.freshness === "stale",
      )
        ? "stale"
        : "current",
      identity: canonicalActivity.activityId,
      eventId: canonicalActivity.activityId,
      occurrences: sessions,
      sessions,
      matchingOccurrences: matchingSessions,
      matchingSessions,
      venueGroups,
      sourceOffers: (canonicalActivity.sourceOffers ?? []).map((offer) => ({
        ...offer,
        label: offer.source,
        occurrenceIds: offer.sessionIds,
      })),
      sessionCount: matchingSessions.length,
      totalSessionCount: sessions.length,
      date: summarizeSessions(matchingSessions),
      time: matchingSessions[0]?.time ?? null,
      scheduleSummary: summarizeSessions(matchingSessions),
      scheduleValue: matchingSessions.length
        ? matchingSessions.reduce(
            (first, session) => Math.min(first, sessionWindow(session).start),
            Number.POSITIVE_INFINITY,
          )
        : representative.scheduleValue,
      searchable: normalize(
        [
          canonicalActivity.title,
          canonicalActivity.description,
          canonicalActivity.category,
          canonicalActivity.organizer,
          ...venueGroups.map((group) => group.label),
        ].join(" "),
      ),
      sourceEvent: canonicalActivity,
    };
  }
  const chronological = [...allOccurrences].sort(
    (a, b) =>
      a.scheduleValue - b.scheduleValue || a.identity.localeCompare(b.identity),
  );
  const venueGroups = [
    ...new Map(
      chronological.map((item) => {
        const key =
          item.landmarkId ??
          `off-map:${normalize(item.venue) || item.offMapSubtype || "tba"}`;
        return [
          key,
          {
            venueGroupId: `${representative.activityId}::${key}`,
            label: item.venue || "Location TBA",
            landmarkId: item.landmarkId,
            anchor: item.anchor,
            occurrences: chronological.filter(
              (candidate) =>
                (candidate.landmarkId ??
                  `off-map:${normalize(candidate.venue) || candidate.offMapSubtype || "tba"}`) ===
                key,
            ),
          },
        ];
      }),
    ).values(),
  ];
  const scheduleSummary = summarizeSessions(
    matchingOccurrences.map(occurrenceSession),
  );
  return {
    ...representative,
    identity: representative.activityId,
    eventId: representative.eventId,
    activityId: representative.activityId,
    occurrences: chronological,
    matchingOccurrences: [...matchingOccurrences],
    venueGroups,
    sourceOffers: safeSourceOffers(chronological),
    sessionCount: matchingOccurrences.length,
    totalSessionCount: chronological.length,
    scheduleSummary,
    searchable: normalize(
      chronological.map((item) => item.searchable).join(" "),
    ),
  };
}

function groupActivities(
  occurrences,
  allOccurrences = occurrences,
  diagnostics = null,
  projectSessions,
  nowMs,
) {
  const allByActivity = new Map();
  for (const occurrence of allOccurrences) {
    const rows = allByActivity.get(occurrence.activityId) ?? [];
    rows.push(occurrence);
    allByActivity.set(occurrence.activityId, rows);
  }
  const matching = new Map();
  for (const occurrence of occurrences) {
    const rows = matching.get(occurrence.activityId) ?? [];
    rows.push(occurrence);
    matching.set(occurrence.activityId, rows);
  }
  return [...matching.entries()]
    .map(([activityId, rows]) =>
      activityResult(
        rows,
        allByActivity.get(activityId) ?? rows,
        diagnostics,
        projectSessions,
        nowMs,
      ),
    )
    .sort(
      (a, b) =>
        a.scheduleValue - b.scheduleValue ||
        (a.landmarkId ?? "").localeCompare(b.landmarkId ?? "") ||
        a.eventIndex - b.eventIndex ||
        a.activityId.localeCompare(b.activityId),
    );
}

function scheduleValue(event) {
  const value = Date.parse(
    event.schedule?.start || event.startDateTime || event.startsAt || "",
  );
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

function scheduleEndValue(event, start) {
  const value = Date.parse(
    event.schedule?.end || event.endDateTime || event.endsAt || "",
  );
  return Number.isFinite(value) ? value : start;
}

function priceValue(event) {
  const text = displayText(event.price);
  if (!text) return { kind: "unknown", value: null };
  if (/\bfree\b/i.test(text)) return { kind: "free", value: 0 };
  const amounts = [
    ...text.matchAll(/(?:s\$|sgd|\$)?\s*(\d+(?:\.\d{1,2})?)/gi),
  ].map((match) => Number(match[1]));
  return amounts.length
    ? { kind: "paid", value: Math.min(...amounts) }
    : { kind: "unknown", value: null };
}

function localDay(value, endOfDay = false) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) return null;
  const parsed = Date.parse(
    `${value}T${endOfDay ? "23:59:59.999" : "00:00:00"}+08:00`,
  );
  return Number.isFinite(parsed) ? parsed : null;
}

function singaporeDate(value) {
  const fields = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Singapore",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(value)
      .map((item) => [item.type, item.value]),
  );
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function shiftCalendarDate(value, days = 0, months = 0) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1 + months, day + days));
  return date.toISOString().slice(0, 10);
}

function dateWindow(range, now, dateStart, dateEnd) {
  const customStart = localDay(dateStart);
  const customEnd = localDay(dateEnd, true);
  if (customStart !== null || customEnd !== null)
    return {
      start: customStart ?? Number.NEGATIVE_INFINITY,
      end: customEnd ?? Number.POSITIVE_INFINITY,
    };
  if (range === "any") return null;
  const startDate = singaporeDate(now);
  const start = localDay(startDate);
  if (range === "this-weekend") {
    const [year, month, dayOfMonth] = startDate.split("-").map(Number);
    const day = new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay();
    const weekendStartDate =
      day === 0 || day === 6
        ? startDate
        : shiftCalendarDate(startDate, 6 - day);
    const weekendEndDate = shiftCalendarDate(
      weekendStartDate,
      day === 0 ? 0 : 1,
    );
    return {
      start: localDay(weekendStartDate),
      end: localDay(weekendEndDate, true),
    };
  }
  if (range === "later") {
    const nextMonth = shiftCalendarDate(`${startDate.slice(0, 8)}01`, 0, 1);
    return { start: localDay(nextMonth), end: Number.POSITIVE_INFINITY };
  }
  const endDate =
    range === "this-month"
      ? shiftCalendarDate(`${startDate.slice(0, 8)}01`, 0, 1)
      : shiftCalendarDate(
          startDate,
          { today: 1, "7-days": 7, "30-days": 30, "this-week": 7 }[range] || 0,
        );
  const end = localDay(endDate);
  return end > start ? { start, end: end - 1 } : null;
}

function matchesPrice(event, range) {
  if (range === "any") return true;
  if (range === "free") return event.priceKind === "free";
  if (event.priceValue === null) return false;
  if (range === "under-25")
    return event.priceValue > 0 && event.priceValue < 25;
  if (range === "25-50")
    return event.priceValue >= 25 && event.priceValue <= 50;
  if (range === "50-100")
    return event.priceValue > 50 && event.priceValue <= 100;
  if (range === "100-plus") return event.priceValue > 100;
  return true;
}

const occurrenceSessions = new WeakMap();
function occurrenceSession(event) {
  if (occurrenceSessions.has(event)) return occurrenceSessions.get(event);
  const source = event.sourceEvent ?? event;
  const explicitEnd =
    source.schedule?.end || source.endDateTime || source.endsAt;
  const session = {
    lifecycleState: event.lifecycleState,
    schedule: {
      kind:
        source.schedule?.kind ??
        (Number.isFinite(event.scheduleValue) ? "exact" : "unverified"),
      start: Number.isFinite(event.scheduleValue)
        ? new Date(event.scheduleValue).toISOString()
        : null,
      end:
        explicitEnd && Number.isFinite(event.scheduleEndValue)
          ? new Date(event.scheduleEndValue).toISOString()
          : null,
      displayText: source.schedule?.displayText || event.date,
      startPrecision: source.schedule?.startPrecision,
      endPrecision: source.schedule?.endPrecision,
      endInferred: source.schedule?.endInferred,
    },
  };
  occurrenceSessions.set(event, session);
  return session;
}

const projectedSessions = new WeakMap();
function applicableSessions(event) {
  if (projectedSessions.has(event)) return projectedSessions.get(event);
  const sessions = event.sessions ?? event.sourceEvent?.sessions ?? [];
  const projectedIds =
    event.projectedSessionIds ?? event.sourceEvent?.projectedSessionIds ?? [];
  const allowed = new Set(projectedIds);
  const result = projectedIds.length
    ? sessions.filter((session) => allowed.has(session.sessionId))
    : sessions;
  projectedSessions.set(event, result);
  return result;
}

function isCurrentEvent(event, nowMs) {
  if (["expired", "archived"].includes(event.lifecycleState)) return false;
  const all = event.sessions ?? event.sourceEvent?.sessions ?? [];
  return all.length
    ? applicableSessions(event).some((session) =>
        isCurrentSession(session, nowMs),
      )
    : isCurrentSession(occurrenceSession(event), nowMs);
}

function matchingSessionIds(event, range, window, nowMs) {
  const all = event.sessions ?? event.sourceEvent?.sessions ?? [];
  const sessions = applicableSessions(event).filter((session) =>
    isCurrentSession(session, nowMs),
  );
  if ((all.length && !sessions.length) || !isCurrentEvent(event, nowMs))
    return null;
  if (!sessions.length)
    return (
      range === "anytime"
        ? event.scheduleKind === "anytime"
        : !window || sessionMatchesWindow(occurrenceSession(event), window)
    )
      ? []
      : null;
  if (range === "anytime") {
    const ids = sessions
      .filter((session) => sessionWindow(session).kind === "anytime")
      .map((session) => session.sessionId);
    return ids.length ? ids : null;
  }
  if (!window) return sessions.map((session) => session.sessionId);
  const ids = sessions
    .filter((session) => sessionMatchesWindow(session, window))
    .map((session) => session.sessionId);
  return ids.length ? ids : null;
}

function sessionMatchesWindow(session, window) {
  const value = sessionWindow(session);
  if (!["exact", "range"].includes(value.kind) || !Number.isFinite(value.start))
    return false;
  const schedule = session.schedule ?? {};
  const last =
    value.explicitEnd && value.end >= value.start ? value.end : value.start;
  const precision =
    value.explicitEnd && value.end >= value.start
      ? schedule.endPrecision
      : schedule.startPrecision;
  const end = precision === "date" ? localDay(singaporeDate(last), true) : last;
  return value.start <= window.end && end >= window.start;
}

function matchesPlacement(event, placementView) {
  if (placementView === "all") return true;
  if (event.sourceEvent?.projectedVenueGroupId)
    return placementView === "mapped"
      ? event.publicPlacement === "mapped"
      : event.publicPlacement === "off_map" &&
          event.offMapSubtype === placementView;
  const groups = event.sourceEvent?.venueGroups ?? event.venueGroups ?? [];
  if (!groups.length)
    return (
      (placementView === "mapped" && event.publicPlacement === "mapped") ||
      event.offMapSubtype === placementView
    );
  return groups.some(
    (group) =>
      (placementView === "mapped" && group.publicPlacement === "mapped") ||
      group.offMapSubtype === placementView,
  );
}

export function createEventDiscoveryModel(
  landmarks = [],
  {
    areaIdOf = ({ event, landmark }) =>
      event?.areaId || landmark?.areaId || landmark?.subzoneId || null,
    categoryOf = (event) => event.category || "Other",
    now = () => new Date(),
    sourceSnapshotId = null,
    offMapEvents = [],
    performanceDiagnostics = false,
  } = {},
) {
  if (!Array.isArray(landmarks))
    throw new TypeError("landmarks must be an array");
  const events = [];
  const landmarkIds = new Set();
  for (const landmark of landmarks) {
    if (!landmark?.id || landmarkIds.has(landmark.id))
      throw new Error(
        `Missing or duplicate landmark identity: ${landmark?.id ?? "unknown"}`,
      );
    landmarkIds.add(landmark.id);
    const localEventIds = new Set();
    for (const [eventIndex, event] of (landmark.events ?? []).entries()) {
      const eventId = event?.id || `${landmark.id}-event-${eventIndex + 1}`;
      if (localEventIds.has(eventId))
        throw new Error(
          `Duplicate event identity ${eventId} in landmark ${landmark.id}`,
        );
      localEventIds.add(eventId);
      const title = displayText(event?.title);
      if (!title) continue;
      const venue = displayText(event.venue || landmark.label);
      const date = displayText(event.dateText || event.dateRange || event.date);
      const time = displayText(event.timeText || event.timeRange || event.time);
      const category = categoryOf(event);
      const startsAt = scheduleValue(event);
      const endsAt = scheduleEndValue(event, startsAt);
      const price = priceValue(event);
      const areaId = areaIdOf({ event, landmark });
      events.push({
        identity: eventIdentity(landmark.id, eventId),
        landmarkId: landmark.id,
        eventId,
        activityId:
          event.activityId ||
          event.parentActivityId ||
          event.parentListingId ||
          `activity:${eventIdentity(landmark.id, eventId)}`,
        eventIndex,
        title,
        titleKey: normalizeTitle(title),
        venue,
        venueKey: normalize(venue),
        landmarkLabel: displayText(landmark.label),
        date,
        time,
        category,
        anchor: landmark.anchor,
        locationKind: event.locationKind ?? landmark.locationKind ?? "building",
        scheduleValue: startsAt,
        scheduleEndValue: endsAt,
        priceKind: price.kind,
        priceValue: price.value,
        candidateId: eventCandidateIdentity(landmark.id, eventId),
        candidateAreaId:
          typeof areaId === "string" && areaId.trim() ? areaId.trim() : null,
        candidateCoordinates: candidateCoordinates(event, landmark),
        candidateEvidenceRefs: candidateEvidence(event),
        publicPlacement: event.publicPlacement ?? "mapped",
        mappingStatus: event.mappingStatus ?? "approved",
        offMapSubtype: event.offMapSubtype ?? null,
        lifecycleState: event.lifecycleState ?? "active",
        freshness: event.freshness ?? "current",
        scheduleKind:
          event.schedule?.kind ??
          (Number.isFinite(startsAt) ? "exact" : "unverified"),
        sessions: event.sessions ?? [],
        venueOccurrences: event.venueOccurrences ?? [],
        sourceEvent: event,
        searchable: normalize(
          [
            title,
            venue,
            landmark.label,
            date,
            time,
            category,
            event.description,
            event.organizer,
            ...(event.venueGroups ?? []).map((group) => group.label),
            ...(event.sessions ?? []).map(
              (session) => session.schedule?.displayText,
            ),
          ].join(" "),
        ),
      });
    }
  }
  const offMapIds = new Set();
  const mappedEventIds = new Set(events.map(({ eventId }) => eventId));
  for (const [eventIndex, event] of offMapEvents.entries()) {
    const eventId = event?.publishedEventId ?? event?.id;
    const venueGroupId = event?.projectedVenueGroupId;
    const identity = venueGroupId
      ? `off-map::${eventId}::${venueGroupId}`
      : `off-map::${eventId}`;
    if (!eventId || offMapIds.has(identity))
      throw new Error(
        `Missing or duplicate off-map event identity: ${eventId ?? "unknown"}`,
      );
    offMapIds.add(identity);
    if (!venueGroupId && mappedEventIds.has(eventId))
      throw new Error(
        `Event identity appears in mapped and off-map projections: ${eventId}`,
      );
    const title = displayText(event.title);
    if (
      !title ||
      event.publicPlacement !== "off_map" ||
      event.lifecycleState === "held"
    )
      continue;
    const venue = displayText(
      event.venue ??
        event.publishedVenueName ??
        event.venueOccurrences?.[0]?.publishedVenueName,
    );
    const startsAt = scheduleValue(event),
      endsAt = scheduleEndValue(event, startsAt),
      category = categoryOf(event),
      price = priceValue(event);
    events.push({
      identity,
      landmarkId: null,
      eventId,
      activityId:
        event.activityId ||
        event.parentActivityId ||
        event.parentListingId ||
        `activity:off-map:${eventId}`,
      eventIndex,
      title,
      titleKey: normalizeTitle(title),
      venue,
      venueKey: normalize(venue),
      date: displayText(event.dateText ?? event.schedule?.displayText),
      time: displayText(event.timeText),
      category,
      anchor: null,
      scheduleValue: startsAt,
      scheduleEndValue: endsAt,
      priceKind: price.kind,
      priceValue: price.value,
      candidateId: `event:off-map:${eventId}`,
      candidateAreaId: null,
      candidateCoordinates: null,
      candidateEvidenceRefs: candidateEvidence(event),
      publicPlacement: "off_map",
      mappingStatus: event.mappingStatus ?? "not_required",
      offMapSubtype:
        event.offMapSubtype ??
        event.venueOccurrences?.[0]?.offMapSubtype ??
        "geometry_unavailable",
      lifecycleState: event.lifecycleState ?? "active",
      freshness: event.freshness ?? "current",
      scheduleKind: event.schedule?.kind ?? "unverified",
      sessions: event.sessions ?? [],
      venueOccurrences: event.venueOccurrences ?? [],
      searchable: normalize(
        [title, venue, event.schedule?.displayText, category].join(" "),
      ),
      sourceEvent: event,
    });
  }
  events.sort(
    (left, right) =>
      left.scheduleValue - right.scheduleValue ||
      (left.landmarkId ?? "").localeCompare(right.landmarkId ?? "") ||
      left.eventIndex - right.eventIndex,
  );
  const projectSessions = createSessionProjector();
  const currentEvents = (nowMs = Number(now())) =>
    events.filter((event) => isCurrentEvent(event, nowMs));

  const filter = ({
    query = "",
    titleQuery = "",
    categories = [],
    dateRange = "any",
    dateStart = "",
    dateEnd = "",
    priceRange = "any",
    placementView = "all",
    where = null,
  } = {}) => {
    const filterStartedAt = performanceDiagnostics
      ? (globalThis.performance?.now?.() ?? 0)
      : 0;
    const normalizedQuery = normalize(query);
    const normalizedTitleQuery = normalizeTitle(titleQuery);
    const selectedCategories = new Set(categories);
    const currentTime = now();
    const nowMs = Number(currentTime);
    const window = dateWindow(dateRange, currentTime, dateStart, dateEnd);
    const eligibleEvents = currentEvents(nowMs);
    const scheduleDiagnostics = {
      non_iso_boundary_rejected: 0,
      projected_session_not_applicable: 0,
    };
    const matchedOccurrences = eligibleEvents.flatMap((event) => {
      if (
        (normalizedQuery && !event.searchable.includes(normalizedQuery)) ||
        (normalizedTitleQuery &&
          !event.titleKey.includes(normalizedTitleQuery)) ||
        (selectedCategories.size > 0 &&
          !selectedCategories.has(event.category)) ||
        !matchesPlacement(event, placementView) ||
        !matchesWhere(event, where) ||
        !matchesPrice(event, priceRange)
      )
        return [];
      const allSessions = event.sessions ?? event.sourceEvent?.sessions ?? [];
      const projectedSessions = applicableSessions(event);
      scheduleDiagnostics.projected_session_not_applicable += Math.max(
        0,
        allSessions.length - projectedSessions.length,
      );
      for (const session of projectedSessions) {
        const schedule = session.schedule ?? {};
        const value = sessionWindow(session);
        if (
          ["exact", "range"].includes(schedule.kind) &&
          !Number.isFinite(value.start)
        )
          scheduleDiagnostics.non_iso_boundary_rejected += 1;
      }
      const ids = matchingSessionIds(event, dateRange, window, nowMs);
      return ids === null ? [] : [{ ...event, matchingSessionIds: ids }];
    });
    const groupingStartedAt = performanceDiagnostics
      ? (globalThis.performance?.now?.() ?? filterStartedAt)
      : 0;
    const groupingDiagnostics = performanceDiagnostics
      ? {
          activitiesExpanded: 0,
          sessionsExpanded: 0,
          venueMembershipChecks: 0,
        }
      : null;
    const matched = groupActivities(
      matchedOccurrences,
      eligibleEvents,
      groupingDiagnostics,
      projectSessions,
      nowMs,
    );
    const completedAt = performanceDiagnostics
      ? (globalThis.performance?.now?.() ?? groupingStartedAt)
      : 0;
    const body = globalThis.document?.body;
    if (body && performanceDiagnostics) {
      const filterDuration = completedAt - filterStartedAt;
      const groupingDuration = completedAt - groupingStartedAt;
      body.dataset.eventDiscoveryFilterDurationMs = filterDuration.toFixed(2);
      body.dataset.eventDiscoveryGroupingDurationMs =
        groupingDuration.toFixed(2);
      body.dataset.eventDiscoveryInputOccurrenceCount = String(events.length);
      body.dataset.eventDiscoveryMatchedOccurrenceCount = String(
        matchedOccurrences.length,
      );
      body.dataset.eventDiscoveryMatchedActivityCount = String(matched.length);
      body.dataset.eventDiscoveryExpandedSessionCount = String(
        groupingDiagnostics?.sessionsExpanded ?? 0,
      );
      body.dataset.eventDiscoveryVenueMembershipCheckCount = String(
        groupingDiagnostics?.venueMembershipChecks ?? 0,
      );
      body.dataset.eventDiscoveryFilterCount = String(
        Number(body.dataset.eventDiscoveryFilterCount ?? 0) + 1,
      );
      body.dataset.eventDiscoveryNonIsoBoundaryRejected = String(
        scheduleDiagnostics.non_iso_boundary_rejected,
      );
      body.dataset.eventDiscoveryProjectedSessionNotApplicable = String(
        scheduleDiagnostics.projected_session_not_applicable,
      );
    }
    return {
      query: displayText(query),
      categories: [...selectedCategories],
      dateRange,
      dateStart,
      dateEnd,
      priceRange,
      scheduleDiagnostics,
      placementView,
      identities: new Set(matchedOccurrences.map(({ identity }) => identity)),
      occurrences: matchedOccurrences,
      events: matched,
      matchedEvents: matched.length,
      matchedActivities: matched.length,
      matchedOccurrences: matchedOccurrences.length,
      matchedLandmarks: new Set(
        matchedOccurrences.map(({ landmarkId }) => landmarkId),
      ).size,
    };
  };

  const approvedCandidates = () => {
    if (typeof sourceSnapshotId !== "string" || !sourceSnapshotId.trim())
      return [];
    const nowMs = Number(now());
    return currentEvents(nowMs)
      .filter(
        (event) =>
          event.candidateAreaId &&
          event.candidateCoordinates &&
          event.candidateEvidenceRefs.length,
      )
      .map((event) => ({
        candidateId: event.candidateId,
        candidateType: "event",
        sourceSnapshotId: sourceSnapshotId.trim(),
        areaId: event.candidateAreaId,
        coordinates: [...event.candidateCoordinates],
        attributes: {
          name: event.title,
          venue: event.venue,
          category: event.category,
          date: (event.sessions ?? []).length
            ? summarizeSessions(
                applicableSessions(event).filter((session) =>
                  isCurrentSession(session, nowMs),
                ),
              )
            : event.date,
          time: event.time,
          priceKind: event.priceKind,
          priceValue: event.priceValue,
        },
        evidenceRefs: [...event.candidateEvidenceRefs],
      }));
  };

  const selectionForCandidate = (candidateId) => {
    if (
      !approvedCandidates().some(
        (candidate) => candidate.candidateId === candidateId,
      )
    )
      return null;
    const event = events.find(
      (candidate) => candidate.candidateId === candidateId,
    );
    return event
      ? {
          landmarkId: event.landmarkId,
          eventId: event.eventId,
          eventIndex: event.eventIndex,
        }
      : null;
  };

  const filterOptions = () => {
    const locations = new Map();
    const addLocation = ({
      id,
      kind,
      value,
      label,
      activityId,
      landmarkId,
    }) => {
      if (!id || !value || !label) return;
      const current = locations.get(id) ?? {
        id,
        kind,
        value,
        label,
        activityIds: new Set(),
        landmarkIds: new Set(),
      };
      current.activityIds.add(activityId);
      if (kind === "venue") current.landmarkIds.add(landmarkId ?? null);
      locations.set(id, current);
    };
    const eligibleEvents = currentEvents();
    for (const event of eligibleEvents) {
      if (event.landmarkId)
        addLocation({
          id: `landmark:${event.landmarkId}`,
          kind: "landmark",
          value: event.landmarkId,
          label: event.landmarkLabel,
          activityId: event.activityId,
        });
      if (event.venueKey)
        addLocation({
          id: `venue:${event.venueKey.replaceAll(" ", "-")}`,
          kind: "venue",
          value: event.venueKey,
          label: event.venue,
          activityId: event.activityId,
          landmarkId: event.landmarkId,
        });
      if (event.candidateAreaId) {
        const areaName = event.candidateAreaId
          .replace(/^ura-subzone:/, "")
          .replaceAll("-", " ")
          .replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
        addLocation({
          id: `area:${event.candidateAreaId.replace(/^ura-subzone:/, "")}`,
          kind: "area",
          value: event.candidateAreaId,
          label: areaName,
          activityId: event.activityId,
        });
      }
    }
    return {
      categories: [
        ...new Set(eligibleEvents.map(({ category }) => category)),
      ].sort(),
      locations: [...locations.values()]
        .map(({ activityIds, landmarkIds, ...location }) => {
          const landmarkId =
            landmarkIds.size === 1 ? [...landmarkIds][0] : null;
          return {
            ...location,
            availableCount: activityIds.size,
            ...(landmarkId ? { landmarkId } : {}),
          };
        })
        .sort(
          (left, right) =>
            right.availableCount - left.availableCount ||
            left.label.localeCompare(right.label),
        ),
    };
  };

  const queryState = ({ query = "", filterTokens = [] } = {}) => {
    const catalog = createFilterOptionCatalog(filterOptions());
    const { tokens, removed } = reconcileFilterTokens(filterTokens, catalog);
    const result = filter({
      ...projectFilterTokens(tokens),
      query,
    });
    return {
      query: result.query,
      filterTokens: tokens,
      removedFilterTokens: removed,
      filterOptions: catalog.all,
      events: result.events,
      matchedEvents: result.matchedEvents,
      matchedOccurrences: result.matchedOccurrences,
      scheduleDiagnostics: result.scheduleDiagnostics,
    };
  };

  return {
    approvedCandidates,
    categories: () =>
      [...new Set(currentEvents().map(({ category }) => category))].sort(),
    events: () => filter().events,
    filter,
    filterOptions,
    queryState,
    selectionForCandidate,
  };
}

export function reconcileEventSelection(selection, discoveryResult) {
  if (
    !selection?.landmarkId ||
    !selection?.eventId ||
    !(discoveryResult?.identities instanceof Set)
  )
    return null;
  return discoveryResult.identities.has(
    eventIdentity(selection.landmarkId, selection.eventId),
  )
    ? selection
    : null;
}

export {
  eventCandidateIdentity,
  eventIdentity,
  normalize as normalizeDiscoveryText,
};
