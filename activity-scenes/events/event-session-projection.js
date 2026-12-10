export function selectedEventFreshness(activity, session, venueGroup) {
  return session.freshness === "stale" ||
    venueGroup?.freshness === "stale" ||
    ["title", "description", "category", "organizer", "price"].some(
      (field) => activity.fieldFreshness?.[field] === "stale",
    )
    ? "stale"
    : (session.freshness ?? activity.freshness ?? "current");
}

const TIME_ZONE = "Asia/Singapore";
const DAY_MS = 86_400_000;
const SG_OFFSET_MS = 8 * 60 * 60 * 1000;
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const dateFormatter = new Intl.DateTimeFormat("en-SG", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: TIME_ZONE,
});
const timeFormatter = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: TIME_ZONE,
});
const windows = new WeakMap();

function matchesDateOnlyLabel(label, instant) {
  if (!ISO_INSTANT.test(instant ?? "")) return false;
  const match =
    /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), )?(\d{1,2})\s+([A-Za-z]{3,9})(?:\s+[’'`]|\s+)(\d{2}|\d{4})$/.exec(
      label,
    );
  const isoDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(label);
  if (!match && !isoDate) return false;
  const months = [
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
  ];
  const month = isoDate
    ? Number(isoDate[2]) - 1
    : months.indexOf(match[2].slice(0, 3).toLowerCase());
  const year = isoDate
    ? Number(isoDate[1])
    : match[3].length === 2
      ? 2000 + Number(match[3])
      : Number(match[3]);
  const day = Number(isoDate ? isoDate[3] : match[1]);
  const calendar = new Date(Date.UTC(year, month, day));
  return (
    calendar.getUTCFullYear() === year &&
    calendar.getUTCMonth() === month &&
    calendar.getUTCDate() === day &&
    Date.parse(instant) === calendar.getTime() - SG_OFFSET_MS
  );
}

// Older approved catalogues omitted precision. Require each endpoint to
// match a complete date-only label before treating its midnight as a placeholder.
export function effectiveSchedule(schedule = {}) {
  if (schedule.startPrecision || schedule.endPrecision) return schedule;
  const label = (schedule.displayText ?? "").trim();
  const dates =
    schedule.kind === "range" ? label.split(/\s+(?:[-–—]|to)\s+/) : [label];
  const [startLabel, endLabel = startLabel] = dates;
  if (
    dates.length > 2 ||
    Date.parse(schedule.end) < Date.parse(schedule.start) ||
    !matchesDateOnlyLabel(startLabel, schedule.start) ||
    !matchesDateOnlyLabel(endLabel, schedule.end)
  )
    return schedule;
  return { ...schedule, startPrecision: "date", endPrecision: "date" };
}

export function sessionWindow(session) {
  if (session && windows.has(session)) return windows.get(session);
  const schedule = effectiveSchedule(session?.schedule);
  const start = ISO_INSTANT.test(schedule.start ?? "")
    ? Date.parse(schedule.start)
    : Number.NaN;
  const end = ISO_INSTANT.test(schedule.end ?? "")
    ? Date.parse(schedule.end)
    : Number.NaN;
  const value = {
    kind: schedule.kind ?? "unverified",
    start: Number.isFinite(start) ? start : Number.POSITIVE_INFINITY,
    end: Number.isFinite(end)
      ? end
      : Number.isFinite(start)
        ? start
        : Number.POSITIVE_INFINITY,
    explicitEnd: Number.isFinite(end) && schedule.endInferred !== true,
  };
  if (session && typeof session === "object") windows.set(session, value);
  return value;
}

// An absent end does not prove that today's performance has finished. Expire
// start-only sessions after their Singapore calendar date, not at their start.
export function isCurrentSession(session, nowMs = Date.now()) {
  if (["expired", "archived"].includes(session?.lifecycleState)) return false;
  const value = sessionWindow(session);
  const schedule = effectiveSchedule(session?.schedule);
  if (!["exact", "range"].includes(value.kind)) return true;
  if (
    (schedule.endPrecision === "time" ||
      (schedule.endPrecision !== "date" &&
        schedule.startPrecision !== "date")) &&
    value.explicitEnd &&
    (!Number.isFinite(value.start) || value.end >= value.start)
  )
    return value.end >= Number(nowMs);
  if (!Number.isFinite(value.start)) return true;
  const lastKnownTime =
    value.explicitEnd &&
    value.end >= value.start &&
    (schedule.endPrecision === "time" ||
      (schedule.endPrecision !== "date" && schedule.startPrecision !== "date"))
      ? value.end
      : Math.floor(
          ((value.explicitEnd && value.end >= value.start
            ? value.end
            : value.start) +
            SG_OFFSET_MS) /
            DAY_MS,
        ) *
          DAY_MS -
        SG_OFFSET_MS +
        DAY_MS -
        1;
  return lastKnownTime >= Number(nowMs);
}

export function sessionDateLabel(session) {
  const value = sessionWindow(session);
  const schedule = effectiveSchedule(session?.schedule);
  if (!Number.isFinite(value.start))
    return (
      session?.schedule?.displayText ||
      {
        anytime: "Available anytime",
        selectable: "Select a date",
        unverified: "Date to be confirmed",
      }[value.kind] ||
      "Date to be confirmed"
    );
  const first = dateFormatter.format(value.start);
  const last =
    value.explicitEnd && value.end >= value.start
      ? dateFormatter.format(value.end)
      : first;
  if (
    first !== last &&
    schedule.startPrecision !== "date" &&
    schedule.endPrecision !== "date"
  )
    return first;
  if (
    first !== last &&
    schedule.startPrecision === "date" &&
    schedule.endPrecision === "time"
  )
    return `${first} – ${last}, ${timeFormatter.format(value.end)}`;
  return first === last ? first : `${first} – ${last}`;
}

export function sessionTimeLabel(session) {
  const value = sessionWindow(session);
  const schedule = effectiveSchedule(session?.schedule);
  if (!Number.isFinite(value.start)) return null;
  if (schedule.startPrecision === "date") {
    if (
      schedule.endPrecision === "time" &&
      value.explicitEnd &&
      value.end >= value.start &&
      dateFormatter.format(value.start) === dateFormatter.format(value.end)
    )
      return `Ends at ${timeFormatter.format(value.end)}`;
    return null;
  }
  const start = timeFormatter.format(value.start);
  if (
    !value.explicitEnd ||
    value.end <= value.start ||
    schedule.endPrecision === "date"
  )
    return start;
  const endDate = dateFormatter.format(value.end);
  const prefix =
    dateFormatter.format(value.start) === endDate ? "" : `${endDate}, `;
  return `${start} – ${prefix}${timeFormatter.format(value.end)}`;
}

export function summarizeSessions(sessions) {
  if (!sessions.length) return "Schedule unavailable";
  if (sessions.length === 1) {
    const session = sessions[0];
    const value = sessionWindow(session);
    if (
      Number.isFinite(value.start) &&
      value.explicitEnd &&
      value.end >= value.start
    ) {
      const first = dateFormatter.format(value.start);
      const last = dateFormatter.format(value.end);
      if (first !== last) return `${first} – ${last}`;
    }
    return sessionDateLabel(session);
  }
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  let known = true;
  for (const session of sessions) {
    const value = sessionWindow(session);
    if (
      !["exact", "range"].includes(value.kind) ||
      !Number.isFinite(value.start)
    )
      known = false;
    else {
      first = Math.min(first, value.start);
      last = Math.max(
        last,
        value.explicitEnd && value.end >= value.start ? value.end : value.start,
      );
    }
  }
  const count = `${sessions.length} ${known ? "upcoming " : ""}sessions`;
  if (!Number.isFinite(first)) return count;
  const from = dateFormatter.format(first);
  const to = dateFormatter.format(last);
  return `${count} · ${from}${from === to ? "" : ` – ${to}`}`;
}

export function createSessionProjector() {
  const cache = new Map();
  return (activity, diagnostics = null) => {
    const prior = cache.get(activity.activityId);
    if (
      prior?.inputSessions === activity.sessions &&
      prior.inputGroups === activity.venueGroups &&
      prior.inputFieldFreshness === activity.fieldFreshness &&
      prior.inputFreshness === activity.freshness
    )
      return prior.projected;
    const groupsById = new Map(
      activity.venueGroups.map((group) => [group.venueGroupId, group]),
    );
    const projectSession = (session, group) => {
      const offers = activity.sourceOffers ?? [];
      const applicable = offers.filter(
        (offer) =>
          offer.scope !== "sessions" ||
          (offer.sessionIds ?? offer.occurrenceIds ?? []).includes(
            session.sessionId,
          ),
      );
      const eventUrl =
        (
          applicable.find((offer) => offer.scope === "sessions") ??
          applicable[0]
        )?.url ?? null;
      const schedule = Object.freeze({
        ...effectiveSchedule(session.schedule),
      });
      return Object.freeze({
        id: session.sessionId,
        occurrenceId: session.sessionId,
        sessionId: session.sessionId,
        freshness: selectedEventFreshness(activity, session, group),
        scheduleFreshness: session.freshness ?? activity.freshness,
        activityId: activity.activityId,
        title: activity.title,
        description: activity.description,
        category: activity.category,
        price: activity.price,
        organizer: activity.organizer,
        availability: session.availability,
        lifecycleState: session.lifecycleState,
        schedule,
        startsAt: session.schedule?.start ?? null,
        endsAt: session.schedule?.end ?? null,
        date: sessionDateLabel(session),
        time: sessionTimeLabel(session),
        venue: group?.label ?? "Location TBA",
        address: group?.address ?? null,
        landmarkId: group?.approvedLocationId ?? null,
        anchor: group?.coordinates ?? null,
        publicPlacement: group?.publicPlacement ?? "off_map",
        mappingStatus: group?.mappingStatus ?? "not_required",
        offMapSubtype: group?.offMapSubtype ?? null,
        eventUrl,
        sourceEvent: Object.freeze({
          ...activity,
          id: session.sessionId,
          occurrenceId: session.sessionId,
          freshness: selectedEventFreshness(activity, session, group),
          scheduleFreshness: session.freshness ?? activity.freshness,
          schedule,
          projectedSessionIds: Object.freeze([session.sessionId]),
          projectedVenueGroupId: group?.venueGroupId ?? null,
          venue: group?.label ?? "Location TBA",
          address: group?.address ?? null,
          coordinates: group?.coordinates ?? null,
          eventUrl,
        }),
      });
    };
    const sessions = Object.freeze(
      activity.sessions.map((session) =>
        projectSession(session, groupsById.get(session.venueGroupIds?.[0])),
      ),
    );
    const groups = activity.venueGroups.map((group) => {
      const allowed = new Set(group.sessionIds ?? []);
      return Object.freeze({
        ...group,
        landmarkId: group.approvedLocationId ?? null,
        anchor: group.coordinates ?? null,
        occurrences: Object.freeze(
          activity.sessions
            .filter((session) => allowed.has(session.sessionId))
            .map((session) => projectSession(session, group)),
        ),
      });
    });
    const projected = { sessions, groups };
    cache.set(activity.activityId, {
      inputSessions: activity.sessions,
      inputGroups: activity.venueGroups,
      inputFieldFreshness: activity.fieldFreshness,
      inputFreshness: activity.freshness,
      projected,
    });
    if (diagnostics) {
      diagnostics.activitiesExpanded += 1;
      diagnostics.sessionsExpanded += sessions.length;
      diagnostics.venueMembershipChecks += sessions.length * groups.length;
    }
    return projected;
  };
}
