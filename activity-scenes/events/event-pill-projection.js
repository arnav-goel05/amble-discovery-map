import {
  isCurrentSession,
  summarizeSessions,
} from "./event-session-projection.js";

// Keep source arrays and indexes intact. Only visibility and presentation are projected.
export function projectPillEvent(event, nowMs = Date.now()) {
  if (["expired", "archived"].includes(event.lifecycleState))
    return { current: false };
  if (Array.isArray(event.sessions) && event.sessions.length) {
    const projectedIds = new Set(event.projectedSessionIds ?? []);
    const sessions = event.sessions.filter(
      (session) =>
        (!projectedIds.size || projectedIds.has(session.sessionId)) &&
        isCurrentSession(session, nowMs),
    );
    return {
      current: sessions.length > 0,
      date: summarizeSessions(sessions),
      time: "",
    };
  }
  const start = event.schedule?.start || event.startDateTime || event.startsAt;
  const end = event.schedule?.end || event.endDateTime || event.endsAt;
  return {
    current: isCurrentSession(
      {
        lifecycleState: event.lifecycleState,
        schedule: {
          ...event.schedule,
          kind: event.schedule?.kind ?? (start ? "exact" : "unverified"),
          start,
          end,
        },
      },
      nowMs,
    ),
  };
}
