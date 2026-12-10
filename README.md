# Amble Finds

Find events in Singapore and see where they happen on an interactive 3D map. Search for an event, narrow the list by date, price, category, or area, and open a result for its schedule, source link, and directions.

[Explore Singapore on Amble](https://amblefinds.com/) · [How the catalogue is built](docs/architecture.md#event-extraction-and-publication) · [Run locally](#local-development)

[![Amble on desktop with event filters, a list of events, and a 3D map of Marina Bay](docs/showcase/discovery-desktop.webp)](https://amblefinds.com/)

## Explore events

| Discover                                                         | Check dates                                                                | Browse on a phone                                                                  |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Filter events and see verified venues highlighted on the 3D map. | Open an event to see its listed sessions, artwork, and source link.        | Browse events directly below search and open a separate Filters sheet when needed. |
| [Live map](https://amblefinds.com/)                              | [Event details and calendar screenshot](docs/showcase/event-calendar.webp) | [Mobile event list screenshot](docs/showcase/discovery-mobile.webp)                |

<p>
  <img src="docs/showcase/discovery-mobile.webp" width="240" alt="Amble on a phone, with events and artwork immediately below the search field">
  <img src="docs/showcase/filters-mobile.webp" width="240" alt="Amble’s phone Filters sheet with category, date, price, and location controls">
  <img src="docs/showcase/calendar-mobile.webp" width="240" alt="Amble event details on a phone, with a date selected in the calendar">
</p>

## From source listing to map

Source-specific adapters collect event listings and details. Amble keeps the source links, reconciles matching records and sessions, and uses verified OneMap building evidence to decide which events can appear on the map.

```mermaid
flowchart LR
    Sources["Event listings and details"] --> Capture["Source adapters"]
    Capture --> Catalogue["Normalize and reconcile events"]
    Catalogue --> Venues["Verify locations with OneMap evidence"]
    Venues --> Gates["Validate data, geometry, and browser behavior"]
    Gates --> Snapshot["Activate an immutable snapshot"]
    Snapshot --> Amble["Serve the event list and 3D map"]
```

The [architecture guide](docs/architecture.md) covers source selection, ambiguous venues, outage handling, and the Cloudflare delivery path.

## Local development

Requirements:

- Node.js 24 or newer
- npm
- A modern browser and GPU with WebGL2 support (required by MapLibre GL JS 6); supported phones, tablets, laptops, and desktops load the 3D application. Devices without WebGL2 receive an explicit compatibility message.

```bash
npm ci
cp .env.example .env.local
npm run dev
```

Set `VITE_CARTO_BASEMAP_API_KEY` in `.env.local` to your CARTO Basemaps key,
then restart the dev server. For the live site, set the same name under the
Cloudflare Worker's **Settings > Build > Build Variables and Secrets** before
the next authorized release. A runtime-only Worker variable does not update the
compiled frontend. This is a public browser key; restrict its allowed domains
in CARTO and do not commit populated environment files.

Open http://127.0.0.1:5173. Ordinary development uses the approved manifests and
`https://amblefinds.com` for missing hosted geometry; it does not rebuild or hydrate
production geometry. Set `TILE_FALLBACK_ORIGIN` to another approved origin when needed;
an explicitly empty value disables fallback for isolated tests. Leave
`VITE_LOCAL_BUILDING_ASSETS=0` for this normal startup. Opt into separately prepared
local assets with `VITE_LOCAL_BUILDING_ASSETS=1`; run geometry preparation only through
its documented workflow.

Owner usage and cost observations are available through `npm run operations:costs`.
See [cost monitoring](docs/cost-monitoring.md) for private billing imports, estimates,
unknown charges and report-only alerts, and [weekly operations](docs/weekly-operations.md)
for the prepared Monday refresh schedule and release handoff.

## Event refresh

Before starting or debugging a refresh, read the
[event-pipeline-runner skill](skills/event-pipeline-runner/SKILL.md) and its
[preflight and recovery checklist](skills/event-pipeline-runner/references/preflight-and-recovery.md).
They cover frozen run inputs, source outages, venue evidence, source/render geometry,
unchanged-highlight separation, storage, positive rendering and final freshness checks.

Keep `TINYFISH_API_KEY` in ignored `.env.local` for the configured TinyFish sources;
do not prefix this server-side secret with `VITE_` or paste it into logs. Then run:

```bash
npm run event-pipeline -- start
```

Follow each returned `next.command` until finalization; exit3 requests continuation.
A finalized failed run does not update the active data. Verify the successful local
snapshot and UI timestamp before reporting completion. Local activation does not
commit, push, enable a schedule or deploy.

## Validation

```bash
npm run ci:policy
npm run geometry:fixture:verify
npm run ci:local
npm run security:audit
```

Ordinary validation is offline with respect to Amble production services: it uses a compact
checked-in geometry contract and never hydrates R2 geometry or deploys. Browser interaction tiers
run in GitHub Actions. The complete production gate is the explicitly dispatched
`Release production` workflow for one immutable `origin/develop` SHA; see the
[cloud-native deployment guide](docs/cloudflare-cloud-native.md).

## Repository map

- `activity-scenes/` - map interactions and product features
- `assets/` - editable source assets that are not shipped to browsers
- `map-layers/` - deck.gl and MapLibre building layers
- `scripts/` - server, data pipelines, publication, and operational tooling
- `cloudflare/` - Workers, D1, R2, and static asset hosting
- `data/` - approved immutable application snapshots and policies
- `pull_data.md` - executable event-source schedule and success ledger
- `tests/` - Node contract and Playwright browser tests
- `docs/` - architecture, deployment, operations, and design QA documentation
- `specs/` - product baseline, contracts, and implementation record

## Deployment notes

The public deployment is cloud-native and does not require a Mac, tunnel, or long-running Node process. See [the cloud-native deployment guide](docs/cloudflare-cloud-native.md) for deployment and verification. The older [Workers VPC guide](docs/cloudflare-workers-vpc.md) is retained only as a rollback reference.

Never commit populated `.env` files, Cloudflare credentials, Telegram tokens, administrator secrets, downloaded source geometry, or runtime databases.

Public use has no client-side visitor analytics or advertising identifier. The public discovery
surface is intentionally one canonical homepage: there are no indexable event/guide pages,
crawler-only pages, or mobile event-content variant.

## Data and licensing

The application source is currently all rights reserved. Third-party libraries and datasets retain their own licences. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution and data-use information.
