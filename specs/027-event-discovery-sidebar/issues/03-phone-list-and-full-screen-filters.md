# 03 — Phone event list and full-screen filters

**Status** ready-for-agent\
**Blocked by** [02 — Event-name search and sidebar filters](02-event-name-search-and-sidebar-filters.md)\
**Parent** [Event discovery spec](../spec.md)

## What to build

Open phone visitors directly into the white event list. Give them the same event-title search and a full-screen filter panel that drops from the top. Open event details from the list, including for activities without a map pin.

## Acceptance criteria

- [ ] The phone starts with the Amble wordmark, Filters control, title search, and readable event rows. The discovery flow has no map switch and starts no interactive map renderer.
- [ ] Filters opens a full-screen panel from the top, with the four groups, a live result count, and a Close control. The group list scrolls independently as needed and respects reduced motion.
- [ ] Filtering and typing apply instantly. Closing the panel returns to the filtered list with its active selections and usable scroll position. Keyboard focus returns to the Filters control.
- [ ] Tapping a row opens the correct event details, including for eligible off-map activities. Returning preserves the query and filters and restores the relevant list context.
- [ ] Browser coverage exercises a narrow phone viewport, touch, empty results, long filter or result lists, and an off-map event.

[Phone reference](../references/phone.png)
