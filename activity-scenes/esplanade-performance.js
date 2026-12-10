import { createLandmarkEventPanel } from "./landmark-event-panel";
import { createLandmarkEventPillLayer } from "./landmark-event-pill";
import { createLandmarkEventSearch } from "./landmark-event-search";
import { APPROVED_LANDMARKS } from "../data/approved-landmarks.js";
import { focusMapLocation } from "./map-location-focus.js";
import { createEventDiscoveryModel } from "./events/event-discovery-model.js";
import { eventCategory } from "./landmark-event-pill.js";
import { createEventDensityMinimap } from "./event-density-minimap.js";
import { discoveryRows } from "./events/event-discovery-rows.js";
import { selectedEventFreshness } from "./events/event-session-projection.js";

const NAVBAR_CATEGORIES = [
  "Exhibitions",
  "Performances",
  "Workshops & Classes",
  "Tours & Experiences",
];

const activityEvent = (activity, venueGroup, landmark) => ({
  ...activity,
  id: activity.activityId,
  activityId: activity.activityId,
  freshness: (activity.sessions ?? []).some(
    (session) =>
      venueGroup?.sessionIds.includes(session.sessionId) &&
      selectedEventFreshness(activity, session, venueGroup) === "stale",
  )
    ? "stale"
    : "current",
  venue: venueGroup?.label ?? landmark?.label ?? "Location TBA",
  address: venueGroup?.address ?? null,
  coordinates: venueGroup?.coordinates ?? landmark?.anchor ?? null,
  approvedLocationId: venueGroup?.approvedLocationId ?? null,
  publicPlacement: venueGroup?.publicPlacement ?? "off_map",
  mappingStatus: venueGroup?.mappingStatus ?? "not_required",
  offMapSubtype: venueGroup?.offMapSubtype ?? null,
  locationKind: venueGroup?.locationKind ?? "building",
  projectedVenueGroupId: venueGroup?.venueGroupId ?? null,
  projectedSessionIds: [...(venueGroup?.sessionIds ?? [])],
  schedule:
    activity.sessions?.find(({ sessionId }) =>
      venueGroup?.sessionIds.includes(sessionId),
    )?.schedule ??
    activity.sessions?.[0]?.schedule ??
    null,
  dateText:
    activity.scheduleSummary?.label ??
    activity.sessions?.[0]?.schedule?.displayText ??
    null,
  venueOccurrences: (activity.venueGroups ?? []).map((group) => ({
    venueOccurrenceId: group.venueGroupId,
    approvedLocationId: group.approvedLocationId,
    publishedVenueName: group.label,
    offMapSubtype: group.offMapSubtype ?? null,
  })),
});

const toLandmarkScene = (landmarks, activities) => {
  const byId = new Map(
    (activities ?? []).map((activity) => [activity.activityId, activity]),
  );
  const points = new Map();
  for (const activity of activities ?? []) {
    if (activity.lifecycleState === "held") continue;
    for (const group of activity.venueGroups ?? []) {
      if (
        !["fixed_point", "area"].includes(group.locationKind) ||
        group.publicPlacement !== "mapped" ||
        group.mappingStatus !== "approved" ||
        !group.approvedLocationId ||
        !Number.isFinite(group.coordinates?.lng) ||
        !Number.isFinite(group.coordinates?.lat) ||
        group.coordinates.lng < 103.55 ||
        group.coordinates.lng > 104.15 ||
        group.coordinates.lat < 1.13 ||
        group.coordinates.lat > 1.49
      )
        continue;
      const prior = points.get(group.approvedLocationId);
      if (
        prior &&
        (prior.locationKind !== group.locationKind ||
          prior.anchor.lng !== group.coordinates.lng ||
          prior.anchor.lat !== group.coordinates.lat)
      )
        throw new Error(`inconsistent_point:${group.approvedLocationId}`);
      const point = prior ?? {
        id: group.approvedLocationId,
        label:
          group.locationKind === "area"
            ? `${group.label} · Approximate location`
            : group.label,
        anchor: group.coordinates,
        locationKind: group.locationKind,
        events: [],
      };
      point.events.push(activityEvent(activity, group, point));
      points.set(point.id, point);
    }
  }
  return [
    ...landmarks
      .filter((landmark) => !points.has(landmark.id))
      .map((landmark) => ({
        id: landmark.id,
        label: landmark.label,
        anchor: landmark.anchor,
        areaId: landmark.areaId,
        subzoneId: landmark.subzoneId,
        events: (landmark.activityRefs ?? []).flatMap((reference) => {
          const activity = byId.get(reference.activityId);
          if (!activity)
            throw new Error(
              `landmark_activity_reference_missing:${landmark.id}:${reference.activityId}`,
            );
          if (activity.lifecycleState === "held") return [];
          const groups = activity.venueGroups.filter(
            (group) =>
              reference.venueGroupIds?.includes(group.venueGroupId) &&
              group.approvedLocationId === landmark.id &&
              group.publicPlacement === "mapped" &&
              group.mappingStatus === "approved",
          );
          if (!groups.length) return [];
          return [
            {
              ...activityEvent(activity, groups[0], landmark),
              projectedSessionIds: [
                ...new Set(groups.flatMap(({ sessionIds }) => sessionIds)),
              ],
              venueVerified: true,
            },
          ];
        }),
      })),
    ...points.values(),
  ];
};

const toOffMapEvents = (activities) =>
  activities.flatMap((activity) =>
    activity.venueGroups
      .filter((group) => group.publicPlacement === "off_map")
      .map((group) => activityEvent(activity, group, null)),
  );

export function addEsplanadePerformanceScene(
  map,
  {
    areaIdOf,
    discoveryAreaAsset,
    landmarks: approvedLandmarks = APPROVED_LANDMARKS,
    activities: approvedActivities = [],
    locationController = null,
    onDiscoveryCandidatesChanged,
    onLandmarkSelected,
    sourceSnapshotId: initialSourceSnapshotId,
    diagnosticWorkloads = null,
    discoveryView = null,
  } = {},
) {
  if (document.getElementById("esplanade-event-pill")) return [];

  let pillLayer = null;
  let densityMinimap = null;
  let selectedRow = null;
  let pendingMapSelection = null;
  let mapAreaFilterActive = false;
  let lastDiscoveryResult = null;
  let lastRows = [];
  let restoreDiscoveryList = false;
  const eventPanel = createLandmarkEventPanel({
    isModal: () => discoveryView?.getMode() === "phone",
    onBeforeClose: () => {
      if (restoreDiscoveryList) discoveryView?.showList();
      restoreDiscoveryList = false;
    },
    onClose: () => {
      if (!discoveryView?.hasVenue()) {
        onLandmarkSelected?.(null);
        pillLayer?.setNavigationTarget(null);
      }
      discoveryView?.setSelectedRow(null);
      selectedRow = null;
      pendingMapSelection = null;
    },
  });
  let landmarks = toLandmarkScene(approvedLandmarks, approvedActivities);
  let offMapEvents = toOffMapEvents(approvedActivities);
  const reconcilePills = () =>
    pillLayer?.reconcile({
      runStatus: "success",
      landmarks: landmarks.map((landmark) => ({
        landmark,
        sourceEvents: landmark.events,
      })),
    });
  const reduceMotion = () =>
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const focusVenue = (anchor) =>
    focusMapLocation(map, anchor, { duration: reduceMotion() ? 0 : 700 });
  let sourceSnapshotId =
    initialSourceSnapshotId || document.body.dataset.snapshotId || null;
  const createDiscoveryModel = () =>
    createEventDiscoveryModel(landmarks, {
      areaIdOf,
      categoryOf: eventCategory,
      offMapEvents,
      sourceSnapshotId,
      performanceDiagnostics: Boolean(diagnosticWorkloads),
    });
  let discoveryModel = createDiscoveryModel();
  const availableCategories = new Set(discoveryModel.categories());
  const selectMapVenue = (result, landmark) => {
    if (!pillLayer) {
      pendingMapSelection = { result, landmark };
      return;
    }
    pillLayer.selectResult(result, { notify: false });
    onLandmarkSelected?.(landmark.locationKind ? null : landmark.id);
    pillLayer.setNavigationTarget(landmark.id);
    focusVenue(landmark.anchor);
  };
  const detailInput = (result, landmark, trigger) => ({
    landmark: landmark ?? {
      id: `off-map-${result.eventId}`,
      label: result.venue || "Location TBA",
      anchor: null,
    },
    sourceEvents: landmark?.events ?? [result.sourceEvent],
    selectedEventIndex: landmark ? (result.eventIndex ?? 0) : 0,
    activity:
      result.id && result.sourceEvent
        ? { ...result.sourceEvent, candidateId: result.candidateId }
        : result,
    selectedOccurrenceId: result.matchingOccurrences?.[0]?.occurrenceId,
    matchingOccurrenceIds: result.matchingOccurrences?.map(
      (item) => item.occurrenceId,
    ),
    matchingVenueEvents: lastRows
      .filter((row) => row.landmarkId === landmark?.id)
      .map((row) => ({
        activityId: row.activityId ?? row.eventId,
        candidateId: row.candidateId,
        sourceEvent: row.sourceEvent,
        occurrenceIds: row.matchingOccurrences?.map(
          (item) => item.occurrenceId,
        ),
      })),
    preferredVenueGroupId: result.sourceEvent?.projectedVenueGroupId,
    nameByEventTitle: Boolean(result.id && discoveryView),
    trigger,
  });
  const selectEventResult = (result, trigger = document.activeElement) => {
    const landmark = landmarks.find((item) => item.id === result?.landmarkId);
    const useMap = landmark && discoveryView?.getMode() !== "phone";
    if (!landmark && !result?.sourceEvent) return false;
    if (useMap) {
      restoreDiscoveryList = Boolean(
        result.id && discoveryView?.getMode() === "compact",
      );
      discoveryView?.showMap();
      selectMapVenue(result, landmark);
    }
    if (result.id && discoveryView) {
      selectedRow = { id: result.id, trigger };
      discoveryView.setSelectedRow(result.id);
    }
    if (discoveryView) {
      const host =
        discoveryView.getMode() === "wide"
          ? discoveryView.detailHost
          : document.body;
      host.append(eventPanel.element);
    }
    return eventPanel.open(detailInput(result, landmark, trigger));
  };
  const updateRows = (result) => {
    if (!discoveryView || !result) return;
    lastRows = discoveryRows(result.occurrences ?? [], {
      includeOffMap: discoveryView.getMode() === "phone",
    }).map((row) => ({
      ...row,
      category: eventCategory(row.sourceEvent, { fallback: "Other" }),
    }));
    discoveryView.setRows(lastRows);
    if (selectedRow) {
      const panel = eventPanel.snapshot();
      const replacement = panel.detailOpen
        ? lastRows.find(
            (row) =>
              row.landmarkId === document.body.dataset.eventPanelLandmark &&
              (row.activityId ?? row.eventId) === panel.selectedActivityId,
          )
        : lastRows.find(({ id }) => id === selectedRow.id);
      if (!replacement) eventPanel.close({ restoreFocus: false });
      else if (panel.detailOpen) {
        selectedRow = { ...selectedRow, id: replacement.id };
        const landmark = landmarks.find(
          ({ id }) => id === replacement.landmarkId,
        );
        eventPanel.refresh(
          detailInput(replacement, landmark, selectedRow.trigger),
        );
      }
    }
  };
  const eventSearch = createLandmarkEventSearch({
    categories: NAVBAR_CATEGORIES.filter((category) =>
      availableCategories.has(category),
    ),
    discoveryModel,
    filterHost: discoveryView?.filterHost,
    showMapArea: () => discoveryView?.getMode() !== "phone",
    onTitleQueryChange: (query) => discoveryView?.setQuery(query),
    getMapBounds: () =>
      discoveryView?.getMode() === "phone" ? null : (map?.getBounds() ?? null),
    requestLocation: async () => {
      const current = locationController?.snapshot?.({ includeExact: true });
      if (Array.isArray(current?.coordinates)) return current.coordinates;
      const located = await locationController?.requestLocation?.();
      if (Array.isArray(located?.coordinates)) return located.coordinates;
      throw new Error(
        located?.permission === "denied"
          ? "Location access was not granted."
          : "Location is unavailable on this device.",
      );
    },
    onFilterResult: (result) => {
      if (lastDiscoveryResult !== result) updateRows(result);
      lastDiscoveryResult = result;
      densityMinimap?.setDiscoveryResult(result);
      return (
        pillLayer?.applyDiscoveryResult(result) ?? {
          ...result,
          results: result.events,
        }
      );
    },
    onResultSelect: selectEventResult,
  });
  const publishDiscoveryCandidates = () => {
    const candidates = discoveryModel.approvedCandidates();
    onDiscoveryCandidatesChanged?.(candidates);
    return candidates;
  };
  publishDiscoveryCandidates();
  let moveEndRefreshMode =
    diagnosticWorkloads?.moveEndSearchRefreshMode === "full"
      ? "full"
      : "viewport";
  const refreshEventSearch = () => {
    if (discoveryView && !diagnosticWorkloads && !mapAreaFilterActive)
      return null;
    const startedAt = diagnosticWorkloads ? performance.now() : 0;
    const result =
      moveEndRefreshMode === "full"
        ? eventSearch.refresh?.()
        : eventSearch.refreshViewport?.();
    const duration = diagnosticWorkloads ? performance.now() - startedAt : 0;
    if (diagnosticWorkloads) {
      document.body.dataset.eventSearchMoveEndRefreshDurationMs =
        duration.toFixed(2);
      document.body.dataset.eventSearchMoveEndRefreshMode = moveEndRefreshMode;
      document.body.dataset.eventSearchMoveEndRefreshCount = String(
        Number(document.body.dataset.eventSearchMoveEndRefreshCount ?? 0) + 1,
      );
    }
    return result;
  };
  let refreshOnMoveEnd = diagnosticWorkloads?.moveEndSearchRefresh !== false;
  const attachMap = (nextMap, nextDiscoveryAreaAsset = discoveryAreaAsset) => {
    if (pillLayer || !nextMap) return;
    map = nextMap;
    pillLayer = createLandmarkEventPillLayer({
      map,
      onHidden: ({ trigger }) => {
        if (trigger?.getAttribute("aria-expanded") === "true")
          eventPanel.close({ restoreFocus: false });
      },
      onEventsChanged: (change) => eventPanel.refresh(change),
      panelId: eventPanel.id,
      discoveryPins: Boolean(discoveryView),
      onSelect: (selection) => {
        const { landmark, trigger } = selection;
        if (discoveryView) eventPanel.close({ restoreFocus: false });
        onLandmarkSelected?.(landmark.locationKind ? null : landmark.id);
        if (discoveryView) {
          pillLayer.setNavigationTarget(landmark.id);
          const matching = lastRows.filter(
            (row) => row.landmarkId === landmark.id,
          );
          const distinct = [
            ...new Map(
              matching.map((row) => [row.activityId ?? row.id, row]),
            ).values(),
          ];
          if (distinct.length === 1) selectEventResult(distinct[0], trigger);
          else if (distinct.length > 1)
            discoveryView.revealVenue(landmark, trigger);
        } else {
          pillLayer.setNavigationTarget(null);
          focusVenue(landmark.anchor);
          eventPanel.open({ ...selection, trigger });
        }
      },
    });
    reconcilePills();
    if (diagnosticWorkloads?.densityMinimap !== false)
      densityMinimap = createEventDensityMinimap({
        discoveryAreaAsset: nextDiscoveryAreaAsset,
        discoveryModel,
        map,
        trackViewport: diagnosticWorkloads?.minimapViewportTracking !== false,
        performanceDiagnostics: Boolean(diagnosticWorkloads),
        renderMode: diagnosticWorkloads?.minimapRenderMode,
      });
    if (refreshOnMoveEnd) map.on("moveend", refreshEventSearch);
    eventSearch.refreshViewport();
    if (discoveryView?.getMode() === "phone") return;
    if (pendingMapSelection) {
      const { result, landmark } = pendingMapSelection;
      pendingMapSelection = null;
      selectMapVenue(result, landmark);
    }
  };
  const detachMap = () => {
    if (!map) return;
    map.off("moveend", refreshEventSearch);
    densityMinimap?.destroy();
    pillLayer?.destroy();
    map = null;
    pillLayer = null;
    densityMinimap = null;
  };
  if (diagnosticWorkloads) {
    document.body.dataset.eventSearchMoveEndRefreshEnabled =
      String(refreshOnMoveEnd);
    document.body.dataset.eventSearchMoveEndRefreshMode = moveEndRefreshMode;
  }

  document.body.dataset.esplanadeActivityScene = "event-pill";
  document.body.dataset.landmarkEventPills = "mounted";
  document.body.dataset.landmarkEventPillsAt = String(performance.now());
  document.body.dataset.landmarkEventPillCount = String(landmarks.length);

  const eventSubscribers = new Set();
  let eventRevision = 0;
  const eventSnapshot = () => {
    const search = eventSearch.snapshot();
    const panel = eventPanel.snapshot();
    const selectedEventId = panel.detailOpen
      ? panel.selectedEventId
      : search.selectedEventId;
    return {
      ...search,
      revision: eventRevision,
      detailOpen: panel.detailOpen,
      events: search.events.map((event) =>
        event.eventId === panel.selectedEventId
          ? {
              ...event,
              occurrenceIds: panel.occurrenceIds,
              sourceOffers: panel.referenceIds.map((referenceId) => ({
                referenceId,
              })),
              routable: panel.routable,
            }
          : event,
      ),
      selectedEventId,
      selectedOccurrenceId: panel.selectedOccurrenceId,
      sessionsExpanded: panel.sessionsExpanded,
      hasPrevious: panel.hasPrevious,
      hasNext: panel.hasNext,
      planCanAdd: true,
    };
  };
  const publishEventSnapshot = () => {
    eventRevision += 1;
    const snapshot = eventSnapshot();
    for (const subscriber of eventSubscribers) subscriber(snapshot);
  };
  const unsubscribeEventSearch = eventSearch.subscribe((snapshot) => {
    mapAreaFilterActive = snapshot.filterTokens.some(
      ({ optionId }) => optionId === "where:map-area",
    );
    discoveryView?.setActiveFilterCount(snapshot.filterTokens.length);
    publishEventSnapshot();
  });
  const unsubscribeEventPanel = eventPanel.subscribe((panel) => {
    if (panel.detailOpen && selectedRow) {
      const current = lastRows.find(
        (row) =>
          row.landmarkId === document.body.dataset.eventPanelLandmark &&
          (row.activityId ?? row.eventId) === panel.selectedActivityId,
      );
      if (current) {
        selectedRow = { ...selectedRow, id: current.id };
        discoveryView?.setSelectedRow(current.id);
      }
    }
    publishEventSnapshot();
  });
  const searchActionIds = new Set([
    "event.applyquery",
    "event.search",
    "event.setfilter",
    "event.removefilter",
    "event.setcategory",
    "event.setdaterange",
    "event.setpricerange",
    "event.clearfilters",
    "event.selectresult",
    "event.opendetail",
  ]);
  const panelActionIds = new Set([
    "event.selectoccurrence",
    "event.setsessionsexpanded",
    "event.previousevent",
    "event.nextevent",
    "event.closedetail",
    "event.addtoplan",
    "event.openreference",
    "event.opendirections",
  ]);
  const dispatchEventAction = (actionId, args = {}) => {
    if (searchActionIds.has(actionId))
      return eventSearch.dispatch(actionId, args);
    if (!panelActionIds.has(actionId)) return false;
    if (
      args.eventId &&
      eventPanel.snapshot().selectedEventId !== args.eventId &&
      !eventSearch.dispatch("event.selectresult", {
        eventId: args.eventId,
      })
    )
      return false;
    return eventPanel.dispatch(actionId, args);
  };

  if (map) attachMap(map);
  else eventSearch.refresh();

  return [
    {
      id: "landmark-event-pills",
      attachMap,
      detachMap,
      setTitleQuery: (query) => eventSearch.setQuery?.(query),
      selectDiscoveryRow: (row, trigger) => selectEventResult(row, trigger),
      refreshDiscoveryAreas: () => {
        discoveryModel = createDiscoveryModel();
        densityMinimap?.setDiscoveryModel(discoveryModel);
        eventSearch.setDiscoveryModel(discoveryModel);
        publishDiscoveryCandidates();
      },
      refreshDiscoveryMode: () => {
        if (discoveryView) {
          const host =
            discoveryView.getMode() === "wide"
              ? discoveryView.detailHost
              : document.body;
          if (eventPanel.element.parentElement !== host)
            host.append(eventPanel.element);
        }
        eventPanel.syncModality();
        updateRows(lastDiscoveryResult);
        eventSearch.refreshViewport();
      },
      setDiagnosticMinimapViewportTracking: (enabled) =>
        densityMinimap?.setViewportTracking?.(enabled) ?? false,
      setDiagnosticMoveEndSearchRefresh: (enabled) => {
        const next = Boolean(enabled);
        if (next === refreshOnMoveEnd) return false;
        if (next) map?.on?.("moveend", refreshEventSearch);
        else map?.off?.("moveend", refreshEventSearch);
        refreshOnMoveEnd = next;
        document.body.dataset.eventSearchMoveEndRefreshEnabled =
          String(refreshOnMoveEnd);
        return true;
      },
      setDiagnosticMoveEndSearchRefreshMode: (mode) => {
        if (!["full", "viewport"].includes(mode)) return false;
        if (mode === moveEndRefreshMode) return false;
        moveEndRefreshMode = mode;
        document.body.dataset.eventSearchMoveEndRefreshMode =
          moveEndRefreshMode;
        return true;
      },
      getApprovedCandidates: () => discoveryModel.approvedCandidates(),
      selectCandidate: (candidateId) => {
        const selection = discoveryModel.selectionForCandidate(candidateId);
        return selection ? selectEventResult(selection) : false;
      },
      search: (query) => {
        return dispatchEventAction("event.search", { query });
      },
      dispatch: dispatchEventAction,
      snapshot: eventSnapshot,
      subscribe(listener, { emitCurrent = false } = {}) {
        if (typeof listener !== "function")
          throw new TypeError("Event-scene subscriber must be callable");
        eventSubscribers.add(listener);
        if (emitCurrent) listener(eventSnapshot());
        return () => eventSubscribers.delete(listener);
      },
      reconcile: ({
        landmarks: nextApprovedLandmarks,
        activities: nextActivities,
        sourceSnapshotId: nextSourceSnapshotId,
      }) => {
        const canonicalActivities = nextActivities ?? [];
        const nextLandmarks = toLandmarkScene(
          nextApprovedLandmarks || [],
          canonicalActivities,
        );
        const previousHash = JSON.stringify(landmarks);
        const nextHash = JSON.stringify(nextLandmarks);
        const nextOffMap = toOffMapEvents(canonicalActivities);
        const offMapChanged =
          JSON.stringify(offMapEvents) !== JSON.stringify(nextOffMap);
        const nextSnapshotId =
          nextSourceSnapshotId ||
          document.body.dataset.snapshotId ||
          sourceSnapshotId;
        if (
          previousHash === nextHash &&
          !offMapChanged &&
          nextSnapshotId === sourceSnapshotId
        )
          return { changed: false };
        // Navigation inside the panel can change the selected activity without
        // reopening the discovery row. Capture that identity before updating
        // the search model, which may remove the originally opened row.
        const panel = eventPanel.snapshot();
        if (panel.detailOpen && selectedRow) {
          const current = lastRows.find(
            (row) =>
              row.landmarkId === document.body.dataset.eventPanelLandmark &&
              (row.activityId ?? row.eventId) === panel.selectedActivityId,
          );
          if (current) selectedRow = { ...selectedRow, id: current.id };
        }
        landmarks = nextLandmarks;
        offMapEvents = nextOffMap;
        sourceSnapshotId = nextSnapshotId;
        reconcilePills();
        discoveryModel = createDiscoveryModel();
        densityMinimap?.setDiscoveryModel(discoveryModel);
        eventSearch.setDiscoveryModel?.(discoveryModel);
        if (selectedRow) {
          const replacement = lastRows.find(({ id }) => id === selectedRow.id);
          if (replacement) {
            const landmark = landmarks.find(
              ({ id }) => id === replacement.landmarkId,
            );
            eventPanel.refresh(
              detailInput(replacement, landmark, selectedRow.trigger),
            );
          }
        }
        publishDiscoveryCandidates();
        document.body.dataset.landmarkEventPillCount = String(landmarks.length);
        return { changed: true };
      },
      finalize: () => {
        detachMap();
        unsubscribeEventSearch();
        unsubscribeEventPanel();
        eventSubscribers.clear();
        eventPanel.destroy();
        eventSearch.destroy();
      },
    },
  ];
}
