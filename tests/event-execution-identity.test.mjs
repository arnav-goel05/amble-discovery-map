import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  captureExecutionIdentity,
  assertExecutionIdentity,
  assertImmutableRunInputs,
  prepareManagedWrites,
  publicationInventory,
  assertPublicationInventory,
  replaceLastSuccessfulUse,
} from "../scripts/lib/event-execution-identity.mjs";
import { commitFrontendSnapshot } from "../scripts/event-frontend-snapshot.mjs";
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const write = (root, ref, value) => {
  const file = path.join(root, ref);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
};
const git = (root, ...args) =>
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
const manifest =
  "# Sources\n- Window: eight days\n- Timezone: Asia/Singapore\n| Source | Enabled | Adapter | Date filter | Last successful use |\n| --- | --- | --- | --- | --- |\n| Alpha | yes | alpha-v1 | shared | `old-a` |\n| Beta | yes | beta-v1 | shared | `old-b` |\nURL: https://example.invalid/events\n";
function repository(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "event-identity-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  write(root, ".gitignore", "outputs/\nnode_modules\n");
  write(root, "main.js", "export const application = 1;\n");
  write(root, "pull_data.md", manifest);
  write(root, "data/event-pipeline-config.json", '{"sources":[]}\n');
  write(
    root,
    "data/venue-alias-registry.json",
    '{"schemaVersion":"1.0","entries":[]}\n',
  );
  write(root, "data/building-asset-release.json", '{"release":"immutable"}\n');
  write(root, "outputs/cache.json", '{"schemaVersion":"1.0","entries":[]}\n');
  git(root, "init", "-q");
  git(root, "add", ".");
  git(
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  return root;
}
const capture = (root, extras = {}) =>
  captureExecutionIdentity({
    root,
    sourceNames: ["Alpha", "Beta"],
    runtimePaths: {
      aliasRegistry: path.join(root, "data/venue-alias-registry.json"),
      resolutionCache: path.join(root, "outputs/cache.json"),
    },
    ...extras,
  });

test("chat attachment changes do not invalidate a snapshot candidate", (t) => {
  const root = repository(t);
  write(root, ".gitignore", fs.readFileSync(path.join(ROOT, ".gitignore")));
  const attachment = ".codex-attachments/thread/upload/image.jpg";
  write(root, attachment, "placeholder upload");
  const identity = capture(root);
  write(root, attachment, "updated upload");
  write(root, ".codex-attachments/thread/upload/another.jpg", "new upload");
  assert.equal(assertExecutionIdentity(root, identity), true);
});

test("ignored scratch repositories do not affect execution identity", (t) => {
  const root = repository(t);
  write(root, ".gitignore", fs.readFileSync(path.join(ROOT, ".gitignore")));
  const scratch = path.join(root, ".scratch", "diagnostic-baseline");
  fs.mkdirSync(scratch, { recursive: true });
  git(scratch, "init", "-q");
  write(scratch, "notes.txt", "local diagnostics");
  write(root, "new-input.js", "export const value = 1;\n");
  const identity = capture(root);
  write(scratch, "notes.txt", "updated diagnostics");
  assert.equal(assertExecutionIdentity(root, identity), true);
  write(root, "new-input.js", "export const value = 2;\n");
  assert.throws(() => assertExecutionIdentity(root, identity), /new-input\.js/);
});

test("two exact source success ledger receipts retain immutable code identity and reject external telemetry", (t) => {
  const root = repository(t);
  let identity = capture(root);
  const base = JSON.stringify(identity.base);
  for (const sourceName of ["Alpha", "Beta"]) {
    const file = path.join(root, "pull_data.md"),
      timestamp = "2026-11-15T10:00:00.000Z";
    const after = replaceLastSuccessfulUse(
      fs.readFileSync(file, "utf8"),
      sourceName,
      timestamp,
    ).markdown;
    identity = prepareManagedWrites(root, identity, [
      { file, kind: "ledger", sourceName, timestamp, sha256: hash(after) },
    ]);
    fs.writeFileSync(file, after);
    assertExecutionIdentity(root, identity);
    assert.equal(JSON.stringify(identity.base), base);
  }
  fs.appendFileSync(
    path.join(root, "pull_data.md"),
    "Unapproved source-policy note\n",
  );
  assert.throws(
    () => assertExecutionIdentity(root, identity),
    /ledger changed/,
  );
  write(
    root,
    "pull_data.md",
    replaceLastSuccessfulUse(manifest, "Alpha", "2026-11-15T11:00:00.000Z")
      .markdown,
  );
  assert.throws(
    () => assertExecutionIdentity(root, identity),
    /ledger changed/,
  );
  assert.throws(
    () => assertExecutionIdentity(root, { sha256: "old-schema" }),
    /fresh run/,
  );
});

test("semantic source/header/URL/window, code, ignored config and immutable snapshot edits cannot be approved as telemetry", (t) => {
  const root = repository(t),
    identity = capture(root);
  for (const changed of [
    manifest.replace("Alpha", "Altered"),
    manifest.replace("Last successful use", "Different header"),
    manifest.replace("yes", "no"),
    manifest.replace("alpha-v1", "alpha-v2"),
    manifest.replace("eight days", "nine days"),
    manifest.replace("example.invalid", "altered.invalid"),
  ]) {
    const timestamp = "2026-11-15T10:00:00.000Z";
    assert.throws(
      () =>
        prepareManagedWrites(root, identity, [
          {
            file: path.join(root, "pull_data.md"),
            kind: "ledger",
            sourceName: "Alpha",
            timestamp,
            sha256: hash(changed),
          },
        ]),
      /Unapproved/,
    );
  }
  for (const ref of [
    "main.js",
    "data/event-pipeline-config.json",
    "data/building-asset-release.json",
  ]) {
    const original = fs.readFileSync(path.join(root, ref));
    write(root, ref, "changed\n");
    assert.throws(
      () => assertExecutionIdentity(root, identity),
      /input changed/,
    );
    write(root, ref, original);
  }
  const ignoredConfig = write(root, "outputs/config.json", "original");
  const withIgnored = capture(root, { configurationPath: ignoredConfig });
  fs.writeFileSync(ignoredConfig, "tampered");
  assert.throws(
    () => assertExecutionIdentity(root, withIgnored),
    /input changed/,
  );
  assert.throws(
    () =>
      capture(root, {
        runtimePaths: { aliasRegistry: path.join(root, "main.js") },
      }),
    /collides/,
  );
  assert.throws(
    () =>
      capture(root, {
        runtimePaths: {
          aliasRegistry: path.join(root, "data/event-pipeline-config.json"),
        },
      }),
    /collides/,
  );
  assert.throws(
    () =>
      capture(root, {
        runtimePaths: { aliasRegistry: path.join(root, "tracked-custom.json") },
      }),
    /ignored or outside/,
  );
  const runDir = path.join(root, "outputs/run");
  write(runDir, "manifest.snapshot.md", manifest);
  write(runDir, "pipeline-config.snapshot.json", "{}");
  const run = {
    manifestSnapshot: { path: "manifest.snapshot.md", sha256: hash(manifest) },
    adapterDefinitionsSnapshot: {
      path: "pipeline-config.snapshot.json",
      sha256: hash("{}"),
    },
  };
  assertImmutableRunInputs(runDir, run);
  write(runDir, "manifest.snapshot.md", "tampered");
  assert.throws(
    () => assertImmutableRunInputs(runDir, run),
    /snapshot hash mismatch/,
  );
});

test("alias/cache and exact publication receipts reject external drift, unlisted assets and changed candidate bytes", (t) => {
  const root = repository(t);
  let identity = capture(root);
  for (const [kind, ref] of [
    ["alias", "data/venue-alias-registry.json"],
    ["cache", "outputs/cache.json"],
  ]) {
    const file = path.join(root, ref),
      bytes = '{"entries":[{"approved":true}]}\n';
    identity = prepareManagedWrites(root, identity, [
      { file, kind, sha256: hash(bytes) },
    ]);
    write(root, ref, bytes);
    assertExecutionIdentity(root, identity);
    write(root, ref, "external tamper");
    assert.throws(
      () => assertExecutionIdentity(root, identity),
      /input changed/,
    );
    write(root, ref, bytes);
  }
  const assets = path.join(root, "outputs/assets");
  write(
    assets,
    "public/poi-tiles/hall/tileset.json",
    '{"asset":{"version":"1.0"}}',
  );
  const pinned = publicationInventory(assets),
    entry = pinned[0];
  const next = prepareManagedWrites(root, identity, [
    {
      file: path.join(root, entry.relative),
      relative: entry.relative,
      kind: "publication",
      sha256: entry.sha256,
    },
  ]);
  write(
    root,
    entry.relative,
    fs.readFileSync(path.join(assets, entry.relative)),
  );
  assertExecutionIdentity(root, next);
  write(root, "public/poi-tiles/unlisted/tileset.json", "{}");
  assert.throws(() => assertExecutionIdentity(root, next), /input changed/);
  fs.rmSync(path.join(root, "public/poi-tiles/unlisted"), { recursive: true });
  write(root, "main.js", "concurrent code edit");
  assert.throws(() => assertExecutionIdentity(root, next), /input changed/);
  write(assets, entry.relative, "postverification tamper");
  assert.throws(
    () => assertPublicationInventory(assets, pinned),
    /inventory changed/,
  );
});

test("real snapshot publication rolls back actual assets and receipts before activation on guard failure", (t) => {
  const root = repository(t),
    runDir = path.join(root, "outputs/run");
  write(root, "public/poi-tiles/hall/tileset.json", '{"old":true}');
  const identity = capture(root),
    source = "public/poi-tiles/hall/tileset.json";
  write(runDir, `frontend/assets/${source}`, '{"new":true}');
  write(
    runDir,
    "frontend/plan.json",
    JSON.stringify({ status: "verified", runId: "fixture-run" }),
  );
  for (const name of ["approved-pois.json", "approved-landmarks.json"])
    write(runDir, `frontend/${name}`, '{"records":[]}');
  write(
    runDir,
    "frontend/approved-events.json",
    '{"schemaVersion":"3.1","mapped":[],"activities":{"records":[]}}',
  );
  write(
    runDir,
    "frontend/approved-activities.json",
    '{"schemaVersion":"1.0","records":[],"counts":{"activities":0,"sessions":0,"venueGroups":0,"sourceOffers":0,"mappedActivities":0,"offMapActivities":0}}',
  );
  let receipt = identity,
    beforeActivate = false;
  const before = fs.readFileSync(path.join(root, source));
  assert.throws(
    () =>
      commitFrontendSnapshot({
        runDir,
        root,
        run: {
          runId: "fixture-run",
          window: { start: "2026-11-15", end: "2026-11-22" },
        },
        preparePublication: ({ assets }) => {
          const pinned = publicationInventory(assets);
          const prospective = prepareManagedWrites(
            root,
            identity,
            pinned.map((entry) => ({
              file: path.join(root, entry.relative),
              relative: entry.relative,
              sha256: entry.sha256,
              kind: "publication",
            })),
          );
          return {
            beforeActivate() {
              beforeActivate = true;
              assertExecutionIdentity(root, prospective);
              receipt = prospective;
              throw new Error("injected preactivation failure");
            },
            rollback() {
              receipt = identity;
            },
          };
        },
      }),
    /injected preactivation failure/,
  );
  assert.equal(beforeActivate, true);
  assert.equal(receipt, identity);
  assert.deepEqual(fs.readFileSync(path.join(root, source)), before);
  assert.equal(
    fs.existsSync(path.join(root, "data/approved-snapshot.json")),
    false,
  );
  assertExecutionIdentity(root, identity);
});

// Real CLI commands in a disposable checkout use a strict fake transport. No
// collection reaches HTTP, and no live workspace data is changed.
test(
  "CLI two sequential successful sources can update their own ledger without invalidating the run",
  { timeout: 60_000 },
  (t) => {
    const root = repository(t);
    fs.cpSync(path.join(ROOT, "scripts"), path.join(root, "scripts"), {
      recursive: true,
    });
    for (const name of [
      "event-pipeline-config.json",
      "provider-policy.json",
      "event-authority-registry.json",
    ])
      fs.copyFileSync(
        path.join(ROOT, "data", name),
        path.join(root, "data", name),
      );
    write(root, "data/approved-pois.js", "export const APPROVED_POIS = [];\n");
    write(
      root,
      "data/approved-landmarks.js",
      "export const APPROVED_LANDMARKS = [];\n",
    );
    write(root, "package.json", '{"type":"module"}');
    fs.symlinkSync(
      path.join(ROOT, "node_modules"),
      path.join(root, "node_modules"),
      "dir",
    );
    const config = JSON.parse(
      fs.readFileSync(path.join(root, "data/event-pipeline-config.json")),
    );
    config.sources = config.sources.filter((source) =>
      ["Catch.sg", "SISTIC"].includes(source.name),
    );
    write(root, "data/event-pipeline-config.json", JSON.stringify(config));
    write(
      root,
      "pull_data.md",
      manifest.replaceAll("Alpha", "Catch.sg").replaceAll("Beta", "SISTIC"),
    );
    const preload = write(
      root,
      "fake-fetch.mjs",
      `globalThis.fetch = async (url) => { if (!/catch\\.sg|sistic\\.com\\.sg/.test(String(url))) throw new Error('Unexpected network attempt'); const response = new Response(JSON.stringify(String(url).includes('catch.sg') ? {data:{Items:[],ItemTotal:0,PageTotal:0}} : {data:[],total_records:0}), {status:200,headers:{'content-type':'application/json'}}); Object.defineProperty(response,'url',{value:String(url)}); return response; };\n`,
    );
    git(root, "add", ".");
    git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "CLI fixture",
    );
    const environment = {
      ...process.env,
      EVENT_PIPELINE_OUTPUT_ROOT: path.join(root, "outputs/runs"),
      EVENT_PIPELINE_FRONTEND_ROOT: root,
      EVENT_PIPELINE_ALIAS_REGISTRY: path.join(
        root,
        "data/venue-alias-registry.json",
      ),
      EVENT_PIPELINE_RESOLUTION_CACHE: path.join(root, "outputs/cache.json"),
    };
    const invoke = (...args) =>
      spawnSync(
        process.execPath,
        [
          "--import",
          preload,
          path.join(root, "scripts/event-pipeline.mjs"),
          ...args,
        ],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          env: environment,
        },
      );
    const invalidCache = path.join(root, "must-not-be-created.mjs");
    const invalid = spawnSync(
      process.execPath,
      [
        "--import",
        preload,
        path.join(root, "scripts/event-pipeline.mjs"),
        "start",
        "--date",
        "2026-11-14",
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...environment, EVENT_PIPELINE_RESOLUTION_CACHE: invalidCache },
      },
    );
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /collides with code\/configuration/);
    assert.equal(fs.existsSync(invalidCache), false);
    const started = invoke("start", "--date", "2026-11-15");
    assert.equal(started.status, 3, started.stderr);
    const { runId } = JSON.parse(started.stdout);
    for (const source of ["Catch.sg", "SISTIC"]) {
      const result = invoke(
        "collect-source",
        "--run",
        runId,
        "--source",
        source,
      );
      assert.equal(result.status, 3, result.stderr);
      const progress = JSON.parse(result.stdout);
      assert.equal(progress.complete, false);
      const state = JSON.parse(
        fs.readFileSync(
          path.join(root, "outputs/runs", runId, "orchestrator-state.json"),
        ),
      );
      assert.equal(
        state.sources[source].status,
        "success",
        JSON.stringify(state.sources[source]),
      );
    }
    const run = JSON.parse(
      fs.readFileSync(path.join(root, "outputs/runs", runId, "run.json")),
    );
    assert.equal(
      run.executionIdentity.managedWrites["pull_data.md"].kind,
      "ledger",
    );
    assertExecutionIdentity(root, run.executionIdentity);
  },
);
