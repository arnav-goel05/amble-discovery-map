import { CATEGORY_ART } from "./events/event-category-art.js";
import "@phosphor-icons/web/bold";
import { PLAN_UI_ENABLED } from "./plan-feature.js";
import { projectEventDetails } from "./event-detail-projection.js";
import { resolveEventDetailSelection } from "./events/event-detail-selection.js";
import {
  announceOverlayClosed,
  announceOverlayOpen,
  closeWhenAnotherOverlayOpens,
} from "./overlay-coordinator.js";

let activePanelInstance = null;

const FIELD_CONTRACT = [
  ["date", "Date"],
  ["time", "Time"],
  ["category", "Category"],
  ["price", "Price"],
  ["organizer", "Organizer"],
];
const INITIAL_SESSIONS_PER_VENUE = 6;

function validUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value, window.location.href);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function directionsUrl(anchor) {
  const latitude = Number(anchor?.lat);
  const longitude = Number(anchor?.lng);
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  )
    return null;
  const url = new URL("https://www.google.com/maps/dir/");
  url.searchParams.set("api", "1");
  url.searchParams.set("destination", `${latitude},${longitude}`);
  return url.href;
}

function groupBy(items, keyFor) {
  const groups = new Map();
  for (const item of items) {
    const key = keyFor(item);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return groups;
}

function singaporeDate(value) {
  const timestamp = Date.parse(value ?? "");
  if (!Number.isFinite(timestamp)) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(timestamp);
  const part = (type) => parts.find((item) => item.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function appendIcon(element, name) {
  const icon = makeElement("i", `ph-bold ph-${name}`);
  icon.setAttribute("aria-hidden", "true");
  element.appendChild(icon);
  return element;
}

export function createLandmarkEventPanel({
  onBeforeClose,
  onClose,
  now = Date.now,
  isModal = () => false,
} = {}) {
  if (activePanelInstance) return activePanelInstance;

  const panel = makeElement("aside", "landmark-event-panel");
  panel.id = "landmark-event-panel";
  panel.hidden = true;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "false");
  panel.setAttribute("aria-labelledby", "landmark-event-panel-title");

  const header = makeElement("header", "landmark-event-panel__header");
  const backButton = appendIcon(
    makeElement(
      "button",
      "landmark-event-panel__action landmark-event-panel__back",
    ),
    "arrow-left",
  );
  backButton.append(document.createTextNode(" Back to events"));
  backButton.type = "button";
  backButton.title = "Back";
  backButton.setAttribute("aria-label", "Back to events");
  const headingGroup = makeElement(
    "div",
    "landmark-event-panel__heading-group",
  );
  const heading = makeElement("h2", "landmark-event-panel__heading");
  heading.id = "landmark-event-panel-title";
  headingGroup.append(heading);

  const headerActions = makeElement("div", "landmark-event-panel__actions");
  const addToPlan = appendIcon(
    makeElement(
      "button",
      "landmark-event-panel__action landmark-event-panel__plan",
    ),
    "list-plus",
  );
  addToPlan.type = "button";
  addToPlan.title = "Add to plan";
  addToPlan.setAttribute("aria-label", "Add event to plan");
  const viewEvent = appendIcon(
    makeElement("a", "landmark-event-panel__action landmark-event-panel__link"),
    "arrow-square-out",
  );
  viewEvent.title = "View event";
  viewEvent.setAttribute("aria-label", "View event website");
  viewEvent.target = "_blank";
  viewEvent.rel = "noopener noreferrer";
  viewEvent.append(document.createTextNode(" View event"));
  const getDirections = appendIcon(
    makeElement(
      "a",
      "landmark-event-panel__action landmark-event-panel__directions",
    ),
    "navigation-arrow",
  );
  getDirections.title = "Get directions";
  getDirections.setAttribute("aria-label", "Get directions to venue");
  getDirections.target = "_blank";
  getDirections.rel = "noopener noreferrer";
  getDirections.append(document.createTextNode(" Directions"));
  const closeButton = appendIcon(
    makeElement(
      "button",
      "landmark-event-panel__action landmark-event-panel__close",
    ),
    "x",
  );
  closeButton.type = "button";
  closeButton.title = "Close";
  closeButton.setAttribute("aria-label", "Close event details");
  if (PLAN_UI_ENABLED) headerActions.append(addToPlan);
  headerActions.append(closeButton);
  header.append(backButton, headingGroup, headerActions);

  const eventList = makeElement("nav", "landmark-event-panel__events");
  eventList.setAttribute("aria-label", "Choose an upcoming event");
  const previousButton = appendIcon(
    makeElement("button", "landmark-event-panel__event-nav"),
    "arrow-left",
  );
  previousButton.type = "button";
  previousButton.title = "Previous event";
  previousButton.setAttribute("aria-label", "Previous event");
  const eventPosition = makeElement(
    "div",
    "landmark-event-panel__event-position",
  );
  eventPosition.setAttribute("aria-live", "polite");
  const nextButton = appendIcon(
    makeElement("button", "landmark-event-panel__event-nav"),
    "arrow-right",
  );
  nextButton.type = "button";
  nextButton.title = "Next event";
  nextButton.setAttribute("aria-label", "Next event");
  eventList.append(previousButton, eventPosition, nextButton);
  const details = makeElement("div", "landmark-event-panel__details");
  panel.append(header, eventList, details);
  document.body.appendChild(panel);

  let labelByEventTitle = false;
  let activeTrigger = null;
  let activeLandmark = null;
  let events = [];
  let selectedIndex = 0;
  let selectedOccurrenceId = null;
  let matchingOccurrenceIds = null;
  let matchingVenueEvents = null;
  const expandedVenueGroups = new Set();
  const subscribers = new Set();
  let revision = 0;
  let destroyed = false;
  let invokingExternal = false;
  const referenceLinks = new Map();

  const modalSiblings = new Set();
  const syncModality = () => {
    const modal = !panel.hidden && isModal();
    panel.setAttribute("aria-modal", String(modal));
    if (!modal) {
      for (const sibling of modalSiblings) sibling.inert = false;
      modalSiblings.clear();
      return;
    }
    for (const sibling of document.body.children) {
      if (sibling === panel || sibling.inert) continue;
      sibling.inert = true;
      modalSiblings.add(sibling);
    }
  };

  const eventTargetId = (activity) =>
    activity?.assistantEventId ??
    activity?.candidateId ??
    activity?.targetId ??
    (Array.isArray(activity?.sourceEvent?.sessions)
      ? activity?.activityId
      : null) ??
    (activity?.landmarkId && activity?.id
      ? `event:${activity.landmarkId}:${activity.id}`
      : (activity?.activityId ?? activity?.id ?? null));
  const expansionKeys = (activity) =>
    matchingOccurrenceIds?.length &&
    activity?.occurrences?.some(
      (item) => !matchingOccurrenceIds.includes(item.occurrenceId),
    )
      ? [`${activity.activityId}:schedule`]
      : [];
  const snapshot = () => {
    const activity = events[selectedIndex] ?? null;
    const occurrenceIds = (activity?.occurrences ?? [])
      .map(({ occurrenceId }) => occurrenceId)
      .filter(Boolean);
    const expandedVenueGroupIds = expansionKeys(activity)
      .filter((key) => expandedVenueGroups.has(key))
      .slice(0, 20);
    return {
      revision,
      detailOpen: !panel.hidden,
      events: events.slice(0, 20).map((item) => ({
        eventId: eventTargetId(item),
        title: item.title,
      })),
      selectedEventId: eventTargetId(activity),
      selectedActivityId: activity?.activityId ?? null,
      occurrenceIds,
      selectedOccurrenceId: occurrenceIds.includes(selectedOccurrenceId)
        ? selectedOccurrenceId
        : null,
      sessionsExpanded: expandedVenueGroupIds.length > 0,
      sessionsExpandable: expansionKeys(activity).length > 0,
      expandedVenueGroupIds,
      hasPrevious: !panel.hidden && events.length > 1,
      hasNext: !panel.hidden && events.length > 1,
      referenceIds: [...referenceLinks.keys()].slice(0, 10),
      routable: !getDirections.hidden && Boolean(getDirections.href),
    };
  };
  const publish = () => {
    if (destroyed) return;
    revision += 1;
    const current = snapshot();
    for (const subscriber of subscribers) subscriber(current);
  };

  const renderDetails = () => {
    const activity = events[selectedIndex];
    details.replaceChildren();
    referenceLinks.clear();
    if (!activity) return;
    const occurrence =
      activity.occurrences?.find(
        (item) => item.occurrenceId === selectedOccurrenceId,
      ) ??
      activity.occurrences?.[0] ??
      activity;
    selectedOccurrenceId = occurrence.occurrenceId;
    const event = {
      ...activity,
      date: occurrence.date ?? activity.scheduleSummary,
      time: occurrence.time,
      venue:
        activity.venueGroups?.length > 1
          ? `${activity.venueGroups.length} venues`
          : occurrence.venue,
    };

    const providerManaged = ["anytime", "selectable", "recurring", "unverified"].includes(
      occurrence.schedule?.kind,
    );
    const applicableReferences = (
      activity.sourceOffers ?? activity.references
    ).filter(
      (reference) =>
        reference.scope !== "sessions" ||
        reference.occurrenceIds?.includes(occurrence.occurrenceId),
    );
    const primaryReference = occurrence.references?.find(
      (reference) => reference.url === occurrence.eventUrl,
    );
    const provider =
      primaryReference?.label ||
      applicableReferences.find(
        (reference) => reference.url === occurrence.eventUrl,
      )?.label;

    // Category art is decorative; the event title and category are announced below.
    const [artName, artIcon] = CATEGORY_ART.get(event.category) ?? [
      "what",
      "shapes",
    ];
    const artwork = makeElement("div", "landmark-event-panel__artwork");
    artwork.setAttribute("aria-hidden", "true");
    const fallbackIcon = makeElement("i", `ph-bold ph-${artIcon}`);
    const image = Object.assign(document.createElement("img"), {
      alt: "",
      decoding: "async",
      src: `/event-filter-thumbnails/${artName}.png`,
    });
    image.addEventListener("error", () => image.remove(), { once: true });
    artwork.append(image, fallbackIcon);
    details.appendChild(artwork);

    const eventTitle = makeElement(
      "h3",
      "landmark-event-panel__event-title",
      event.title,
    );
    eventTitle.id = "landmark-event-panel-event-title";
    panel.setAttribute(
      "aria-labelledby",
      labelByEventTitle ? eventTitle.id : heading.id,
    );
    details.appendChild(eventTitle);
    if (occurrence.freshness === "stale")
      details.appendChild(
        makeElement("p", "landmark-event-panel__freshness", "May be outdated"),
      );
    if (event.category)
      details.appendChild(
        makeElement("p", "landmark-event-panel__category", event.category),
      );
    const venueSummary = makeElement(
      "p",
      "landmark-event-panel__venue-summary",
    );
    appendIcon(venueSummary, "map-pin");
    venueSummary.append(
      document.createTextNode(event.venue || activeLandmark?.label || ""),
    );
    details.appendChild(venueSummary);
    const scheduleRows = [];
    const expansionKey = expansionKeys(activity)[0];
    const expanded =
      Boolean(expansionKey) && expandedVenueGroups.has(expansionKey);
    const visibleOccurrences =
      expanded || !matchingOccurrenceIds
        ? activity.occurrences
        : activity.occurrences.filter((item) =>
            matchingOccurrenceIds.includes(item.occurrenceId),
          );
    const dateGroups = [
      ...groupBy(visibleOccurrences, (item) => {
        const day = singaporeDate(item.schedule?.start);
        return day
          ? `day:${day}`
          : `label:${item.date || "Schedule to be confirmed"}`;
      }),
    ];
    if (visibleOccurrences.length > 1) {
      const row = makeElement(
        "div",
        "landmark-event-panel__field landmark-event-panel__field--schedule-choices",
      );
      row.appendChild(
        makeElement("dt", "landmark-event-panel__label", "Dates & times"),
      );
      const value = makeElement(
        "dd",
        "landmark-event-panel__value landmark-event-panel__schedule-value",
      );
      const select = (
        item,
        label,
        selected = item.occurrenceId === occurrence.occurrenceId,
      ) => {
        const button = makeElement(
          "button",
          "landmark-event-panel__session",
          label,
        );
        button.type = "button";
        button.setAttribute("aria-pressed", String(selected));
        button.addEventListener("click", () =>
          executeAction("event.selectoccurrence", {
            eventId: eventTargetId(activity),
            occurrenceId: item.occurrenceId,
          }),
        );
        return button;
      };
      const datedGroups = dateGroups.filter(([key]) => key.startsWith("day:"));
      const hasCalendar = datedGroups.length > 3;
      artwork.classList.toggle("landmark-event-panel__artwork--compact", hasCalendar);
      value.classList.toggle("landmark-event-panel__schedule-value--calendar", hasCalendar);
      if (hasCalendar) {
        const selectedStart = singaporeDate(occurrence.schedule?.start)
          ? occurrence.schedule.start
          : datedGroups[0][1][0].schedule.start;
        const month = singaporeDate(selectedStart).slice(0, 7);
        const monthLabel = new Intl.DateTimeFormat("en-SG", {
          month: "long",
          year: "numeric",
          timeZone: "Asia/Singapore",
        }).format(new Date(`${month}-01T00:00:00+08:00`));
        const monthHeader = makeElement(
          "div",
          "landmark-event-panel__calendar-month",
        );
        const months = [
          ...new Set(
            datedGroups.map(([, items]) =>
              singaporeDate(items[0].schedule.start).slice(0, 7),
            ),
          ),
        ].sort();
        const monthIndex = months.indexOf(month);
        for (const [offset, label] of [
          [-1, "Previous month"],
          [0, monthLabel],
          [1, "Next month"],
        ]) {
          if (offset === 0) {
            monthHeader.appendChild(makeElement("span", "", label));
            continue;
          }
          const control = makeElement(
            "button",
            "landmark-event-panel__calendar-nav",
            offset < 0 ? "‹" : "›",
          );
          control.type = "button";
          control.setAttribute("aria-label", label);
          const target = months[monthIndex + offset];
          control.disabled = !target;
          if (target)
            control.addEventListener("click", () => {
              const item = datedGroups.find(([, items]) =>
                singaporeDate(items[0].schedule.start).startsWith(target),
              )[1][0];
              executeAction("event.selectoccurrence", {
                eventId: eventTargetId(activity),
                occurrenceId: item.occurrenceId,
              });
            });
          monthHeader.appendChild(control);
        }
        value.appendChild(monthHeader);
        const calendar = makeElement("div", "landmark-event-panel__calendar");
        const firstDay =
          (new Date(`${month}-01T00:00:00Z`).getUTCDay() + 6) % 7;
        for (const day of ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"])
          calendar.appendChild(
            makeElement("span", "landmark-event-panel__calendar-weekday", day),
          );
        for (let i = 0; i < firstDay; i++)
          calendar.appendChild(makeElement("span"));
        const count = new Date(
          Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0),
        ).getUTCDate();
        for (let day = 1; day <= count; day++) {
          const key = `${month}-${String(day).padStart(2, "0")}`;
          const group = datedGroups.find(
            ([, items]) => singaporeDate(items[0].schedule?.start) === key,
          );
          if (group) {
            const button = select(
              group[1][0],
              String(day),
              key === singaporeDate(occurrence.schedule?.start),
            );
            button.setAttribute("aria-label", new Intl.DateTimeFormat("en-SG", {
              dateStyle: "full",
              timeZone: "Asia/Singapore",
            }).format(Date.parse(group[1][0].schedule.start)));
            calendar.appendChild(button);
          } else
            calendar.appendChild(
              makeElement(
                "span",
                "landmark-event-panel__calendar-empty",
                String(day),
              ),
            );
        }
        value.appendChild(calendar);
      }
      for (const [key, items] of dateGroups) {
        if (
          hasCalendar &&
          key.startsWith("day:") &&
          key !== `day:${singaporeDate(occurrence.schedule?.start)}`
        )
          continue;
        const group = makeElement("div", "landmark-event-panel__date-group");
        const headingDate = key.startsWith("day:")
          ? new Intl.DateTimeFormat("en-SG", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Singapore" }).format(Date.parse(items[0].schedule.start))
          : items[0].date || "Schedule to be confirmed";
        group.appendChild(
          makeElement(
            "strong",
            "landmark-event-panel__date-heading",
            headingDate,
          ),
        );
        const choices = makeElement("div", "landmark-event-panel__sessions");
        for (const item of items)
          choices.appendChild(
            select(
              item,
              `${[item.date && item.date !== headingDate ? item.date : null, item.time].filter(Boolean).join(" · ") || "View schedule"}${item.scheduleFreshness === "stale" ? " · May be outdated" : ""}`,
            ),
          );
        group.appendChild(choices);
        value.appendChild(group);
      }
      row.appendChild(value);
      scheduleRows.push(row);
    }
    if (expansionKey && !expanded) {
      const reveal = makeElement(
        "button",
        "landmark-event-panel__session-reveal",
        "Show all dates",
      );
      reveal.type = "button";
      reveal.addEventListener("click", () =>
        executeAction("event.setsessionsexpanded", {
          eventId: eventTargetId(activity),
          expanded: true,
        }),
      );
      const row = makeElement("div", "landmark-event-panel__field");
      row.appendChild(makeElement("dt", "landmark-event-panel__label", ""));
      const revealValue = makeElement("dd", "landmark-event-panel__value");
      revealValue.appendChild(reveal);
      row.appendChild(revealValue);
      scheduleRows.push(row);
    }
    const fields = makeElement("dl", "landmark-event-panel__fields");
    if (visibleOccurrences.length <= 1 && (event.date || event.time)) {
      fields.appendChild(
        makeElement(
          "div",
          "landmark-event-panel__single-heading",
          providerManaged ? "Dates & times" : "Date & time",
        ),
      );
    }

    let referenceRow = null;
    if (applicableReferences.length) {
      referenceRow = makeElement(
        "div",
        "landmark-event-panel__field landmark-event-panel__field--reference",
      );
      referenceRow.appendChild(
        makeElement("dt", "landmark-event-panel__label", "Sources & tickets"),
      );
      const referenceValue = makeElement(
        "dd",
        "landmark-event-panel__value landmark-event-panel__references",
      );
      applicableReferences.forEach((reference, index) => {
        if (index) referenceValue.appendChild(document.createTextNode(" · "));
        if (reference.url) {
          const referenceId =
            reference.referenceId ?? reference.id ?? `reference:${index + 1}`;
          const link = makeElement(
            "a",
            "landmark-event-panel__reference-link",
            `${reference.label}${reference.scope === "activity" ? " (all dates)" : ""}`,
          );
          link.href = reference.url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.addEventListener("click", () => {
            if (!invokingExternal)
              executeAction(
                "event.openreference",
                {
                  eventId: eventTargetId(activity),
                  referenceId,
                },
                { direct: true },
              );
          });
          referenceLinks.set(referenceId, link);
          referenceValue.appendChild(link);
        } else {
          referenceValue.appendChild(
            document.createTextNode(
              `${reference.label}${reference.scope === "activity" ? " (all dates)" : ""}`,
            ),
          );
        }
      });
      referenceRow.appendChild(referenceValue);
    }
    fields.prepend(...scheduleRows);

    for (const [key, label] of FIELD_CONTRACT) {
      if (key === "category") continue;
      if (visibleOccurrences.length > 1 && (key === "date" || key === "time"))
        continue;
      if (!event[key]) continue;
      const row = makeElement(
        "div",
        `landmark-event-panel__field landmark-event-panel__field--${key}`,
      );
      row.appendChild(makeElement("dt", "landmark-event-panel__label", label));
      const value = makeElement(
        "dd",
        "landmark-event-panel__value",
        event[key],
      );
      if (key === "date" || key === "time") {
        const icon = makeElement("span", "landmark-event-panel__schedule-icon");
        icon.setAttribute("aria-hidden", "true");
        appendIcon(icon, key === "date" ? "calendar-blank" : "clock");
        value.prepend(icon);
      }
      row.appendChild(value);
      fields.appendChild(row);
    }
    if (providerManaged && occurrence.eventUrl) {
      const guidance = makeElement(
        "div",
        "landmark-event-panel__field landmark-event-panel__field--schedule-guidance",
      );
      guidance.append(
        makeElement("dt", "landmark-event-panel__label", "Schedule"),
        makeElement(
          "dd",
          "landmark-event-panel__value",
          provider ? `See ${provider} for session times.` : "See the event website for session times.",
        ),
      );
      fields.appendChild(guidance);
    }
    if (occurrence.availability === "unknown") {
      const row = makeElement(
        "div",
        "landmark-event-panel__field landmark-event-panel__field--availability",
      );
      row.appendChild(
        makeElement("dt", "landmark-event-panel__label", "Availability"),
      );
      row.appendChild(
        makeElement("dd", "landmark-event-panel__value", "Not confirmed"),
      );
      fields.appendChild(row);
    }
    if (referenceRow) fields.appendChild(referenceRow);
    const secondaryFields = makeElement(
      "dl",
      "landmark-event-panel__fields landmark-event-panel__secondary-fields",
    );
    for (const row of [...fields.children]) {
      if (
        row.matches(
          ".landmark-event-panel__field--availability, .landmark-event-panel__field--reference, .landmark-event-panel__field--price, .landmark-event-panel__field--organizer",
        )
      )
        secondaryFields.appendChild(row);
    }
    details.appendChild(fields);
    const actions = makeElement("div", "landmark-event-panel__detail-actions");
    actions.append(viewEvent, getDirections);
    details.appendChild(actions);
    if (secondaryFields.children.length) details.appendChild(secondaryFields);

    if (event.description) {
      const description = makeElement(
        "section",
        "landmark-event-panel__description",
      );
      const descriptionCopy = makeElement(
        "p",
        "landmark-event-panel__description-copy",
        event.description,
      );
      description.append(
        makeElement(
          "h4",
          "landmark-event-panel__section-title",
          "About this event",
        ),
        descriptionCopy,
      );
      details.appendChild(description);
    }

    const otherEvents = events
      .map((other, index) => ({ other, index }))
      .filter(
        ({ other, index }) =>
          index !== selectedIndex &&
          (!matchingVenueEvents ||
            matchingVenueEvents.some(
              (item) => item.activityId === other.activityId,
            )),
      );
    if (otherEvents.length) {
      const others = makeElement(
        "section",
        "landmark-event-panel__other-events",
      );
      others.appendChild(
        makeElement(
          "h4",
          "landmark-event-panel__section-title",
          "Also at this venue",
        ),
      );
      otherEvents.forEach(({ other, index }) => {
        const button = makeElement(
          "button",
          "landmark-event-panel__other-event",
          other.title,
        );
        button.type = "button";
        button.addEventListener("click", () => {
          selectEvent(index);
          publish();
        });
        others.appendChild(button);
      });
      details.appendChild(others);
    }

    eventPosition.textContent = `${selectedIndex + 1} of ${events.length} activities`;
    eventList.hidden = events.length < 2;
    previousButton.disabled = events.length < 2;
    nextButton.disabled = events.length < 2;
    if (occurrence.eventUrl) {
      const scopeLabel =
        primaryReference?.scope === "activity" ? " (all dates)" : "";
      const actionLabel = providerManaged
        ? (provider ? `Check times on ${provider}` : "Check session times")
        : (provider ? `View on ${provider}` : "View event");
      viewEvent.lastChild.textContent = ` ${actionLabel}`;
      viewEvent.title = `${actionLabel}${scopeLabel}`;
      viewEvent.setAttribute(
        "aria-label",
        `${providerManaged ? actionLabel : "View event website"}${scopeLabel}`,
      );
      viewEvent.href = occurrence.eventUrl;
      viewEvent.hidden = false;
    } else {
      viewEvent.removeAttribute("href");
      viewEvent.hidden = true;
    }
    const routeUrl = directionsUrl(occurrence.anchor);
    if (routeUrl) {
      getDirections.href = routeUrl;
      getDirections.hidden = false;
    } else {
      getDirections.removeAttribute("href");
      getDirections.hidden = true;
    }
  };

  const selectEvent = (index) => {
    if (!events[index]) return false;
    selectedIndex = index;
    const match = matchingVenueEvents?.find(
      (item) => item.activityId === events[index].activityId,
    );
    matchingOccurrenceIds = match?.occurrenceIds ?? null;
    if (match?.candidateId) events[index].assistantEventId = match.candidateId;
    selectedOccurrenceId =
      events[index].occurrences?.find((item) =>
        matchingOccurrenceIds?.includes(item.occurrenceId),
      )?.occurrenceId ?? null;
    renderDetails();
    return true;
  };

  const moveSelection = (direction) => {
    for (let step = 1; step <= events.length; step += 1) {
      const index =
        (selectedIndex + direction * step + events.length * step) %
        events.length;
      if (
        !matchingVenueEvents ||
        matchingVenueEvents.some(
          (item) => item.activityId === events[index].activityId,
        )
      )
        return selectEvent(index);
    }
    return false;
  };

  const closePanel = ({ restoreFocus = true } = {}) => {
    if (panel.hidden) return false;
    const closedLandmark = activeLandmark;
    panel.classList.remove("is-open");
    panel.hidden = true;
    syncModality();
    document.body.dataset.eventPanelOpen = "false";
    if (activeTrigger) activeTrigger.setAttribute("aria-expanded", "false");
    onBeforeClose?.();
    if (restoreFocus && activeTrigger?.isConnected) activeTrigger.focus();
    activeTrigger = null;
    activeLandmark = null;
    announceOverlayClosed("event-details");
    onClose?.({ landmark: closedLandmark });
    return true;
  };

  const selectedActivity = () => events[selectedIndex] ?? null;
  const selectedOccurrence = () => {
    const activity = selectedActivity();
    return (
      activity?.occurrences?.find(
        (occurrence) => occurrence.occurrenceId === selectedOccurrenceId,
      ) ?? activity
    );
  };
  const executeAction = (actionId, args = {}, { direct = false } = {}) => {
    const activity = selectedActivity();
    const currentEventId = eventTargetId(activity);
    if (actionId === "event.selectoccurrence") {
      if (
        panel.hidden ||
        args.eventId !== currentEventId ||
        (activity?.occurrences?.length ?? 0) < 2 ||
        !activity?.occurrences?.some(
          ({ occurrenceId }) => occurrenceId === args.occurrenceId,
        )
      )
        return false;
      selectedOccurrenceId = args.occurrenceId;
      renderDetails();
    } else if (actionId === "event.setsessionsexpanded") {
      if (
        panel.hidden ||
        args.eventId !== currentEventId ||
        typeof args.expanded !== "boolean"
      )
        return false;
      const keys = args.venueGroupId
        ? [`${activity.activityId}:${args.venueGroupId}`].filter((key) =>
            expansionKeys(activity).includes(key),
          )
        : expansionKeys(activity);
      if (!keys.length) return false;
      for (const key of keys)
        if (args.expanded) expandedVenueGroups.add(key);
        else expandedVenueGroups.delete(key);
      renderDetails();
    } else if (actionId === "event.previousevent") {
      if (panel.hidden || events.length < 2 || !moveSelection(-1)) return false;
    } else if (actionId === "event.nextevent") {
      if (panel.hidden || events.length < 2 || !moveSelection(1)) return false;
    } else if (actionId === "event.closedetail") {
      if (!closePanel(args)) return false;
    } else if (actionId === "event.addtoplan") {
      if (!PLAN_UI_ENABLED) return false;
      const event = selectedOccurrence();
      if (
        panel.hidden ||
        (args.eventId && args.eventId !== currentEventId) ||
        !event ||
        !activeLandmark
      )
        return false;
      window.dispatchEvent(
        new CustomEvent("whats-here:add-to-plan", {
          detail: {
            id: event.id,
            type: "event",
            title: event.title,
            place: event.venue || activeLandmark.label,
            detail:
              [event.date, event.time].filter(Boolean).join(" · ") ||
              event.description,
            startsAt: event.startsAt || event.startDate || null,
            endsAt: event.endsAt || event.endDate || null,
            accessibility:
              event.accessibility || activeLandmark.accessibility || null,
            availability: event.availability || null,
            latitude: Number(activeLandmark.anchor?.lat),
            longitude: Number(activeLandmark.anchor?.lng),
            sourceUrl: event.eventUrl,
          },
        }),
      );
    } else if (actionId === "event.openreference") {
      const target = args.referenceId
        ? referenceLinks.get(args.referenceId)
        : viewEvent;
      if (
        panel.hidden ||
        (args.eventId && args.eventId !== currentEventId) ||
        !target ||
        target.hidden ||
        !target.href
      )
        return false;
      if (!direct) {
        invokingExternal = true;
        target.click();
        invokingExternal = false;
      }
    } else if (actionId === "event.opendirections") {
      if (
        panel.hidden ||
        (args.eventId && args.eventId !== currentEventId) ||
        getDirections.hidden ||
        !getDirections.href
      )
        return false;
      if (!direct) {
        invokingExternal = true;
        getDirections.click();
        invokingExternal = false;
      }
    } else return false;
    publish();
    return true;
  };
  const close = (options) => executeAction("event.closedetail", options ?? {});

  const normalizeEvents = (
    landmark,
    sourceEvents,
    activity = null,
    preferredVenueGroupId = null,
  ) =>
    projectEventDetails({
      landmark,
      sourceEvents,
      activity,
      preferredVenueGroupId,
      now,
    });

  const addMatchingVenueEvents = (normalized, landmark, matches) => {
    for (const match of matches ?? []) {
      if (!match.sourceEvent) continue;
      const additions = normalizeEvents(
        landmark,
        [match.sourceEvent],
        match.sourceEvent,
        match.sourceEvent.projectedVenueGroupId,
      );
      for (const addition of additions) {
        if (
          !normalized.some((event) => event.activityId === addition.activityId)
        )
          normalized.push(addition);
      }
    }
    return normalized;
  };

  const open = ({
    landmark,
    sourceEvents,
    activity = null,
    selectedEventIndex = 0,
    selectedOccurrenceId: requestedOccurrenceId,
    matchingOccurrenceIds: requestedMatchingIds,
    matchingVenueEvents: requestedVenueEvents,
    preferredVenueGroupId,
    nameByEventTitle = false,
    trigger,
  }) => {
    if (
      !landmark ||
      !Array.isArray(sourceEvents) ||
      sourceEvents.length === 0 ||
      !trigger
    )
      return;
    const selectedSource = sourceEvents[selectedEventIndex];
    const normalizedEvents = normalizeEvents(
      landmark,
      sourceEvents,
      activity,
      preferredVenueGroupId,
    );
    if (!normalizedEvents.length) return;
    const selection = resolveEventDetailSelection({
      events: normalizedEvents,
      selectedSource,
      activity,
      landmarkId: landmark.id,
      selectedEventIndex,
    });
    if (!selection) return false;
    announceOverlayOpen("event-details");
    if (activeTrigger && activeTrigger !== trigger)
      activeTrigger.setAttribute("aria-expanded", "false");
    labelByEventTitle = nameByEventTitle;
    activeTrigger = trigger;
    activeLandmark = landmark;
    events = addMatchingVenueEvents(
      normalizedEvents,
      landmark,
      requestedVenueEvents,
    );
    const selectedActivityId = activity?.activityId;
    const selectedTargetId =
      activity?.candidateId ?? activity?.targetId ?? null;
    if (selectedTargetId)
      for (const candidate of events)
        if (candidate.activityId === selectedActivityId)
          candidate.assistantEventId = selectedTargetId;
    selectedIndex = selection.index;
    selectedOccurrenceId = requestedOccurrenceId ?? selection.occurrenceId;
    matchingOccurrenceIds = requestedMatchingIds?.length
      ? requestedMatchingIds
      : null;
    matchingVenueEvents = requestedVenueEvents ?? null;
    expandedVenueGroups.clear();
    heading.textContent = landmark.label;
    renderDetails();
    panel.hidden = false;
    syncModality();
    panel.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");
    document.body.dataset.eventPanelOpen = "true";
    document.body.dataset.eventPanelLandmark = landmark.id;
    closeButton.focus();
    publish();
    return true;
  };

  const refresh = ({
    landmark,
    sourceEvents,
    activity,
    preferredVenueGroupId,
    selectedOccurrenceId: fallbackOccurrenceId,
    matchingVenueEvents: refreshedVenueEvents,
    matchingOccurrenceIds: refreshedMatchingIds,
    trigger,
  }) => {
    if (
      !activeLandmark ||
      activeLandmark.id !== landmark?.id ||
      activeTrigger !== trigger
    )
      return false;
    const previousActivity = events[selectedIndex];
    const selectedActivityId = previousActivity?.activityId;
    const selectedId = selectedOccurrenceId;
    const detailHadFocus = details.contains(document.activeElement);
    const normalizedEvents = normalizeEvents(
      landmark,
      Array.isArray(sourceEvents) ? sourceEvents : [],
      activity,
      preferredVenueGroupId,
    );
    if (!normalizedEvents.length) {
      close({ restoreFocus: false });
      return true;
    }
    activeLandmark = landmark;
    events = addMatchingVenueEvents(
      normalizedEvents,
      landmark,
      refreshedVenueEvents,
    );
    if (refreshedVenueEvents) matchingVenueEvents = refreshedVenueEvents;
    const replacementIndex = events.findIndex(
      (event) =>
        event.activityId === selectedActivityId ||
        event.occurrences?.some(
          (occurrence) => occurrence.occurrenceId === selectedId,
        ),
    );
    selectedIndex = replacementIndex >= 0 ? replacementIndex : 0;
    const replacement = events[selectedIndex];
    matchingOccurrenceIds =
      matchingVenueEvents?.find(
        (item) => item.activityId === replacement.activityId,
      )?.occurrenceIds ??
      refreshedMatchingIds ??
      matchingOccurrenceIds;
    if (replacement.activityId === selectedActivityId)
      replacement.assistantEventId =
        (activity?.activityId === replacement.activityId
          ? activity?.candidateId
          : null) ?? previousActivity.assistantEventId;
    const eligible =
      replacement.occurrences?.filter(
        ({ occurrenceId }) =>
          !matchingOccurrenceIds ||
          matchingOccurrenceIds.includes(occurrenceId),
      ) ?? [];
    if (!eligible.some(({ occurrenceId }) => occurrenceId === selectedId))
      selectedOccurrenceId =
        eligible.find(
          ({ occurrenceId }) => occurrenceId === fallbackOccurrenceId,
        )?.occurrenceId ??
        eligible[0]?.occurrenceId ??
        replacement.occurrences?.[0]?.occurrenceId;
    heading.textContent = landmark.label;
    renderDetails();
    if (detailHadFocus && !panel.contains(document.activeElement))
      closeButton.focus();
    publish();
    return true;
  };

  const onDocumentKeydown = (event) => {
    if (panel.hidden) return;
    if (event.key === "Escape") {
      close();
      return;
    }
    if (event.key !== "Tab" || !isModal()) return;
    const controls = [
      ...panel.querySelectorAll("button:not(:disabled), a[href]"),
    ].filter(
      (control) => control.tabIndex >= 0 && control.getClientRects().length,
    );
    const first = controls[0];
    const last = controls.at(-1);
    if (!first) return;
    const active = document.activeElement;
    if (
      !panel.contains(active) ||
      (event.shiftKey ? active === first : active === last)
    ) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };
  const stopMapInteraction = (event) => event.stopPropagation();

  addToPlan.addEventListener("click", () =>
    executeAction("event.addtoplan", {
      eventId: eventTargetId(selectedActivity()),
    }),
  );
  viewEvent.addEventListener("click", () => {
    if (!invokingExternal)
      executeAction(
        "event.openreference",
        { eventId: eventTargetId(selectedActivity()) },
        { direct: true },
      );
  });
  getDirections.addEventListener("click", () => {
    if (!invokingExternal)
      executeAction(
        "event.opendirections",
        { eventId: eventTargetId(selectedActivity()) },
        { direct: true },
      );
  });
  backButton.addEventListener("click", () => close());
  closeButton.addEventListener("click", () => close());
  previousButton.addEventListener("click", () =>
    executeAction("event.previousevent"),
  );
  nextButton.addEventListener("click", () => executeAction("event.nextevent"));
  document.addEventListener("keydown", onDocumentKeydown);
  const stopWatchingOverlays = closeWhenAnotherOverlayOpens(
    "event-details",
    () => close({ restoreFocus: false }),
  );
  for (const type of [
    "pointerdown",
    "mousedown",
    "touchstart",
    "wheel",
    "dblclick",
  ]) {
    panel.addEventListener(type, stopMapInteraction);
  }

  const destroy = () => {
    if (destroyed) return;
    close({ restoreFocus: false });
    destroyed = true;
    subscribers.clear();
    stopWatchingOverlays();
    document.removeEventListener("keydown", onDocumentKeydown);
    for (const type of [
      "pointerdown",
      "mousedown",
      "touchstart",
      "wheel",
      "dblclick",
    ]) {
      panel.removeEventListener(type, stopMapInteraction);
    }
    panel.remove();
    if (activePanelInstance === api) activePanelInstance = null;
  };

  const api = {
    close,
    dispatch: executeAction,
    destroy,
    id: panel.id,
    element: panel,
    open,
    syncModality,
    refresh,
    snapshot,
    subscribe(listener, { emitCurrent = false } = {}) {
      if (typeof listener !== "function")
        throw new TypeError("Event-panel subscriber must be callable");
      subscribers.add(listener);
      if (emitCurrent) listener(snapshot());
      return () => subscribers.delete(listener);
    },
    previous: () => executeAction("event.previousevent"),
    next: () => executeAction("event.nextevent"),
    addToPlan: () =>
      executeAction("event.addtoplan", {
        eventId: eventTargetId(selectedActivity()),
      }),
    selectOccurrence: (eventId, occurrenceId) =>
      executeAction("event.selectoccurrence", {
        eventId,
        occurrenceId,
      }),
    setSessionsExpanded: (eventId, expanded) =>
      executeAction("event.setsessionsexpanded", {
        eventId,
        expanded,
      }),
    openReference: (referenceId) =>
      executeAction("event.openreference", {
        eventId: eventTargetId(selectedActivity()),
        referenceId,
      }),
    openDirections: () =>
      executeAction("event.opendirections", {
        eventId: eventTargetId(selectedActivity()),
      }),
  };
  activePanelInstance = api;
  return api;
}
