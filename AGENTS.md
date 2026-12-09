# Repository Agent Instructions

## Branch workflow

Perform all new feature work on `develop`. Do not create or switch to another branch unless
the user explicitly requests a different branch or explicitly authorizes creating one.

Commit and push directly to the current branch only when the user requests those actions. Do not
create a pull request automatically. An ordinary commit or push must never update `main` or start
a production release.

Treat `main` as the production branch. Promote `develop` only when the user explicitly requests a
release, and use `.agents/skills/release-production/SKILL.md` plus the canonical
`.github/workflows/release-production.yml` gate. The gate must test one immutable
`origin/develop` SHA and may only fast-forward `main` to that exact SHA. Never force-push, bypass a
failed gate, manufacture an untested merge commit, or invoke a second deployment path.

Ordinary CI must use the checked-in geometry fixture and must not hydrate production geometry,
query remote R2 inventory, call live paid providers, mutate production data, or deploy. Full
production geometry hydration and bounded remote verification are release-only operations. The
Cloudflare connected build must rely on that exact-SHA release evidence instead of repeating tests,
a remote inventory request, or geometry synchronization. Its build phase may compile the promoted
application once; its deploy phase may perform exactly one application upload and one
post-deployment smoke check. It must not deploy the separate integrity Worker because Workers
Builds may attach nested Wrangler uploads to the connected application service.

## Event pipeline command

For every event refresh or pipeline debugging request, use
[the event-pipeline-runner skill](skills/event-pipeline-runner/SKILL.md), including
[its preflight and recovery checklist](skills/event-pipeline-runner/references/preflight-and-recovery.md).
Apply its routine-versus-recovery distinction; do not repeat a multi-GB replay for
a documentation-only change or treat loaded manifests as positive rendering.

When the task is `npm run event-pipeline -- start`, this command means run the complete event pipeline, not merely initialize it.

For `npm run event-pipeline -- start` or `advance`, do not begin by inventorying the repository, running `rg --files`, or listing/searching `outputs`. Read only `skills/event-pipeline-runner/SKILL.md` plus these exact files: `skills/event-pipeline-runner/references/pipeline-contract.md`, `skills/event-pipeline-runner/references/stage-handoffs.md`, `skills/event-pipeline-runner/references/source-adapters.md`, `skills/event-pipeline-runner/references/executable-orchestrator.md`, and `skills/event-pipeline-runner/references/preflight-and-recovery.md`; then execute the command. Do not guess reference filenames or probe with `ls`. After an ambiguous-venue intervention, open only its `allowedLocalReads` files and authoritative web pages; never search output directories or older runs.

1. Read `skills/event-pipeline-runner/SKILL.md` and all references it requires.
2. Execute `npm run event-pipeline -- start`.
3. Exit code `3` means `continuation_required`, not failure. Execute the returned `next.command` exactly in the same task; do not infer an internal stage action.
4. Continue through source collection, normalization, every venue's resolve/highlight/pill/panel stages, verification, and finalization.
5. Finish only after the CLI returns `complete: true`, or after a genuine documented external blocker remains unresolved.

Never offer continuation as optional. Never reuse or copy artifacts from an older run. Use the checked-in adapter definitions; do not rediscover documented endpoints. A listing row with no detail URL is an invalid listing-record pointer, not a synthetic URL or ID.

Process every eligible physical venue; do not limit the run to existing highlights. Reuse approved venue evidence before research and cache `needs_review` or `not_mappable` outcomes by evidence hash. Merge venue aliases only after they resolve to the same approved OneMap POI.

Classify frontend work as `create`, `update`, or `noop`. Reuse unchanged event/component data and replace changed events by stable source-event identity. Skip geometry work for semantic noops only when the effective geometry is already valid: a background-separation mismatch or shared-source dependency must still regenerate the complete affected geometry without changing approved identities or unrelated event data.

Keep source occurrence identity separate from parent-listing and merged-event identities. A sibling performance is replaced only by its own occurrence identity; changing merged membership must not collapse or duplicate siblings.

At the start of reconciliation, expire events whose final known date is before the run window. Remove a pipeline-managed landmark and POI only when it has no current or future events. Preserve undated events for review rather than deleting them speculatively.

Publish only after every source and venue branch has a terminal accounted outcome and every
release-wide geometry, build, event UI, and staged browser gate succeeds. An evidence-backed
off-map outcome is safely accounted without a highlight. Isolate `needs_review` and source
outages to affected identities: hold unsafe new identities and carry forward still-valid
approved identities with stale status while unrelated safe identities continue. A failure
that makes the assembled snapshot invalid, internally inconsistent, unsafe, or unverifiable
preserves the previous active snapshot. Successful publication writes a new immutable
`data/snapshots/<run-id>/` manifest and then atomically swaps
`data/approved-snapshot.json`.

`outputs/data/events.json` is event data, not a venue registry, and must never be passed to `--registry`. A reusable registry entry is trusted only when it is explicitly approved and contains both OneMap identity/tile evidence and coordinates.

## Local venue resolution

- Extract saved address evidence with `npm run venue-index:enrich -- --run <run-id>`, then resolve without runtime external services using `npm run venue-index:resolve -- --run <run-id>`.
- The SQLite database and downloaded OSM extract live under ignored `outputs/local-venue-index/`.
- Rebuild with `npm run venue-index:build -- --onemap tiles,public/poi-tiles --osm outputs/local-venue-index/malaysia-singapore-brunei-latest.osm.pbf`.
- Review `local-venue-resolution.md`; apply only `candidate_matched` and never promote `needs_review` automatically.
- Store reusable evidence-backed parent-building relationships in `data/venue-alias-registry.json`.
