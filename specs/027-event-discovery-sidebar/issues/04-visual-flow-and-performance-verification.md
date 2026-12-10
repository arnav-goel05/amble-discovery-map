# 04 — Visual, flow, and performance verification

**Status** ready-for-agent\
**Blocked by** [01 — Desktop event list and map](01-desktop-event-list-and-map.md), [02 — Event-name search and sidebar filters](02-event-name-search-and-sidebar-filters.md), [03 — Phone event list and full-screen filters](03-phone-list-and-full-screen-filters.md)\
**Parent** [Event discovery spec](../spec.md)

## What to build

Verify the end-to-end desktop and phone experience against the approved references and the running application. Use the evidence to fix visual mismatches, awkward transitions, and reproducible performance regressions.

## Acceptance criteria

- [ ] Capture desktop at 1440 × 900 and both phone states at 390 × 844 using stable browser settings and fixtures. Register the screenshots to the references and produce overlays, pixel diffs, and side-by-side comparisons for all three states.
- [ ] Compare layout bounds, padding, typography, colors, control geometry, row alignment, and selection states. Document crops, scaling, masks for illustrative content, and the reason for each material remaining difference.
- [ ] Complete desktop and phone browsing flows with keyboard, pointer, and touch as applicable. Verify live search, filters, empty states, list/map synchronization, event details, focus, and preserved browse state.
- [ ] Run paired reproducible performance trials using the same device, browser, and fixture before and after. Record desktop render FPS and frame-time tails during map movement, filter updates and selection latency, and phone frame times during list scrolling and filter transitions.
- [ ] Measure the phone flow on a representative device, record any untested device gaps, and retain traces and result summaries. Fix reproducible regressions relative to the baseline, then recapture the affected interaction.
- [ ] Run the relevant browser and fixture-backed CI checks. Report results against the tested revision without triggering a deployment.

[Desktop reference](../references/desktop.png) · [Phone reference](../references/phone.png)
