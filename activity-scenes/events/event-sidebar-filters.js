import { normalizeOptionLabel } from "./event-filter-options.js";
import "./event-sidebar-filters.css";

const GROUP_LABELS = {
  what: "What",
  when: "When",
  where: "Where",
  price: "Price",
};
const ANY_PRICE = { id: "price:any", dimension: "price", label: "Any price" };
const WHERE_LOOKUP_KINDS = new Set(["area", "landmark", "venue"]);
const WHERE_ORDER = ["anywhere", "radius", "bounds", "placement"];
const LOOKUP_LIMIT = 6;

function element(tag, attributes = {}) {
  return Object.assign(document.createElement(tag), attributes);
}

function createDateEditor({ applyDates, onClose }) {
  const panel = element("div", {
    className: "event-sidebar-filters__dates",
    hidden: true,
  });
  panel.id = "event-sidebar-dates";
  const fields = ["Start date", "End date"].map((name) => {
    const input = element("input", { type: "date" });
    const label = element("label", { textContent: name });
    label.append(input);
    panel.append(label);
    return input;
  });
  const [start, end] = fields;
  const message = element("p", { className: "event-sidebar-filters__notice" });
  message.setAttribute("role", "status");
  const actions = element("div", {
    className: "event-sidebar-filters__date-actions",
  });
  const cancel = element("button", { type: "button", textContent: "Cancel" });
  const apply = element("button", {
    type: "button",
    textContent: "Apply dates",
  });
  actions.append(cancel, apply);
  panel.append(message, actions);
  const close = () => {
    panel.hidden = true;
    message.textContent = "";
    onClose();
  };
  const open = (dates) => {
    start.value = dates?.start ?? "";
    end.value = dates?.end ?? "";
    message.textContent = "";
    panel.hidden = false;
    start.focus();
  };
  for (const input of fields) {
    input.addEventListener("input", () => {
      message.textContent = "";
    });
  }
  cancel.addEventListener("click", close);
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  apply.addEventListener("click", () => {
    if (!start.value && !end.value) {
      message.textContent = "Enter a start date, an end date, or both.";
      start.focus();
      return;
    }
    if (start.value && end.value && end.value < start.value) {
      message.textContent = "End date must be on or after the start date.";
      end.focus();
      return;
    }
    applyDates(start.value, end.value);
    close();
  });
  return { panel, open, close };
}

function createWhereLookup(onSelect) {
  const root = element("div", { className: "event-sidebar-filters__lookup" });
  const field = element("div", {
    className: "event-sidebar-filters__lookup-field",
  });
  const icon = element("i", { className: "ph-bold ph-map-pin" });
  icon.setAttribute("aria-hidden", "true");
  const input = element("input", {
    type: "text",
    autocomplete: "off",
    placeholder: "Find a venue or area",
  });
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-label", input.placeholder);
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  const suggestions = element("div", {
    id: "event-sidebar-location-options",
    hidden: true,
  });
  suggestions.setAttribute("role", "listbox");
  suggestions.setAttribute("aria-label", "Venues and areas");
  input.setAttribute("aria-controls", suggestions.id);
  const message = element("p", { className: "event-sidebar-filters__notice" });
  message.setAttribute("role", "status");
  field.append(icon, input);
  root.append(field, suggestions, message);
  let options = [];
  let matches = [];
  let activeIndex = -1;
  let selectedLabel = "";

  function close() {
    suggestions.hidden = true;
    message.textContent = "";
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    activeIndex = -1;
  }

  function select(option) {
    onSelect(option);
    close();
    input.focus();
  }

  function show() {
    const query = normalizeOptionLabel(
      input.value === selectedLabel ? "" : input.value,
    );
    matches = options
      .filter(({ searchableLabel }) => searchableLabel.includes(query))
      .slice(0, LOOKUP_LIMIT);
    const duplicateLabels = new Set(
      matches
        .filter((option, index) =>
          matches.some(
            (other, otherIndex) =>
              index !== otherIndex &&
              option.searchableLabel === other.searchableLabel,
          ),
        )
        .map(({ searchableLabel }) => searchableLabel),
    );
    suggestions.replaceChildren();
    activeIndex = -1;
    input.removeAttribute("aria-activedescendant");
    for (const [index, option] of matches.entries()) {
      const item = element("div", {
        id: `${suggestions.id}-${index}`,
        textContent: duplicateLabels.has(option.searchableLabel)
          ? `${option.label} (${option.kind === "area" ? "area" : option.kind === "landmark" ? "mapped venue" : "venue name"})`
          : option.label,
      });
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", "false");
      item.addEventListener("mousedown", (event) => event.preventDefault());
      item.addEventListener("click", () => select(option));
      suggestions.append(item);
    }
    suggestions.hidden = !matches.length;
    input.setAttribute("aria-expanded", String(Boolean(matches.length)));
    message.textContent = matches.length ? "" : "No matching venues or areas.";
  }

  function move(step) {
    if (suggestions.hidden) show();
    if (!matches.length) return;
    if (activeIndex >= 0)
      suggestions.children[activeIndex].setAttribute("aria-selected", "false");
    const next =
      activeIndex < 0 && step < 0 ? matches.length - 1 : activeIndex + step;
    activeIndex = (next + matches.length) % matches.length;
    const item = suggestions.children[activeIndex];
    item.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", item.id);
  }

  input.addEventListener("focus", show);
  input.addEventListener("input", show);
  input.addEventListener("blur", () => {
    input.value = selectedLabel;
    close();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter" && !suggestions.hidden && matches.length) {
      event.preventDefault();
      select(matches[Math.max(0, activeIndex)]);
    } else if (
      event.key === "Escape" &&
      (!suggestions.hidden || message.textContent)
    ) {
      event.preventDefault();
      event.stopPropagation();
      input.value = selectedLabel;
      close();
    }
  });
  return {
    root,
    setOptions(next) {
      options = next;
      if (!suggestions.hidden) show();
    },
    setSelection(label) {
      if (label === selectedLabel) return;
      selectedLabel = label;
      input.value = label;
    },
  };
}

export function createEventSidebarFilters({
  host,
  selectOption,
  clearGroup,
  applyDates,
}) {
  const root = element("div", { className: "event-sidebar-filters" });
  const groups = new Map();
  const lookup = createWhereLookup(selectOption);
  const dateSummary = element("p", {
    className: "event-sidebar-filters__notice",
    hidden: true,
  });
  const locationSummary = element("p", {
    className: "event-sidebar-filters__notice",
    hidden: true,
  });
  const locationStatus = element("p", {
    className: "event-sidebar-filters__notice",
  });
  locationStatus.setAttribute("role", "status");
  let tokens = [];
  let previousCatalog;
  let previousShowMapArea;
  const dateEditor = createDateEditor({
    applyDates,
    onClose: () => {
      const input = groups.get("when").inputs.get("when:custom");
      syncSelection();
      input.focus();
    },
  });

  for (const [dimension, name] of Object.entries(GROUP_LABELS)) {
    const group = element("fieldset", {
      className: "event-sidebar-filters__group",
    });
    group.dataset.eventFilterGroup = dimension;
    const legend = element("legend", {
      id: `event-sidebar-${dimension}-label`,
      textContent: name,
    });
    const heading = element("div", {
      className: "event-sidebar-filters__heading",
    });
    heading.append(element("span", { textContent: name }));
    heading.firstElementChild.setAttribute("aria-hidden", "true");
    const clear = element("button", {
      type: "button",
      textContent: "Clear",
      hidden: true,
    });
    clear.setAttribute("aria-label", `Clear ${name}`);
    const options = element("div", {
      className: "event-sidebar-filters__options",
    });
    heading.append(clear);
    group.append(legend, heading, options);
    if (dimension === "when") group.append(dateSummary, dateEditor.panel);
    if (dimension === "where")
      group.append(lookup.root, locationSummary, locationStatus);
    const entry = { clear, options, inputs: new Map() };
    clear.addEventListener("click", () => {
      if (dimension === "when") dateEditor.panel.hidden = true;
      clearGroup(dimension);
      const first =
        options.querySelector("input:checked") ??
        options.querySelector("input");
      first?.focus();
    });
    groups.set(dimension, entry);
    root.append(group);
  }
  host.append(root);

  function renderOptions(catalog, showMapArea) {
    const locations = catalog.groups.where.filter(({ kind }) =>
      WHERE_LOOKUP_KINDS.has(kind),
    );
    const landmarks = new Map(
      locations
        .filter(({ kind }) => kind === "landmark")
        .map((option) => [option.value, option]),
    );
    lookup.setOptions(
      locations.filter(
        (option) =>
          option.kind !== "venue" ||
          landmarks.get(option.landmarkId)?.searchableLabel !==
            option.searchableLabel,
      ),
    );
    for (const [dimension, group] of groups) {
      let options = catalog.groups[dimension];
      if (dimension === "where") {
        options = options
          .filter(
            ({ kind }) =>
              WHERE_ORDER.includes(kind) &&
              (showMapArea ? kind !== "placement" : kind !== "bounds"),
          )
          .sort(
            (left, right) =>
              WHERE_ORDER.indexOf(left.kind) - WHERE_ORDER.indexOf(right.kind),
          );
      }
      if (dimension === "price") options = [ANY_PRICE, ...options];
      group.inputs.clear();
      group.options.replaceChildren();
      for (const option of options) {
        const input = element("input", {
          type: dimension === "what" ? "checkbox" : "radio",
          name: `event-sidebar-${dimension}`,
        });
        input.dataset.filterOptionId = option.id;
        if (option.kind === "custom") {
          input.setAttribute("aria-controls", dateEditor.panel.id);
          input.addEventListener("click", () => {
            dateEditor.open(
              tokens.find(({ optionId }) => optionId === option.id)?.parameters,
            );
            syncSelection();
          });
        } else {
          input.addEventListener(
            dimension === "what" ? "change" : "click",
            () => {
              if (dimension === "when") dateEditor.panel.hidden = true;
              if (option === ANY_PRICE) clearGroup(dimension);
              else selectOption(option);
              syncSelection();
            },
          );
        }
        const label = element("label", {
          className: "event-sidebar-filters__option",
        });
        label.append(input, element("span", { textContent: option.label }));
        group.inputs.set(option.id, input);
        group.options.append(label);
      }
    }
  }

  function syncSelection() {
    const ids = new Set(tokens.map(({ optionId }) => optionId));
    for (const [dimension, { clear, inputs }] of groups) {
      const hasSelection = tokens.some(
        (token) => token.dimension === dimension,
      );
      clear.hidden =
        !hasSelection && (dimension !== "when" || dateEditor.panel.hidden);
      for (const [id, input] of inputs) {
        input.checked =
          ids.has(id) ||
          (!hasSelection && ["price:any", "where:anywhere"].includes(id));
      }
    }
    const custom = tokens.find(({ optionId }) => optionId === "when:custom");
    dateSummary.textContent = custom?.label ?? "";
    dateSummary.hidden = !dateSummary.textContent || !dateEditor.panel.hidden;
    const location = tokens.find(({ dimension }) => dimension === "where");
    const lookupSelected = location && WHERE_LOOKUP_KINDS.has(location.kind);
    lookup.setSelection(lookupSelected ? location.label : "");
    locationSummary.textContent =
      location?.kind === "placement" && previousShowMapArea
        ? "Mystery locations are available in the phone list. Clear Where to browse mapped events."
        : location?.kind === "bounds" && !previousShowMapArea
          ? `Filtering by ${location.label.toLowerCase()}.`
          : "";
    locationSummary.hidden = !locationSummary.textContent;
  }

  return {
    render(catalog, nextTokens, showMapArea) {
      tokens = nextTokens;
      if (catalog !== previousCatalog || showMapArea !== previousShowMapArea) {
        previousCatalog = catalog;
        previousShowMapArea = showMapArea;
        renderOptions(catalog, showMapArea);
      }
      syncSelection();
    },
    setLocationStatus(message) {
      locationStatus.textContent = message;
    },
    destroy() {
      root.remove();
    },
  };
}
