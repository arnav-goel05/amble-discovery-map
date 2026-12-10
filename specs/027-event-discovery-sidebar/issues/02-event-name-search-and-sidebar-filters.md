# 02 — Event-name search and sidebar filters

**Status** ready-for-agent\
**Blocked by** [01 — Desktop event list and map](01-desktop-event-list-and-map.md)\
**Parent** [Event discovery spec](../spec.md)

## What to build

Put a title-only search field beneath the Amble wordmark and expose What, When, Where, and Price in the left sidebar. Keep the matching events and desktop map in sync as the visitor types or changes a filter.

## Acceptance criteria

- [ ] Typing part of a title updates the result count, list, and matching map targets without pressing Enter. Text found only in a description or venue name does not qualify as a title match.
- [ ] The four groups retain their existing options and rules. What accepts multiple categories, and the other groups accept one choice each. Clearing a group leaves the query and other groups active.
- [ ] Where exposes the location shortcuts and a venue or area lookup. Selecting a lookup match applies the location filter immediately. The date and geolocation controls handle incomplete dates and denied or unavailable location.
- [ ] Search and filters combine consistently, and the camera stays steady while results change. The visitor can explicitly fit the current matches.
- [ ] Zero results are explained and offer a way to recover. Controls expose selection, focus, and useful labels with keyboard and screen reader support.
- [ ] Browser coverage proves title-only search, group clearing, venue lookup, and matching list/map results through the public interface.

[Desktop reference](../references/desktop.png)
