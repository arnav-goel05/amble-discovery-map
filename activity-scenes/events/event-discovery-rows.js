import {
  sessionDateLabel,
  sessionWindow,
  summarizeSessions,
} from "./event-session-projection.js";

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

function rowStart(session) {
  const window = sessionWindow(session);
  if (Number.isFinite(window.start) || window.kind !== "exact")
    return window.start;
  const label = session?.schedule?.displayText?.trim();
  const parts = /^(\d{1,2}) ([A-Za-z]+) (\d{4})$/.exec(label ?? "");
  if (!parts) return window.start;
  const [, day, monthName, year] = parts;
  const month = months.indexOf(monthName.toLowerCase().slice(0, 3));
  if (month < 0) return window.start;
  const date = new Date(Date.UTC(+year, month, +day));
  if (date.getUTCMonth() !== month) return window.start;
  // Date-only labels participate in ordering without inventing a start time.
  return date.getTime() - 8 * 60 * 60 * 1000;
}

const startTime = new Intl.DateTimeFormat("en-SG", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "Asia/Singapore",
});

function rowSchedule(session) {
  const date = sessionDateLabel(session);
  const { start, kind } = sessionWindow(session);
  if (kind !== "exact" || !Number.isFinite(start)) return date;
  const approvedLabel = session.schedule?.displayText;
  if (
    /\b\d{1,2}(?::\d{2}\b|[.:]\d{2}\s*[ap]m\b|\s*[ap]m\b)/i.test(
      approvedLabel ?? "",
    )
  )
    return approvedLabel;
  // The catalogue also uses Singapore midnight for date-only records.
  if ((start + 8 * 60 * 60 * 1000) % 86_400_000 === 0) return date;
  return `${date} · ${startTime.format(start)}`;
}

export function hasDiscoveryMapTarget(event) {
  return Boolean(
    event.landmarkId &&
    event.publicPlacement === "mapped" &&
    event.mappingStatus === "approved" &&
    Number.isFinite(event.anchor?.lng) &&
    Number.isFinite(event.anchor?.lat),
  );
}

export function discoveryRows(occurrences, { includeOffMap = false } = {}) {
  return occurrences
    .flatMap((event) => {
      if (
        !hasDiscoveryMapTarget(event) &&
        !(includeOffMap && event.publicPlacement === "off_map")
      )
        return [];
      const matchingIds = new Set(event.matchingSessionIds);
      const sessions = event.sessions
        .filter(({ sessionId }) => matchingIds.has(sessionId))
        .sort((a, b) => rowStart(a) - rowStart(b));
      const schedule =
        sessions.length > 1
          ? summarizeSessions(sessions)
          : rowSchedule(sessions[0] ?? event.sourceEvent);
      return [
        {
          ...event,
          id: event.identity,
          scheduleValue: rowStart(sessions[0] ?? event.sourceEvent),
          schedule,
          venue: event.venue || "Location TBA",
          matchingOccurrences: sessions.map(({ sessionId }) => ({
            occurrenceId: sessionId,
          })),
        },
      ];
    })
    .sort(
      (left, right) =>
        left.scheduleValue - right.scheduleValue ||
        left.identity.localeCompare(right.identity),
    );
}
