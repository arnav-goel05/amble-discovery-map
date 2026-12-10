# Event discovery sidebar, list, and map

**Status** Ready for implementation when requested\
**Baseline** Local `main` at `93b3c5b`\
**Created** 2026-12-10

## Problem statement

The event search puts name entry and structured filters in the same control. After filtering, visitors must still hunt for matches on the map. A short list of readable event rows should answer what is happening, when it starts, and where it takes place.

## Solution

On wide desktop, show a full-height filter sidebar, a white event list, and the existing interactive map side by side. On phones, open directly to the white event list. The phone opens filters in a full-screen panel from the top and opens event details from the list.

## Approved references

- [Desktop mockup](references/desktop.png)
- [Phone mockup with the list and open filters](references/phone.png)

The rows, dates, thumbnails, marker positions, and map imagery in the mockups are illustrative. Use approved catalogue data, the existing category thumbnails, the Amble wordmark, and the application's map. The written behavior resolves discrepancies between the mockups and the live catalogue.

## User stories

1. As a desktop visitor, I want the filters beside the map so I can browse without controls covering it.
2. As a desktop visitor, I want matching events in a list so I can compare them without hunting for pins.
3. As a visitor, I want each row to show a title, date or schedule, and venue so I can scan events quickly.
4. As a visitor, I want category artwork so I can recognize event types while scanning.
5. As a visitor, I want to search by event title so I can find an event I already know.
6. As a visitor, I want partial title matches to appear while I type so I can find an event from a few words.
7. As a visitor, I want to filter by What, When, Where, and Price so I can narrow events to my plans.
8. As a visitor, I want to select multiple categories so I can browse several types of event together.
9. As a visitor, I want to clear one filter group so I can broaden the results without losing other choices.
10. As a visitor, I want to look up a venue or area so I can find events even when my location is outside the shortcuts.
11. As a visitor, I want to choose custom dates so I can find events during a specific trip or day off.
12. As a visitor, I want results to update immediately so I can see what each selection does.
13. As a desktop visitor, I want a row to take me to its verified venue so I can see where to go.
14. As a desktop visitor, I want a map pin to reveal the matching events at that venue so I can choose among them.
15. As a desktop visitor, I want the camera to stay steady while I filter so I can keep my place.
16. As a desktop visitor, I want to fit matching venues on the map when I choose so I can see how far apart they are.
17. As a phone visitor, I want to start at the list so I can browse with one hand.
18. As a phone visitor, I want the full-screen filters to show a live result count so I can see the effect of each change.
19. As a phone visitor, I want to return to the filtered list with my selections intact so I can pick up where I left off.
20. As a phone visitor, I want to open an event's details from its row even when its location has no map pin.
21. As a visitor, I want a meaningful empty state so I can recover when my search and filters produce no matches.
22. As a keyboard visitor, I want visible focus and predictable focus movement so I can use the entire flow.

## Implementation decisions

### Layout and visual treatment

- Target 20% sidebar, 28% event list, and 52% map on wide desktop. The sidebar and list have minimum widths of 250 px and 340 px respectively. Around 1,200 px, switch compact desktop to separate List and Map views where the three columns no longer fit comfortably. A row selection there reveals the map as part of going to the venue.
- Put the Amble wordmark first, the event-name search below it, and the four filter groups underneath. Use the reference's white surfaces, generous internal padding, compact sans-serif labels, light group dividers, and restrained teal selection states.
- Use white list rows with a consistent square thumbnail, readable title, descriptive date or schedule and venue lines, and a clear row action. Reuse the existing category artwork and existing generic fallback for unknown categories or failed images. Reuse the application wordmark.
- Reflect the approved mockup's result count and default soonest ordering. Use existing schedule semantics and display approved unknown, flexible, or multiple dates accurately. Keep ordering stable for ties and treat the sort affordance as functional wherever it appears.
- On phones, show the Amble header, title search, and Filters control above the list. Open filters in a full-height, scrollable panel from the top. Keep the live result count and an accessible Close control available. Return focus to Filters when closing and preserve the current query, selections, and usable list position. Follow reduced-motion preferences.

### Browse, filter, and select

- Use the approved activity catalogue and its venue/session relationships. Maintain a shared query and filter state across surfaces. Each displayed result corresponds to an approved activity in the relevant venue context. Avoid duplicate rows from offers or session aliases while keeping separate canonical sessions available in event details.
- Search the event title only, with partial matching and case-insensitive input. Typing, clearing, or selecting a filter updates the result list and the desktop map in place. Combine title search with active filters. Leave existing search behavior for unrelated callers intact.
- Use the existing What, When, Where, and Price rules. What permits multiple categories. When, Where, and Price each allow one active choice. Clear resets its own group. Preserve supported date, location, and price options, including clear recovery for an incomplete custom date or denied location permission. Put venue and area lookup inside Where. The map-area option is available on desktop.
- Desktop includes only results with a verified map target compatible with the active filters. Selecting a row centers and highlights that venue and opens the matching event. When the same activity is offered at several venues, use the venue represented by the row. Selecting a map venue brings its matching rows into view. Ordinary filter changes preserve the camera. **Fit results** explicitly frames the matching map targets.
- The phone list also shows eligible off-map activities and opens details directly. Represent unavailable venue or schedule information accurately. The phone discovery flow uses list and details without starting an interactive map renderer for those screens.
- Preserve the active query and filters while moving between list, map, and details. Handle zero results with an actionable way to clear the search or relax the filters. Keep other entry points, detail links, and multi-session selection functional.

## Testing decisions

### Browser flows

Use the existing event UI browser suite and checked-in geometry fixture as the main test seam. Drive the public interface with keyboard, pointer, and touch input. Assertions use visible results, supported map selection state, camera position, and event details.

- On desktop, test title-only search, combined filters, zero results, selective clearing, row-to-pin selection, pin-to-list selection, map fit, camera stability while filtering, and return from details.
- Cover a multi-venue activity, shared venue pins, an off-map activity, and a responsive transition. On phones, verify that off-map activities are readable and open their details, filters open and close top-down, counts update instantly, scroll and focus behave, and the list remains usable at small widths.
- Confirm list and filters work with missing art or metadata, across responsive resizing, and with reduced motion. Verify that the phone event flow avoids starting the map renderer.

### Visual comparison

Capture the implemented desktop at 1440 × 900 and both phone states at 390 × 844 CSS pixels. Use the same browser, device-pixel ratio, fonts, data fixture, motion state, and screenshot timing per run. Crop the two phone reference viewports, align their implementation screenshots to the matching edges, and document any uniform scale and crop used. Preserve the original PNGs.

Produce a pixel-diff image, overlay, and a side-by-side capture for each state. Inspect the column boundaries, padding, type size and weight, color, control geometry, row rhythm, and selection treatment. For the UI diff, mask the generated map and artwork interiors, sample copy glyphs as needed, and compare their container geometry separately. Record every remaining material visual difference with its location and rationale. Use deterministic browser captures for future pixel regression checks after the design is approved.

### Performance and usability

- Run paired before-and-after checks on the same device, browser, viewport, geometry fixture, and camera route. Repeat under matching conditions and report desktop pan, zoom, fit, and event selection separately. Use the available repo benchmark and collect browser traces for the new interactions.
- Report moving-map render FPS, p95/p99 frame times, long frames, and time until the list and selection update. Compare with the baseline's variation and fix reproducible regressions before signing off. Report results by device and scenario.
- On a representative phone, test sustained list scrolling, typing, rapid filter changes, panel open and close, and event details. Capture frame times, input-to-visible-update latency, and any scroll jumps or stalls. Review cold load and repeat visits.
- Make filter updates change only what is needed in the list and map. Keep thumbnails sized and loading predictable. Preserve the desktop camera and usable scroll position across layout and data updates.
- Ordinary checks use the checked-in geometry fixture, local catalogue inputs, and existing CI restrictions. Record screenshots, traces, and any unresolved device or browser gaps.

## Out of scope

Organizer image ingestion, source data changes, geometry regeneration, production release, and changes to how verified venue evidence is approved.

## Tickets

1. [Desktop event list and map](issues/01-desktop-event-list-and-map.md)
2. [Event-name search and sidebar filters](issues/02-event-name-search-and-sidebar-filters.md)
3. [Phone event list and full-screen filters](issues/03-phone-list-and-full-screen-filters.md)
4. [Visual, flow, and performance verification](issues/04-visual-flow-and-performance-verification.md)
