import "@phosphor-icons/web/bold";
import "./event-discovery-view.css";

const EVENT_DISCOVERY_PHONE_MEDIA =
  "(max-width: 640px), (max-height: 520px) and (pointer: coarse)";
export const EVENT_DISCOVERY_COMPACT_MEDIA = "(max-width: 1199px)";

export function getEventDiscoveryMode() {
  if (window.matchMedia(EVENT_DISCOVERY_PHONE_MEDIA).matches) return "phone";
  return window.matchMedia(EVENT_DISCOVERY_COMPACT_MEDIA).matches
    ? "compact"
    : "wide";
}

const WORDMARK = `<img class="event-discovery__wordmark" src="/brand/amble-wordmark.png"
  width="144" height="45" alt="Amble" decoding="async">`;

import { CATEGORY_ART } from "./event-category-art.js";

function icon(name) {
  return `<i class="ph-bold ph-${name}" aria-hidden="true"></i>`;
}

function makeRow() {
  const item = document.createElement("li");
  item.className = "event-discovery__item";
  item.innerHTML = `
    <button class="event-discovery__row" type="button">
      <span class="event-discovery__art" aria-hidden="true"></span>
      <span class="event-discovery__row-copy">
        <strong class="event-discovery__row-title"></strong>
        <span class="event-discovery__row-date"></span>
        <span class="event-discovery__row-venue">${icon("map-pin")}<span></span></span>
        <span class="event-discovery__freshness" hidden>May be outdated</span>
      </span>
      ${icon("caret-right")}
    </button>
  `;
  return {
    item,
    button: item.firstElementChild,
    art: item.querySelector(".event-discovery__art"),
    title: item.querySelector(".event-discovery__row-title"),
    schedule: item.querySelector(".event-discovery__row-date"),
    venueLine: item.querySelector(".event-discovery__row-venue"),
    venue: item.querySelector(".event-discovery__row-venue span"),
    freshness: item.querySelector(".event-discovery__freshness"),
    row: null,
  };
}

function paintRow(entry, row) {
  if (entry.row?.category !== row.category || !entry.row) {
    const [name, fallback] = CATEGORY_ART.get(row.category) ?? [
      "what",
      "shapes",
    ];
    const image = Object.assign(document.createElement("img"), {
      alt: "",
      decoding: "async",
      loading: "lazy",
      width: 80,
      height: 80,
    });
    const fallbackIcon = document.createElement("i");
    fallbackIcon.className = `ph-bold ph-${fallback}`;
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = `/event-filter-thumbnails/${name}.png`;
    entry.art.replaceChildren(image, fallbackIcon);
  }
  if (entry.row?.title !== row.title) entry.title.textContent = row.title;
  if (entry.row?.schedule !== row.schedule || !entry.row)
    entry.schedule.textContent = row.schedule || "Schedule unavailable";
  if (
    entry.row?.venue !== row.venue ||
    entry.row?.locationKind !== row.locationKind ||
    !entry.row
  )
    entry.venue.textContent = `${row.venue || "Venue unavailable"}${row.locationKind === "area" ? " · Approximate location" : ""}`;
  entry.button.dataset.rowId = row.id;
  entry.freshness.hidden = row.freshness !== "stale";
  entry.row = row;
}

export function createEventDiscoveryView({
  root = document.body,
  mapElement,
  onQueryChange,
  onSelectRow,
  onResetFilters,
  onModeChange,
  onMapVisibilityChange,
  onMapRetry,
  onZoomIn,
  onZoomOut,
} = {}) {
  const shell = document.createElement("main");
  shell.className = "event-discovery";
  shell.innerHTML = `
    <aside class="event-discovery__sidebar" aria-label="Event discovery controls">
      <div class="event-discovery__toolbar">
        ${WORDMARK}
        <button class="event-discovery__control event-discovery__filter-trigger"
          type="button" aria-haspopup="dialog" aria-controls="event-discovery-filters" aria-expanded="false">
          ${icon("sliders-horizontal")} Filters
          <span class="event-discovery__badge" aria-hidden="true" hidden></span>
        </button>
      </div>
      <div class="event-discovery__search-home"></div>
      <div class="event-discovery__filter-groups"></div>
    </aside>
    <nav class="event-discovery__switch" aria-label="Discovery view">
      <button class="event-discovery__control" data-view="list" type="button"
        aria-pressed="true" aria-controls="event-discovery-list">List</button>
      <button class="event-discovery__control" data-view="map" type="button"
        aria-pressed="false" aria-controls="event-discovery-map">Map</button>
    </nav>
    <section class="event-discovery__list-panel" id="event-discovery-list"
      aria-labelledby="event-discovery-heading">
      <div class="event-discovery__venue-toolbar" hidden>
        <button class="event-discovery__venue-back" type="button" aria-label="Back to events list">← Back to events</button>
      </div>
      <div class="event-discovery__list-header">
        <div>
          <h1 id="event-discovery-heading" tabindex="-1">Events</h1>
          <p class="event-discovery__count" role="status"></p>
        </div>
        <label class="event-discovery__sort">
          <select aria-label="Sort events">
            <option value="soonest">Earliest</option>
            <option value="name">Alphabetically</option>
          </select>
          ${icon("caret-down")}
        </label>
      </div>
      <ul class="event-discovery__results" role="list"></ul>
      <div class="event-discovery__empty" hidden>
        <h2>No matching events</h2>
        <p class="event-discovery__empty-message"></p>
        <button class="event-discovery__control" data-action="clear-query" type="button">Clear search</button>
        <button class="event-discovery__control" data-action="clear-filters" type="button">Clear filters</button>
      </div>
    </section>
    <section class="event-discovery__map" id="event-discovery-map" aria-label="Event map">
      <div class="event-discovery__map-controls">
        <div class="event-discovery__zoom">
          <button type="button" aria-label="Zoom in">${icon("plus")}</button>
          <button type="button" aria-label="Zoom out">${icon("minus")}</button>
        </div>
      </div>
      <div class="event-discovery__map-startup" hidden>
        <p role="status">Loading the 3D map…</p>
        <div class="event-discovery__map-startup-error" hidden>
          <p role="alert"></p>
          <button class="event-discovery__control" type="button">Try again</button>
        </div>
      </div>
    </section>
    <dialog class="event-discovery__filter-dialog" id="event-discovery-filters"
      aria-labelledby="event-discovery-filter-heading">
      <div class="event-discovery__dialog-layout">
        <div class="event-discovery__dialog-header">
          <div class="event-discovery__toolbar">
            ${WORDMARK}
            <button class="event-discovery__control event-discovery__filter-close"
              type="button" autofocus>${icon("x")} Close</button>
          </div>
          <div class="event-discovery__dialog-search"></div>
        </div>
        <div class="event-discovery__dialog-scroll">
          <h2 id="event-discovery-filter-heading">
            Filters <span class="event-discovery__badge" aria-hidden="true" hidden></span>
          </h2>
        </div>
        <p class="event-discovery__dialog-count" role="status"></p>
      </div>
    </dialog>
  `;
  const find = (selector) => shell.querySelector(selector);
  const search = document.createElement("div");
  search.className = "event-discovery__search";
  search.innerHTML = `
    ${icon("magnifying-glass")}
    <input type="search" placeholder="Search event names" aria-label="Search event names"
      autocomplete="off" spellcheck="false">
    <button class="event-discovery__search-clear" type="button"
      aria-label="Clear event search" hidden>${icon("x")}</button>
  `;
  const input = search.querySelector("input");
  const searchClear = search.querySelector("button");
  const searchHome = find(".event-discovery__search-home");
  const sidebar = find(".event-discovery__sidebar");
  const filterHost = find(".event-discovery__filter-groups");
  const panel = find(".event-discovery__list-panel");
  const results = find(".event-discovery__results");
  const venueToolbar = find(".event-discovery__venue-toolbar");
  const venueBack = find(".event-discovery__venue-back");
  const resultHeading = find("#event-discovery-heading");
  const resultCount = find(".event-discovery__count");
  const empty = find(".event-discovery__empty");
  const emptyMessage = find(".event-discovery__empty-message");
  const clearQuery = find('[data-action="clear-query"]');
  const clearFilters = find('[data-action="clear-filters"]');
  const sort = find(".event-discovery__sort select");
  const mapHost = find(".event-discovery__map");
  const mapControls = find(".event-discovery__map-controls");
  const mapStartup = find(".event-discovery__map-startup");
  const mapLoading = mapStartup.querySelector('[role="status"]');
  const mapError = find(".event-discovery__map-startup-error");
  const mapRetry = mapError.querySelector("button");
  const zoomIn = find('[aria-label="Zoom in"]');
  const zoomOut = find('[aria-label="Zoom out"]');
  const filterTrigger = find(".event-discovery__filter-trigger");
  const filterClose = find(".event-discovery__filter-close");
  const dialog = find(".event-discovery__filter-dialog");
  const dialogSearch = find(".event-discovery__dialog-search");
  const dialogScroll = find(".event-discovery__dialog-scroll");
  const dialogCount = find(".event-discovery__dialog-count");
  const listSwitch = find('[data-view="list"]');
  const mapSwitch = find('[data-view="map"]');
  const locateMap = mapElement && document.createComment("Event discovery map");
  mapElement?.before(locateMap);
  searchHome.append(search);
  root.append(shell);

  let rows = [];
  let activeFilterCount = 0;
  let selectedRowId = null;
  let selectedVenueId = null;
  let selectedVenueLabel = null;
  let venueScroll = 0;
  let venueTrigger = null;
  let mode = getEventDiscoveryMode();
  let currentView = "list";
  let visible = true;
  let mapVisible = false;
  let listScrollBeforeFilters = 0;
  const entries = new Map();
  const nameOrder = new Intl.Collator("en-SG", { sensitivity: "base" });

  function refreshEmpty() {
    clearQuery.hidden = !input.value.trim();
    clearFilters.hidden = !activeFilterCount || !onResetFilters;
    emptyMessage.textContent =
      clearQuery.hidden && clearFilters.hidden
        ? "Check back for upcoming events."
        : "Try a different event name or change your filters.";
  }

  function setQuery(query) {
    if (input.value !== query) input.value = query;
    searchClear.hidden = !input.value;
    refreshEmpty();
  }

  function changeQuery(query) {
    setQuery(query);
    onQueryChange?.(query);
  }

  function setActiveFilterCount(count) {
    activeFilterCount = count;
    for (const badge of shell.querySelectorAll(".event-discovery__badge")) {
      badge.textContent = count;
      badge.hidden = !count;
    }
    if (count)
      filterTrigger.setAttribute("aria-description", `${count} active filters`);
    else filterTrigger.removeAttribute("aria-description");
    refreshEmpty();
  }

  function refreshSelection() {
    for (const { button, row, venueLine } of entries.values()) {
      const selected = row.id === selectedRowId;
      if (selected) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
      const venueMatch = Boolean(selectedVenueId && row.landmarkId === selectedVenueId);
      button.classList.toggle("is-venue-match", venueMatch);
      venueLine.hidden =
        venueMatch && row.venue === selectedVenueLabel && row.locationKind !== "area";
    }
  }

  function renderRows() {
    const ordered = rows
      .filter((row) => !selectedVenueId || row.landmarkId === selectedVenueId)
      .sort(
        sort.value === "name"
          ? (first, second) => nameOrder.compare(first.title, second.title)
          : (first, second) =>
              (first.scheduleValue ?? Infinity) -
              (second.scheduleValue ?? Infinity),
      );
    const active = document.activeElement;
    const retained = new Set(ordered.map(({ id }) => id));
    for (const [id, entry] of entries) {
      if (retained.has(id)) continue;
      entry.item.remove();
      entries.delete(id);
    }
    let next = results.firstElementChild;
    for (const row of ordered) {
      const entry = entries.get(row.id) ?? makeRow();
      paintRow(entry, row);
      entries.set(row.id, entry);
      if (entry.item !== next) results.insertBefore(entry.item, next);
      next = entry.item.nextElementSibling;
    }
    if (results.contains(active) && active !== document.activeElement) {
      active.focus({ preventScroll: true });
    }
    const count = ordered.length;
    const dialogText = `${count} matching ${count === 1 ? "event" : "events"}`;
    const countText = selectedVenueId
      ? dialogText
      : `${count} ${count === 1 ? "result" : "results"}`;
    resultHeading.textContent = selectedVenueLabel ?? "Events";
    const venueScoped = Boolean(selectedVenueId);
    venueToolbar.hidden = !venueScoped;
    sort.closest("label").hidden = venueScoped;
    const countHost = venueScoped ? venueToolbar : resultHeading.parentElement;
    if (resultCount.parentElement !== countHost) countHost.append(resultCount);
    if (resultCount.textContent !== countText)
      resultCount.textContent = countText;
    if (dialogCount.textContent !== dialogText)
      dialogCount.textContent = dialogText;
    empty.hidden = Boolean(count);
    results.hidden = !count;
    sort.disabled = count < 2;
    refreshEmpty();
    refreshSelection();
  }

  function mountMap(mounted) {
    if (!mapElement) return;
    if (mounted && mapElement.parentElement !== mapHost)
      mapHost.prepend(mapElement);
    if (!mounted && mapElement.parentElement === mapHost)
      locateMap.after(mapElement);
  }

  function updateLayout(notify = true) {
    shell.dataset.mode = mode;
    shell.dataset.view = currentView;
    listSwitch.setAttribute("aria-pressed", String(currentView === "list"));
    mapSwitch.setAttribute("aria-pressed", String(currentView === "map"));
    panel.inert = mode === "compact" && currentView === "map";
    mountMap(visible);
    const nextMapVisible =
      visible && mode !== "phone" && (mode === "wide" || currentView === "map");
    mapHost.inert = !nextMapVisible;
    if (nextMapVisible !== mapVisible) {
      mapVisible = nextMapVisible;
      if (notify) onMapVisibilityChange?.(mapVisible);
    }
  }

  function changeView(view) {
    if (view === currentView) return;
    currentView = view;
    updateLayout();
  }

  function restoreFilterControls() {
    if (dialog.open || search.parentElement === searchHome) return;
    dialog.classList.remove("is-closing");
    searchHome.append(search);
    sidebar.append(filterHost);
    results.scrollTop = listScrollBeforeFilters;
    filterTrigger.setAttribute("aria-expanded", "false");
    if (visible && mode === "phone")
      filterTrigger.focus({ preventScroll: true });
  }

  function refreshMode() {
    const nextMode = getEventDiscoveryMode();
    if (nextMode === mode) return;
    const lastMode = mode;
    mode = nextMode;
    if (mode !== "phone" && dialog.open) {
      dialog.close();
      restoreFilterControls();
    }
    if (mode === "phone" || lastMode === "phone") currentView = "list";
    updateLayout();
    onModeChange?.(mode);
  }

  const responsiveQueries = [
    window.matchMedia(EVENT_DISCOVERY_PHONE_MEDIA),
    window.matchMedia(EVENT_DISCOVERY_COMPACT_MEDIA),
  ];
  for (const query of responsiveQueries)
    query.addEventListener("change", refreshMode);

  input.addEventListener("input", () => changeQuery(input.value));
  searchClear.addEventListener("click", () => {
    input.focus({ preventScroll: true });
    changeQuery("");
  });
  clearQuery.addEventListener("click", () => {
    input.focus({ preventScroll: true });
    changeQuery("");
  });
  clearFilters.addEventListener("click", () => onResetFilters?.());
  sort.addEventListener("change", renderRows);
  venueBack.addEventListener("click", () => {
    selectedVenueId = null;
    selectedVenueLabel = null;
    renderRows();
    results.scrollTop = venueScroll;
    if (venueTrigger?.isConnected) venueTrigger.focus({ preventScroll: true });
    venueTrigger = null;
  });
  results.addEventListener("click", (event) => {
    const button = event.target.closest(".event-discovery__row");
    const row = entries.get(button?.dataset.rowId)?.row;
    if (row) onSelectRow?.(row, button);
  });
  zoomIn.parentElement.hidden = !onZoomIn && !onZoomOut;
  zoomIn.hidden = !onZoomIn;
  zoomOut.hidden = !onZoomOut;
  zoomIn.addEventListener("click", () => onZoomIn?.());
  zoomOut.addEventListener("click", () => onZoomOut?.());
  listSwitch.addEventListener("click", () => changeView("list"));
  mapSwitch.addEventListener("click", () => changeView("map"));
  mapRetry.addEventListener("click", () => {
    if (document.activeElement === mapRetry) {
      const nextFocus =
        mode === "compact" ? mapSwitch : find("#event-discovery-heading");
      nextFocus.focus({ preventScroll: true });
    }
    onMapRetry?.();
  });
  filterTrigger.addEventListener("click", () => {
    listScrollBeforeFilters = results.scrollTop;
    dialogSearch.append(search);
    dialogScroll.append(filterHost);
    filterTrigger.setAttribute("aria-expanded", "true");
    dialog.showModal();
    filterClose.focus({ preventScroll: true });
  });
  async function closeFilters() {
    if (!dialog.open || dialog.classList.contains("is-closing")) return;
    dialog.classList.add("is-closing");
    await Promise.allSettled(
      dialog.getAnimations().map(({ finished }) => finished),
    );
    if (!dialog.classList.contains("is-closing")) return;
    dialog.close();
    restoreFilterControls();
  }

  filterClose.addEventListener("click", closeFilters);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    void closeFilters();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    void closeFilters();
  });
  dialog.addEventListener("close", restoreFilterControls);

  updateLayout(false);
  renderRows();

  return {
    element: shell,
    filterHost,
    detailHost: panel,
    getMode: () => mode,
    hasVenue: () => Boolean(selectedVenueId),
    isMapVisible: () => mapVisible,
    replaceMapElement(nextMapElement) {
      mapElement = nextMapElement;
      mapElement.inert = !mapStartup.hidden;
    },
    setMapStartup(state, reason) {
      const loading = state === "loading";
      const failed = state === "failed";
      mapStartup.hidden = !loading && !failed;
      mapLoading.hidden = !loading;
      mapError.hidden = !failed;
      if (failed) {
        mapError.querySelector("p").textContent =
          reason === "webgl2_unavailable"
            ? "The 3D map needs WebGL2 graphics. Check your browser’s graphics settings and try again."
            : "The 3D map couldn’t load. Check your connection and try again.";
      }
      mapControls.inert = !mapStartup.hidden;
      if (mapElement) mapElement.inert = !mapStartup.hidden;
    },
    setQuery,
    setActiveFilterCount,
    setRows(nextRows) {
      rows = nextRows;
      renderRows();
    },
    setSelectedRow(id) {
      selectedRowId = id;
      refreshSelection();
    },
    revealVenue(landmark, trigger) {
      if (!landmark?.id) return;
      if (!selectedVenueId) venueScroll = results.scrollTop;
      selectedVenueId = landmark.id;
      selectedVenueLabel = landmark.label;
      venueTrigger = trigger;
      selectedRowId = null;
      renderRows();
      const firstMatch = results.querySelector(".is-venue-match");
      if (!firstMatch) return;
      changeView("list");
      firstMatch.focus({ preventScroll: true });
      firstMatch.scrollIntoView({ block: "nearest" });
    },
    showList() {
      changeView("list");
    },
    showMap() {
      if (mode === "compact") changeView("map");
    },
    setVisible(nextVisible) {
      if (nextVisible === visible) return;
      visible = nextVisible;
      shell.hidden = !visible;
      if (!visible && dialog.open) {
        dialog.close();
        restoreFilterControls();
      }
      updateLayout();
    },
    destroy() {
      visible = false;
      if (dialog.open) dialog.close();
      for (const query of responsiveQueries)
        query.removeEventListener("change", refreshMode);
      mountMap(false);
      locateMap?.remove();
      shell.remove();
    },
  };
}
