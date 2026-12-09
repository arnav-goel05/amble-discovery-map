import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOperationCostReport } from "../../scripts/lib/operation-cost-report.mjs";

export const now = Date.parse("2026-11-14T04:00:00.000Z");
export const config = {
  schemaVersion: 1,
  rateCardMaxAgeDays: 90,
  plans: { openaiVoice: null, cloudflare: null, carto: null },
  alertThresholds: {
    openaiVoice: { currency: "USD", estimatedExposure: 8 },
    cloudflare: null,
    carto: null,
  },
};
export const policy = {
  rateCard: { version: "test-rate-v1", observedAt: "2026-07-27" },
};
export const ledger = {
  state: "available",
  estimatedSpent: 3,
  outstandingReservations: 5,
  cap: 10,
  updatedAt: "2026-11-13T00:00:00.000Z",
  firstCreatedAt: "2026-09-01T00:00:00.000Z",
  reservationCount: 2,
  rateVersions: ["test-rate-v1"],
  rateVersionsTruncated: false,
};
export const invoice = {
  service: "cloudflare",
  period: { start: "2026-10-01T00:00:00Z", end: "2026-11-01T00:00:00Z" },
  currency: "USD",
  source: { kind: "invoice", reference: "cloudflare-2026-10" },
  actualBilled: 5,
  usage: [{ metric: "requests", quantity: 50, unit: "requests" }],
};

export function report(extra = {}) {
  return createOperationCostReport({
    config,
    voicePolicy: policy,
    now,
    ...extra,
  });
}

export function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "operation-cost-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
