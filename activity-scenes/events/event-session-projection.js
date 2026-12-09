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
const timeFormatter = new Intl.DateTimeFormat("en-SG", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: TIME_ZONE,
});
const windows = new WeakMap();

export function sessionWindow(session) {
  if (session && windows.has(session)) return windows.get(session);
  const schedule = session?.schedule ?? {};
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
    explicitEnd: Number.isFinite(end),
  };
  if (session && typeof session === "object") windows.set(session, value);
  return value;
}

// An absent end does not prove that today's performance has finished. Expire
// start-only sessions after their Singapore calendar date, not at their start.
export function isCurrentSession(session, nowMs = Date.now()) {
  if (["expired", "archived"].includes(session?.lifecycleState)) return false;
  const value = sessionWindow(session);
  if (!["exact", "range"].includes(value.kind)) return true;
  if (
    value.explicitEnd &&
    (!Number.isFinite(value.start) || value.end >= value.start)
  )
    return value.end >= Number(nowMs);
  if (!Number.isFinite(value.start)) return true;
  const lastKnownTime =
    value.explicitEnd && value.end >= value.start
      ? value.end
      : Math.floor((value.start + SG_OFFSET_MS) / DAY_MS) * DAY_MS -
        SG_OFFSET_MS +
        DAY_MS -
        1;
  return lastKnownTime >= Number(nowMs);
}

export function sessionDateLabel(session) {
  const value = sessionWindow(session);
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
  const last = Number.isFinite(value.end)
    ? dateFormatter.format(value.end)
    : first;
  return first === last ? first : `${first} – ${last}`;
}

export function summarizeSessions(sessions) {
  if (!sessions.length) return "Schedule unavailable";
  if (sessions.length === 1) return sessionDateLabel(sessions[0]);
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
      last = Math.max(last, value.end);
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
      prior.inputGroups === activity.venueGroups
    )
      return prior.projected;
    const groupsById = new Map(
      activity.venueGroups.map((group) => [group.venueGroupId, group]),
    );
    const sessions = Object.freeze(
      activity.sessions.map((session) => {
        const group = groupsById.get(session.venueGroupIds?.[0]);
        const value = sessionWindow(session);
        const eventUrl = activity.sourceOffers?.[0]?.url ?? null;
        const schedule = Object.freeze({ ...session.schedule });
        return Object.freeze({
          id: session.sessionId,
          occurrenceId: session.sessionId,
          sessionId: session.sessionId,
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
          time: Number.isFinite(value.start)
            ? timeFormatter.format(value.start)
            : null,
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
            schedule,
            projectedSessionIds: Object.freeze([session.sessionId]),
            projectedVenueGroupId: group?.venueGroupId ?? null,
            venue: group?.label ?? "Location TBA",
            address: group?.address ?? null,
            coordinates: group?.coordinates ?? null,
            eventUrl,
          }),
        });
      }),
    );
    const groups = activity.venueGroups.map((group) => {
      const allowed = new Set(group.sessionIds ?? []);
      return Object.freeze({
        ...group,
        landmarkId: group.approvedLocationId ?? null,
        anchor: group.coordinates ?? null,
        occurrences: Object.freeze(
          sessions.filter((session) => allowed.has(session.sessionId)),
        ),
      });
    });
    const projected = { sessions, groups };
    cache.set(activity.activityId, {
      inputSessions: activity.sessions,
      inputGroups: activity.venueGroups,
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
