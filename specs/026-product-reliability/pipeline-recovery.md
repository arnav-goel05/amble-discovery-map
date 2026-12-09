# Local event refresh: geometry prerequisite recovery

The current fresh run is `20261115T100144Z-20261115T000000+0800-20261122T235959+0800`.
Catch.sg and SISTIC collected successfully; the owner explicitly chose to continue without the four TinyFish-dependent sources. Normalization completed, but venue preparation stopped because the local OneMap index contains zero rows.

## Verified prerequisite failure

- `tiles/` is absent; `public/poi-tiles/` contains checked-in JSON descriptors but no B3DM files.
- The documented alternative raw cache, `public/poi-tiles/source/`, has no B3DM inputs.
- The optional OSM PBF is absent. OSM alone would not supply exact OneMap GML identity.
- The index builder accepts zero inputs and exits successfully; the resolver correctly rejects its empty database.
- Approved aliases and extraction manifests are reusable evidence, but cannot safely be relabelled as a complete raw OneMap spatial index. A small arbitrary tile sample could create false name-match uniqueness.

## Concrete recovery options

1. Use an owner-supplied existing complete original OneMap tile directory, then rebuild and validate a temporary venue index. Do not search unrelated disk folders or copy event captures from another run.
2. With an explicit local-only exception to the repository's release-only full-geometry rule, download the documented official OneMap source tiles into ignored local cache directories. Do not fetch a production R2 inventory, upload anything, deploy, commit, push, activate a schedule or change provider/spending settings.

The existing complete official-source command is:

```sh
FULL_TILES=1 SKIP_FAILED_TILES=0 DOWNLOAD_CONCURRENCY=6 DOWNLOAD_RETRIES=1 DOWNLOAD_TIMEOUT_MS=30000 node scripts/fetch-tiles.mjs
```

This uses the checked-in OneMap endpoint, captures the complete upstream tileset, writes ignored `tiles/` source files and the ignored local `optimized-tiles/tileset.json`, and fails on an unavailable tile. It is not a production release. Raw download size is unknown; the current runtime release alone records approximately 4.9 GB of background and 1.0 GB of overlay assets, so allow several GB of local disk/network usage. Those runtime totals are not an estimate of the raw source byte count.

After input restoration:

```sh
npm run venue-index:build -- --onemap tiles --output outputs/local-venue-index/venues.candidate.sqlite
```

Validate nonzero OneMap rows, valid GML/coordinate/tile fields and complete source coverage before atomically installing the candidate index at the documented `outputs/local-venue-index/venues.sqlite` path. Retain any valid previous index on failure. Reuse verified source bytes in the extractor's canonical ignored cache where needed, without modifying source bytes or manufacturing rows.

Then run the current run's exact returned `advance` command. Continue every venue/recovery branch, reconciliation, geometry, build, UI, staged browser and finalization gate. Never alter run metadata, waive a failed gate, manufacture off-map evidence, reset the code fingerprint or mark stale data fresh manually. Verify a newly activated immutable local snapshot and local UI only after CLI completion.

## Authority constraint

`AGENTS.md` says: "Full production geometry hydration and bounded remote verification are release-only operations."
The owner has prohibited deployment. Full local geometry restoration therefore requires the owner's explicit local-only exception, unless they supply an already existing source cache. No broad hydration command has been executed.

## Owner-approved recovery, refined after primary-source probes

The owner explicitly approved local-only source downloading and index rebuilding, with no deployment. Disk preflight found approximately 15 GiB free. The official manifest returned HTTP 200 and declares **24,644 distinct B3DM source objects**. One known source object (`3/5/1_0.b3dm`) was retrieved as a bounded sample: **9,476,792 bytes**, with its complete SHA-256 matching the checked-in approved source evidence. A complete national raw cache could exceed available disk.

An official range request returned **HTTP 206**, exact `Content-Range`, a stable ETag and a 65,536-byte prefix; that object's complete feature/batch metadata ends at byte 480. The refined path captures **every** manifest object's real metadata, preserving full lookup coverage while avoiding storage of all textures. It saves `.prefix.bin` plus request/ETag/length/prefix-hash provenance, never truncated or synthetic `.b3dm` files. Prefix hashes do not claim verification of complete source-object hashes. Required complete geometry is fetched and hash-checked separately before the normal extraction/publication gates.

A bounded operator capture stages the complete metadata set under ignored `outputs/geometry-bootstrap/20261115-onemap/metadata/`. A new explicit `venue-index:build -- --onemap-metadata <capture.json>` input mode must validate exact manifest coverage, source schemas, actual building coordinates, prefix integrity and provenance before creating/installing its index. Incomplete or corrupted captures preserve prior index bytes. Source changes for this supported input mode require a new pipeline run after tests and code freeze; source records from the earlier run will not be copied.

## Verified local recovery outcome

The complete national metadata capture encountered an official 403 and was not represented as complete. The installed recovery instead contains exactly the **665 full original source objects** already approved by immutable source evidence: **3,668,499,444 bytes**, with complete hashes and actual GML ordering verified. Its SQLite index contains **15,034 named rows**, explicitly scoped to approved source objects rather than all Singapore buildings. Canonical extractor source files are hard-linked to this verified cache. All 665 approved background objects and 818 POI fragments were restored locally; nothing was uploaded or deployed.

The last collected run resolved 127 venue branches and accounted for 158 unresolved branches. A final pending-only rescan reporting zero candidates did not mean all approved aliases failed. The strict resolver matches 263 of 295 aliases; 32 require source objects beyond this scoped cache and remain held. No name-based widening is justified.

That run reached snapshot assembly but preserved the previous pointer after the Katong Square venue-group validation rejection. Focused fixes now preserve exact trusted carry-forward mappings and one-to-one sibling occurrence continuity, with regression tests. A fresh capture after final checks is required; failed-run event captures will not be copied. Time Out's migrated website and robots policy return 403, so its source outage remains explicit while the five accessible sources can update.
