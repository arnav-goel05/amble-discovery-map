# Amble Finds architecture

The event catalogue, the evidence for placing events on the map, and the app deployment have separate lifecycles. The browser reads an approved catalogue from Cloudflare. A refresh runs the extraction pipeline and prepares the next version of that catalogue.

## Event extraction and publication

```mermaid
flowchart TD
    A["Configured sources"] --> B["Capture listing and detail evidence"]
    B --> C["Normalize events and schedules"]
    C --> D["Reconcile occurrences and group related sessions"]
    D --> E{"Location evidence"}
    E -->|"Verified OneMap building"| F["Publishable event and map highlight"]
    E -->|"Eligible event with unresolved placement"| G["Eligible off-map listing"]
    E -->|"Unsafe or conflicting identity"| H["Hold the affected record"]
    B -->|"Source unavailable"| I["Carry forward still-valid approved records as stale"]
    F --> J["Assemble staged catalogue and geometry"]
    G --> J
    H --> J
    I --> J
    J --> K{"Data, geometry, build, and browser gates"}
    K -->|"Pass"| L["Write immutable snapshot and activate pointer"]
    K -->|"Fail"| M["Keep the previous active snapshot"]
```

1. **Collect evidence.** Each run freezes its source configuration and date window. Adapters follow each source’s supported listing and detail interfaces, such as the official CATCH and SISTIC listing APIs. Discovery sources can use different evidence policies. Capture records retain attribution and source references.
2. **Reconcile events.** Normalize dates, prices, and location facts that the sources actually publish. Keep source occurrence IDs, parent listing IDs, and merged IDs separate so two performances on the same bill keep their own sessions. Expire events with a final known date before the run window. Hold undated records for review.
3. **Resolve venues.** Start with approved venue evidence, then resolve against the local index of OneMap building and OpenStreetMap address data. A map highlight requires approved OneMap identity, coordinates, and tile evidence. Reuse the existing highlight when the same verified venue needs no geometry change.
4. **Verify and activate.** Build a candidate from safe updates and still-valid carry-forwards. Invalid or unverifiable candidates preserve the previous active snapshot. Successful candidates are written under `data/snapshots/<run-id>/`. The pipeline then atomically replaces `data/approved-snapshot.json`.

[Source adapters](../skills/event-pipeline-runner/references/source-adapters.md) · [Data contract](../skills/event-pipeline-runner/references/pipeline-contract.md) · [Stage handoffs](../skills/event-pipeline-runner/references/stage-handoffs.md)

## How the live app is delivered

```mermaid
flowchart LR
    Git["GitHub develop"] --> CI["Ordinary CI with local fixtures"]
    CI --> Release["Production gate for the exact candidate SHA"]
    Release --> Main["Fast-forward main"]
    Main --> Build["Cloudflare Workers Builds"]
    Build --> Worker["Amble Worker"]

    Browser["Desktop map or phone list"] --> Worker
    Worker --> Static["Frontend and approved snapshot"]
    Worker --> R2["R2 immutable 3D tiles"]
    Worker --> D1["D1 runtime data"]
    Browser --> Base["CARTO basemap"]
```

The desktop client uses MapLibre and deck.gl to render OneMap building geometry. The phone interface uses the same catalogue in a touch-friendly event list. The Worker serves the frontend, approved snapshot, and geometry access. D1 stores operational and runtime records, while R2 holds the large 3D payloads.

Ordinary CI validates the app against checked-in fixtures. The production gate verifies the approved geometry and release build for the exact candidate revision. Cloudflare Workers Builds compiles and deploys the promoted app, then runs a live smoke check.

[Cloudflare deployment guide](cloudflare-cloud-native.md)
