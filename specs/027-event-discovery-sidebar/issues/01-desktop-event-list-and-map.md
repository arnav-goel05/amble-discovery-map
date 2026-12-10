# 01 — Desktop event list and map

**Status** ready-for-agent\
**Blocked by** None\
**Parent** [Event discovery spec](../spec.md)

## What to build

Give desktop visitors a white, readable list of mapped events beside a full-height Amble sidebar and the existing interactive map. Connect the list, verified map targets, and event details.

## Acceptance criteria

- [ ] At 1440 × 900, the desktop shows a 20% / 28% / 52% sidebar, list, and map. Around 1,200 px, compact desktop can switch between List and Map while preserving its current browse state.
- [ ] The event list shows a result count, category thumbnails, title, approved date or schedule, and venue. Default ordering is soonest, with stable ties and working sort controls if shown. Missing thumbnails retain the row layout.
- [ ] Every desktop row has a verified compatible map target. Canonical event details preserve multi-session and venue-specific information without duplicating rows for duplicate source offers.
- [ ] Activating a row centers the corresponding pin and opens the matching event details. Activating a pin brings the matching venue rows into view. Fit results frames the current matching venues.
- [ ] The flow is usable by keyboard and pointer, with visible focus and preserved browse state on return from details.
- [ ] Browser coverage exercises a shared venue, a multi-venue activity, an off-map activity, and compact desktop behavior.

[Desktop reference](../references/desktop.png)
