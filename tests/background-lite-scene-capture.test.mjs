import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MIXED_SCENE_CAMERA,
  validateMixedSceneCamera,
  relevantGeometryRequest,
  relevantGeometryConsole,
} from "../scripts/lib/background-lite-scene-capture.mjs";
const actual = {
  longitude: 103.8515235,
  latitude: 1.2902844,
  zoom: 17.2,
  bearing: 0,
  pitch: 45,
  minPitch: 45,
  maxPitch: 45,
};
test("mixed capture defaults to the actual app pitch and verifies full camera", () => {
  assert.equal(DEFAULT_MIXED_SCENE_CAMERA, "#17.2/1.2902844/103.8515235/0/45");
  assert.equal(
    validateMixedSceneCamera(DEFAULT_MIXED_SCENE_CAMERA, actual),
    actual,
  );
  assert.equal(
    validateMixedSceneCamera("#17.2/1.2902844/103.8515235/360/45", actual),
    actual,
  );
});
test("out-of-range pitch and silently reset/wrong camera fail before readiness", () => {
  assert.throws(
    () => validateMixedSceneCamera("#17.2/1.2902844/103.8515235/0/60", actual),
    /outside app range/,
  );
  for (const change of [
    { longitude: 103.857897 },
    { latitude: 1.285844 },
    { zoom: 15.3 },
    { bearing: -30 },
    { pitch: 44 },
  ])
    assert.throws(
      () =>
        validateMixedSceneCamera(DEFAULT_MIXED_SCENE_CAMERA, {
          ...actual,
          ...change,
        }),
      /differs/,
    );
  assert.throws(
    () => validateMixedSceneCamera("#17/NaN/103/0/45", actual),
    /must specify/,
  );
});
test("capture records local geometry/codec failures and ignores unrelated or remote requests", () => {
  const base = "http://localhost:4174",
    prefix = "/__background-lite-validation__/";
  for (const path of [
    prefix + "background/tileset.json",
    "/draco-worker.js",
    "/draco/draco_decoder.wasm",
    "/basis/basis_transcoder.js",
    "/poi-tiles/release/tile.b3dm?key=public",
    "/api/snapshot/assets/id/geometry/x.glb",
  ])
    assert.equal(relevantGeometryRequest(base + path, base, prefix), true);
  for (const url of [
    "https://elsewhere.test/tile.b3dm",
    base + "/api/location",
    base + "/favicon.ico",
  ])
    assert.equal(relevantGeometryRequest(url, base, prefix), false);
  for (const message of [
    "A 3D tile failed to load: unknown type <!do",
    "3DTileLoader invalid",
    "WebGL context lost",
    "draco decode failed",
  ])
    assert.equal(relevantGeometryConsole(message), true);
  assert.equal(relevantGeometryConsole("Geolocation access denied"), false);
});

test("missing or nonfinite actual camera fields cannot pass numeric comparisons", () => {
  for (const state of [
    null,
    {},
    { ...actual, zoom: NaN },
    { ...actual, longitude: Infinity },
    { ...actual, pitch: "45" },
    { ...actual, maxPitch: undefined },
  ])
    assert.throws(
      () => validateMixedSceneCamera(DEFAULT_MIXED_SCENE_CAMERA, state),
      /finite numeric fields/,
    );
});
