#!/usr/bin/env node
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  configIdentity,
  defaultRunCommand,
  exactEventContinuation,
  executionLimits,
  runEventCommands,
  runRestaurantCommand,
  safeRunId,
} from "./lib/weekly-refresh-control.mjs";
import { createWeeklyReleaseHandoff } from "./lib/weekly-refresh-handoff.mjs";
import { validateWeeklyConfig } from "./lib/weekly-refresh-config.mjs";
import { buildOperationsCostReport } from "./lib/operation-cost-report.mjs";
export { validateWeeklyConfig } from "./lib/weekly-refresh-config.mjs";
export { parseLastJson } from "./lib/weekly-refresh-control.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const atomicJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
};

function persistCostReport({
  collectCostReport,
  root,
  env,
  now,
  runDirectory,
  runId,
}) {
  try {
    const report = collectCostReport({ root, env, now: now().getTime() });
    if (report?.mode !== "read-only-local-report")
      return { status: "unavailable" };
    atomicJson(path.join(runDirectory, "cost-report.json"), report);
    return { status: "available", reportRef: `runs/${runId}/cost-report.json` };
  } catch {
    return { status: "unavailable" };
  }
}

function loadResume(outputRoot, resumeRunId, config) {
  if (!safeRunId(resumeRunId))
    throw new Error("Invalid weekly resume identity");
  const status = JSON.parse(
    fs.readFileSync(
      path.join(outputRoot, "runs", resumeRunId, "status.json"),
      "utf8",
    ),
  );
  if (
    status.runId !== resumeRunId ||
    status.status !== "blocked" ||
    status.configIdentity !== configIdentity(config) ||
    !status.resume
  )
    throw new Error(
      "Only a blocked run with unchanged configuration can be explicitly resumed",
    );
  if (!safeRunId(status.resume.runId))
    throw new Error("Invalid saved pipeline run identity");
  if (status.resume.domain === "events") {
    status.resume.command = exactEventContinuation({
      runId: status.resume.runId,
      next: {
        command: `npm run event-pipeline -- advance --run ${status.resume.runId}`,
      },
    });
  } else if (
    status.resume.domain !== "restaurants" ||
    !config.restaurants.coverage.some(
      ({ id }) => id === status.resume.coverageId,
    )
  )
    throw new Error("Invalid saved resume domain or restaurant coverage");
  return status;
}

export function runWeeklyRefresh({
  root = ROOT,
  config = JSON.parse(
    fs.readFileSync(path.join(root, "data/weekly-refresh-config.json"), "utf8"),
  ),
  invoke = defaultRunCommand,
  now = () => new Date(),
  clock = Date.now,
  env = process.env,
  resumeRunId = null,
  retryUnavailable = false,
  scheduled = false,
  createHandoff = createWeeklyReleaseHandoff,
  collectCostReport = buildOperationsCostReport,
} = {}) {
  validateWeeklyConfig(config);
  if (retryUnavailable && !resumeRunId)
    throw new Error(
      "--retry-unavailable requires an explicit blocked-run resume",
    );
  if (config.enabled === false)
    return {
      schemaVersion: "1.0",
      complete: true,
      terminal: true,
      status: "disabled",
      reasonCode: "weekly_refresh_disabled",
      events: { status: "skipped" },
      restaurants: { status: "skipped", coverage: [] },
    };
  const outputRoot = path.resolve(
    env.WEEKLY_REFRESH_OUTPUT_ROOT || path.join(root, "outputs/weekly-refresh"),
  );
  if (scheduled && (resumeRunId || retryUnavailable))
    throw new Error(
      "Scheduled runs cannot automatically resume a blocked pipeline",
    );
  const latestPath = path.join(outputRoot, "latest.json");
  if (scheduled && fs.existsSync(latestPath)) {
    const latest = JSON.parse(fs.readFileSync(latestPath, "utf8"));
    if (["blocked", "release_failed", "partial"].includes(latest.status))
      return {
        schemaVersion: "1.0",
        complete: false,
        terminal: true,
        status: "blocked",
        reasonCode: "previous_run_requires_attention",
        previousRunId: latest.runId,
      };
  }
  const previous = resumeRunId
    ? loadResume(outputRoot, resumeRunId, config)
    : null;
  const lockPath = path.join(outputRoot, ".lock");
  fs.mkdirSync(outputRoot, { recursive: true });
  let lock;
  try {
    lock = fs.openSync(lockPath, "wx");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return {
      schemaVersion: "1.0",
      complete: false,
      terminal: true,
      status: "overlap_rejected",
      reasonCode: "weekly_refresh_locked",
    };
  }
  const startedAt = now().toISOString();
  const runId =
    previous?.runId ??
    `${startedAt.replace(/[-:.]/g, "")}-${randomUUID().slice(0, 8)}`;
  const runDirectory = path.join(outputRoot, "runs", runId);
  const limits = executionLimits(config);
  const deadline = clock() + limits.workflowTimeoutMs;
  const status = {
    schemaVersion: "1.0",
    runId,
    startedAt: previous?.startedAt ?? startedAt,
    resumedAt: previous ? startedAt : null,
    resumeCount: (previous?.resumeCount ?? 0) + (previous ? 1 : 0),
    completedAt: null,
    complete: false,
    terminal: false,
    status: "running",
    configIdentity: configIdentity(config),
    events:
      previous?.resume.domain === "restaurants"
        ? previous.events
        : { status: "pending" },
    restaurants: {
      status: "pending",
      coverageTotal: config.restaurants.coverage.length,
      coverage:
        previous?.resume.domain === "restaurants"
          ? previous.restaurants.coverage.filter(
              (item) =>
                item.complete && ["success", "complete"].includes(item.status),
            )
          : [],
    },
    publication: { status: "not_released" },
    resume: null,
  };
  const persist = () => {
    atomicJson(path.join(runDirectory, "status.json"), status);
    atomicJson(path.join(outputRoot, "latest.json"), {
      schemaVersion: "1.0",
      runId,
      status: status.status,
      complete: status.complete,
      statusRef: `runs/${runId}/status.json`,
    });
  };
  const run = (command) => {
    const remaining = deadline - clock();
    if (remaining <= 0) {
      const error = new Error("Weekly workflow deadline exceeded");
      error.code = "weekly_deadline_exceeded";
      throw error;
    }
    return invoke({
      ...command,
      cwd: root,
      env,
      timeoutMs: Math.min(limits.commandTimeoutMs, remaining),
      maxOutputBytes: limits.maxOutputBytes,
    });
  };
  try {
    fs.writeFileSync(
      lock,
      `${JSON.stringify({ schemaVersion: "1.0", runId, startedAt, owner: { host: os.hostname(), pid: process.pid } })}\n`,
    );
    fs.closeSync(lock);
    lock = null;
    persist();
    if (previous?.resume.domain !== "restaurants")
      status.events = runEventCommands({
        config,
        run,
        initialCommand:
          previous?.resume.domain === "events" ? previous.resume.command : null,
      });
    if (status.events.status === "blocked") {
      status.status = "blocked";
      status.reasonCode = status.events.reasonCode;
      status.resume = status.events.resume;
      status.restaurants.status = "skipped";
    } else if (status.events.complete && status.events.status === "partial") {
      status.status = "stale";
      status.complete = true;
      status.events.publicationStatus = "stale";
      status.restaurants = {
        status: "skipped",
        coverageTotal: config.restaurants.coverage.length,
        coverage: [],
        reasonCode: "event_snapshot_stale",
      };
    } else if (!status.events.complete || status.events.status !== "success") {
      status.status = "release_failed";
      status.reasonCode = status.events.reasonCode;
      status.events.publicationStatus = "release_failed";
      status.restaurants = {
        status: "skipped",
        coverageTotal: config.restaurants.coverage.length,
        coverage: [],
        reasonCode: "event_release_failed",
      };
    } else {
      for (const coverage of config.restaurants.coverage) {
        if (status.restaurants.coverage.some((item) => item.id === coverage.id))
          continue;
        const result = runRestaurantCommand({
          config,
          coverage,
          run,
          resume:
            previous?.resume.domain === "restaurants" &&
            previous.resume.coverageId === coverage.id
              ? previous.resume
              : null,
          retryUnavailable,
        });
        status.restaurants.coverage.push(result);
        if (
          !result.complete ||
          !["success", "complete"].includes(result.status)
        ) {
          status.status = result.status === "blocked" ? "blocked" : "partial";
          status.reasonCode = result.reasonCode;
          status.resume = result.resume ?? null;
          break;
        }
      }
      status.restaurants.status =
        status.restaurants.coverage.length ===
          config.restaurants.coverage.length &&
        status.restaurants.coverage.every(
          (item) =>
            item.complete && ["success", "complete"].includes(item.status),
        )
          ? "success"
          : "partial";
      if (status.restaurants.status === "success") {
        const handoff = createHandoff({
          root,
          env,
          events: status.events,
          now,
        });
        atomicJson(path.join(runDirectory, "release-handoff.json"), handoff);
        status.publication = {
          status: "awaiting_explicit_release",
          snapshotId: handoff.snapshotId,
          handoffRef: `runs/${runId}/release-handoff.json`,
        };
        status.complete = true;
        status.status = "success";
      }
    }
  } catch (error) {
    status.status = "release_failed";
    status.reasonCode = /^[A-Za-z0-9_]+$/.test(error.code || "")
      ? error.code
      : "weekly_refresh_failed";
    status.error = {
      code: status.reasonCode,
      message:
        "Weekly refresh stopped; inspect the private stage evidence before starting again.",
    };
    if (status.events.status === "pending")
      status.events = {
        status: "failed",
        complete: false,
        reasonCode: status.reasonCode,
      };
    if (status.restaurants.status === "pending")
      status.restaurants.status = "skipped";
  } finally {
    status.terminal = true;
    status.completedAt = now().toISOString();
    // Monitoring is advisory: it cannot admit, stop, or change provider work.
    status.monitoring = persistCostReport({
      collectCostReport,
      root,
      env,
      now,
      runDirectory,
      runId,
    });
    if (status.resume)
      status.resumeCommand = `npm run weekly:refresh -- --resume ${runId}`;
    try {
      persist();
    } finally {
      if (lock !== null) fs.closeSync(lock);
      fs.rmSync(lockPath, { force: true });
    }
  }
  return status;
}

export function parseWeeklyArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--resume" && safeRunId(argv[index + 1]))
      options.resumeRunId = argv[++index];
    else if (argv[index] === "--retry-unavailable")
      options.retryUnavailable = true;
    else if (argv[index] === "--scheduled") options.scheduled = true;
    else
      throw new Error(
        "Usage: npm run weekly:refresh [-- --scheduled | --resume <weekly-run-id> [--retry-unavailable]]",
      );
  }
  if (options.retryUnavailable && !options.resumeRunId)
    throw new Error("--retry-unavailable requires --resume");
  if (options.scheduled && options.resumeRunId)
    throw new Error("Scheduled runs cannot resume automatically");
  return options;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try {
    const result = runWeeklyRefresh(parseWeeklyArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.complete
      ? 0
      : result.status === "overlap_rejected"
        ? 4
        : result.status === "blocked"
          ? 5
          : 1;
  } catch {
    process.stderr.write(
      "Weekly refresh could not start; check the configuration and explicit resume identity.\n",
    );
    process.exitCode = 1;
  }
}
