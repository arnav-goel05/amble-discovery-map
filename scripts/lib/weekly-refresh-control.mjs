import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

export const safeRunId = (value) =>
  typeof value === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9._+:-]{0,199}$/.test(value);

export function parseLastJson(value) {
  const text = String(value || "").trim();
  for (
    let index = text.lastIndexOf("{");
    index >= 0;
    index = text.lastIndexOf("{", index - 1)
  ) {
    try {
      return JSON.parse(text.slice(index));
    } catch {}
  }
  return null;
}

export const configIdentity = (config) =>
  createHash("sha256").update(JSON.stringify(config)).digest("hex");

export function executionLimits(config) {
  const values = {
    commandTimeoutMs: config.execution?.commandTimeoutMs ?? 30 * 60_000,
    workflowTimeoutMs: config.execution?.workflowTimeoutMs ?? 2 * 60 * 60_000,
    maxOutputBytes: config.execution?.maxOutputBytes ?? 16 * 1024 * 1024,
  };
  for (const [key, value] of Object.entries(values)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
      throw new Error(`Invalid weekly execution limit: ${key}`);
  }
  return values;
}

export function defaultRunCommand({
  command,
  args,
  cwd,
  env,
  timeoutMs,
  maxOutputBytes,
}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    shell: false,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: maxOutputBytes,
    detached: process.platform !== "win32",
  });
  if (
    (result.error || result.signal) &&
    result.pid &&
    process.platform !== "win32"
  ) {
    // npm launches a pipeline child. Stop its process group as well on timeout.
    try {
      process.kill(-result.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  return {
    status: Number.isInteger(result.status) ? result.status : 1,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    signal: result.signal || null,
    errorCode: result.error?.code ?? null,
  };
}

export function exactEventContinuation(
  payload,
  expectedRunId = payload?.runId,
) {
  const match =
    typeof payload?.next?.command === "string" &&
    payload.next.command.match(
      /^npm run event-pipeline -- advance --run ([A-Za-z0-9._+:\-]+)$/,
    );
  if (!match || !safeRunId(expectedRunId) || match[1] !== expectedRunId)
    throw new Error(
      "Event pipeline returned an invalid or changed-run continuation",
    );
  return {
    command: "npm",
    args: ["run", "event-pipeline", "--", "advance", "--run", match[1]],
  };
}

const progressIdentity = (payload) =>
  JSON.stringify({
    runId: payload?.runId,
    status: payload?.status,
    next: payload?.next,
    executed: payload?.executed,
    progress: payload?.progress,
    stageCounts: payload?.stageCounts,
  });

export function summarizeCommand(result) {
  const payload = parseLastJson(result.stdout);
  const errorCode =
    result.errorCode === "ETIMEDOUT"
      ? "command_timeout"
      : result.errorCode === "ENOBUFS"
        ? "command_output_limit"
        : result.errorCode || (result.signal ? "command_signalled" : null);
  return {
    exitCode: result.status,
    runId: safeRunId(payload?.runId) ? payload.runId : null,
    complete: payload?.complete === true && result.status === 0 && !errorCode,
    status: errorCode ? "failed" : payload?.status || "failed",
    reasonCode:
      errorCode ||
      (result.status !== 0 && result.status !== 3 ? "command_failed" : null),
    payload,
  };
}

const stopped = (summary, reasonCode, resume = null) => ({
  ...summary,
  complete: false,
  status: "blocked",
  reasonCode,
  resume,
});

export function runEventCommands({ config, run, initialCommand = null }) {
  let command = initialCommand ?? {
    command: config.event.command[0],
    args: config.event.command.slice(1),
  };
  const attempts = [];
  const seen = new Set();
  let expectedRunId = initialCommand?.args.at(-1) ?? null;
  for (let count = 0; count <= config.event.maximumContinuations; count += 1) {
    const result = run({ ...command, domain: "events" });
    const summary = summarizeCommand(result);
    attempts.push({
      exitCode: summary.exitCode,
      runId: summary.runId,
      status: summary.status,
    });
    const current = { ...summary, attempts };
    if (expectedRunId && summary.runId !== expectedRunId)
      return stopped(current, "event_run_identity_changed");
    if (summary.complete && ["success", "partial"].includes(summary.status))
      return current;
    if (summary.reasonCode || result.status !== 3)
      return {
        ...current,
        complete: false,
        status: "failed",
        reasonCode: summary.reasonCode || "event_terminal_invalid",
      };
    expectedRunId ||= summary.runId;
    let next;
    try {
      next = exactEventContinuation(summary.payload, expectedRunId);
    } catch {
      return stopped(current, "event_continuation_invalid");
    }
    const resume = { domain: "events", runId: summary.runId, command: next };
    if (summary.payload?.intervention)
      return stopped(current, "event_intervention_required", resume);
    if (
      ["blocked", "unavailable", "failed", "release_failed"].includes(
        summary.status,
      )
    )
      return stopped(current, "event_source_unavailable", resume);
    const identity = progressIdentity(summary.payload);
    if (seen.has(identity))
      return stopped(current, "event_no_progress", resume);
    seen.add(identity);
    command = next;
  }
  return stopped({ attempts }, "event_continuation_limit_exceeded", {
    domain: "events",
    runId: expectedRunId,
    command,
  });
}

export function runRestaurantCommand({
  config,
  coverage,
  run,
  resume = null,
  retryUnavailable = false,
}) {
  const command = resume
    ? {
        command: "npm",
        args: [
          "run",
          "restaurant-pipeline",
          "--",
          "resume",
          "--run",
          resume.runId,
          ...(retryUnavailable ? ["--retry-unavailable"] : []),
        ],
      }
    : {
        command: config.restaurants.command[0],
        args: [...config.restaurants.command.slice(1), "--bbox", coverage.bbox],
      };
  const result = run({
    ...command,
    domain: "restaurants",
    coverageId: coverage.id,
  });
  const summary = summarizeCommand(result);
  const current = {
    id: coverage.id,
    bbox: coverage.bbox,
    ...summary,
    attempts: [
      {
        exitCode: summary.exitCode,
        runId: summary.runId,
        status: summary.status,
      },
    ],
  };
  if (resume && summary.runId !== resume.runId)
    return stopped(current, "restaurant_run_identity_changed");
  if (summary.complete && ["complete", "success"].includes(summary.status))
    return current;
  if (result.status === 3 && summary.runId && !summary.reasonCode)
    return stopped(current, "restaurant_attention_required", {
      domain: "restaurants",
      runId: summary.runId,
      coverageId: coverage.id,
    });
  return {
    ...current,
    complete: false,
    status: "failed",
    reasonCode: summary.reasonCode || "restaurant_terminal_invalid",
  };
}
