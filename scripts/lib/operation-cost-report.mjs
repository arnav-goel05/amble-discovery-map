import { statSync, openSync, readSync, closeSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import {
  check,
  label,
  timestamp,
  rateMetadata,
  validateMonitoringConfig,
  validateUsageImport,
} from "./operation-cost-schema.mjs";

const require = createRequire(import.meta.url);

const SERVICES = ["openaiVoice", "cloudflare", "carto", "tinyfish"];
const MAX_BYTES = 1024 * 1024;

export function readMonitoringJson(filePath) {
  const info = statSync(filePath);
  check(
    info.isFile() && info.size <= MAX_BYTES,
    "Monitoring JSON exceeds size limit or is not a regular file",
  );
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    let count;
    while (
      length < buffer.length &&
      (count = readSync(fd, buffer, length, buffer.length - length, null)) > 0
    )
      length += count;
    check(length <= MAX_BYTES, "Monitoring JSON exceeds size limit");
    return JSON.parse(buffer.subarray(0, length).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

// Never construct VoiceBudgetRepository here: its constructor initializes/migrates the DB.
export function readVoiceLedger(databasePath, { openDatabase } = {}) {
  try {
    const info = statSync(databasePath);
    check(info.isFile(), "Voice ledger is not a regular file");
  } catch (error) {
    if (error.code === "ENOENT") return { state: "missing" };
    return { state: "unavailable" };
  }
  let db;
  try {
    const open =
      openDatabase ??
      ((file, options) => {
        const { DatabaseSync } = require("node:sqlite");
        return new DatabaseSync(file, options);
      });
    db = open(databasePath, { readOnly: true, timeout: 1000 });
    // A read transaction gives one consistent view while the voice service is active.
    db.exec("BEGIN");
    const row = db
      .prepare(
        "SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd, updated_at FROM voice_budget_ledger WHERE id = 1",
      )
      .get();
    check(row, "Missing voice ledger singleton");
    const summary = db
      .prepare(
        "SELECT MIN(created_at) AS first_created_at, COUNT(*) AS reservation_count FROM voice_budget_reservations",
      )
      .get();
    const rates = db
      .prepare(
        "SELECT DISTINCT rate_card_version FROM voice_budget_reservations ORDER BY rate_card_version LIMIT 33",
      )
      .all();
    db.exec("COMMIT");
    for (const key of [
      "cap_micro_usd",
      "spent_micro_usd",
      "reserved_micro_usd",
    ])
      check(
        Number.isSafeInteger(row[key]) && row[key] >= 0,
        "Invalid voice ledger amounts",
      );
    check(
      row.spent_micro_usd + row.reserved_micro_usd <= row.cap_micro_usd,
      "Invalid voice ledger totals",
    );
    check(
      Number.isSafeInteger(summary.reservation_count) &&
        summary.reservation_count >= 0,
      "Invalid voice ledger count",
    );
    return {
      state: "available",
      cap: row.cap_micro_usd / 1e6,
      estimatedSpent: row.spent_micro_usd / 1e6,
      outstandingReservations: row.reserved_micro_usd / 1e6,
      updatedAt: timestamp(row.updated_at),
      firstCreatedAt:
        summary.first_created_at == null
          ? null
          : timestamp(summary.first_created_at),
      reservationCount: summary.reservation_count,
      rateVersions: rates
        .slice(0, 32)
        .map((entry) => label(entry.rate_card_version)),
      rateVersionsTruncated: rates.length > 32,
    };
  } catch {
    // Do not leak local paths, SQL errors, or row contents into owner reports/logs.
    return { state: "unavailable" };
  } finally {
    try {
      db?.close();
    } catch {
      /* Closing must not expose database error contents. */
    }
  }
}

export function createOperationCostReport({
  config: rawConfig,
  voiceLedger = { state: "missing" },
  voicePolicy = null,
  usageImport = null,
  now = Date.now(),
}) {
  const nowMs = Number(new Date(now));
  check(Number.isFinite(nowMs), "Invalid monitoring clock");
  const config = validateMonitoringConfig(rawConfig);
  const unknownRate = rateMetadata(null, nowMs, config.rateCardMaxAgeDays);
  let voiceRate = unknownRate;
  if (voicePolicy?.rateCard) {
    try {
      voiceRate = rateMetadata(
        {
          version: voicePolicy.rateCard.version,
          observedAt: `${voicePolicy.rateCard.observedAt}T00:00:00.000Z`,
          source: {
            kind: "policy",
            reference: "data/realtime-voice-policy.json",
          },
        },
        nowMs,
        config.rateCardMaxAgeDays,
      );
    } catch {
      voiceRate = unknownRate;
    }
  }
  const observations = SERVICES.map((service) => ({
    service,
    scope:
      service === "openaiVoice"
        ? "local-ledger-lifetime"
        : "account-usage-unknown",
    period:
      service === "openaiVoice" &&
      voiceLedger.state === "available" &&
      voiceLedger.reservationCount > 0
        ? { start: voiceLedger.firstCreatedAt, end: voiceLedger.updatedAt }
        : null,
    currency: service === "openaiVoice" ? "USD" : null,
    source: {
      kind: service === "openaiVoice" ? "local-ledger" : "unavailable",
      reference:
        service === "openaiVoice"
          ? "local-voice-budget"
          : "operator-import-required",
    },
    plan: config.plans[service],
    freeAllowances: config.freeAllowances[service],
    usage: [],
    estimatedSpent: null,
    outstandingReservations: null,
    estimatedExposure: null,
    actualBilled: null,
    rateCard: service === "openaiVoice" ? voiceRate : { ...unknownRate },
    ...(service === "openaiVoice" ? { ledgerState: voiceLedger.state } : {}),
  }));
  if (voiceLedger.state === "available") {
    Object.assign(observations[0], {
      estimatedSpent: voiceLedger.estimatedSpent,
      outstandingReservations: voiceLedger.outstandingReservations,
      estimatedExposure:
        voiceLedger.estimatedSpent + voiceLedger.outstandingReservations,
      existingAdmissionCap: voiceLedger.cap,
      reservationCount: voiceLedger.reservationCount,
      historicalRateVersions: voiceLedger.rateVersions,
      historicalRateVersionsTruncated: voiceLedger.rateVersionsTruncated,
    });
  }
  if (usageImport != null)
    observations.push(
      ...validateUsageImport(usageImport, {
        nowMs,
        maxAgeDays: config.rateCardMaxAgeDays,
      }),
    );
  const alerts = [];
  observations.forEach((observation, observationIndex) => {
    const thresholds = config.alertThresholds[observation.service];
    if (!thresholds || thresholds.currency !== observation.currency) return;
    for (const metric of [
      "estimatedSpent",
      "estimatedExposure",
      "actualBilled",
    ]) {
      if (
        thresholds[metric] != null &&
        observation[metric] != null &&
        observation[metric] >= thresholds[metric]
      )
        alerts.push({
          service: observation.service,
          observationIndex,
          metric,
          currency: observation.currency,
          value: observation[metric],
          threshold: thresholds[metric],
          action: "report-only",
        });
    }
  });
  return {
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    mode: "read-only-local-report",
    observations,
    alerts,
    limitations: [
      "Local voice ledger is not production D1 billing or an account-wide OpenAI invoice.",
      "Outstanding reservations include reserved and held amounts; they are not settled spend.",
      "Existing policy rates are historical metadata, not newly verified provider prices.",
      "Cloudflare, CARTO and TinyFish usage, billing, free tiers and plans are unknown unless explicitly imported or configured.",
      "Imports are operator assertions, not independently verified; periods and currencies are never summed.",
      "Reports do not change provider access, caps, billing configuration or runtime switches.",
    ],
  };
}

// Synchronous integration point for the weekly owner wrapper; no files are written.
export function buildOperationsCostReport({
  root,
  env = {},
  now = Date.now(),
}) {
  try {
    const config = readMonitoringJson(
      path.join(root, "data/operations-monitoring-config.json"),
    );
    const voicePolicy = readMonitoringJson(
      path.join(root, "data/realtime-voice-policy.json"),
    );
    const usageImport = env.OPERATIONS_USAGE_FILE
      ? readMonitoringJson(env.OPERATIONS_USAGE_FILE)
      : null;
    const voiceLedger = readVoiceLedger(
      env.OPERATIONS_VOICE_DATABASE ||
        path.join(root, "outputs/realtime-voice/voice-budget.sqlite"),
    );
    return createOperationCostReport({
      config,
      voicePolicy,
      usageImport,
      voiceLedger,
      now,
    });
  } catch {
    throw new Error("Invalid or unreadable monitoring input");
  }
}
