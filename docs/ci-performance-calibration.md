# Shared-runner performance smoke limits

The compact fixture is a functional smoke benchmark on shared headless GitHub runners. It is not a measurement of production geometry, a hardware GPU, or an end-user 60 FPS target. Production budgets remain in `config/frontend-performance-budgets.json`; they are unchanged.

The 10 December 2026 candidate's [ordinary CI run](https://github.com/arnav-goel05/amble-discovery-map/actions/runs/48354152806) passed all browser correctness checks but measured 4.4–6.4 FPS and 9,153–10,533 ms of accumulated long tasks across each complete startup/scenario/motion observation. Startup took 1,634–2,214 ms. The previous fixture limits assumed at least 10 FPS and at most 5,000 ms of cumulative long tasks. The isolated local run passed those original limits at 17.9–37 FPS, with UI readiness between 702 and 1,027 ms. This hardware difference makes those two shared-runner thresholds unsuitable as a production smoothness gate.

The fixture gate now requires at least 3 FPS and at most 12,500 ms of accumulated long tasks. These are coarse stall/regression limits, with roughly 20% headroom above the observed hosted cumulative task maximum. They do not endorse low production FPS. Every profile still requires UI readiness within 5 seconds, a worst long task below 1 second, p95 frame time below 300 ms, bounded memory and network payload, and the existing geometry/interaction/browser correctness checks. Missing required measurements continue to fail the contract. The benchmark records renderer, vendor, CPU concurrency and pixel ratio with each run so future comparisons can distinguish environments.

The application FPS follow-ups in T099/T103/T106–T108 remain open. This calibration does not change rendering quality or claim that end-to-end production smoothness is solved.

# Connected compile contract

The canonical release gate downloads and hashes every immutable snapshot building object, verifies its exact approved identities and effective background separation, then promotes only that tested revision to protected `main`. Cloudflare compiles that promoted revision using its [branch and commit environment variables](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/). It validates the checked-in pointer, manifest and public JSON hashes, but does not require ignored private catalogues or binary files, hydrate geometry, or repeat release tests/inventory requests. A branch or checkout SHA mismatch fails compilation. Ordinary local builds and the release gate retain full local binary hash checks.
