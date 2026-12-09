import test from "node:test";
import assert from "node:assert/strict";
import { installMapErrorReporting } from "../activity-scenes/map-error-reporting.js";

test("map resource reporting never reads raw errors and bounds warning volume and counters", () => {
  const listeners = new Map();
  const map = {
    on: (type, callback) => listeners.set(type, callback),
    once: (type, callback) => listeners.set(type, callback),
    off: (type, callback) => {
      if (listeners.get(type) === callback) listeners.delete(type);
    },
  };
  const body = { dataset: {} };
  const warnings = [];
  const dispose = installMapErrorReporting(map, {
    body,
    warn: (message) => warnings.push(message),
  });
  assert.equal(installMapErrorReporting(map, { body }), dispose);
  const event = {
    get error() {
      throw new Error("raw error must not be read");
    },
  };
  listeners.get("error")(event);
  listeners.get("error")(event);
  assert.equal(body.dataset.mapErrorCount, "2");
  assert.deepEqual(warnings, [
    "A map resource could not load. Reload to try again.",
  ]);
  body.dataset.mapErrorCount = "999999";
  listeners.get("error")(event);
  assert.equal(body.dataset.mapErrorCount, "999999");
  listeners.get("remove")();
  assert.equal(listeners.size, 0);
});
