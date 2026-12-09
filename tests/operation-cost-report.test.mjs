import test from "node:test";
import assert from "node:assert/strict";
import {
  config,
  policy,
  ledger,
  invoice,
  report,
} from "./helpers/operation-cost-fixtures.mjs";

test("token usage and allowances accept well-defined measurement names without weakening credential labels", () => {
  const imported = {
    ...invoice,
    service: "openaiVoice",
    usage: [
      { metric: "input_tokens", quantity: 1200, unit: "tokens" },
      { metric: "output_tokens", quantity: 400, unit: "tokens" },
    ],
    freeAllowances: [
      { metric: "cached_input_tokens", quantity: 0, unit: "tokens" },
    ],
  };
  const result = report({
    usageImport: { schemaVersion: 1, records: [imported] },
  });
  assert.deepEqual(result.observations[4].usage, imported.usage);
  assert.equal(result.observations[4].freeAllowances[0].quantity, 0);
  for (const unsafe of [
    "sk-private-token",
    "bearer-token",
    "secret_tokens",
    "password_tokens",
    "token-private-value",
  ]) {
    assert.throws(() =>
      report({
        usageImport: {
          schemaVersion: 1,
          records: [
            {
              ...imported,
              usage: [{ metric: unsafe, quantity: 1, unit: "tokens" }],
            },
          ],
        },
      }),
    );
    assert.throws(() =>
      report({
        usageImport: {
          schemaVersion: 1,
          records: [
            {
              ...imported,
              freeAllowances: [
                { metric: "input_tokens", quantity: 1, unit: unsafe },
              ],
            },
          ],
        },
      }),
    );
  }
  assert.throws(() =>
    report({
      usageImport: {
        schemaVersion: 1,
        records: [
          {
            ...imported,
            source: { kind: "invoice", reference: "input_tokens" },
          },
        ],
      },
    }),
  );
});

test("missing usage stays unknown, including account plans and actual billing", () => {
  const result = report();
  assert.equal(result.observations.length, 4);
  for (const observation of result.observations) {
    assert.equal(observation.actualBilled, null);
    assert.equal(observation.estimatedSpent, null);
    assert.equal(observation.plan, null);
  }
  assert.equal(result.observations[0].ledgerState, "missing");
  assert.equal(result.observations[1].currency, null);
  assert.deepEqual(result.alerts, []);
});

test("ledger spend, outstanding reservations and unchanged admission cap stay separate", () => {
  const result = report({ voiceLedger: ledger });
  const voice = result.observations[0];
  assert.equal(voice.estimatedSpent, 3);
  assert.equal(voice.outstandingReservations, 5);
  assert.equal(voice.estimatedExposure, 8);
  assert.equal(voice.existingAdmissionCap, 10);
  assert.equal(voice.actualBilled, null);
  assert.equal(voice.rateCard.freshness, "stale");
  assert.deepEqual(voice.historicalRateVersions, ["test-rate-v1"]);
  assert.deepEqual(result.alerts, [
    {
      service: "openaiVoice",
      observationIndex: 0,
      metric: "estimatedExposure",
      currency: "USD",
      value: 8,
      threshold: 8,
      action: "report-only",
    },
  ]);
  assert.equal(ledger.cap, 10);
});

test("invoice is a distinct sourced period, not a lifetime estimate or inferred free tier", () => {
  const result = report({
    usageImport: { schemaVersion: 1, records: [invoice] },
  });
  assert.equal(result.observations[1].actualBilled, null);
  const imported = result.observations[4];
  assert.equal(imported.actualBilled, 5);
  assert.equal(imported.estimatedSpent, null);
  assert.equal(imported.source.kind, "invoice");
  assert.equal(imported.period.end, "2026-11-01T00:00:00.000Z");
  assert.equal(imported.plan, null);
});

test("explicit usage estimate requires a sourced rate card and preserves its currency", () => {
  const estimate = {
    ...invoice,
    source: { kind: "usage-export", reference: "owner-usage-export" },
    currency: "SGD",
    actualBilled: null,
    estimatedSpent: 9,
    rateCard: {
      version: "owner-rate-1",
      observedAt: "2026-11-01T00:00:00Z",
      source: { kind: "operator-rate-card", reference: "owner-rate-sheet" },
    },
  };
  const result = report({
    usageImport: { schemaVersion: 1, records: [estimate] },
  });
  assert.equal(result.observations[4].currency, "SGD");
  assert.equal(
    result.observations[4].rateCard.freshness,
    "within-configured-age",
  );
  assert.equal(result.observations[4].actualBilled, null);
  assert.deepEqual(result.alerts, []);
  assert.throws(() =>
    report({
      usageImport: {
        schemaVersion: 1,
        records: [{ ...estimate, rateCard: null }],
      },
    }),
  );
});

test("actual billing cannot be asserted by a usage export", () => {
  assert.throws(
    () =>
      report({
        usageImport: {
          schemaVersion: 1,
          records: [
            {
              ...invoice,
              source: { kind: "usage-export", reference: "export" },
            },
          ],
        },
      }),
    /invoice/,
  );
});

test("plans and invoice thresholds must be explicit and currency compatible", () => {
  const modified = structuredClone(config);
  modified.plans.carto = "operator-confirmed-plan";
  modified.alertThresholds.cloudflare = { currency: "USD", actualBilled: 4 };
  let result = report({
    config: modified,
    usageImport: { schemaVersion: 1, records: [invoice] },
  });
  assert.equal(result.observations[2].plan, "operator-confirmed-plan");
  assert.equal(result.alerts[0].metric, "actualBilled");
  modified.alertThresholds.cloudflare.currency = "SGD";
  result = report({
    config: modified,
    usageImport: { schemaVersion: 1, records: [invoice] },
  });
  assert.equal(result.alerts.length, 0);
});

test("configured free allowances are descriptive; absent and known zero remain distinct", () => {
  const modified = structuredClone(config);
  modified.freeAllowances = {
    cloudflare: [
      {
        metric: "requests",
        quantity: 0,
        unit: "requests",
        period: invoice.period,
        source: { kind: "operator-plan", reference: "owner-plan-record" },
      },
    ],
    carto: [],
  };
  const result = report({
    config: modified,
    usageImport: {
      schemaVersion: 1,
      records: [
        {
          ...invoice,
          freeAllowances: [
            { metric: "requests", quantity: 100, unit: "requests" },
          ],
        },
      ],
    },
  });
  assert.equal(result.observations[0].freeAllowances, null);
  assert.equal(result.observations[1].freeAllowances[0].quantity, 0);
  assert.deepEqual(result.observations[2].freeAllowances, []);
  assert.equal(result.observations[4].freeAllowances[0].quantity, 100);
  assert.equal(result.observations[4].freeAllowances[0].source.kind, "invoice");
  assert.equal(result.observations[4].actualBilled, 5);
});

test("allowance-only import preserves zero and rejects unsourced, negative or excessive allowances", () => {
  const allowance = {
    ...invoice,
    actualBilled: null,
    usage: [],
    freeAllowances: [{ metric: "requests", quantity: 0, unit: "requests" }],
  };
  assert.equal(
    report({ usageImport: { schemaVersion: 1, records: [allowance] } })
      .observations[4].freeAllowances[0].quantity,
    0,
  );
  assert.throws(() =>
    report({
      usageImport: {
        schemaVersion: 1,
        records: [
          {
            ...allowance,
            freeAllowances: [
              { metric: "requests", quantity: -1, unit: "requests" },
            ],
          },
        ],
      },
    }),
  );
  assert.throws(() =>
    report({
      usageImport: {
        schemaVersion: 1,
        records: [
          {
            ...allowance,
            freeAllowances: Array(21).fill(allowance.freeAllowances[0]),
          },
        ],
      },
    }),
  );
  assert.throws(() =>
    report({
      config: {
        ...config,
        freeAllowances: {
          carto: [{ metric: "requests", quantity: 0, unit: "requests" }],
        },
      },
    }),
  );
});

test("invalid counts, periods, timestamps, currencies and excessive imports fail closed", () => {
  for (const patch of [
    { actualBilled: -1 },
    { actualBilled: Infinity },
    { currency: "usd" },
    { period: { start: invoice.period.end, end: invoice.period.start } },
    { period: { start: "not-a-date", end: invoice.period.end } },
    { usage: Array(21).fill(invoice.usage[0]) },
  ])
    assert.throws(() =>
      report({
        usageImport: { schemaVersion: 1, records: [{ ...invoice, ...patch }] },
      }),
    );
  assert.throws(() =>
    report({
      usageImport: { schemaVersion: 1, records: Array(101).fill(invoice) },
    }),
  );
  assert.throws(() => report({ now: NaN }));
});

test("unknown source fields are not copied and unsafe labels are rejected", () => {
  const result = report({
    usageImport: {
      schemaVersion: 1,
      records: [
        {
          ...invoice,
          transcript: "private-transcript",
          source: { ...invoice.source, secret: "private-secret" },
        },
      ],
    },
  });
  assert.equal(JSON.stringify(result).includes("private-"), false);
  for (const reference of [
    "sk-proj-key",
    "https://user:pass@example.com",
    "line\nvalue",
    "Bearer abc",
  ]) {
    assert.throws(() =>
      report({
        usageImport: {
          schemaVersion: 1,
          records: [{ ...invoice, source: { kind: "invoice", reference } }],
        },
      }),
    );
  }
});

test("rate freshness marks future-dated and absent metadata explicitly", () => {
  const future = report({
    voicePolicy: { rateCard: { version: "future", observedAt: "2027-01-01" } },
  });
  assert.equal(future.observations[0].rateCard.freshness, "future-dated");
  assert.equal(
    report({ voicePolicy: null }).observations[0].rateCard.freshness,
    "unknown",
  );
});

test("TinyFish remains unknown without imports and never infers spend from requests or credits", () => {
  const unknown = report().observations.find(
    (entry) => entry.service === "tinyfish",
  );
  assert.equal(unknown.period, null);
  assert.equal(unknown.currency, null);
  assert.equal(unknown.plan, null);
  assert.equal(unknown.freeAllowances, null);
  assert.equal(unknown.actualBilled, null);
  assert.equal(unknown.estimatedSpent, null);
  assert.equal(unknown.estimatedExposure, null);
  assert.equal(unknown.rateCard.freshness, "unknown");
  assert.deepEqual(unknown.usage, []);
  const usage = [
    { metric: "requests", quantity: 4, unit: "requests" },
    { metric: "credits", quantity: 12, unit: "credits" },
  ];
  const result = report({
    usageImport: {
      schemaVersion: 1,
      records: [
        {
          ...invoice,
          service: "tinyfish",
          source: { kind: "usage-export", reference: "owner-tinyfish-usage" },
          actualBilled: null,
          usage,
        },
      ],
    },
  });
  const imported = result.observations.at(-1);
  assert.deepEqual(imported.usage, usage);
  assert.equal(imported.estimatedSpent, null);
  assert.equal(imported.estimatedExposure, null);
  assert.equal(imported.actualBilled, null);
  assert.deepEqual(result.alerts, []);
  assert.equal(result.observations[0].existingAdmissionCap, undefined);
  assert.equal(config.alertThresholds.openaiVoice.estimatedExposure, 8);
});

test("TinyFish invoices and optional thresholds require explicit source, currency and amounts", () => {
  const modified = structuredClone(config);
  modified.alertThresholds.tinyfish = { currency: "USD", actualBilled: 3 };
  const actual = report({
    config: modified,
    voiceLedger: ledger,
    usageImport: {
      schemaVersion: 1,
      records: [{ ...invoice, service: "tinyfish", actualBilled: 4 }],
    },
  });
  assert.equal(actual.observations.at(-1).actualBilled, 4);
  assert.equal(actual.observations[0].existingAdmissionCap, 10);
  assert.equal(actual.alerts.at(-1).service, "tinyfish");
  assert.equal(actual.alerts.at(-1).action, "report-only");
  for (const patch of [
    { source: { kind: "usage-export", reference: "owner-export" } },
    { actualBilled: -1 },
    { usage: [{ metric: "credits", quantity: -1, unit: "credits" }] },
  ]) {
    assert.throws(() =>
      report({
        usageImport: {
          schemaVersion: 1,
          records: [{ ...invoice, service: "tinyfish", ...patch }],
        },
      }),
    );
  }
});

test("empty voice ledger has no usage period even with its seeded epoch update", () => {
  const empty = report({
    voiceLedger: {
      ...ledger,
      firstCreatedAt: null,
      updatedAt: "1970-01-01T00:00:00.000Z",
      reservationCount: 0,
      estimatedSpent: 0,
      outstandingReservations: 0,
    },
  }).observations[0];
  assert.equal(empty.period, null);
  assert.equal(empty.estimatedExposure, 0);
  assert.equal(empty.existingAdmissionCap, 10);
  assert.equal(empty.actualBilled, null);
  assert.notEqual(report({ voiceLedger: ledger }).observations[0].period, null);
});
