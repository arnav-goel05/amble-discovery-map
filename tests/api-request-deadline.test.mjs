import assert from "node:assert/strict";
import test from "node:test";
import { requestJson } from "../activity-scenes/shared/api-client.js";
import { requestRestaurants } from "../activity-scenes/restaurants/restaurant-api.js";

const never = () => new Promise(() => {});
const envelope = {
  schemaVersion: "1.0",
  data: [],
  stale: false,
  fetchedAt: "2026-11-14T00:00:00Z",
};

test("a caller signal does not disable the shared fetch/body deadline", async () => {
  for (const fetchImpl of [never, async () => ({ ok: true, json: never })]) {
    const controller = new AbortController();
    await assert.rejects(
      requestJson("/test", {
        fetchImpl,
        signal: controller.signal,
        timeoutMs: 20,
      }),
      { code: "request_timeout" },
    );
    assert.equal(controller.signal.aborted, false);
  }
});

test("caller cancellation is distinct from timeout even when fetch ignores abort", async () => {
  const controller = new AbortController();
  const pending = requestJson("/test", {
    fetchImpl: never,
    signal: controller.signal,
    timeoutMs: 1000,
  });
  controller.abort();
  await assert.rejects(pending, { code: "request_cancelled" });
});

test("successful requests preserve the caller signal and envelope contract", async () => {
  const controller = new AbortController();
  const result = await requestJson("/test", {
    signal: controller.signal,
    timeoutMs: 20,
    fetchImpl: async (_, { signal }) => {
      assert.notEqual(signal, controller.signal);
      assert.equal(signal.aborted, false);
      return { ok: true, json: async () => envelope };
    },
  });
  assert.equal(result, envelope);
  assert.equal(controller.signal.aborted, false);
});

test("restaurant requests bound stalled response bodies and distinguish cancellation", async () => {
  await assert.rejects(
    requestRestaurants(async () => ({ ok: true, json: never }), "bbox", {
      timeoutMs: 20,
    }),
    { name: "TimeoutError" },
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    requestRestaurants(never, "bbox", { signal: controller.signal }),
    { name: "AbortError" },
  );
});
