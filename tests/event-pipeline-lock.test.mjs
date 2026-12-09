import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  createPipelineLock,
  runPipelineChild,
} from "../scripts/event-pipeline.mjs";
import { temporaryState } from "./helpers/baseline-fixtures.mjs";

const pipelineModule = pathToFileURL(
  resolve("scripts/event-pipeline.mjs"),
).href;
const deadPid = 2147483647;
const writeLock = (path, overrides = {}) => {
  const lock = {
    runId: "interrupted-run",
    startedAt: new Date().toISOString(),
    owner: { host: hostname(), pid: deadPid },
    ...overrides,
  };
  const bytes = `${JSON.stringify(lock, null, 2)}\n`;
  writeFileSync(path, bytes);
  return { lock, bytes };
};
async function waitFor(predicate, child) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    if (child.exitCode !== null)
      throw new Error(`Fixture exited early: ${child.exitCode}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error("Fixture did not become ready");
}

test("ordinary admission keeps the same-host dead-owner two-hour threshold", () => {
  const state = temporaryState();
  const path = join(state.root, ".lock"),
    manager = createPipelineLock(path);
  try {
    const young = writeLock(path);
    assert.throws(() => manager.acquire("new-run"), /lock already exists/);
    assert.equal(readFileSync(path, "utf8"), young.bytes);
    writeLock(path, {
      startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    });
    manager.acquire("new-run");
    assert.equal(JSON.parse(readFileSync(path)).runId, "new-run");
    assert.equal(manager.release(), true);
    for (const owner of [
      { host: "foreign-host", pid: deadPid },
      { host: hostname(), pid: process.pid },
    ]) {
      const protectedLock = writeLock(path, {
        owner,
        startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      });
      assert.throws(() => manager.acquire("new-run"), /lock already exists/);
      assert.equal(readFileSync(path, "utf8"), protectedLock.bytes);
    }
  } finally {
    state.cleanup();
  }
});

test("explicit interruption cleanup accepts only the exact same-host dead owner, run and timestamp", () => {
  const state = temporaryState();
  const path = join(state.root, ".lock"),
    manager = createPipelineLock(path);
  try {
    const { lock, bytes } = writeLock(path);
    const args = {
      runId: lock.runId,
      ownerPid: lock.owner.pid,
      startedAt: lock.startedAt,
    };
    for (const invalid of [
      { ...args, runId: "different" },
      { ...args, ownerPid: process.pid },
      { ...args, startedAt: "2020-01-01T00:00:00Z" },
      { ...args, ownerPid: undefined },
    ]) {
      assert.throws(() => manager.cleanupInterrupted(invalid), /cleanup/);
      assert.equal(readFileSync(path, "utf8"), bytes);
    }
    assert.equal(manager.cleanupInterrupted(args).released, true);
    assert.equal(existsSync(path), false);
    for (const owner of [
      { host: "foreign-host", pid: deadPid },
      { host: hostname(), pid: process.pid },
      { host: hostname(), pid: -1 },
    ]) {
      const other = writeLock(path, { owner });
      assert.throws(
        () =>
          manager.cleanupInterrupted({
            ...args,
            ownerPid: owner.pid,
            startedAt: other.lock.startedAt,
          }),
        /cleanup/,
      );
      assert.equal(readFileSync(path, "utf8"), other.bytes);
    }
  } finally {
    state.cleanup();
  }
});

test("release never deletes an unowned or replaced lock", () => {
  const state = temporaryState();
  const path = join(state.root, ".lock"),
    manager = createPipelineLock(path);
  try {
    const foreign = writeLock(path);
    assert.equal(manager.release(), false);
    assert.equal(readFileSync(path, "utf8"), foreign.bytes);
    manager.cleanupInterrupted({
      runId: foreign.lock.runId,
      ownerPid: foreign.lock.owner.pid,
      startedAt: foreign.lock.startedAt,
    });
    manager.acquire("owned-run");
    const replacement = writeLock(path, { runId: "replacement-run" });
    assert.equal(manager.release(), false);
    assert.equal(readFileSync(path, "utf8"), replacement.bytes);
  } finally {
    state.cleanup();
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} releases only the command's own lock`, async () => {
    const state = temporaryState();
    const path = join(state.root, ".lock");
    const script = `import {createPipelineLock,installPipelineInterruptionHandlers} from ${JSON.stringify(pipelineModule)};const lock=createPipelineLock(${JSON.stringify(path)});installPipelineInterruptionHandlers(lock);lock.acquire('signal-run');console.log('ready');setInterval(()=>{},1000);`;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await waitFor(
        () =>
          existsSync(path) && readFileSync(path, "utf8").trim().endsWith("}"),
        child,
      );
      const exit = once(child, "exit");
      child.kill(signal);
      const [code] = await exit;
      assert.equal(code, signal === "SIGINT" ? 130 : 143);
      assert.equal(existsSync(path), false);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      state.cleanup();
    }
  });
}

test("parent interruption stops its active child before exit and never starts a follow-on stage", async () => {
  const state = temporaryState();
  const path = join(state.root, ".lock"),
    followOn = join(state.root, "follow-on"),
    childExit = join(state.root, "child-exit");
  const inner = `import {writeFileSync} from 'node:fs';import {createPipelineLock,installPipelineInterruptionHandlers} from ${JSON.stringify(pipelineModule)};const lock=createPipelineLock(${JSON.stringify(path)});installPipelineInterruptionHandlers(lock);lock.acquire('child-run');process.on('exit',code=>writeFileSync(${JSON.stringify(childExit)},String(code)));setInterval(()=>{},1000);`;
  const outer = `import {writeFileSync} from 'node:fs';import {installPipelineInterruptionHandlers,runPipelineChild} from ${JSON.stringify(pipelineModule)};installPipelineInterruptionHandlers();await runPipelineChild(['--input-type=module','-e',${JSON.stringify(inner)}]);writeFileSync(${JSON.stringify(followOn)},'unsafe follow-on');`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", outer], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitFor(
      () => existsSync(path) && readFileSync(path, "utf8").trim().endsWith("}"),
      child,
    );
    const pid = JSON.parse(readFileSync(path)).owner.pid;
    const exit = once(child, "exit");
    child.kill("SIGINT");
    assert.equal((await exit)[0], 130);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(followOn), false);
    assert.equal(readFileSync(childExit, "utf8"), "130");
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    state.cleanup();
  }
});

test("async stage execution preserves failure output and enforces bounded capture", async () => {
  const failed = await runPipelineChild([
    "-e",
    "process.stdout.write('输出');process.stderr.write('failure detail');process.exit(7)",
  ]);
  assert.equal(failed.status, 7);
  assert.equal(failed.stdout, "输出");
  assert.equal(failed.stderr, "failure detail");
  const excessive = await runPipelineChild(
    ["-e", "process.stdout.write('x'.repeat(16384));setInterval(()=>{},1000)"],
    { maxBuffer: 1024 },
  );
  assert.equal(excessive.status, null);
  assert.match(excessive.stderr, /exceeded its bounded buffer/);
  assert.equal(Buffer.byteLength(excessive.stdout), 0);
});
