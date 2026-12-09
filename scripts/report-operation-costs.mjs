#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createOperationCostReport,
  readMonitoringJson,
  readVoiceLedger,
} from "./lib/operation-cost-report.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function runCostReport({
  args = [],
  env = process.env,
  output = process.stdout,
  errorOutput = process.stderr,
  readJson = readMonitoringJson,
  readLedger = readVoiceLedger,
  now = Date.now(),
} = {}) {
  const options = {
    "--config": path.join(root, "data/operations-monitoring-config.json"),
    "--usage-file": env.OPERATIONS_USAGE_FILE || null,
    "--voice-database":
      env.OPERATIONS_VOICE_DATABASE ||
      path.join(root, "outputs/realtime-voice/voice-budget.sqlite"),
  };
  try {
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index];
      if (
        !Object.hasOwn(options, key) ||
        !args[index + 1] ||
        args[index + 1].startsWith("--")
      )
        throw new Error("Invalid report arguments");
      options[key] = args[index + 1];
    }
    const config = await readJson(options["--config"]);
    const usageImport = options["--usage-file"]
      ? await readJson(options["--usage-file"])
      : null;
    const voicePolicy = await readJson(
      path.join(root, "data/realtime-voice-policy.json"),
    );
    const voiceLedger = await readLedger(options["--voice-database"]);
    const report = createOperationCostReport({
      config,
      usageImport,
      voicePolicy,
      voiceLedger,
      now,
    });
    output.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch {
    errorOutput.write(
      "Cost report failed: invalid or unreadable monitoring input. Check the documented schema and file arguments.\n",
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await runCostReport({ args: process.argv.slice(2) });
}
