# Implementation Plan: Product Reliability and Performance

**Branch:** `develop`\
**Date:** 2026-11-14\
**Execution:** [tasks.md](tasks.md)\
**Goal:** Implement and locally verify the agreed audit fixes, recording independent reviews and any newly discovered issues.

## Agreed boundaries

- Preserve the existing design, verified venue identities, and full-quality settled 3D. Search and the available map may become usable before geometry finishes refining.
- Reuse the existing event/restaurant pipeline with a weekly Monday 03:15 Asia/Singapore schedule. Stop and report unresolved intervention; preserve the previous valid snapshot on failure.
- Add usage and cost monitoring only. Do not disable providers, change existing spending caps, change paid-service policies, or automatically purchase anything. Label estimates, actual billing, unknown costs, periods, and freshness accurately.
- Keep the populated CARTO key in ignored local configuration; never include keys, raw audio, transcripts, precise location, or user search content in reports.
- Preserve the existing uncommitted CARTO changes in `main.js`, `.env.example`, and `README.md`.
- No commits, pushes, PRs, production data collection/publication, installed recurring jobs, or deployments. Production activation remains an explicit release/handoff step.
- Ordinary validation uses the checked-in geometry fixture, mocked providers, and isolated temporary stores. Do not hydrate production geometry or call paid providers for tests.

## Approach

1. Establish reproducible fixtures and characterize actual bottlenecks and correctness failures.
2. Normalize/index activity sessions once; keep cached projections immutable and format visible summaries in Singapore time.
3. Share runtime expiry/matching semantics across search, labels, detail, and assistant candidates; preserve undated/unverified evidence rather than inventing dates.
4. Preserve selected canonical activity/session identity; distinguish typed keyword input from voice commands; expose stale states and readable matching summaries.
5. Separate usable interface readiness from complete 3D refinement, with explicit recoverable geometry failure. Reduce blocking startup dependencies and retain full-detail restoration.
6. Correct loading/overlay behavior, clean-checkout development defaults, resource timing collection, and controlled performance regression checks.
7. Make weekly orchestration bounded, intervention-aware, and resumable with validated release handoff. Add monitoring to existing operation accounting rather than changing service behavior.
8. Run focused tests, complete required local checks, inspect desktop/mobile flows, and obtain independent subagent verification. Add new findings to the ordered task list before fixing them.

## Evidence and acceptance

The earlier live audit measured 3.4–3.8 s main-thread tasks, about 8.7–8.9 s cached intro readiness, and 304 ms interaction duration in one desktop browser. The 66 s uncached manifest transfer is an outlier, not a population estimate. Re-measure comparable scenarios; do not claim real-phone speed from viewport emulation or full-geometry performance from a compact fixture.

Acceptance requires source-backed regression tests, no multi-second synthetic event-normalization task, meaningful usable-ready and interaction budgets under documented controlled conditions, consistent event identity/date behavior, no overlay obstruction, bounded request/intervention failure handling, and cost reports that never present unknown billing as zero. Geometry contracts and settled quality must remain intact.

External activation and real billing reconciliation must be clearly identified in the final handoff; passing mocked/local tests does not prove a live scheduled run or actual provider bill.
