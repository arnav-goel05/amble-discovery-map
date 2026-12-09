import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { createServer } from "vite";
const { stagedGeometryPlugin } = createRequire(import.meta.url)(
  "../scripts/vite-staged-geometry-plugin.cjs",
);
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
};
test("Vite serves only declared current run geometry outside its workspace", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vite-graph-workspace-")),
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), "vite-graph-run-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  });
  write(path.join(root, "index.html"), "workspace");
  const graph = write(
    path.join(runDir, "frontend/snapshot-geometry/background-tileset.json"),
    '{"root":{}}',
  );
  const privateFile = write(
    path.join(runDir, "frontend/snapshot-geometry-inputs.json"),
    "private sourcepaths",
  );
  const sibling = write(
    path.join(runDir, "sibling-run/frontend/snapshot-geometry/tileset.json"),
    "unrelated",
  );
  const server = await createServer({
    root,
    configFile: false,
    plugins: [stagedGeometryPlugin({ runDir })],
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0 },
  });
  t.after(() => server.close());
  await server.listen();
  const origin = server.resolvedUrls.local[0];
  const get = (file) => fetch(new URL(`/@fs${file}`, origin));
  assert.equal((await get(graph)).status, 200);
  assert.equal((await get(fs.realpathSync(graph))).status, 200);
  assert.equal((await get(privateFile)).status, 403);
  assert.equal((await get(sibling)).status, 403);
  assert.ok(
    server.config.server.fs.allow.includes(
      fs.realpathSync(path.dirname(graph)),
    ),
  );
  assert.equal(
    server.config.server.fs.allow.includes(fs.realpathSync(runDir)),
    false,
  );
});
test("missing or symlink-escaped current graph cannot widen Vite access", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vite-graph-invalid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { server: { fs: { allow: [root] } } };
  stagedGeometryPlugin({ runDir: path.join(root, "missing") }).configResolved(
    config,
  );
  assert.deepEqual(config.server.fs.allow, [root]);
  const run = path.join(root, "run"),
    outside = path.join(root, "outside");
  fs.mkdirSync(path.join(run, "frontend"), { recursive: true });
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(run, "frontend/snapshot-geometry"), "dir");
  assert.throws(
    () => stagedGeometryPlugin({ runDir: run }).configResolved(config),
    /within the declared run/,
  );
  assert.deepEqual(config.server.fs.allow, [root]);
});
