const SERVICES = ["openaiVoice", "cloudflare", "carto", "tinyfish"];
const MAX_RECORDS = 100;
const DAY_MS = 86400000;

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function label(value) {
  // No arbitrary text, URLs, credentials, invoice contents, or personal data in reports.
  check(
    typeof value === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9 ._:/-]{0,119}$/.test(value),
    "Invalid monitoring label",
  );
  check(
    !/https?:|sk-|bearer|token|secret|password/i.test(value),
    "Unsafe monitoring label",
  );
  return value;
}

const TOKEN_MEASUREMENTS = new Set([
  "token",
  "tokens",
  "million_tokens",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "cached_tokens",
  "cached_input_tokens",
  "uncached_input_tokens",
  "audio_input_tokens",
  "audio_output_tokens",
  "text_input_tokens",
  "text_output_tokens",
  "reasoning_tokens",
]);

function measurementLabel(value) {
  // Token counts are measurement names, not credential-bearing references.
  if (typeof value === "string" && TOKEN_MEASUREMENTS.has(value.toLowerCase()))
    return value;
  return label(value);
}

export function timestamp(value) {
  check(
    typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
        value,
      ),
    "Invalid monitoring timestamp",
  );
  const parsed = Date.parse(value);
  check(Number.isFinite(parsed), "Invalid monitoring timestamp");
  return new Date(parsed).toISOString();
}

function amount(value) {
  check(
    typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1e9,
    "Invalid monitoring amount",
  );
  return value;
}

function currency(value) {
  check(
    typeof value === "string" && /^[A-Z]{3}$/.test(value),
    "Invalid monitoring currency",
  );
  return value;
}

function source(value, kinds) {
  check(
    object(value) && kinds.includes(value.kind),
    "Invalid monitoring source",
  );
  return { kind: value.kind, reference: label(value.reference) };
}

function period(value) {
  check(object(value), "Invalid monitoring period");
  const result = { start: timestamp(value.start), end: timestamp(value.end) };
  check(
    Date.parse(result.end) > Date.parse(result.start),
    "Invalid monitoring period",
  );
  return result;
}

function freeAllowances(input, inherited = null) {
  if (input == null) return null;
  check(
    Array.isArray(input) && input.length <= 20,
    "Invalid free-allowance limit",
  );
  return input.map((item) => {
    check(object(item), "Invalid free allowance");
    return {
      metric: measurementLabel(item.metric),
      quantity: amount(item.quantity),
      unit: measurementLabel(item.unit),
      period: inherited?.period ?? period(item.period),
      source: inherited?.source ?? source(item.source, ["operator-plan"]),
    };
  });
}

export function validateMonitoringConfig(input) {
  check(
    object(input) && input.schemaVersion === 1,
    "Invalid monitoring config version",
  );
  check(
    Number.isInteger(input.rateCardMaxAgeDays) &&
      input.rateCardMaxAgeDays > 0 &&
      input.rateCardMaxAgeDays <= 3650,
    "Invalid rate-card freshness limit",
  );
  const plans = {};
  const allowances = {};
  const alertThresholds = {};
  for (const service of SERVICES) {
    allowances[service] = freeAllowances(input.freeAllowances?.[service]);
    plans[service] =
      input.plans?.[service] == null ? null : label(input.plans[service]);
    const threshold = input.alertThresholds?.[service];
    if (threshold == null) {
      alertThresholds[service] = null;
      continue;
    }
    check(object(threshold), "Invalid report-only threshold");
    alertThresholds[service] = { currency: currency(threshold.currency) };
    for (const key of ["estimatedSpent", "estimatedExposure", "actualBilled"]) {
      if (threshold[key] != null)
        alertThresholds[service][key] = amount(threshold[key]);
    }
  }
  return {
    schemaVersion: 1,
    rateCardMaxAgeDays: input.rateCardMaxAgeDays,
    plans,
    freeAllowances: allowances,
    alertThresholds,
  };
}

export function rateMetadata(input, nowMs, maxAgeDays) {
  if (input == null)
    return {
      version: null,
      observedAt: null,
      freshness: "unknown",
      source: null,
    };
  check(object(input), "Invalid rate-card metadata");
  const observedAt = timestamp(input.observedAt);
  const ageDays = (nowMs - Date.parse(observedAt)) / DAY_MS;
  return {
    version: label(input.version),
    observedAt,
    freshness:
      ageDays < 0
        ? "future-dated"
        : ageDays > maxAgeDays
          ? "stale"
          : "within-configured-age",
    source: source(input.source, ["policy", "operator-rate-card"]),
  };
}

export function validateUsageImport(input, { nowMs, maxAgeDays }) {
  check(
    object(input) &&
      input.schemaVersion === 1 &&
      Array.isArray(input.records) &&
      input.records.length <= MAX_RECORDS,
    "Invalid usage import version or record limit",
  );
  return input.records.map((record) => {
    check(
      object(record) && SERVICES.includes(record.service),
      "Invalid imported service",
    );
    const importedSource = source(record.source, ["invoice", "usage-export"]);
    const importedPeriod = period(record.period);
    const allowances = freeAllowances(record.freeAllowances, {
      period: importedPeriod,
      source: importedSource,
    });
    const actualBilled =
      record.actualBilled == null ? null : amount(record.actualBilled);
    check(
      actualBilled == null || importedSource.kind === "invoice",
      "Actual billing requires an invoice source",
    );
    const estimatedSpent =
      record.estimatedSpent == null ? null : amount(record.estimatedSpent);
    check(
      estimatedSpent == null || record.rateCard != null,
      "An imported estimate requires rate-card metadata",
    );
    check(
      record.usage == null ||
        (Array.isArray(record.usage) && record.usage.length <= 20),
      "Invalid imported usage limit",
    );
    const usage = (record.usage ?? []).map((item) => {
      check(object(item), "Invalid imported usage");
      return {
        metric: measurementLabel(item.metric),
        quantity: amount(item.quantity),
        unit: measurementLabel(item.unit),
      };
    });
    check(
      actualBilled != null ||
        estimatedSpent != null ||
        usage.length > 0 ||
        allowances != null,
      "Imported record has no observations",
    );
    return {
      service: record.service,
      scope: "operator-import",
      period: importedPeriod,
      currency: currency(record.currency),
      source: importedSource,
      plan: record.plan == null ? null : label(record.plan),
      freeAllowances: allowances,
      usage,
      estimatedSpent,
      outstandingReservations: null,
      estimatedExposure: estimatedSpent,
      actualBilled,
      rateCard: rateMetadata(record.rateCard, nowMs, maxAgeDays),
    };
  });
}
