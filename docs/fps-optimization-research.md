# Map FPS optimization research

Investigation: 9–10 December 2026, Singapore time. Local research and disposable
browser experiments only. Application code, geometry and provider settings are
unchanged. No deployment or commit.

## Evidence and version boundaries

The application pins deck.gl/luma.gl 8.5, loaders.gl 3.x and MapLibre 6.4.1.
Current upstream documentation often describes newer major versions; verify
proposed options against installed source before using them.

- [deck.gl's performance guide](https://deck.gl/docs/developer-guide/performance)
  identifies resource upload during layer updates and high device pixel ratios
  as potential costs. Stable layer data avoids unnecessary GPU regeneration.
- [The Tile3DLayer reference](https://deck.gl/docs/api-reference/geo-layers/tile-3d-layer)
  describes its scenegraph sublayers and tileset load options. Options documented
  for the separate 2D TileLayer are not automatically Tile3DLayer options.
- [MDN's WebGL guidance](https://developer.mozilla.org/en-US/docs/Web/API/WebGL_API/WebGL_best_practices)
  explains that texture uploads can flush rendering pipelines, and compressed
  textures reduce GPU memory and sampling bandwidth. Neither moving uploads to
  another callback nor immutable texture storage guarantees a speedup.
- [createImageBitmap](https://developer.mozilla.org/en-US/docs/Web/API/Window/createImageBitmap)
  supports image resizing. The tested pilot resized already decoded images, so it did not avoid the initial decode cost. Aspect ratio, image orientation, alpha and
  colour conversion must remain correct.

Installed-source checks constrain implementation:

1. `@loaders.gl/gltf/src/lib/parsers/parse-gltf.ts` invokes embedded image parsing
   with only `mimeType` and `basis` options. Simply adding top-level
   `loadOptions.imagebitmap.resizeWidth` is not a reliable resize implementation.
   The browser image loader already prefers ImageBitmap when supported.
2. `@loaders.gl/tiles/src/tileset/tile-3d.ts` awaits an optional `contentLoader`
   before marking content ready. This is a scoped seam for resizing decoded
   images before GPU model construction. Postprocessed glTF image source objects
   hold `.image`, and texture references point to those source objects. Resize
   each unique source once. The application's compatibility wrapper must
   explicitly forward the callback; its current option whitelist does not.
3. [luma.gl's 8.5 material parser](https://github.com/visgl/luma.gl/blob/8.5-release/modules/experimental/src/gltf/gltf-material-parser.js)
   creates Texture2D resources per material texture reference. A sharing cache
   requires reference counting because parser deletion owns those resources.
   Count actual duplication before undertaking this change.
4. The installed scheduler already rejects stale requests through negative
   priorities. Offscreen REPLACE siblings may still be needed to replace their
   parent safely. Blindly aborting every offscreen request risks coverage holes.
5. BasisU support exists in the installed glTF parser and compressed image path,
   but a KTX2 proposal still requires a real-tile transcode/upload/fallback pilot.
   JPEG/WebP file compression alone does not establish lower decoded GPU memory.

## Confirmed first-viewport construction defect

The existing cooperative initializer builds `this.root` in small batches. The
installed SDK then independently constructs `roots[viewport.id]` synchronously
inside `doUpdate()` when the first actual viewport is traversed. This duplicates
all 27,632 headers and bypasses cooperative initialization. Existing parity tests
covered the initial root, not this subsequent viewport traversal.

A blind reviewer reproduced the mechanism with the actual installed SDK and
WebMercatorViewport in `outputs/fps-research/probes/duplicate-hierarchy.mjs`.
A second probe, `probes/root-reuse.mjs`, prevented the primary rebuild while
keeping a second viewport independent. These use synthetic CPU data, not browser
FPS. Installed source: `node_modules/@loaders.gl/tiles/src/tileset/tileset-3d.ts`,
`doUpdate()` and `_destroy()`.

The highest priority fix is to give the primary viewport the fully initialized
root. Additional viewports need independent mutable traversal state and
cooperative construction. Destroy must release every distinct viewport tree
exactly once: the installed destructor only walks `this.root`; the existing
separate viewport trees survive that walk. Do not share one mutable tree across
simultaneous viewports.

## Measured Chrome results

After the user requested Chrome, testing reused one persistent Chrome tab.
A disposable Vite server on port 5178 transformed responses only; ordinary port
5173 and tracked application files were unchanged. Measurements used 1280 × 800,
DPR 1. Each cold pilot reloaded GPU models, with browser/network/disk caches
uncontrolled. They are not first-ever network download benchmarks.

Both control runs rebuilt the background hierarchy synchronously in **1,519 ms**
and **1,565 ms**. Both root-reuse pilots eliminated that rebuild and confirmed
`roots[primary] === root` for both building layers. Every pilot finished with
46 selected background tiles, 18 selected highlighted tiles, actual scenegraph
models, and zero pending loads. This confirms removal of the targeted long task;
it does not prove sustained 60 FPS throughout startup.

Fully loaded original-app rotation, reverse rotation, zoom and reverse zoom
measured **59.97–60.11 moving-map render-event FPS**, with largest observed rAF
gap 17.6 ms. This narrows the problem toward cold/new-area work rather than
establishing that all movement is slow. Render events are not compositor
presentation timestamps and are not a cross-device guarantee.

Observed loaded background textures were **capped at 128 pixels**;
resizing them to 128 again changed zero images. Highlighted GPU textures were
observed at up to **4096 × 4096**. The 2048-pixel pilot changed 35 image
occurrences from 354,382,791 to 103,911,424 pixels, approximately **70.7% fewer
pixels for those same resized occurrences**. Actual GPU texture uniforms showed
the 2048 cap. This is not measured GPU memory savings: formats, mipmaps,
duplication and resident sets affect allocation. Transfer bytes and original
decode costs were unchanged. Geometry and UVs were not rewritten.

The full camera-route pilot did **not** establish a consistent FPS improvement:

| Camera phase           | Original textures | 2048-pixel pilot |
| ---------------------- | ----------------: | ---------------: |
| Enter new area         |              49.9 |             39.3 |
| Rotate                 |              44.4 |             45.5 |
| Zoom in                |              43.1 |             46.2 |
| Zoom out               |              41.0 |             42.9 |
| Return to earlier area |              30.4 |             30.2 |

These are one sequential run per configuration, not repeated matched trials.
The largest render gap on return was 151.5 ms for control and 247.5 ms for the
pilot. Do not ship a quality reduction based on these results. Full-resolution
highlights remain the application default. Compression and better upload pacing
are candidates for preserving quality while reducing cold work, not proven fixes.

The numeric browser receipts are summarized in ignored
`outputs/fps-research/chrome-evidence-summary.json`. Disposable server and
response-only benchmark scripts are in the same folder. A screenshot of the
2048 pilot showed buildings rendered, but no matched closeup quality gate or
continuous pixel-coverage recording was completed.

## Blind review and rejected evidence

Three agents independently investigated source, primary documentation, and
measurement validity. The first two did not see the parent explanation or prior
performance reports before forming hypotheses. The third reviewed raw harnesses
and results without reading this report or the proposed explanation.

The results auditor caught fast short-intro repeats with zero selected buildings
and zero resized images. Those are excluded from efficacy conclusions, including
the apparent 40–49 FPS texture-cap repeats. The no-op background cap is likewise
not an improvement. Metrics-only `issues: []` does not prove absence of flicker.
Some early benchmarks used separate Chromium windows; subsequent user steering
switched testing to a persistent Chrome tab and left it open on ordinary port 5173. No continuous geometry, mobile or production release gate was run.

## Recommended implementation order

1. Fix viewport-root duplication and distinct-root destruction. Add a regression
   through actual `selectTiles()`, then exercise cancellation, multi-viewport
   isolation, camera alignment, visible building pixels and retained coverage.
2. Repair the performance harness so every efficacy comparison includes actual
   drawable geometry, matched cold/warm definitions, and a common complete
   loading interval. Record actual map FPS separately from rAF timings.
3. Profile individual cold models and textures in that harness. Test shared
   ownership only if duplicate texture references are counted; otherwise pilot
   GPU texture compression on one representative highlighted tile, preserving
   identity, geometry, colours, UVs and full-resolution source assets.
4. Test GPU initialization budgets and request pacing independently. Adopt a
   change only after repeated full-route results improve without delayed holes,
   extra readiness time, or a visual-quality regression. Keep T099 separate;
   these CBD pilots reaching pending zero do not resolve the earlier rapid-route
   backlog.

## Further experiments

Change one variable at a time; keep highlighted venue geometry and identity
unchanged.

| Experiment                                                      | Prediction                                  | Tradeoff and required check                                                                             |
| --------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Fresh GPU tile budget: 2 to 1 per frame                         | Shorter cold model initialization bursts    | May increase readiness time; retain previous coverage until replacement GPU models are ready.           |
| Highlighted texture compression pilot                           | Lower upload bandwidth with retained detail | Verify exact installed codec path on one real tile; preserve originals and check fixed-camera closeups. |
| Background screen-space error: 8, 12, 16; highlighted remains 4 | Fewer selected models and draw calls        | Lower geometry detail; inspect silhouettes and coverage before considering adaptive movement detail.    |
| Request concurrency: 12, 6, 3                                   | Fewer simultaneous decode/upload arrivals   | Slower loading; network concurrency is not a strict GPU initialization budget.                          |
| Desktop background cache: 192 MB to 384 MB                      | Fewer reuploads on cached return trips      | More memory, no expected first-entry benefit; retained GPU fallbacks may be outside SDK accounting.     |
| Antialiasing/pixel-ratio diagnostic                             | Better steady FPS if fill rate dominates    | Visible quality loss; compare DPR 1 and 2 separately and do not silently lower quality.                 |

A decoded-image cap does not reduce bytes transferred. An offline derivative can
reduce both transfer and upload cost, but requires separate artifact verification.
Texture sharing and KTX2 are larger follow-up candidates if simpler experiments
do not address the measured bottleneck.

## Measurement and acceptance

- Alternate baseline and variant runs using the same browser, native GPU,
  viewport, device pixel ratio, camera path and explicitly defined cache state.
  Run GPU benchmarks sequentially. Keep video and heavy diagnostic inspection
  separate from the primary timing comparison.
- Separate initial startup, intro flight, new-area entry, steady navigation and
  cached return. Report moving-map render FPS, p95/p99 frame duration, maximum
  stall, time until usable coverage and pending requests after movement settles.
- Repeat promising comparisons at least three times per variant. Require a
  consistent reduction in the targeted frame-time metric beyond baseline noise,
  without a material readiness-time or steady-navigation regression. Report
  distributions and unresolved outliers instead of claiming universal 60 FPS.
- Keep loaded buildings visible; require no disappearance/return events, opacity
  regressions, replacement holes, browser errors or model dropouts. Confirm
  highlighted venues still contribute visible pixels and align with the map.
- Reject a change that only moves a stall outside the measured interval. Label
  any longer startup wait, reduced detail or higher memory as a tradeoff.

Final independent review checked the numeric summary against these conclusions
and reviewed viewport ownership/destruction correctness. It found no correctness
blocker in the proposed order. The summary preserves per-layer primary-root
receipts, but remains a transcription of live browser results rather than a raw
trace. Root-reuse end-to-end FPS efficacy remains provisional until T107 passes.
