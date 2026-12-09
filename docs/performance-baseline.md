# Frontend performance baseline

## November reliability verification

The November 2026 fixes separate first usable interface from complete 3D refinement.
The intro waits for the map and discovery controls, with a 15-second failure state.
Slow geometry remains eligible to refine at full quality and displays a nonblocking
notice after 15 seconds; geographic context fetch/JSON decoding has a six-second
deadline and visible unavailable feedback. Ordinary development uses hosted geometry
without a rebuild. These bounds are recovery behavior, not successful-load guarantees.

Same-process real-catalogue measurements (566 activities, 12,006 sessions, 136 landmarks,
fixed clock) reduced construction from 273.7 to 42.8 ms, first broad filtering from
305.5 to 92.7 ms, and repeated filtering from 269.2 to 22.9 ms. Canonical projections
are cached without changing source records or session identities.

Exact compact delivery reduces discovery-area JSON from 5,948,005 to 2,476,712 bytes
and transit JSON from 380,712 to 204,020 bytes, preserving every coordinate/property.
Immutable R2 releases use explicit edge caching; conditional/range requests retain
HTTP semantics. Large production manifests and end-user network conditions still
need live measurements after an authorized release.

`npm run benchmark:quality` enforces
`config/frontend-performance-fixture-budgets.json` in ordinary CI and the exact-SHA
release gate. The final isolated capture on 15 November 2026 used the patched
MapLibre 6.4.1/textures 4.5.4 tree plus the Vite 8.1.7 development-tool updates
(Miniflare-scoped Undici 7.30.2 and sharp 0.35.5). WebGL2 antialiasing and strict
budgets remained unchanged. All **40/40** budget comparisons and both scenario gates passed.

| Local fixture profile | Usable interface | Movement FPS | Used JS heap | Observed development transfer |
| --------------------- | ---------------: | -----------: | -----------: | ----------------------------: |
| Desktop cold          |         882.5 ms |         30.6 |    117.7 MiB |                      20.4 MiB |
| Desktop warm          |         184.0 ms |         31.3 |    117.9 MiB |                           0 B |
| Wide area cold        |         748.7 ms |         18.0 |    104.9 MiB |                      20.4 MiB |
| Map context cold      |         891.7 ms |         28.2 |    107.0 MiB |                      20.4 MiB |

The worst long task was **308 ms**. Every profile reported zero browser errors,
zero external requests and full settled geometry quality restored at background
screen-space error 8 and highlighted error 4. Evidence is retained in ignored
`outputs/performance-baseline/ci-fixture/baseline.json` and `baseline.md`. The prior
capture is preserved in ignored
`outputs/performance-baseline/pre-dev-advisory-remediation/` for comparison.

These measurements use an offline compact geometry fixture and a Vite development
server, not production 3D data, compressed production bundle transfer, or real-phone
performance. Budgets remain 5 seconds usable startup, 1 second worst task, 256 MiB
heap and at least 10 motion FPS, with separate payload and frame-time limits.

The runner waits for actual usable readiness, records scenario setup separately,
primes warm runs through completed refinement, checks settled quality restoration,
and preserves incremental/failure evidence in private ignored output directories.
`npm run test:reliability:ci` adds mocked loading/retry/race, event identity, typed
search, expiry and intro checks to the same gates. Neither command calls providers
or deploys. Fixture results do not replace release-only production geometry checks.

Diagnostics retain up to 5,000 resource entries via an observer, with explicit dropped
counts. Source milestone timestamps avoid one-second sampling error where available;
fallback samples are labelled. Cached body bytes and unknown timing entries are
distinct from observed network transfer. No browser byte count represents a provider
bill. Maximum event duration is labelled as such; CLS uses session windows.

## Historical full-geometry measurements

Measurements were captured on 2026-07-14 on Apple Silicon macOS 26.5.1 using headless Chromium. The original reference is the checked-in `outputs/performance-baseline/latest.json` from before the baseline work; the current four-profile capture was produced with `node scripts/benchmark-frontend-performance.mjs --runs 1`, an 8-second settled observation, and 2-second controlled movement.

| Comparable desktop-cold metric |     Original |   Current |   Change |
| ------------------------------ | -----------: | --------: | -------: |
| UI ready                       |     989.9 ms | 1100.7 ms |   +11.2% |
| Network transfer               |    271.0 MiB |  60.3 MiB |   -77.7% |
| Used JS heap                   |    805.4 MiB | 471.7 MiB |   -41.4% |
| Worst long task                |       940 ms |    498 ms |   -47.0% |
| Movement FPS                   |          7.0 |       8.1 |   +15.7% |
| Full quality restored          | not asserted |       yes | new gate |

Current additional profiles:

| Profile      | UI ready | Transfer | Movement FPS | Full quality restored |
| ------------ | -------: | -------: | -----------: | --------------------- |
| Desktop warm | 613.6 ms | 38.1 MiB |          7.5 | yes                   |
| Mobile cold  | 332.3 ms | 54.4 MiB |         18.3 | yes                   |
| Mobile warm  | 576.4 ms | 33.5 MiB |         15.0 | yes                   |

The 111 ms desktop-cold startup increase is accepted for this baseline because startup now validates and exposes one approved snapshot and its freshness before composition. There is no fixed startup deadline, while transfer, heap, and worst-task reductions are materially larger. Warm startup is substantially faster. The map still has low movement FPS under the fully loaded 3D fixture; this remains a performance risk, not a reason to lower settled visual quality. Every profile now fails the benchmark if the configured background and POI screen-space error is not restored after movement.

Routine output stays under ignored `outputs/performance-baseline/`; release evidence is summarized here rather than committing raw machine-specific reports.

## Runtime diagnostics

Runtime diagnostics are a local developer tool, not product analytics. Enable them
explicitly:

```text
http://127.0.0.1:5173/?performanceDiagnostics=1
```

The compact panel reports:

- navigation completion;
- transferred bytes, request count, resource groups, and largest sanitized paths;
- long tasks, LCP, CLS session windows, and maximum observed event duration when
  the browser exposes them (maximum event duration is not the INP percentile);
- motion-only FPS and p95 frame time;
- JavaScript heap when supported; and
- active/configured POI layers and loaded tile counters.

Green means within the panel's diagnostic range, amber means warning, red means over its
diagnostic range, grey means pending or unsupported. Background-tab and reduced-motion
states are labelled because they affect frame interpretation.

Closing the panel or removing the map disconnects its observers, stops its timer and any
motion frame loop, detaches map/document listeners, and removes the interface. Without
`performanceDiagnostics=1`, the diagnostics module is not imported.

`Export snapshot` downloads a schema-versioned local JSON file. It contains aggregate
performance measurements and sanitized resource paths only. It does not contain or upload
location, search terms, snapshot or content identifiers, event or restaurant details,
plans, conversations, credentials, or URL queries. The file is bounded below 100 KiB and
is retained only if the developer chooses to keep it.

## Manual performance guardrails

`config/frontend-performance-budgets.json` defines checked-in per-profile red-line
guardrails. They are deliberately loose regression limits based on current/historical
measurements; they are not acceptable performance targets.

```sh
npm run benchmark:frontend
npm run benchmark:release
```

The first command records budget outcomes but does not fail on a breach. The second
command enforces them and fails after preserving the completed JSON and Markdown reports.
Both commands are advisory developer tools and are not invoked by the production release
workflow.
Every evaluation names the profile, metric, measured value, comparison direction,
threshold, severity, required status, and result. A missing required browser measurement
is explicit and fails enforcement; an optional unsupported measurement remains visible.
The separate context setup gate remains 10%; the wide-area setup red line is 35% after
current-snapshot measurements ranged from negligible contention to approximately 26%.

Benchmark reports use schema version 2 and record browser version, Node/OS/CPU context, git
revision and dirty state, complete resource attribution, heap, long tasks, navigation,
motion frames, map workload, visual-quality restoration, scenario correctness, and budget
evaluations. Compare runs from similar machines and conditions; one headless run is a
guardrail, not a user-experience SLO.
