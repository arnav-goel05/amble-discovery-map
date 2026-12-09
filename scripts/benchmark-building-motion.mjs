import path from "node:path";
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 ? (args[i + 1] ?? fallback) : fallback;
};
const tag = option("label", "building-motion");
const baseUrl = option("url", "http://127.0.0.1:5173");
const record = process.argv.includes("--video");
const metricsOnly = !record && !process.argv.includes("--inspect-tiles");
const output =
  path.resolve(
    option(
      "output",
      `outputs/building-motion-audit/${new Date().toISOString().replaceAll(":", "")}`,
    ),
  ) + path.sep;
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: false });
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...(record
      ? { recordVideo: { dir: output, size: { width: 1280, height: 800 } } }
      : {}),
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(
    ({ metricsOnly }) => {
      localStorage.setItem("amble-feature-tour-complete-v1", "true");
      const audit = {
        phase: "startup",
        frames: [],
        renders: [],
        issues: [],
        tiles: [],
        models: new WeakMap(),
        contents: new WeakMap(),
        next: 1,
      };
      window.__buildingMotionAudit = audit;
      let previous = new Map(),
        last = performance.now(),
        histories = new Map(),
        residents = new Map(),
        mapBound = false;
      const sample = (now) => {
        const phase = audit.phase;
        const map = window._map;
        if (map && !mapBound) {
          mapBound = true;
          map.on("render", () =>
            audit.renders.push({
              time: performance.now(),
              phase: audit.phase,
              moving: map.isMoving(),
            }),
          );
        }
        const layers = map?.__deck?.layerManager?.getLayers() ?? [];
        const camera = map
          ? [...map.getCenter().toArray(), map.getZoom(), map.getBearing()]
              .map((v) => v.toFixed(5))
              .join(",")
          : "";
        const current = new Map();
        let selected = 0,
          models = 0,
          fading = 0;
        for (const layer of metricsOnly ? [] : layers) {
          if (!["buildings-3d", "event-venues-3d"].includes(layer.id)) continue;
          for (const child of layer.getSubLayers()) {
            const tile = child.props.tile;
            if (
              !tile ||
              !layer.filterSubLayer({
                layer: child,
                viewport: { id: tile.viewportIds[0] },
              })
            )
              continue;
            selected++;
            const drawable = child.state?.scenegraph ?? tile.content ?? tile;
            if (!audit.contents.has(drawable))
              audit.contents.set(drawable, audit.next++);
            const id = layer.id + ":" + audit.contents.get(drawable);
            const stableKey = layer.id + ":" + tile.id;
            const resident = residents.get(stableKey);
            if (resident && resident.id !== id && now - resident.time < 2000)
              audit.issues.push({
                kind: "rapid-content-reload",
                phase,
                id,
                now,
                age: now - resident.time,
              });
            residents.set(stableKey, { id, time: now });
            const ratio = child.props.opacity / layer.props.opacity;
            let count = 0,
              unready = 0;
            child.state?.scenegraph?.traverse?.((node) => {
              if (node.model) {
                count++;
                for (const uniform of Object.values(node.model.getUniforms()))
                  if (uniform?.loaded === false) unready++;
              }
            });
            models += count;
            if (unready && ratio > 0.01)
              audit.issues.push({
                kind: "unready-texture-visible",
                phase,
                id,
                now,
                ratio,
                unready,
              });
            const value = { ratio, count, tile };
            if (ratio > 0 && ratio < 0.999) fading++;
            const history = histories.get(id);
            if (
              !previous.has(id) &&
              history &&
              history.camera === camera &&
              !history.covered &&
              now - history.lastTime < 500
            )
              audit.issues.push({ kind: "selection-return", phase, id, now });
            histories.set(id, { camera, lastTime: now });
            const old = previous.get(id);
            if (old && ratio < old.ratio - 0.05)
              audit.issues.push({
                kind: "opacity-regression",
                phase,
                id,
                now,
                old: old.ratio,
                ratio,
              });
            if (old && old.count > 0 && count === 0)
              audit.issues.push({ kind: "model-dropout", phase, id, now });
            current.set(id, value);
          }
        }
        // A parent/child LOD swap is not a disappearance when another drawable
        // tile covers it. Keep this distinction out of the FPS-only hot path.
        for (const [id, old] of previous) {
          if (current.has(id)) continue;
          const ancestors = (tile, target) => {
            for (let parent = tile; parent; parent = parent.parent)
              if (parent === target) return true;
            return false;
          };
          const history = histories.get(id);
          if (history)
            history.covered = [...current.values()].some(
              (entry) =>
                entry.ratio > 0 &&
                entry.count > 0 &&
                (ancestors(entry.tile, old.tile) ||
                  ancestors(old.tile, entry.tile)),
            );
        }
        audit.frames.push({
          time: now,
          dt: now - last,
          phase,
          selected,
          models,
          fading,
          zoom: map?.getZoom(),
          bearing: map?.getBearing(),
          ready: document.body?.dataset.movementBuildingReadiness,
          pending: layers
            .filter((l) => ["buildings-3d", "event-venues-3d"].includes(l.id))
            .map((l) => l.state.tileset3d?._pendingCount ?? 0),
        });
        previous = current;
        last = now;
        if (audit.frames.length < 18000) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    },
    { metricsOnly },
  );
  await page.goto(baseUrl + "/#15.83/1.337615/103.889132/15/45");
  await page
    .getByRole("button", { name: "Let's explore", exact: true })
    .waitFor({ state: "visible", timeout: 30000 });
  const intro = page.getByRole("button", {
    name: "Let's explore",
    exact: true,
  });
  await page.evaluate(() => {
    window.__buildingMotionAudit.phase = "intro-flight";
  });
  if (await intro.isVisible()) await intro.click();
  await page.waitForFunction(
    () =>
      document.body.dataset.experienceIntro === "complete" &&
      !window._map.isMoving(),
    undefined,
    { timeout: 15_000 },
  );
  await page.evaluate(() => {
    window.__buildingMotionAudit.phase = "first-area-load";
  });
  await page.evaluate(() => {
    window._map.jumpTo({
      center: [103.889132, 1.337615],
      zoom: 15.83,
      bearing: 15,
    });
  });
  await page.waitForTimeout(8000);
  const phase = async (name, action) => {
    await page.evaluate((n) => (window.__buildingMotionAudit.phase = n), name);
    await action();
    await page.waitForTimeout(1000);
  };
  await phase("pan-new-area", () =>
    page.evaluate(() => {
      window._map.easeTo({ center: [103.884, 1.334], duration: 2500 });
    }),
  );
  await page.waitForTimeout(2500);
  await phase("rotate", () =>
    page.evaluate(() => {
      window._map.easeTo({ bearing: 165, duration: 2500 });
    }),
  );
  await page.waitForTimeout(2500);
  await phase("zoom-in", () =>
    page.evaluate(() => {
      window._map.easeTo({ zoom: 17.5, duration: 2500 });
    }),
  );
  await page.waitForTimeout(2500);
  await phase("zoom-out", () =>
    page.evaluate(() => {
      window._map.easeTo({ zoom: 15.3, duration: 2500 });
    }),
  );
  await page.waitForTimeout(2500);
  await phase("stress-load", async () => {
    for (let i = 0; i < 10; i++) {
      await page.evaluate((i) => {
        window._map.easeTo({
          center: i % 2 ? [103.884, 1.334] : [103.889132, 1.337615],
          zoom: i % 2 ? 16.8 : 15.4,
          duration: 500,
        });
      }, i);
      await page.waitForTimeout(650);
    }
  });
  await phase("return-cached", () =>
    page.evaluate(() => {
      window._map.easeTo({
        center: [103.889132, 1.337615],
        zoom: 15.83,
        bearing: 15,
        duration: 2500,
      });
    }),
  );
  await page.waitForTimeout(3000);
  const result = await page.evaluate(
    ({ metricsOnly }) => {
      const a = window.__buildingMotionAudit;
      const phases = {};
      for (const f of a.frames) (phases[f.phase] ??= []).push(f);
      const summaries = {};
      for (const [key, frames] of Object.entries(phases)) {
        const times = frames
          .map((f) => f.dt)
          .filter((t) => t > 0)
          .sort((a, b) => a - b);
        const q = (p) =>
          times[Math.min(times.length - 1, Math.floor(times.length * p))];
        const renderIntervals = a.renders.slice(1).flatMap((frame, i) => {
          const previous = a.renders[i];
          return previous.phase === key &&
            frame.phase === key &&
            previous.moving
            ? [frame.time - previous.time]
            : [];
        });
        summaries[key] = {
          movingMapFps: renderIntervals.length
            ? (1000 * renderIntervals.length) /
              renderIntervals.reduce((a, b) => a + b, 0)
            : null,
          movingMapFramesOver50Ms: renderIntervals.filter((dt) => dt > 50)
            .length,
          frames: times.length,
          fps: (1000 * times.length) / times.reduce((a, b) => a + b, 0),
          p50: q(0.5),
          p95: q(0.95),
          p99: q(0.99),
          over50: times.filter((t) => t > 50).length,
          max: times.at(-1),
          ...(!metricsOnly
            ? {
                fadingFrames: frames.filter((f) => f.fading > 0).length,
                zeroBuildingFrames: frames.filter((f) => f.selected === 0)
                  .length,
              }
            : {}),
        };
      }
      const c = document.querySelector(".maplibregl-canvas");
      const gl = c?.getContext("webgl2") ?? c?.getContext("webgl");
      const ext = gl?.getExtension("WEBGL_debug_renderer_info");
      return {
        summaries,
        issues: a.issues,
        frames: a.frames,
        renders: a.renders,
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
        devicePixelRatio,
        hardwareConcurrency: navigator.hardwareConcurrency,
      };
    },
    { metricsOnly },
  );
  result.errors = errors;
  result.measurement = {
    recordVideo: record,
    inspectTiles: !metricsOnly,
    frameTimingSource:
      "requestAnimationFrame and MapLibre render events while moving",
    viewport: { width: 1280, height: 800 },
    baseUrl,
  };
  await writeFile(output + "report.json", JSON.stringify(result, null, 2));
  await page.screenshot({ path: output + "end.png" });
  await context.close();
  console.log(
    JSON.stringify(
      {
        tag,
        record,
        renderer: result.renderer,
        summaries: result.summaries,
        issueCount: result.issues.length,
        issues: result.issues.slice(0, 12),
        errors,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}
