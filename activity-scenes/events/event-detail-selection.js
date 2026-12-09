export function resolveEventDetailSelection({
  events,
  selectedSource,
  activity = null,
  landmarkId,
  selectedEventIndex = 0,
}) {
  if (!selectedSource || !events.length) return null;
  const sourceActivityId =
    selectedSource.activityId ??
    selectedSource.parentActivityId ??
    selectedSource.parentListingId;
  const activityId = activity?.activityId ?? sourceActivityId;
  const sourceId =
    selectedSource.id ?? `${landmarkId}-event-${selectedEventIndex + 1}`;
  let index = events.findIndex((candidate) =>
    activityId
      ? candidate.activityId === activityId
      : candidate.occurrences?.some(
          (occurrence) => occurrence.occurrenceId === sourceId,
        ),
  );
  // Legacy discovery creates a grouped activity ID from landmark + event identity.
  // Its stable occurrence identity still identifies the requested detail exactly.
  if (index < 0 && !sourceActivityId)
    index = events.findIndex((candidate) =>
      candidate.occurrences?.some(
        (occurrence) => occurrence.occurrenceId === sourceId,
      ),
    );
  if (index < 0) return null;
  const occurrences = events[index].occurrences ?? [];
  const preferredIds = [
    ...(activity?.matchingOccurrences ?? activity?.matchingSessions ?? []).map(
      (occurrence) => occurrence.occurrenceId ?? occurrence.sessionId,
    ),
    selectedSource.occurrenceId,
    selectedSource.sessionId,
    sourceId,
    ...(selectedSource.projectedSessionIds ?? []),
  ].filter(Boolean);
  const selected =
    preferredIds
      .map((id) => occurrences.find((item) => item.occurrenceId === id))
      .find(Boolean) ??
    occurrences.find((item) => item.landmarkId === landmarkId) ??
    occurrences[0];
  if (!selected) return null;
  return { index, occurrenceId: selected.occurrenceId };
}
