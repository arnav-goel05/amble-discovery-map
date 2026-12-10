# Event Pull Sources

This file is the human-readable source schedule. Executable adapter and window configuration lives in `data/event-pipeline-config.json`; the pipeline validates that configuration at run start.

## Shared filter

- Collection window: the first through the last date of the selected calendar month, inclusive. Expiry and recurring occurrences for the map are evaluated from the run date. Direct adapters can retain authoritative future listings.
- Timezone: `Asia/Singapore`

## Sources

| Source                         | Enabled | Adapter                              | Date filter    | Last successful use        |
| ------------------------------ | ------- | ------------------------------------ | -------------- | -------------------------- |
| Catch.sg                       | yes     | `catch-official-listing-v1`          | shared window  | `2026-12-10T01:06:22.973Z` |
| SISTIC                         | yes     | `sistic-official-listing-v1`         | shared window  | `2026-12-10T01:07:57.536Z` |
| Fever Singapore                | yes     | `fever-singapore-rendered-v1`        | shared window  | `2026-12-10T01:10:47.053Z` |
| Visit Singapore All Happenings | yes     | `visit-singapore-rendered-v1`        | shared window  | `2026-12-10T01:12:25.245Z` |
| Singapore Film Society         | no      | `singapore-film-society-rendered-v1` | shared window  | `2026-12-10T00:34:22.714Z` |
| Time Out Singapore             | no      | `time-out-singapore-discovery-v1`    | shared window  | `2026-07-26T11:57:07.094Z` |
| Kakiout                        | yes     | `kakiout-discovery-v1`               | calendar month | `2026-12-10T02:30:44.599Z` |

Adapter definitions are in `data/event-pipeline-config.json`. Update `Last successful use` only after executable source collection completes every configured page and validation step successfully.

# Discovery, MRT, and location context

The checked-in source catalogue is `data/map-context-sources.json`. It records the official data.gov.sg dataset identities, catalogue pages, poll-download endpoints, observed source periods, Singapore Open Data Licence, staging/final paths, and required provenance fields for:

- URA subzone boundaries used for wide-zoom area recommendations;
- LTA MRT station exits consolidated by normalized station name;
- URA rail lines simplified only for runtime rendering;
- URA Master Plan 2025 station-name annotations joined to station identity.

Generate staged assets with `npm run build:map-context`. Do not copy older outputs, invent a download URL, merge stations by proximity, or publish one half of an asset/manifest pair. Review the manifest hashes, feature counts, unique IDs, WGS84 validation, and any reconciliation result. Publish only an approved pair; on HTTP 429, source outage, unexpected loss, or validation failure, leave the current approved asset unchanged and retry the authoritative endpoint later.

MRT data is presentation context unless the user explicitly requests a transit-aware recommendation. Browser geolocation is not downloaded or persisted: it is requested explicitly, shared in memory, reduced to a coarse area for assistant context, and cleared when the session or controller ends.
