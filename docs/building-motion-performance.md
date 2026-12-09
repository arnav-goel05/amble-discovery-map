# Building loading and motion checks

Local investigation on 9 December 2026. No production deployment or geometry
rewrite is part of this change.

## Flashing buildings

Two directly reproduced timing defects contributed to the flashes. The SDK's
`Tile3D.selected` getter compares against its mutable current traversal frame.
That frame advances before the next selection is published, temporarily making
still-displayed tiles appear unselected. Rendering now uses the last published
`tileset.selectedTiles` until its replacement is committed. A regression uses
the actual installed SDK getter, advances its frame, and verifies that displayed
coverage stays visible until a completed empty selection releases it.

The first requestAnimationFrame timestamp can also precede the time at which
the initial opacity animation was set up. Unclamped elapsed time produced
negative building opacity in the live capture. Progress is now clamped to the
range zero to one, with regressions for an earlier frame timestamp and actual
browser opacity sampling.

The renderer previously tracked presentation by decoded tile content. The tile
cache can evict that content before a replacement is drawn. A displayed parent
could therefore disappear while its children started transparent. Zooming back
out to a coarse tile had the same gap when the finer content was already evicted.
Decoded content also becomes available before Deck has initialized its GPU layer.

The renderer now keeps presentation history on the tile headers, which survive
content eviction. It retains the actual previous GPU layer until the replacement
group is initialized, blocks partially initialized sibling groups, and switches
coverage together. A replacement for previously displayed geometry starts at full
layer opacity. New areas still fade in over 250 ms; resident tiles do not fade
again when the camera returns. Reduced-motion users skip the fade.

The retained layers are released when their replacements are ready or when their
coverage leaves selection without a replacement. Teardown cancels pending frame
work and tileset initialization. Retention is bounded to the current coverage;
this does not promise to keep every tile visited during an unlimited session in
memory.

## Loading work

The initial background manifest contains 27,632 tile headers. Constructing all of
them synchronously caused a measured 667 ms frame stall. Initialization now uses
the installed SDK's own tile constructors and yields between batches of at most
128 headers or approximately 4 ms. Traversal starts only after the complete tree
is ready. Tests compare hierarchy, transforms, bounds, URLs and statistics with
the installed SDK and exercise cancellation during initialization.

New GPU tile construction is limited to two models per animation frame. Cached
layers bypass this limit. Existing coverage remains visible while a replacement
group is staged. An individual model or texture upload is still indivisible in
the installed rendering SDK and can exceed a frame's budget.

An experiment that deferred individual texture uploads worsened measured FPS.
It was removed, including its prototype interception and queue. Texture pixels,
building geometry, identity, material colors and source assets are unchanged.

## Reproduce the measurements

Run the ordinary local app, then:

```sh
npm run benchmark:building-motion -- --output outputs/building-motion-audit/check --label check
```

For visual diagnostics, add `--video`. Recording and tile inspection add overhead;
use the default metrics-only run for FPS comparisons. The script uses a fresh,
headed Chromium session at 1280 × 800, device pixel ratio 1, and saves hardware
information, per-phase frame times, actual MapLibre render intervals, browser
errors, and a final screenshot. It does not refresh events or change saved user
browser preferences. The phases cover startup, the complete opening flight,
loading a new area, panning, rotation, zoom in/out, rapid camera changes and a
cached return.

Local measurements used the Apple M4 Metal renderer and Vite development mode.
FPS is environment-specific, not a production or mobile guarantee. Actual map
render FPS during movement is reported separately from requestAnimationFrame
callback FPS; callbacks alone do not prove that a map frame was drawn.

## Performance limits

Matched earlier startup runs reduced the largest observed stall from 667 ms to
316–350 ms with cooperative initialization. Earlier complete-flight measurements
reported 35–37 map FPS during the opening flight and approximately 55–60 during
the later movement phases. Later repeated runs were substantially slower: the
`coverage-only` report measured 17.4 FPS for the opening flight, 28.9 for panning,
22.4 for rotation, 45.9 for zooming in, 33.6 for zooming out, 36.7 for rapid
movement and 46.0 for the cached return. Its largest intro frame was 483 ms.

These results do **not** establish a consistent 60 FPS experience. Keep the full
reports under `outputs/building-motion-audit/`; do not select only the faster run
when assessing the result. A sampled intro CPU profile attributed about 2.5 s of
a 5.5 s capture to texture uploads. Remaining cold texture/model upload cost and
the variation between runs require further work before claiming end-to-end
smoothness. The previously recorded idle loader backlog (T099) is also not
declared resolved by this change.

Final metrics-only run after the selection and opacity fixes, without video or
tile inspection (`final-metrics-committed/report.json`):

| Phase               | Actual moving map FPS |
| ------------------- | --------------------: |
| Opening flight      |                  16.2 |
| Pan into a new area |                  33.1 |
| Rotation            |                  28.3 |
| Zoom in             |                  50.3 |
| Zoom out            |                  33.6 |
| Rapid movement      |                  31.2 |
| Cached return       |                  49.6 |

The opening flight's largest animation frame was 450 ms. The stationary
new-area loading phase also contained a 617 ms frame. These are local development
measurements with full local geometry; no production deployment was benchmarked.

## Regression coverage

The focused tests exercise the installed Tile3DLayer rendering and unload paths:
evicted parent replacement, zoom-out replacement, GPU readiness, atomic sibling
handoff, bounded model creation, independent fades, resident reuse, slow frames,
reduced motion, initialization parity and cancellation. Browser checks exercise
real dragging, rotation and zoom controls, cached reuse, intermediate fade values,
visible pixel contribution from both building layers, and camera projection
alignment. Compact fixture tests are separate from checks using full local
geometry.

The coverage-aware diagnostic initially recorded 97 disappearance/return events
while loading. After the committed-selection and opacity fixes, the
`committed-selection-diagnostic` recording reported zero disappearance/return
events, opacity regressions, model dropouts or browser errors. There were no
frames with zero drawable buildings during pan, rotation, zoom, rapid movement
or cached return. Empty frames during initial loading or a jump to an entirely
new area are reported separately, not relabeled as resident building dropouts.
The recording includes diagnostic overhead and is not the FPS benchmark.

Final validation passed: 47 focused unit tests, four full-geometry browser checks
together using headed hardware-accelerated Chromium, 11 compact-fixture
camera/intro checks, repository lint, code/document formatting, whitespace
checks, and fixture-backed production compilation. An earlier full-geometry
software-rendering attempt timed out at its 20-second startup-readiness gate;
the final hardware-backed suite passed all four checks in 44.5 seconds. The
fixture build is not a full production data/release gate.
