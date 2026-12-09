import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build, createServer } from "vite";
import compact from "../scripts/lib/compact-map-context.cjs";

const { ASSETS, compactMapContext, compactMapContextPlugin } = compact;
const root = fileURLToPath(new URL("../", import.meta.url));

test("approved context delivery preserves every property and coordinate", () => {
  for (const asset of ASSETS) {
    const original = fs.readFileSync(path.join(root, asset), "utf8");
    const delivered = compactMapContext(original);
    assert.deepEqual(JSON.parse(delivered), JSON.parse(original));
    assert.ok(delivered.length < original.length * 0.6, asset);
    assert.equal(fs.readFileSync(path.join(root, asset), "utf8"), original);
  }
  assert.throws(() => compactMapContext("{}"), /FeatureCollection/);
});

test("development and hashed production assets deliver identical compact GeoJSON", async () => {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "amble-context-")),
  );
  const asset = "data/discovery-areas.geojson";
  const source = `${JSON.stringify(
    {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {
            areaId: "ura-subzone:exact",
            sourceFeatureHash: "unchanged",
          },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [103.1234567890123, 1.234567890123],
                [103.2, 1.3],
                [103.1, 1.3],
                [103.1234567890123, 1.234567890123],
              ],
            ],
          },
        },
      ],
    },
    null,
    2,
  )}\n`;
  fs.mkdirSync(path.join(directory, "data"));
  fs.writeFileSync(path.join(directory, asset), source);
  fs.writeFileSync(
    path.join(directory, "index.html"),
    '<script type="module" src="/main.js"></script>',
  );
  fs.writeFileSync(
    path.join(directory, "main.js"),
    `import url from './${asset}?url'; globalThis.contextUrl = url;`,
  );
  let server;
  try {
    const config = {
      root: directory,
      configFile: false,
      logLevel: "silent",
      plugins: [compactMapContextPlugin()],
    };
    server = await createServer({
      ...config,
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    const base = `http://127.0.0.1:${server.httpServer.address().port}`;
    const development = await fetch(`${base}/${asset}`).then((response) =>
      response.text(),
    );
    assert.equal(development, compactMapContext(source));
    const module = await fetch(`${base}/${asset}?url&import`).then((response) =>
      response.text(),
    );
    assert.match(module, /export default/);
    const head = await fetch(`${base}/${asset}`, { method: "HEAD" });
    assert.equal(
      Number(head.headers.get("Content-Length")),
      Buffer.byteLength(development),
    );
    assert.equal(await head.text(), "");
    const result = await build({ ...config, build: { write: false } });
    const emitted = result.output.find(
      (entry) => entry.type === "asset" && entry.fileName.endsWith(".geojson"),
    );
    assert.ok(emitted, "Production emits a real hashed asset");
    assert.match(emitted.fileName, /^assets\/discovery-areas-[\w-]+\.geojson$/);
    assert.equal(String(emitted.source), development);
    const script = result.output.find((entry) => entry.type === "chunk");
    assert.ok(script.code.includes(path.basename(emitted.fileName)));
    assert.equal(fs.readFileSync(path.join(directory, asset), "utf8"), source);
  } finally {
    await server?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
