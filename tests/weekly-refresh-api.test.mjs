import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { temporaryState } from "./helpers/baseline-fixtures.mjs";
const require = createRequire(import.meta.url);
const {
  weeklyRefreshApiPlugin,
} = require("../scripts/weekly-refresh-api-plugin.cjs");

test("local status reports configured coverage and excludes failed completions and private handoff data", () => {
  const state = temporaryState("weekly-status-");
  try {
    const statusRef = "runs/fixture/status.json";
    fs.mkdirSync(path.join(state.root, "runs/fixture"), { recursive: true });
    fs.writeFileSync(
      path.join(state.root, "latest.json"),
      JSON.stringify({ statusRef }),
    );
    fs.writeFileSync(
      path.join(state.root, statusRef),
      JSON.stringify({
        runId: "fixture",
        status: "blocked",
        complete: false,
        startedAt: "2026-11-14T00:00:00Z",
        completedAt: "2026-11-14T00:01:00Z",
        restaurants: {
          status: "partial",
          coverageTotal: 15,
          coverage: [{ complete: true, status: "failed" }],
        },
        resumeCommand: "private-command",
        publication: { handoffRef: "/private/path" },
        monitoring: { token: "private-fixture-key" },
      }),
    );
    let payload;
    const response = {
      setHeader() {},
      end(body) {
        payload = JSON.parse(body);
      },
    };
    weeklyRefreshApiPlugin({ outputRoot: state.root }).middleware(
      { url: "/api/weekly-refresh/status", method: "GET" },
      response,
      () => assert.fail("must handle status"),
    );
    assert.equal(response.statusCode, 200);
    assert.equal(payload.data.restaurants.coverageTotal, 15);
    assert.equal(payload.data.restaurants.coverageComplete, 0);
    assert.equal(JSON.stringify(payload).includes("private-"), false);
    assert.equal(JSON.stringify(payload).includes("/private"), false);
  } finally {
    state.cleanup();
  }
});
