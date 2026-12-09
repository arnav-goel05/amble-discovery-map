import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  runWeeklyRefresh as runWeeklyRefreshImpl,
  parseWeeklyArgs,
  validateWeeklyConfig,
} from "../scripts/run-weekly-refresh.mjs";

const runWeeklyRefresh = (options) =>
  runWeeklyRefreshImpl({
    collectCostReport: () => ({ mode: "read-only-local-report" }),
    createHandoff: () => ({
      schemaVersion: "1.0",
      snapshotId: "fixture",
      status: "awaiting_explicit_release",
    }),
    ...options,
  });

test("disabled weekly refresh skips all pipeline commands", () => {
  let invoked = false;
  const result = runWeeklyRefresh({
    config: { ...config, enabled: false },
    invoke: () => {
      invoked = true;
      throw new Error("must not run");
    },
  });
  assert.equal(result.complete, true);
  assert.equal(result.status, "disabled");
  assert.equal(result.reasonCode, "weekly_refresh_disabled");
  assert.equal(result.events.status, "skipped");
  assert.equal(result.restaurants.status, "skipped");
  assert.equal(invoked, false);
});

const config = {
  schemaVersion: "1.0",
  timezone: "Asia/Singapore",
  event: {
    command: ["npm", "run", "event-pipeline", "--", "start"],
    maximumContinuations: 5,
  },
  restaurants: {
    command: ["npm", "run", "restaurant-pipeline", "--", "start"],
    maximumContinuationsPerCoverage: 2,
    coverage: [
      { id: "west", bbox: "1.2,103.7,1.3,103.8" },
      { id: "east", bbox: "1.2,103.8,1.3,103.9" },
    ],
  },
};
const temp = () =>
  fs.mkdtempSync(path.join(os.tmpdir(), "weekly-refresh-test-"));
const response = (payload, status = 0) => ({
  status,
  stdout: JSON.stringify(payload),
  stderr: "",
});

test("weekly refresh owns one lock and rejects an overlapping invocation", () => {
  const root = temp();
  const output = path.join(root, "runtime");
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, ".lock"), "busy");
  const result = runWeeklyRefresh({
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: output },
  });
  assert.equal(result.status, "overlap_rejected");
  assert.equal(fs.readFileSync(path.join(output, ".lock"), "utf8"), "busy");
});

test("weekly refresh follows the exact event continuation before every configured restaurant coverage", () => {
  const root = temp();
  const calls = [];
  let event = 0;
  const invoke = (call) => {
    calls.push(call);
    if (call.domain === "events")
      return event++ === 0
        ? response(
            {
              runId: "event-1",
              status: "pending",
              complete: false,
              next: {
                command: "npm run event-pipeline -- advance --run event-1",
              },
            },
            3,
          )
        : response({ runId: "event-1", status: "success", complete: true });
    return response({
      runId: `restaurant-${call.coverageId}`,
      status: "complete",
      complete: true,
    });
  };
  const result = runWeeklyRefresh({
    root,
    config,
    invoke,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
  });
  assert.equal(result.complete, true);
  assert.deepEqual(
    calls.map(({ domain, coverageId }) => [domain, coverageId || null]),
    [
      ["events", null],
      ["events", null],
      ["restaurants", "west"],
      ["restaurants", "east"],
    ],
  );
  assert.deepEqual(calls[1].args, [
    "run",
    "event-pipeline",
    "--",
    "advance",
    "--run",
    "event-1",
  ]);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(root, "runtime/latest.json"), "utf8"))
      .status,
    "success",
  );
});

test("a completed partial event run is terminally stale and skips restaurant mutation", () => {
  const root = temp();
  const calls = [];
  const result = runWeeklyRefresh({
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
    invoke: (call) => {
      calls.push(call);
      return response({
        runId: "event-partial",
        status: "partial",
        complete: true,
      });
    },
  });
  assert.equal(result.complete, true);
  assert.equal(result.status, "stale");
  assert.equal(result.events.publicationStatus, "stale");
  assert.equal(result.restaurants.status, "skipped");
  assert.equal(calls.length, 1);
});

test("an event release failure is distinct from a stale preserved snapshot", () => {
  const root = temp();
  const result = runWeeklyRefresh({
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
    invoke: () =>
      response({ runId: "event-failed", status: "failed", complete: true }, 1),
  });
  assert.equal(result.complete, false);
  assert.equal(result.status, "release_failed");
  assert.equal(result.events.publicationStatus, "release_failed");
  assert.equal(result.restaurants.reasonCode, "event_release_failed");
});

test("restaurant continuation stops without retry and can be explicitly resumed", () => {
  const root = temp();
  let west = 0;
  const options = {
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
    invoke: (call) => {
      if (call.domain === "events")
        return response({
          runId: "event-ok",
          status: "success",
          complete: true,
        });
      if (call.coverageId === "west" && west++ === 0)
        return response(
          { runId: "west-1", status: "continuation_required", complete: false },
          3,
        );
      if (call.coverageId === "west")
        return response({
          runId: "west-1",
          status: "complete",
          complete: true,
        });
      return response(
        { runId: "east-1", status: "failed", complete: false },
        1,
      );
    },
  };
  const result = runWeeklyRefresh(options);
  assert.equal(result.status, "blocked");
  assert.equal(result.restaurants.coverage.length, 1);
  assert.equal(result.restaurants.coverage[0].attempts.length, 1);
  const resumed = runWeeklyRefresh({ ...options, resumeRunId: result.runId });
  assert.equal(resumed.status, "partial");
  assert.equal(resumed.restaurants.coverage.length, 2);
  assert.equal(resumed.resumeCount, 1);
  assert.ok(
    fs.existsSync(path.join(root, "runtime/runs", result.runId, "status.json")),
  );
  assert.equal(fs.existsSync(path.join(root, "runtime/.lock")), false);
});

test("checked-in coverage remains bounded and non-overlapping by identity", () => {
  const checkedIn = JSON.parse(
    fs.readFileSync(
      new URL("../data/weekly-refresh-config.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(validateWeeklyConfig(checkedIn), checkedIn);
  assert.equal(
    new Set(checkedIn.restaurants.coverage.map(({ id }) => id)).size,
    checkedIn.restaurants.coverage.length,
  );
  assert.equal(checkedIn.restaurants.coverage.length, 15);
});

test("nonzero event exits and unsuccessful complete restaurant payloads cannot claim success", () => {
  for (const domain of ["events", "restaurants"]) {
    const root = temp();
    const result = runWeeklyRefresh({
      root,
      config,
      env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
      invoke: (call) =>
        call.domain === domain
          ? response(
              {
                runId: "failed-run",
                complete: true,
                status: domain === "events" ? "success" : "failed",
              },
              domain === "events" ? 1 : 0,
            )
          : response({ runId: "event-ok", complete: true, status: "success" }),
    });
    assert.equal(result.complete, false);
    assert.notEqual(result.status, "success");
    assert.equal(result.publication.status, "not_released");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("intervention stops immediately and explicit resume retains event run identity", () => {
  const root = temp();
  const calls = [];
  const options = {
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
    invoke: (call) => {
      calls.push(call);
      return response(
        {
          runId: "event-review",
          status: "pending",
          complete: false,
          intervention: { type: "ambiguous_venue" },
          next: {
            command: "npm run event-pipeline -- advance --run event-review",
          },
        },
        3,
      );
    },
  };
  const stopped = runWeeklyRefresh(options);
  assert.equal(stopped.status, "blocked");
  assert.equal(calls.length, 1);
  assert.equal(stopped.reasonCode, "event_intervention_required");
  const resumed = runWeeklyRefresh({
    ...options,
    resumeRunId: stopped.runId,
    invoke: (call) => {
      calls.push(call);
      return response({
        runId: call.domain === "events" ? "event-review" : "restaurant-ok",
        complete: true,
        status: "success",
      });
    },
  });
  assert.deepEqual(calls[1].args, [
    "run",
    "event-pipeline",
    "--",
    "advance",
    "--run",
    "event-review",
  ]);
  assert.equal(resumed.status, "success");
  assert.equal(resumed.resumeCount, 1);
  assert.equal(resumed.publication.status, "awaiting_explicit_release");
  assert.ok(
    fs.existsSync(
      path.join(root, "runtime/runs", stopped.runId, "release-handoff.json"),
    ),
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("identical no-progress continuations stop and changed-run commands are rejected", () => {
  for (const changedIdentity of [false, true]) {
    const root = temp();
    let calls = 0;
    const result = runWeeklyRefresh({
      root,
      config,
      env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
      invoke: () => {
        calls++;
        return response(
          {
            runId: "event-one",
            complete: false,
            status: "pending",
            next: {
              command: `npm run event-pipeline -- advance --run ${changedIdentity ? "event-two" : "event-one"}`,
            },
          },
          3,
        );
      },
    });
    assert.equal(result.status, "blocked");
    assert.equal(
      result.reasonCode,
      changedIdentity ? "event_continuation_invalid" : "event_no_progress",
    );
    assert.equal(calls, changedIdentity ? 1 : 2);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("child exceptions persist terminal status and clear the lock without exposing error text", () => {
  const root = temp();
  const outputRoot = path.join(root, "runtime");
  const result = runWeeklyRefresh({
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: outputRoot },
    invoke: () => {
      throw new Error("token=private-fixture-value");
    },
  });
  const latest = JSON.parse(
    fs.readFileSync(path.join(outputRoot, "latest.json")),
  );
  const report = JSON.parse(
    fs.readFileSync(path.join(outputRoot, latest.statusRef)),
  );
  assert.equal(report.status, "release_failed");
  assert.equal(report.terminal, true);
  assert.equal(report.events.status, "failed");
  assert.equal(report.restaurants.status, "skipped");
  assert.ok(result.completedAt);
  assert.equal(JSON.stringify(report).includes("private-fixture-value"), false);
  assert.equal(fs.existsSync(path.join(outputRoot, ".lock")), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("timeouts and output limits stop without invoking another command", () => {
  for (const code of ["ETIMEDOUT", "ENOBUFS"]) {
    const root = temp();
    let calls = 0;
    const result = runWeeklyRefresh({
      root,
      config,
      env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
      invoke: (call) => {
        calls++;
        assert.ok(call.timeoutMs > 0);
        assert.ok(call.maxOutputBytes > 0);
        return { status: 1, stdout: "", stderr: "", errorCode: code };
      },
    });
    assert.equal(result.status, "release_failed");
    assert.equal(
      result.events.reasonCode,
      code === "ETIMEDOUT" ? "command_timeout" : "command_output_limit",
    );
    assert.equal(calls, 1);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("workflow deadline prevents a later invocation", () => {
  const root = temp();
  let tick = 0;
  let calls = 0;
  const result = runWeeklyRefresh({
    root,
    config: { ...config, execution: { workflowTimeoutMs: 10 } },
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
    clock: () => tick++ * 20,
    invoke: () => {
      calls++;
      throw new Error("must not invoke");
    },
  });
  assert.equal(result.reasonCode, "weekly_deadline_exceeded");
  assert.equal(calls, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test("scheduled runs do not restart an unresolved blocked run", () => {
  const root = temp();
  const outputRoot = path.join(root, "runtime");
  fs.mkdirSync(outputRoot);
  fs.writeFileSync(
    path.join(outputRoot, "latest.json"),
    JSON.stringify({ runId: "previous", status: "blocked" }),
  );
  const result = runWeeklyRefresh({
    root,
    config,
    scheduled: true,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: outputRoot },
    invoke: () => {
      throw new Error("must not invoke");
    },
  });
  assert.equal(result.reasonCode, "previous_run_requires_attention");
  assert.equal(result.previousRunId, "previous");
  fs.rmSync(root, { recursive: true, force: true });
});

test("resume rejects changed configuration and only explicitly requests unavailable retries", () => {
  const root = temp();
  const calls = [];
  const options = {
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
    invoke: (call) => {
      calls.push(call);
      return response(
        {
          runId: call.domain === "events" ? "event-ok" : "restaurant-review",
          status:
            call.domain === "events" ? "success" : "continuation_required",
          complete: call.domain === "events",
        },
        call.domain === "events" ? 0 : 3,
      );
    },
  };
  const stopped = runWeeklyRefresh(options);
  assert.equal(stopped.status, "blocked");
  assert.throws(
    () =>
      runWeeklyRefresh({
        ...options,
        resumeRunId: stopped.runId,
        config: {
          ...config,
          event: { ...config.event, maximumContinuations: 6 },
        },
      }),
    /unchanged configuration/,
  );
  runWeeklyRefresh({
    ...options,
    resumeRunId: stopped.runId,
    retryUnavailable: true,
  });
  assert.equal(calls.at(-1).domain, "restaurants");
  assert.ok(calls.at(-1).args.includes("--retry-unavailable"));
  assert.equal(calls[1].args.includes("--retry-unavailable"), false);
  assert.throws(() => parseWeeklyArgs(["--retry-unavailable"]), /requires/);
  assert.throws(() => parseWeeklyArgs(["--resume", "../escape"]), /Usage/);
  assert.throws(
    () => parseWeeklyArgs(["--scheduled", "--resume", stopped.runId]),
    /cannot resume/,
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("invalid local publication handoff cannot claim production release or overall success", () => {
  const root = temp();
  const result = runWeeklyRefreshImpl({
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
    invoke: (call) =>
      response({
        runId: call.domain === "events" ? "event-ok" : "restaurant-ok",
        complete: true,
        status: "success",
      }),
  });
  assert.equal(result.status, "release_failed");
  assert.equal(result.publication.status, "not_released");
  assert.equal(
    fs.existsSync(
      path.join(root, "runtime/runs", result.runId, "release-handoff.json"),
    ),
    false,
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("cost monitoring persists a private report and never changes pipeline admission", () => {
  const root = temp();
  const options = {
    root,
    config,
    env: { WEEKLY_REFRESH_OUTPUT_ROOT: path.join(root, "runtime") },
    invoke: () =>
      response({ runId: "stage-ok", complete: true, status: "success" }),
  };
  const report = {
    mode: "read-only-local-report",
    observations: [],
    alerts: [],
  };
  const successful = runWeeklyRefresh({
    ...options,
    collectCostReport: () => report,
  });
  assert.equal(successful.status, "success");
  assert.equal(successful.monitoring.status, "available");
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(
        path.join(root, "runtime", successful.monitoring.reportRef),
        "utf8",
      ),
    ),
    report,
  );
  const unavailable = runWeeklyRefresh({
    ...options,
    collectCostReport: () => {
      throw new Error("private-input-path");
    },
  });
  assert.equal(unavailable.status, "success");
  assert.deepEqual(unavailable.monitoring, { status: "unavailable" });
  assert.equal(
    JSON.stringify(unavailable).includes("private-input-path"),
    false,
  );
  fs.rmSync(root, { recursive: true, force: true });
});
