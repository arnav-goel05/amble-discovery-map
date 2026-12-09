import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { build, createServer } from "vite";
const { publicAssetsPlugin } = createRequire(import.meta.url)(
  "../scripts/vite-public-assets-plugin.cjs",
);
const write = (root, ref, value) => {
  const file = path.join(root, ref);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
};
function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "vite-public-assets-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  write(root, "index.html", '<script type="module" src="/main.js"></script>');
  write(root, "main.js", 'console.log("generated application");');
  return root;
}
const tinyBuild = (root, options = {}) =>
  build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [publicAssetsPlugin()],
    build: {
      outDir: options.outDir || "dist",
      minify: false,
      rolldownOptions: { output: { entryFileNames: "assets/app-[hash].js" } },
    },
    ...options,
  });
test("actual Vite build omits only pristine and local R2 caches and preserves public assets and generated bundle collisions", async (t) => {
  const root = fixture(t);
  const first = await tinyBuild(root),
    entry = first.output.find(
      (item) => item.type === "chunk" && item.isEntry,
    ).fileName;
  write(
    root,
    "public/poi-tiles/source/1/2/3.b3dm",
    "private pristine source cache poison",
  );
  write(
    root,
    "public/poi-tiles/source-sibling/tile.b3dm",
    "renderable sibling",
  );
  write(
    root,
    "public/poi-tiles/releases/pinned/content/tile.b3dm",
    "local R2 cache",
  );
  write(
    root,
    "public/poi-tiles/releases-sibling/tile.b3dm",
    "renderable release sibling",
  );
  write(root, "public/poi-tiles/venue/tile.b3dm", "renderable POI");
  write(
    root,
    "public/poi-tiles/venue/tileset.json",
    '{"asset":{"version":"1.0"}}',
  );
  write(root, "public/fonts/test.woff2", "font");
  write(root, "public/context.json", "context");
  write(root, "public/keep.txt", "static");
  write(root, `public/${entry}`, "bundle collision poison");
  write(root, "public/index.html/child.txt", "ancestor collision poison");
  const result = await tinyBuild(root);
  assert.equal(
    result.output.find((item) => item.type === "chunk" && item.isEntry)
      .fileName,
    entry,
  );
  assert.match(
    fs.readFileSync(path.join(root, "dist", entry), "utf8"),
    /generated application/,
  );
  assert.equal(fs.existsSync(path.join(root, "dist/poi-tiles/source")), false);
  assert.equal(
    fs.existsSync(path.join(root, "dist/poi-tiles/releases")),
    false,
  );
  for (const ref of [
    "poi-tiles/releases-sibling/tile.b3dm",
    "poi-tiles/source-sibling/tile.b3dm",
    "poi-tiles/venue/tile.b3dm",
    "poi-tiles/venue/tileset.json",
    "fonts/test.woff2",
    "context.json",
    "keep.txt",
  ])
    assert.equal(
      fs.readFileSync(path.join(root, "dist", ref), "utf8"),
      fs.readFileSync(path.join(root, "public", ref), "utf8"),
    );
  assert.match(
    fs.readFileSync(path.join(root, "dist/index.html"), "utf8"),
    /script/,
  );
  assert.equal(
    fs.readFileSync(
      path.join(root, "public/poi-tiles/source/1/2/3.b3dm"),
      "utf8",
    ),
    "private pristine source cache poison",
  );
  write(root, "public/keep.txt", "updated static asset");
  await tinyBuild(root, {
    build: {
      outDir: "dist",
      emptyOutDir: false,
      rolldownOptions: { output: { entryFileNames: "assets/app-[hash].js" } },
    },
  });
  assert.equal(
    fs.readFileSync(path.join(root, "dist/keep.txt"), "utf8"),
    "updated static asset",
  );
});
test("custom resolved publicDir and inherited Cloudflare output keep all non-cache files", async (t) => {
  const root = fixture(t);
  write(root, "web-public/poi-tiles/source/tile.b3dm", "excluded");
  write(
    root,
    "web-public/poi-tiles/releases/pinned/tile.b3dm",
    "excluded cache",
  );
  write(root, "web-public/poi-tiles/hall/tile.b3dm", "included");
  await tinyBuild(root, {
    publicDir: "web-public",
    build: { outDir: ".cloudflare-public" },
  });
  assert.equal(
    fs.existsSync(path.join(root, ".cloudflare-public/poi-tiles/source")),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(root, ".cloudflare-public/poi-tiles/releases")),
    false,
  );
  assert.equal(
    fs.readFileSync(
      path.join(root, ".cloudflare-public/poi-tiles/hall/tile.b3dm"),
      "utf8",
    ),
    "included",
  );
});
test("publicDir false disables custom copying", async (t) => {
  const root = fixture(t);
  write(root, "public/do-not-copy.txt", "disabled");
  await tinyBuild(root, { publicDir: false });
  assert.equal(fs.existsSync(path.join(root, "dist/do-not-copy.txt")), false);
});
test("dev watcher ignores exact cache subtrees while HTTP serves the local R2 cache", async (t) => {
  const root = fixture(t);
  write(
    root,
    "public/poi-tiles/releases/pinned/tile.b3dm",
    "served local R2 bytes",
  );
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [publicAssetsPlugin()],
    server: {
      host: "127.0.0.1",
      port: 0,
      watch: { ignored: ["**/existing-ignore/**"] },
    },
  });
  t.after(() => server.close());
  const ignored = server.config.server.watch.ignored,
    exclude = ignored.find((value) => typeof value === "function");
  assert.ok(ignored.includes("**/existing-ignore/**"));
  assert.equal(exclude(path.join(root, "public/poi-tiles/source")), true);
  assert.equal(
    exclude(path.join(root, "public/poi-tiles/source/1/tile.b3dm")),
    true,
  );
  assert.equal(exclude(path.join(root, "public/poi-tiles/releases")), true);
  assert.equal(
    exclude(path.join(root, "public/poi-tiles/releases/pinned/tile.b3dm")),
    true,
  );
  for (const ref of [
    "public/poi-tiles/releases-sibling/tile.b3dm",
    "elsewhere/poi-tiles/releases/tile.b3dm",
    "public/poi-tiles/source-sibling/tile.b3dm",
    "public/poi-tiles/venue/tile.b3dm",
    "public/fonts/font.woff2",
    "elsewhere/poi-tiles/source/tile.b3dm",
  ])
    assert.equal(exclude(path.join(root, ref)), false);
  await server.listen();
  const response = await fetch(
    new URL(
      "/poi-tiles/releases/pinned/tile.b3dm",
      server.resolvedUrls.local[0],
    ),
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "served local R2 bytes");
});
test("a public file cannot replace the directory containing a generated hashed chunk", async (t) => {
  const root = fixture(t);
  write(root, "public/assets", "ancestor file poison");
  await tinyBuild(root);
  assert.equal(fs.statSync(path.join(root, "dist/assets")).isDirectory(), true);
});
test("public asset clones remain independent when the generated copy is changed", async (t) => {
  const root = fixture(t);
  write(root, "public/poi-tiles/venue/tile.b3dm", "unchanged source geometry");
  await tinyBuild(root);
  const source = path.join(root, "public/poi-tiles/venue/tile.b3dm"),
    output = path.join(root, "dist/poi-tiles/venue/tile.b3dm");
  assert.notEqual(fs.statSync(source).ino, fs.statSync(output).ino);
  fs.writeFileSync(output, "changed generated copy");
  assert.equal(fs.readFileSync(source, "utf8"), "unchanged source geometry");
});
