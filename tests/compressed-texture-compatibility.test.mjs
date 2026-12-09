import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const gltfRequire = createRequire(require.resolve("@loaders.gl/gltf"));
const texturesEntry = gltfRequire.resolve("@loaders.gl/textures");
const textures = gltfRequire("@loaders.gl/textures");
const { GLTFLoader } = require("@loaders.gl/gltf");
const { parse } = require("@loaders.gl/core");

test(
  "patched textures preserve GLTF 3 and Luma 8 compressed mipmap contracts offline",
  { timeout: 15_000 },
  async () => {
    assert.equal(typeof textures.BasisLoader.parse, "function");
    assert.equal(typeof textures.selectSupportedBasisFormat, "function");
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "amble-basis-"));
    try {
      // The installed package includes its encoder and WASM. Inject them directly
      // so this test neither downloads codecs nor starts a provider/worker.
      const libraries = path.join(path.dirname(texturesEntry), "libs");
      const encoderPath = path.join(temporary, "encoder.cjs");
      fs.copyFileSync(path.join(libraries, "basis_encoder.js"), encoderPath);
      const module = await require(encoderPath)({
        wasmBinary: fs.readFileSync(path.join(libraries, "basis_encoder.wasm")),
        print() {},
      });
      module.initializeBasis();
      const modules = { basisEncoder: module };
      const buffer = await textures.KTX2BasisWriter.encode(
        {
          width: 4,
          height: 4,
          data: new Uint8Array(64).fill(255),
        },
        { modules, "ktx2-basis-writer": { encodeUASTC: true } },
      );
      const basis = {
        format: "bc1",
        containerFormat: "ktx2",
        module: "encoder",
      };
      const imageUri =
        "data:image/ktx2;base64," + Buffer.from(buffer).toString("base64");
      let fetches = 0;
      const gltf = await GLTFLoader.parse(
        JSON.stringify({
          asset: { version: "2.0" },
          images: [{ uri: imageUri, mimeType: "image/ktx2" }],
          textures: [{ source: 0 }],
        }),
        {
          gltf: { loadImages: true, loadBuffers: true, postProcess: false },
          worker: false,
          modules,
          basis,
        },
        {
          fetch: async (url) => {
            assert.equal(url, imageUri);
            fetches += 1;
            return new Response(buffer);
          },
          parse: (data, loaders, options) =>
            parse(data, loaders, { ...options, worker: false, modules, basis }),
        },
      );
      assert.equal(fetches, 1);
      const image = gltf.images[0];
      assert.equal(image.compressed, true);
      assert.equal(image.data.length, 1);
      const mipmap = image.data[0];
      assert.equal(mipmap.width, 4);
      assert.equal(mipmap.height, 4);
      assert.equal(
        mipmap.format,
        0x83f0,
        "Legacy Luma needs the numeric WebGL BC1 format",
      );
      assert.ok(mipmap.data instanceof Uint8Array);
      assert.equal(mipmap.data.byteLength, 8);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  },
);
