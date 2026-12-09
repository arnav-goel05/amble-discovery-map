import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  buildOperationsCostReport,
  createOperationCostReport,
  readMonitoringJson,
  readVoiceLedger,
} from "../scripts/lib/operation-cost-report.mjs";
import { runCostReport } from "../scripts/report-operation-costs.mjs";

import {
  now,
  config,
  policy,
  ledger,
  invoice,
  fixture,
} from "./helpers/operation-cost-fixtures.mjs";

test("read-only ledger queries expose only aggregate fields and close the connection", (t) => {
  const root = fixture(t);
  const file = path.join(root, "mock-ledger");
  writeFileSync(file, "unchanged");
  const queries = [];
  const transactions = [];
  let closed = false;
  const result = readVoiceLedger(file, {
    openDatabase: (actualPath, options) => {
      assert.equal(actualPath, file);
      assert.deepEqual(options, { readOnly: true, timeout: 1000 });
      return {
        exec: (sql) => transactions.push(sql),
        prepare: (sql) => {
          queries.push(sql);
          return {
            get: () =>
              sql.includes("FROM voice_budget_ledger")
                ? {
                    cap_micro_usd: 10000000,
                    spent_micro_usd: 3000000,
                    reserved_micro_usd: 5000000,
                    updated_at: ledger.updatedAt,
                  }
                : {
                    first_created_at: ledger.firstCreatedAt,
                    reservation_count: 2,
                  },
            all: () => [{ rate_card_version: "test-rate-v1" }],
          };
        },
        close: () => {
          closed = true;
        },
      };
    },
  });
  assert.deepEqual(result, ledger);
  assert.equal(closed, true);
  assert.deepEqual(transactions, ["BEGIN", "COMMIT"]);
  assert.ok(queries.every((sql) => sql.startsWith("SELECT")));
  assert.equal(queries.join(" ").includes("session_id_hash"), false);
  assert.equal(readFileSync(file, "utf8"), "unchanged");
});

test("missing ledger never opens or creates a database; errors are sanitized", (t) => {
  const root = fixture(t);
  const file = path.join(root, "absent.sqlite");
  assert.deepEqual(
    readVoiceLedger(file, {
      openDatabase: () => assert.fail("must not open missing database"),
    }),
    { state: "missing" },
  );
  assert.equal(existsSync(file), false);
  writeFileSync(file, "fixture");
  const result = readVoiceLedger(file, {
    openDatabase: () => {
      throw new Error("sk-private-key secret SQL path");
    },
  });
  assert.deepEqual(result, { state: "unavailable" });
});

test("JSON input is bounded and invalid input never appears in CLI errors", async (t) => {
  const root = fixture(t);
  const file = path.join(root, "oversized.json");
  writeFileSync(file, " ".repeat(1024 * 1024 + 1));
  assert.throws(() => readMonitoringJson(file), /size/);
  let output = "";
  let errors = "";
  const exitCode = await runCostReport({
    args: ["--unknown", "sk-private"],
    output: {
      write: (text) => {
        output += text;
      },
    },
    errorOutput: {
      write: (text) => {
        errors += text;
      },
    },
  });
  assert.equal(exitCode, 1);
  assert.equal(output, "");
  assert.equal(errors.includes("sk-private"), false);
});

test("CLI uses explicit import and database paths without any provider calls", async () => {
  const reads = [];
  let resultText = "";
  const exitCode = await runCostReport({
    env: {
      OPERATIONS_USAGE_FILE: "fixture-import",
      OPERATIONS_VOICE_DATABASE: "fixture-ledger",
    },
    now,
    args: ["--config", "fixture-config"],
    readJson: (file) => {
      reads.push(file);
      return file === "fixture-config"
        ? config
        : file === "fixture-import"
          ? { schemaVersion: 1, records: [invoice] }
          : policy;
    },
    readLedger: (file) => {
      assert.equal(file, "fixture-ledger");
      return ledger;
    },
    output: {
      write: (text) => {
        resultText += text;
      },
    },
    errorOutput: { write: () => assert.fail("unexpected error") },
  });
  assert.equal(exitCode, 0);
  assert.equal(reads.length, 3);
  assert.equal(JSON.parse(resultText).observations[4].actualBilled, 5);
});

test("synchronous weekly hook reads only fixture inputs and does not create missing ledger", (t) => {
  const root = fixture(t);
  mkdirSync(path.join(root, "data"));
  writeFileSync(
    path.join(root, "data/operations-monitoring-config.json"),
    JSON.stringify(config),
  );
  writeFileSync(
    path.join(root, "data/realtime-voice-policy.json"),
    JSON.stringify(policy),
  );
  const result = buildOperationsCostReport({ root, env: {}, now });
  assert.equal(result.observations[0].ledgerState, "missing");
  assert.equal(existsSync(path.join(root, "outputs")), false);
});

test("real empty SQLite ledger preserves known local zero without inventing an epoch usage period", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(fixture(t), "empty.sqlite");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE voice_budget_ledger (id INTEGER PRIMARY KEY, cap_micro_usd INTEGER, spent_micro_usd INTEGER, reserved_micro_usd INTEGER, updated_at TEXT);
    CREATE TABLE voice_budget_reservations (created_at TEXT, rate_card_version TEXT);
    INSERT INTO voice_budget_ledger VALUES (1, 10000000, 0, 0, '1970-01-01T00:00:00.000Z');`);
  db.close();
  const before = readFileSync(file);
  const observed = readVoiceLedger(file);
  assert.equal(observed.state, "available");
  assert.equal(observed.reservationCount, 0);
  assert.equal(observed.firstCreatedAt, null);
  const result = createOperationCostReport({
    config,
    voiceLedger: observed,
    now,
  });
  assert.equal(result.observations[0].period, null);
  assert.equal(result.observations[0].estimatedSpent, 0);
  assert.equal(result.observations[0].actualBilled, null);
  assert.deepEqual(readFileSync(file), before);
  const invalid = new DatabaseSync(file);
  invalid.exec("UPDATE voice_budget_ledger SET updated_at = NULL WHERE id = 1");
  invalid.close();
  assert.deepEqual(readVoiceLedger(file), { state: "unavailable" });
});
