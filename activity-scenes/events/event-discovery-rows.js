import {
  sessionDateLabel,
  sessionTimeLabel,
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

function rowSchedule(session) {
  const date = sessionDateLabel(session);
  const time = sessionTimeLabel(session);
  return time ? `${date} · ${time}` : date;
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
      if (!hasDiscoveryMapTarget(event)) return [];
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
