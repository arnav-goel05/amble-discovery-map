import "@phosphor-icons/web/bold";
import {
  activeOverlayId,
  announceOverlayClosed,
  announceOverlayOpen,
  closeWhenAnotherOverlayOpens,
} from "./overlay-coordinator.js";
import { focusMapLocation } from "./map-location-focus.js";
import {
  requestDealStatus,
  requestRestaurants,
} from "./restaurants/restaurant-api.js";
import { createRestaurantDetail } from "./restaurants/restaurant-detail.js";
import {
  createRestaurantMap,
  restaurantCandidates,
  restaurantSearchArea,
} from "./restaurants/restaurant-map.js";

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function iconButton(className, icon, label) {
  const button = element("button", className);
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  const glyph = element("i", `ph-bold ph-${icon}`);
  glyph.setAttribute("aria-hidden", "true");
  button.appendChild(glyph);
  return button;
}

const categoryLabel = (value) =>
  String(value || "other")
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
const categoryOptionLabel = (value) =>
  ({
    restaurant: "Restaurants",
    cafe: "Cafés",
    food_court: "Food courts",
    fast_food: "Fast food",
  })[value] || categoryLabel(value);
const restaurantCuisines = (restaurant) => [
  ...new Set(
    String(restaurant.cuisine || "")
      .split(/[;,]/)
      .map((value) => value.trim().toLocaleLowerCase())
      .filter(Boolean),
  ),
];

function restaurantSourceIdentity(envelope, bbox) {
  const source = envelope?.source;
  const sourceId = typeof source === "string" ? source : source?.id;
  return [
    "restaurant-viewport",
    String(sourceId || "approved-results").trim(),
    String(bbox || "unknown-viewport").trim(),
    String(envelope?.fetchedAt || "current").trim(),
  ].join(":");
}

function restaurantSourceEvidence(envelope) {
  const source = envelope?.source;
  const sourceId = typeof source === "string" ? source : source?.id;
  return [
    ...new Set(
      [
        `restaurant-source:${sourceId || "viewport-restaurants"}`,
        typeof source === "object" ? source?.url : null,
      ].filter(Boolean),
    ),
  ];
}

function createSelect(filters, id, labelText) {
  const field = element("label", "restaurant-results__filter");
  field.htmlFor = id;
  field.appendChild(
    element("span", "restaurant-results__filter-label", labelText),
  );
  const wrapper = element("span", "restaurant-results__select-wrap");
  const select = element("select", "restaurant-results__select");
  select.id = id;
  const caret = element(
    "i",
    "ph-bold ph-caret-down restaurant-results__select-icon",
  );
  caret.setAttribute("aria-hidden", "true");
  wrapper.append(select, caret);
  field.appendChild(wrapper);
  filters.appendChild(field);
  return select;
}

function buildResultsPanel() {
  const root = element("section", "restaurant-results");
  root.id = "restaurant-results";
  root.hidden = true;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "false");
  root.setAttribute("aria-labelledby", "restaurant-results-title");
  const header = element("header", "restaurant-results__header");
  const heading = element("div", "restaurant-results__heading-group");
  heading.appendChild(
    element("div", "restaurant-results__kicker", "Nearby dining"),
  );
  const title = element(
    "h2",
    "restaurant-results__title",
    "Restaurants in this area",
  );
  title.id = "restaurant-results-title";
  heading.appendChild(title);
  const close = iconButton(
    "restaurant-results__close",
    "x",
    "Close restaurant results",
  );
  header.append(heading, close);
  const browse = element("div", "restaurant-results__browse");
  const searchLabel = element("label", "restaurant-results__search");
  const searchIcon = element("i", "ph-bold ph-magnifying-glass");
  searchIcon.setAttribute("aria-hidden", "true");
  const search = element("input", "restaurant-results__search-input");
  search.type = "search";
  search.placeholder = "Search restaurants, cuisines, or addresses";
  search.ariaLabel = "Search restaurant results";
  searchLabel.append(searchIcon, search);
  const filters = element("div", "restaurant-results__filters");
  const category = createSelect(
    filters,
    "restaurant-category-filter",
    "Category",
  );
  const cuisine = createSelect(filters, "restaurant-cuisine-filter", "Cuisine");
  const breadcrumbs = element("nav", "restaurant-results__breadcrumbs");
  breadcrumbs.setAttribute("aria-label", "Restaurant result filters");
  browse.append(searchLabel, filters, breadcrumbs);
  const freshness = element("p", "restaurant-results__freshness");
  freshness.hidden = true;
  const status = element("div", "restaurant-results__status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const list = element("div", "restaurant-results__list");
  const retry = element(
    "button",
    "restaurant-results__retry",
    "Try restaurant search again",
  );
  retry.type = "button";
  retry.hidden = true;
  root.append(header, browse, freshness, status, retry, list);
  document.body.appendChild(root);
  return {
    root,
    close,
    search,
    category,
    cuisine,
    breadcrumbs,
    freshness,
    status,
    list,
    retry,
  };
}

export function addRestaurantExplorer(
  map,
  {
    fetchImpl = globalThis.fetch.bind(globalThis),
    dispatchAction = null,
    requestTimeoutMs = 12_000,
  } = {},
) {
  if (document.getElementById("restaurant-search-button"))
    return { finalize() {} };
  const button = element("button", "restaurant-search-button");
  button.id = "restaurant-search-button";
  button.type = "button";
  button.ariaLabel = "Find restaurants in this area";
  button.title = "Find restaurants in this area";
  button.setAttribute("aria-controls", "restaurant-results");
  button.setAttribute("aria-expanded", "false");
  const buttonIcon = element("i", "ph-bold ph-fork-knife");
  buttonIcon.setAttribute("aria-hidden", "true");
  button.appendChild(buttonIcon);
  document.body.appendChild(button);

  const ui = buildResultsPanel();
  let sharedDispatcher = dispatchAction;
  const dispatchDirect = (actionId, args = {}) =>
    typeof sharedDispatcher === "function"
      ? sharedDispatcher(actionId, args)
      : executeAction(actionId, args);
  const detail = createRestaurantDetail({
    dispatchAction: dispatchDirect,
  });
  const restaurantMap = createRestaurantMap(map);
  let restaurants = [];
  let visible = [];
  let selectedId = null;
  let activeCategory = "all";
  let activeCuisine = "all";
  let envelope = null;
  let candidateSourceStatus = "empty";
  let candidateSourceBbox = null;
  let pollTimer = null;
  let dealController = null;
  let dealGeneration = 0;
  let abortController = null;
  const viewportCache = new Map();
  const stateListeners = new Set();

  function snapshotState() {
    const detailState = detail.snapshot();
    return {
      resultsOpen: !ui.root.hidden,
      detailOpen: detailState.detailOpen,
      query: ui.search.value,
      categoryId: activeCategory === "all" ? null : activeCategory,
      cuisineId: activeCuisine === "all" ? null : activeCuisine,
      categories: [...ui.category.options]
        .map(({ value }) => value)
        .filter((value) => value && value !== "all"),
      cuisines: [...ui.cuisine.options]
        .map(({ value }) => value)
        .filter((value) => value && value !== "all"),
      results: visible.map(({ id, name }) => ({
        restaurantId: `restaurant:${id}`,
        name,
      })),
      clusters: [],
      deals: detailState.selectedRestaurantId
        ? {
            [detailState.selectedRestaurantId]: [...detailState.dealIds],
          }
        : {},
      selectedRestaurantId:
        detailState.selectedRestaurantId ??
        (selectedId ? `restaurant:${selectedId}` : null),
      referenceAvailable: detailState.referenceAvailable,
      directionsAvailable: detailState.directionsAvailable,
    };
  }

  function publishState() {
    const snapshot = snapshotState();
    for (const listener of stateListeners) listener(structuredClone(snapshot));
  }
  const unsubscribeDetailState = detail.subscribe(publishState);

  const stopDealPolling = () => {
    dealGeneration += 1;
    clearTimeout(pollTimer);
    dealController?.abort();
    dealController = null;
  };
  const setSelected = (id) => {
    stopDealPolling();
    selectedId = id;
    restaurantMap.select(id);
    publishState();
  };
  const getCandidateSource = () => {
    const sourceSnapshotId = restaurantSourceIdentity(
      envelope,
      candidateSourceBbox,
    );
    const candidates = restaurantCandidates(restaurants, {
      sourceSnapshotId,
      sourceEvidenceRefs: restaurantSourceEvidence(envelope),
    });
    const status =
      candidateSourceStatus === "fresh" && candidates.length === 0
        ? "empty"
        : candidateSourceStatus;
    return structuredClone({
      sourceId: "restaurants",
      sourceSnapshotId,
      status,
      approved: true,
      candidates,
    });
  };
  const renderFilters = () => {
    const categories = new Map();
    for (const restaurant of restaurants)
      categories.set(
        restaurant.category || "other",
        (categories.get(restaurant.category || "other") || 0) + 1,
      );
    ui.category.replaceChildren();
    for (const [value, count] of [
      ["all", restaurants.length],
      ...[...categories].sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
      ),
    ]) {
      const option = element(
        "option",
        "",
        `${value === "all" ? "All categories" : categoryOptionLabel(value)} · ${count}`,
      );
      option.value = value;
      ui.category.appendChild(option);
    }
    ui.category.value = activeCategory;
    const cuisines = new Map();
    for (const restaurant of restaurants.filter(
      (item) => activeCategory === "all" || item.category === activeCategory,
    )) {
      for (const cuisine of restaurantCuisines(restaurant))
        cuisines.set(cuisine, (cuisines.get(cuisine) || 0) + 1);
    }
    if (activeCuisine !== "all" && !cuisines.has(activeCuisine))
      activeCuisine = "all";
    ui.cuisine.replaceChildren();
    const all = element("option", "", "All cuisines");
    all.value = "all";
    ui.cuisine.appendChild(all);
    for (const [value, count] of [...cuisines].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    )) {
      const option = element(
        "option",
        "",
        `${categoryLabel(value)} · ${count}`,
      );
      option.value = value;
      ui.cuisine.appendChild(option);
    }
    ui.cuisine.value = activeCuisine;
    ui.cuisine.disabled = !cuisines.size;
  };

  const renderBreadcrumbs = () => {
    ui.breadcrumbs.replaceChildren();
    const all = element(
      "button",
      "restaurant-results__breadcrumb",
      "All restaurants",
    );
    all.type = "button";
    all.disabled =
      activeCategory === "all" &&
      activeCuisine === "all" &&
      !ui.search.value.trim();
    all.onclick = () => void dispatchDirect("restaurant.clearfilters");
    ui.breadcrumbs.appendChild(all);
    for (const value of [activeCategory, activeCuisine].filter(
      (item) => item !== "all",
    ))
      ui.breadcrumbs.append(
        element("span", "restaurant-results__breadcrumb-separator", "/"),
        element(
          "span",
          "restaurant-results__breadcrumb-current",
          categoryLabel(value),
        ),
      );
    if (ui.search.value.trim())
      ui.breadcrumbs.append(
        element("span", "restaurant-results__breadcrumb-separator", "/"),
        element(
          "span",
          "restaurant-results__breadcrumb-current",
          `Search: ${ui.search.value.trim()}`,
        ),
      );
  };

  const pollDeals = async (restaurant, panel, generation) => {
    if (generation !== dealGeneration || selectedId !== restaurant.id) return;
    const controller = new AbortController();
    dealController = controller;
    const current = () =>
      generation === dealGeneration &&
      selectedId === restaurant.id &&
      !controller.signal.aborted;
    try {
      const state = await requestDealStatus(fetchImpl, restaurant.id, {
        signal: controller.signal,
      });
      if (!current()) return;
      panel.renderDeals(state);
      if (["idle", "pending", "queued", "running"].includes(state.status))
        pollTimer = setTimeout(
          () => pollDeals(restaurant, panel, generation),
          1000,
        );
    } catch (error) {
      if (current())
        panel.renderDeals({ status: "error", error: error.message });
    } finally {
      if (dealController === controller) dealController = null;
    }
  };

  const selectRestaurant = (restaurant, trigger) => {
    setSelected(restaurant.id);
    focusMapLocation(map, restaurant, { duration: 500 });
    const panel = detail.open(restaurant, trigger, () => setSelected(null));
    pollDeals(restaurant, panel, dealGeneration);
  };

  const render = () => {
    renderFilters();
    const query = ui.search.value.trim().toLocaleLowerCase();
    visible = restaurants.filter((restaurant) => {
      if (
        activeCategory !== "all" &&
        (restaurant.category || "other") !== activeCategory
      )
        return false;
      if (
        activeCuisine !== "all" &&
        !restaurantCuisines(restaurant).includes(activeCuisine)
      )
        return false;
      return (
        !query ||
        [
          restaurant.name,
          restaurant.cuisine,
          restaurant.address,
          restaurant.category,
        ].some((value) =>
          String(value || "")
            .toLocaleLowerCase()
            .includes(query),
        )
      );
    });
    ui.list.replaceChildren();
    ui.status.textContent = visible.length
      ? ""
      : restaurants.length
        ? "No restaurants match these filters."
        : "No mapped restaurants were found in this area.";
    ui.status.hidden = !ui.status.textContent;
    renderBreadcrumbs();
    for (const restaurant of visible) {
      const item = element("button", "restaurant-results__pill");
      item.type = "button";
      item.dataset.restaurantId = restaurant.id;
      item.append(
        element("strong", "restaurant-results__name", restaurant.name),
        element(
          "span",
          "restaurant-results__meta",
          [
            restaurant.cuisine?.replaceAll(";", ", "),
            restaurant.address,
            restaurant.category?.replaceAll("_", " "),
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      item.addEventListener(
        "click",
        () =>
          void dispatchDirect("restaurant.selectresult", {
            restaurantId: `restaurant:${restaurant.id}`,
          }),
      );
      ui.list.appendChild(item);
    }
    restaurantMap.setRestaurants(visible);
    publishState();
  };

  const close = ({ restoreFocus = true } = {}) => {
    const wasOpen =
      button.getAttribute("aria-expanded") === "true" ||
      button.classList.contains("is-loading") ||
      !ui.root.hidden;
    abortController?.abort();
    abortController = null;
    clearTimeout(pollTimer);
    restaurants = [];
    visible = [];
    envelope = null;
    candidateSourceStatus = "empty";
    candidateSourceBbox = null;
    activeCategory = "all";
    activeCuisine = "all";
    ui.search.value = "";
    setSelected(null);
    detail.close({ restoreFocus: false });
    ui.list.replaceChildren();
    ui.root.hidden = true;
    ui.freshness.hidden = true;
    ui.retry.hidden = true;
    ui.root.removeAttribute("aria-busy");
    button.disabled = false;
    button.classList.remove("is-loading");
    button.setAttribute("aria-label", "Find restaurants in this area");
    button.setAttribute("aria-expanded", "false");
    restaurantMap.clear();
    document.body.dataset.restaurantCount = "0";
    if (wasOpen) announceOverlayClosed("restaurants");
    if (restoreFocus) button.focus();
    publishState();
  };

  const searchViewport = async () => {
    announceOverlayOpen("restaurants");
    abortController?.abort();
    const requestController = new AbortController();
    abortController = requestController;
    button.disabled = true;
    button.classList.add("is-loading");
    button.setAttribute("aria-label", "Searching for restaurants in this area");
    let cached = null;
    try {
      const searchArea = restaurantSearchArea(map);
      cached = viewportCache.get(searchArea.bbox);
      restaurants = cached?.restaurants ?? [];
      envelope = cached?.envelope ?? null;
      activeCategory = "all";
      activeCuisine = "all";
      ui.search.value = "";
      candidateSourceBbox = searchArea.bbox;
      candidateSourceStatus = cached ? "stale" : "empty";
      render();
      ui.root.hidden = false;
      ui.root.setAttribute("aria-busy", "true");
      ui.retry.hidden = true;
      ui.status.textContent = cached
        ? "Updating saved restaurants…"
        : "Finding restaurants in this area…";
      ui.status.hidden = false;
      button.setAttribute("aria-expanded", "true");
      const response = await requestRestaurants(fetchImpl, searchArea.bbox, {
        signal: requestController.signal,
        timeoutMs: requestTimeoutMs,
      });
      if (
        abortController !== requestController ||
        requestController.signal.aborted
      )
        return;
      if (
        !["success", "complete"].includes(response.status) &&
        !(response.stale && response.restaurants.length)
      )
        throw new Error("Restaurant data is temporarily unavailable.");
      envelope = response;
      restaurants = envelope.restaurants.filter((restaurant) =>
        searchArea.contains(restaurant),
      );
      candidateSourceBbox = searchArea.bbox;
      candidateSourceStatus = envelope.stale
        ? "stale"
        : envelope.status === "success"
          ? "fresh"
          : "unavailable";
      activeCategory = "all";
      activeCuisine = "all";
      ui.search.value = "";
      viewportCache.delete(searchArea.bbox);
      viewportCache.set(searchArea.bbox, { restaurants, envelope });
      if (viewportCache.size > 8)
        viewportCache.delete(viewportCache.keys().next().value);
      ui.freshness.textContent = envelope.stale
        ? "Showing saved restaurant information. Live data may be out of date."
        : "";
      ui.freshness.hidden = !envelope.stale;
      render();
      ui.root.hidden = false;
      button.setAttribute("aria-expanded", "true");
      document.body.dataset.restaurantCount = String(restaurants.length);
      publishState();
    } catch (error) {
      if (
        abortController !== requestController ||
        requestController.signal.aborted ||
        error.name === "AbortError"
      )
        return;
      candidateSourceStatus = cached ? "stale" : "unavailable";
      ui.status.textContent =
        error.name === "TimeoutError"
          ? "Restaurant search took too long. Try again."
          : "Restaurants could not be updated. Try again.";
      ui.status.hidden = false;
      ui.retry.hidden = false;
      ui.freshness.textContent = cached
        ? "Showing saved results for this area."
        : "";
      ui.freshness.hidden = !cached;
      ui.root.hidden = false;
      button.setAttribute("aria-expanded", "true");
      publishState();
    } finally {
      if (abortController === requestController) {
        ui.root.removeAttribute("aria-busy");
        button.disabled = false;
        button.classList.remove("is-loading");
        button.setAttribute("aria-label", "Find restaurants in this area");
      }
    }
  };
  ui.retry.addEventListener(
    "click",
    () => void dispatchDirect("restaurant.searchviewport"),
  );

  const selectCandidateInternal = (candidateId) => {
    const id = String(candidateId || "").replace(/^restaurant:/, "");
    const restaurant = restaurants.find((item) => item.id === id);
    if (!restaurant) return false;
    selectRestaurant(
      restaurant,
      ui.list.querySelector(`[data-restaurant-id="${CSS.escape(id)}"]`),
    );
    return true;
  };

  function executeAction(actionId, args = {}) {
    if (actionId === "restaurant.searchviewport")
      return searchViewport().then(() => true);
    if (actionId === "restaurant.search") {
      ui.search.value = String(args.query ?? "");
      render();
      return true;
    }
    if (actionId === "restaurant.setcategory") {
      const category = args.categoryId || "all";
      if (
        category !== "all" &&
        ![...ui.category.options].some(({ value }) => value === category)
      )
        return false;
      activeCategory = category;
      activeCuisine = "all";
      render();
      return true;
    }
    if (actionId === "restaurant.setcuisine") {
      const cuisine = args.cuisineId || "all";
      if (
        cuisine !== "all" &&
        ![...ui.cuisine.options].some(({ value }) => value === cuisine)
      )
        return false;
      activeCuisine = cuisine;
      render();
      return true;
    }
    if (actionId === "restaurant.clearfilters") {
      activeCategory = activeCuisine = "all";
      ui.search.value = "";
      render();
      return true;
    }
    if (actionId === "restaurant.selectcluster") {
      map.zoomIn({ duration: 350 });
      publishState();
      return true;
    }
    if (actionId === "restaurant.selectresult")
      return selectCandidateInternal(args.restaurantId);
    if (actionId === "restaurant.closeresults") {
      close({ restoreFocus: activeOverlayId() === "restaurants" });
      return true;
    }
    if (actionId === "restaurant.closedetail")
      return detail.dispatch(actionId, args);
    if (
      [
        "restaurant.addtoplan",
        "restaurant.openreference",
        "restaurant.opendealreference",
        "restaurant.opendirections",
      ].includes(actionId)
    ) {
      const requestedId = args.restaurantId;
      const currentId = detail.snapshot().selectedRestaurantId;
      if (
        requestedId &&
        requestedId !== currentId &&
        !selectCandidateInternal(requestedId)
      )
        return false;
      return detail.dispatch(actionId, args);
    }
    return false;
  }

  ui.search.addEventListener(
    "input",
    () =>
      void dispatchDirect("restaurant.search", {
        query: ui.search.value,
      }),
  );
  ui.category.addEventListener("change", () => {
    void dispatchDirect("restaurant.setcategory", {
      categoryId: ui.category.value === "all" ? undefined : ui.category.value,
    });
  });
  ui.cuisine.addEventListener("change", () => {
    void dispatchDirect("restaurant.setcuisine", {
      cuisineId: ui.cuisine.value === "all" ? undefined : ui.cuisine.value,
    });
  });
  button.addEventListener(
    "click",
    () => void dispatchDirect("restaurant.searchviewport"),
  );
  ui.close.addEventListener(
    "click",
    () => void dispatchDirect("restaurant.closeresults"),
  );
  const stopWatchingOverlays = closeWhenAnotherOverlayOpens("restaurants", () =>
    close({ restoreFocus: false }),
  );
  document.body.dataset.restaurantExplorer = "mounted";
  return {
    id: "restaurant-explorer",
    getCandidateSource,
    getCandidates: () => getCandidateSource().candidates,
    snapshot: snapshotState,
    subscribe(listener, { emitCurrent = false } = {}) {
      if (typeof listener !== "function")
        throw new TypeError("Restaurant subscriber must be a function");
      stateListeners.add(listener);
      if (emitCurrent) listener(snapshotState());
      return () => stateListeners.delete(listener);
    },
    search: () => executeAction("restaurant.searchviewport"),
    close,
    selectCandidate: selectCandidateInternal,
    dispatch: executeAction,
    dispatchDirect,
    setDirectActionDispatcher(nextDispatcher) {
      if (nextDispatcher !== null && typeof nextDispatcher !== "function")
        throw new TypeError(
          "Restaurant direct dispatcher must be callable or null",
        );
      sharedDispatcher = nextDispatcher;
      return () => {
        if (sharedDispatcher === nextDispatcher) sharedDispatcher = null;
      };
    },
    finalize() {
      stopWatchingOverlays();
      abortController?.abort();
      stopDealPolling();
      unsubscribeDetailState();
      detail.destroy();
      stateListeners.clear();
      restaurantMap.destroy();
      button.remove();
      ui.root.remove();
    },
  };
}
