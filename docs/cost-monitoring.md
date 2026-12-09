# Owner cost monitoring

Run `npm run operations:costs` (Node 24+) or `node scripts/report-operation-costs.mjs` from a checkout. The command prints JSON to stdout and writes nothing. It reads no `.env` files, makes no network requests, and changes no provider settings. Keep reports and imported invoices in private ignored `outputs/`, not `public/` or Git. This report is for the owner; it is not a public API.

| Observation               | What is known                                                                                                                                                  | What remains unknown                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| OpenAI voice local ledger | Lifetime estimated settled spend, outstanding reservations (including held amounts), their combined exposure, existing admission cap, historical rate versions | Actual invoice charges, account-wide OpenAI usage and production D1 usage                                  |
| Cloudflare                | Explicitly imported usage/invoice, if provided                                                                                                                 | Account usage, billable requests/storage/egress, plan, free-tier entitlement and invoice without an import |
| TinyFish                  | Explicitly imported request/credit usage or invoice, if provided                                                                                               | Account usage, remaining credits, plan, free allowances and charges without an import                      |
| CARTO                     | Explicitly imported usage/invoice, if provided                                                                                                                 | Account usage, plan, free-tier entitlement and invoice without an import                                   |

The voice ledger defaults to `outputs/realtime-voice/voice-budget.sqlite`. It is opened with SQLite `readOnly: true`; no directories, database, migrations, settlements, or monitoring tables are created. A missing ledger produces `ledgerState: "missing"` and null amounts, never zero. An unreadable, incompatible, locked, or invalid ledger produces `"unavailable"`. Only aggregate fields are queried; session identifiers, transcripts, audio, and provider payloads are not read. A transaction keeps the aggregate observations consistent.

The ledger represents this local database only. Do not describe it as production spend. To monitor production, obtain an authorized operator usage/invoice export separately and import it; this tool does not fetch D1 or billing APIs. Missing account credentials do not trigger an API request. For an empty initialized ledger, known local spend can be zero; that still says nothing about the provider invoice.

The report labels voice rates using the existing `data/realtime-voice-policy.json` metadata and lists bounded historical versions present in the ledger. It does not recompute settled spend or verify current provider prices. Rate freshness means age relative to `rateCardMaxAgeDays` (default 90), with `stale`, `future-dated`, or `unknown` shown explicitly. `within-configured-age` is not proof a rate is still current. Actual billing stays null until an invoice observation is imported.

## Optional owner import

Set `OPERATIONS_USAGE_FILE` to a private JSON file, or use:

```sh
node scripts/report-operation-costs.mjs --usage-file outputs/private-usage.json
node scripts/report-operation-costs.mjs --voice-database /absolute/path/to/existing.sqlite
node scripts/report-operation-costs.mjs --config data/operations-monitoring-config.json
```

`OPERATIONS_VOICE_DATABASE` is the equivalent ledger override. CLI flags take precedence. Nothing loads shell environment files automatically. Invalid arguments/import/config return exit code 1 with a sanitized message. Missing billing data is a valid report, exit code 0. Alerts are report data and do not change the exit status.

An import contains `schemaVersion: 1` and at most 100 `records`. Files are limited to 1 MiB. Each record is an independent observation; the tool never sums periods, currencies, duplicate imports, overlapping account services, or local/production usage. `period.start` and `period.end` are explicit ISO timestamps; end is exclusive and must follow start. Do not use the same invoice as multiple service totals. The owner is responsible for export accuracy and avoiding duplicate invoices.

```json
{
  "schemaVersion": 1,
  "records": [
    {
      "service": "cloudflare",
      "period": {
        "start": "2026-10-01T00:00:00Z",
        "end": "2026-11-01T00:00:00Z"
      },
      "currency": "USD",
      "source": { "kind": "invoice", "reference": "owner-cloudflare-2026-10" },
      "actualBilled": 5,
      "plan": "operator-confirmed-plan"
    },
    {
      "service": "carto",
      "period": {
        "start": "2026-11-01T00:00:00Z",
        "end": "2026-11-14T00:00:00Z"
      },
      "currency": "USD",
      "source": { "kind": "usage-export", "reference": "owner-carto-usage" },
      "usage": [{ "metric": "requests", "quantity": 100, "unit": "requests" }]
    }
  ]
}
```

**The numbers above demonstrate the schema only; they are not provider prices or observed account charges.** Valid services are `openaiVoice`, `cloudflare`, `carto`, and `tinyfish`. Valid sources are `invoice` or `usage-export`. Actual billing requires an invoice source. Usage alone does not generate a cost estimate. A usage-only record still supplies a currency for any subsequent monetary comparison; no currency conversion occurs. Known zero invoices may explicitly contain `actualBilled: 0`; absent amounts must be omitted or null.

An operator can optionally include `estimatedSpent` in major currency units, but must also provide this explicit rate metadata:

```json
{
  "rateCard": {
    "version": "owner-verified-rate-v1",
    "observedAt": "2026-11-01T00:00:00Z",
    "source": {
      "kind": "operator-rate-card",
      "reference": "owner-rate-sheet-2026-11"
    }
  }
}
```

The tool reports this as an operator estimate, not as a calculated or verified charge. Use the same scope and period for its usage and estimate. A sourced invoice and an estimate can coexist in one record and remain separate amounts. Browser download/resource bytes are not billing evidence and must never be substituted for billable provider usage. No service is assumed free.

Optional `freeAllowances` are descriptive, never deducted from an amount or converted to pricing. On an imported record, use an array such as `[{ "metric": "requests", "quantity": 0, "unit": "requests" }]`; entries inherit that record's explicit period and source. In config, `freeAllowances` is keyed by service like `plans`, and each entry additionally requires its own `period` and `source: { "kind": "operator-plan", "reference": "owner-plan-record" }`. There are at most 20 allowances per service/record. Null or omitted means unknown; an empty array means the owner explicitly recorded no allowances, and quantity zero means a known zero allowance. Nothing assumes an entitlement from a plan name. Use operator-confirmed allowance amounts and validity periods only.

All monetary values/usage quantities must be finite, nonnegative numbers at most 1 billion. There are at most 20 usage metrics per record. Currency must be a three-letter uppercase code. Labels (plan, source reference, version, metric, unit) are bounded to 120 simple characters, and unsafe credential-like text is rejected. References are short local identifiers, not URLs, account IDs, invoice contents or secrets. Unknown fields are not copied into reports. Do not put personal data or credentials in any field.

## Report-only alerts and weekly integration

`data/operations-monitoring-config.json` declares plans only when explicitly known; null means unknown. Its `alertThresholds` accepts `estimatedSpent`, `estimatedExposure`, and/or `actualBilled`, each with a `currency`. The checked-in USD 8 voice exposure threshold is a local warning chosen below the existing USD 10 lifetime admission cap. It is not a new cap, provider price, or monthly allowance. Missing amounts and mismatched currencies are not compared. Thresholds apply independently to each observation and its displayed period; they do not aggregate monthly totals.

An alert contains the service, observation index, metric, value, currency, threshold, and `action: "report-only"`. There are no automatic notifications, charge limits, pauses, changes to existing paid operations, or changes to the existing USD 10 lifetime voice cap. Plan configuration is descriptive and never changes billing or provider access.

The synchronous `buildOperationsCostReport({ root, env, now })` export in `scripts/lib/operation-cost-report.mjs` supports the weekly wrapper. It follows the same read-only rules and takes an injectable clock. The wrapper may save the returned sanitized report to its private run directory and retain only a report reference in status. Monitoring errors must be recorded as unavailable and must not change pipeline success, publication decisions, admission, or the current active snapshot. A local weekly process cannot infer production account spend from its own ledger.

For lifetime voice observations with reservations, `period.start` is the earliest local reservation and `period.end` is the ledger's latest update, not the report generation time. An empty initialized ledger has `period: null`; its seeded 1970 update is not a usage period. `generatedAt` states when the report was produced. Imported periods retain their own explicit bounds. Historical ledger rate-version output is limited to 32 distinct versions with an explicit truncation flag.

TinyFish is reported as unknown until explicit operator data is imported. A `tinyfish` usage export may contain `usage: [{ "metric": "requests", "quantity": 4, "unit": "requests" }, { "metric": "credits", "quantity": 12, "unit": "credits" }]` with its actual observation period. These example counts only illustrate the schema. Request counts, completed pipeline branches and configured credentials do not establish consumed credits or charges. Import credits only when explicitly present in provider/operator data. Credit usage never implies a monetary rate; an invoice or explicitly sourced estimate is still required for monetary observations. No TinyFish account lookup, key inspection, plan change or provider access change occurs.
