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
const approvedLocation = (event) =>
  text(event._occurrenceApprovedLocationId) ||
  (event.mappingStatus === "approved" && text(event.approvedLocationId)
    ? event.approvedLocationId
    : null);
const sameLocation = (a, b) => {
  const left = approvedLocation(a),
    right = approvedLocation(b);
  if (left && right) return left === right;
  return Boolean(venue(a) && venue(a) === venue(b));
};
const timeText = (event) =>
  String(event.timeText ?? "")
    .toLowerCase()
    .replace(/\s+/g, "")
    .trim();
const sources = (event) =>
  (event.sources ?? []).flatMap((source) =>
    text(source.source) && text(source.sourceId)
      ? [`${source.source}:${source.sourceId}`]
      : [],
  );
// A shared listing and schedule cannot override explicit contradictory IDs
// from the same provider. Different providers may describe one occurrence.
const contradictoryStableIds = (a, b) => {
  const left = a.stableSourceOccurrenceIds ?? [];
  const right = b.stableSourceOccurrenceIds ?? [];
  const provider = (id) => String(id).split(":", 1)[0];
  const normalized = (id) => String(id).replace(/#venue-[a-f0-9]{12}$/, "");
  return [...new Set(left.map(provider))].some((name) => {
    const aIds = left.filter((id) => provider(id) === name).map(normalized);
    const bIds = right.filter((id) => provider(id) === name).map(normalized);
    // An overlap does not prove that extra IDs are aliases: they may be
    // independently scheduled siblings. Only equivalent sets are safe.
    return (
      bIds.length > 0 &&
      (aIds.some((id) => !bIds.includes(id)) ||
        bIds.some((id) => !aIds.includes(id)))
    );
  });
};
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
      ...(event.stableSourceOccurrenceIds ?? []),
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
  { allowManyToOne = false } = {},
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
      const prior = [...priorAliases.get(key)][0];
      if (contradictoryStableIds(prior, incoming)) continue;
      const stableProviderId =
        (prior.stableSourceOccurrenceIds ?? []).includes(key) &&
        (incoming.stableSourceOccurrenceIds ?? []).includes(key);
      // Legacy timestamp IDs were shared across venues. Even an exact alias
      // cannot establish continuity when both physical venues conflict.
      const old = windows.get(prior);
      if (
        !stableProviderId &&
        venue(prior) &&
        venue(incoming) &&
        !sameLocation(prior, incoming)
      )
        continue;
      if (
        !stableProviderId &&
        approvedLocation(prior) &&
        approvedLocation(incoming) &&
        !sameLocation(prior, incoming)
      )
        continue;
      if (!stableProviderId) {
        if (
          (old.start !== null &&
            nextWindow.start !== null &&
            old.start !== nextWindow.start) ||
          (timeText(prior) &&
            timeText(incoming) &&
            timeText(prior) !== timeText(incoming))
        )
          continue;
      }
      add(prior, 100);
    }
    const relatedPrior = relatedEvents(incoming, priorRelations);
    for (const prior of relatedPrior) {
      if (contradictoryStableIds(prior, incoming)) continue;
      const old = windows.get(prior);
      const sameVenue = sameLocation(prior, incoming);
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
      // A changed end or URL can change a generated ID. Only infer continuity
      // when the entire related same-start, same-venue group is one-to-one;
      // otherwise same-start performances may be different siblings.
      const sameStartVenue = (a, b) => {
        const left = windows.get(a),
          right = windows.get(b);
        return (
          left.start !== null &&
          left.start === right.start &&
          sameLocation(a, b) &&
          !contradictoryStableIds(a, b)
        );
      };
      if (
        prior.schedule?.startPrecision === "time" &&
        incoming.schedule?.startPrecision === "time" &&
        sameStartVenue(prior, incoming) &&
        [...relatedPrior].filter((item) => sameStartVenue(item, incoming))
          .length === 1 &&
        [...relatedEvents(prior, currentRelations)].filter((item) =>
          sameStartVenue(prior, item),
        ).length === 1
      )
        add(prior, 25);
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
  for (const score of [100, 50, 25, 10]) {
    const edges = [];
    for (const [incoming, scores] of candidates) {
      if (currentToPrior.has(incoming)) continue;
      if ([...scores.values()].some((rank) => rank > score)) continue;
      const options = [...scores].filter(
        ([prior, rank]) =>
          rank === score &&
          ((allowManyToOne && score > 25) || !priorToCurrent.has(prior)),
      );
      if (options.length === 1) edges.push([incoming, options[0][0]]);
    }
    const claims = new Map();
    for (const [, prior] of edges)
      claims.set(prior, (claims.get(prior) ?? 0) + 1);
    for (const [incoming, prior] of edges) {
      if (claims.get(prior) !== 1 && !(allowManyToOne && score > 25)) continue;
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
  if (approvedLocation(previous) && approvedLocation(incoming))
    return sameLocation(previous, incoming);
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
