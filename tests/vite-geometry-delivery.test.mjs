import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { createServer } from "vite";
const { geometryDeliveryPlugin } = createRequire(import.meta.url)(
  "../scripts/vite-geometry-delivery-plugin.cjs",
);
async function serverFixture(t, options = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "geometry-delivery-")),
  );
  fs.writeFileSync(
    path.join(root, "index.html"),
    "<html><body>ordinary SPA route</body></html>",
  );
  const geometry = path.join(root, "geometry"),
    pois = path.join(root, "public/poi-tiles");
  fs.mkdirSync(geometry, { recursive: true });
  fs.mkdirSync(pois, { recursive: true });
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [
      geometryDeliveryPlugin({
        roots: [
          ["/optimized-tiles/", geometry],
          ["/poi-tiles/", pois],
        ],
        fallbackOrigin: "",
        ...options,
      }),
    ],
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    geometry,
    pois,
    url: `http://127.0.0.1:${server.httpServer.address().port}`,
  };
}
test("missing geometry returns a real JSON404 instead of the SPA HTML while ordinary routes keep working", async (t) => {
  const f = await serverFixture(t);
  for (const ref of [
    "/optimized-tiles/missing.b3dm?buildingRelease=verified",
    "/poi-tiles/missing/tileset.json",
  ]) {
    const r = await fetch(f.url + ref);
    assert.equal(r.status, 404);
    assert.match(r.headers.get("content-type"), /application\/json/);
    assert.deepEqual(await r.json(), { error: "geometry_asset_missing" });
  }
  const head = await fetch(f.url + "/optimized-tiles/missing.b3dm", {
    method: "HEAD",
  });
  assert.equal(head.status, 404);
  assert.equal(await head.text(), "");
  const spa = await fetch(f.url + "/ordinary-route");
  assert.equal(spa.status, 200);
  assert.match(await spa.text(), /ordinary SPA route/);
});
test("local renderable geometry remains byte-exact and supports HEAD and ranges", async (t) => {
  const f = await serverFixture(t),
    bytes = Buffer.from("b3dm real local geometry fixture");
  fs.writeFileSync(path.join(f.geometry, "tile.b3dm"), bytes);
  const full = await fetch(f.url + "/optimized-tiles/tile.b3dm");
  assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
  const partial = await fetch(f.url + "/optimized-tiles/tile.b3dm", {
    headers: { Range: "bytes=4-7" },
  });
  assert.equal(partial.status, 206);
  assert.equal(
    partial.headers.get("content-range"),
    `bytes 4-7/${bytes.length}`,
  );
  assert.deepEqual(
    Buffer.from(await partial.arrayBuffer()),
    bytes.subarray(4, 8),
  );
  const head = await fetch(f.url + "/optimized-tiles/tile.b3dm", {
    method: "HEAD",
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(bytes.length));
  assert.equal(await head.text(), "");
});
test("remote404 and delivery errors remain geometry errors rather than successful HTML pages", async (t) => {
  let unavailable = false;
  let htmlSuccess = false;
  const calls = [];
  const f = await serverFixture(t, {
    fallbackOrigin: "https://public-assets.example.test",
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), method: options.method });
      if (unavailable) throw Error("fixture unavailable");
      if (htmlSuccess)
        return new Response("<html>SPA fallback</html>", {
          headers: { "content-type": "text/html" },
        });
      return new Response("<html>upstream missing</html>", { status: 404 });
    },
  });
  const missing = await fetch(
    f.url + "/poi-tiles/releases/id/tile.b3dm?buildingRelease=id",
  );
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "geometry_asset_missing" });
  assert.equal(
    calls[0].url,
    "https://public-assets.example.test/poi-tiles/releases/id/tile.b3dm?buildingRelease=id",
  );
  htmlSuccess = true;
  const html = await fetch(f.url + "/optimized-tiles/tile.b3dm");
  assert.equal(html.status, 502);
  assert.deepEqual(await html.json(), { error: "geometry_asset_unavailable" });
  unavailable = true;
  const failed = await fetch(f.url + "/optimized-tiles/tile.b3dm");
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), {
    error: "geometry_asset_unavailable",
  });
});
