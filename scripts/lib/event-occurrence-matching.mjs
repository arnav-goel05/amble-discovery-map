const text = (value) =>
  typeof value === "string" && value.trim() ? value : null;
const venue = (event) =>
  String(event.rawVenueName || event.venueName || event.venue || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
const sources = (event) =>
  (event.sources ?? []).flatMap((source) =>
    text(source.source) && text(source.sourceId)
      ? [`${source.source}:${source.sourceId}`]
      : [],
  );
const aliases = (event) => {
  const parents = new Set(
    [event.parentActivityId, event.parentListingId, event.parentEventId].filter(
      Boolean,
    ),
  );
  return new Set(
    [
      event.id,
      event.occurrenceId,
      event.identityAnchor,
      event.publishedEventId,
      event.sourceOccurrenceId,
      ...(event.sourceOccurrenceIds ?? []),
    ].filter((value) => text(value) && !parents.has(value)),
  );
};
const relations = (event) =>
  new Set([
    ...[event.parentActivityId, event.parentListingId, event.parentEventId]
      .filter(text)
      .map((id) => `parent:${id}`),
    ...sources(event).map((id) => `source:${id}`),
  ]);
const instant = (value) => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const window = (event) => ({
  hasDateEvidence:
    Boolean(event.schedule?.finalKnownOccurrence) ||
    /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4})\b/i.test(
      String(event.dateText ?? ""),
    ),
  start: instant(
    event.schedule?.start ?? event.startsAt ?? event.startDateTime,
  ),
  end: instant(event.schedule?.end ?? event.endsAt ?? event.endDateTime),
});
const indexBy = (events, keys) => {
  const index = new Map();
  for (const event of events)
    for (const key of keys(event)) {
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(event);
    }
  return index;
};
const relatedEvents = (event, index) =>
  new Set([...relations(event)].flatMap((key) => [...(index.get(key) ?? [])]));

// Occurrence continuity is separate from a shared parent listing/activity.
// Weak legacy migration is allowed only for one undated prior and one incoming
// occurrence in the entire related group, never once per incoming sibling.
export function createOccurrenceMatcher(
  previousEvents = [],
  currentEvents = [],
) {
  const priorAliases = indexBy(previousEvents, aliases),
    currentAliases = indexBy(currentEvents, aliases);
  const priorRelations = indexBy(previousEvents, relations),
    currentRelations = indexBy(currentEvents, relations);
  const windows = new Map(
    [...previousEvents, ...currentEvents].map((event) => [
      event,
      window(event),
    ]),
  );
  const candidates = new Map();
  for (const incoming of currentEvents) {
    const scores = new Map(),
      nextWindow = windows.get(incoming);
    const add = (prior, score) =>
      scores.set(prior, Math.max(scores.get(prior) ?? -1, score));
    for (const key of aliases(incoming)) {
      if (
        currentAliases.get(key)?.size !== 1 ||
        priorAliases.get(key)?.size !== 1
      )
        continue;
      add([...priorAliases.get(key)][0], 100);
    }
    const relatedPrior = relatedEvents(incoming, priorRelations);
    for (const prior of relatedPrior) {
      const old = windows.get(prior);
      const sameVenue = venue(prior) && venue(prior) === venue(incoming);
      const timeText = (event) =>
        String(event.timeText ?? "")
          .toLowerCase()
          .replace(/\s+/g, "")
          .trim();
      const conflictingTimes =
        timeText(prior) &&
        timeText(incoming) &&
        timeText(prior) !== timeText(incoming);
      if (
        old.start !== null &&
        old.start === nextWindow.start &&
        sameVenue &&
        !conflictingTimes &&
        (old.end === null ||
          nextWindow.end === null ||
          old.end === nextWindow.end)
      )
        add(prior, 50);
      if (
        old.start === null &&
        old.end === null &&
        !old.hasDateEvidence &&
        relatedPrior.size === 1 &&
        relatedEvents(prior, currentRelations).size === 1 &&
        (!venue(prior) || !venue(incoming) || sameVenue)
      )
        add(prior, 10);
    }
    candidates.set(incoming, scores);
  }
  const priorToCurrent = new Map(),
    currentToPrior = new Map();
  for (const score of [100, 50, 10]) {
    const edges = [];
    for (const [incoming, scores] of candidates) {
      if (currentToPrior.has(incoming)) continue;
      if ([...scores.values()].some((rank) => rank > score)) continue;
      const options = [...scores].filter(
        ([prior, rank]) => rank === score && !priorToCurrent.has(prior),
      );
      if (options.length === 1) edges.push([incoming, options[0][0]]);
    }
    const claims = new Map();
    for (const [, prior] of edges)
      claims.set(prior, (claims.get(prior) ?? 0) + 1);
    for (const [incoming, prior] of edges) {
      if (claims.get(prior) !== 1) continue;
      priorToCurrent.set(prior, incoming);
      currentToPrior.set(incoming, prior);
    }
  }
  return {
    priorFor: (incoming) => currentToPrior.get(incoming) ?? null,
    currentFor: (previous) => priorToCurrent.get(previous) ?? null,
  };
}

export function publishedMappingStillValid(previous, incoming) {
  const oldVenue = venue(previous),
    nextVenue = venue(incoming);
  if (oldVenue && nextVenue && oldVenue !== nextVenue) return false;
  const address = (event) =>
    String(event.address || event.verifiedAddress || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  return (
    !address(previous) ||
    !address(incoming) ||
    address(previous) === address(incoming)
  );
}
