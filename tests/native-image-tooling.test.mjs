import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// Resolve through the existing 3D tool's actual glTF consumer, rather than
// accidentally testing an unrelated root-only copy of the native dependency.
const toolRequire = createRequire(require.resolve("3d-tiles-tools"));
const functionsRequire = createRequire(
  toolRequire.resolve("@gltf-transform/functions"),
);
const pixelsRequire = createRequire(functionsRequire.resolve("ndarray-pixels"));
const { getPixels, savePixels } = functionsRequire("ndarray-pixels");
const sharp = pixelsRequire("sharp");

test("the retained 3D image consumer loads patched Sharp and native libvips", () => {
  assert.equal(sharp.versions.sharp, "0.35.5");
  const [major, minor, patch] = sharp.versions.vips.split(".").map(Number);
  assert.ok(
    major > 8 || (major === 8 && (minor > 18 || (minor === 18 && patch >= 7))),
  );
  assert.equal(pixelsRequire.resolve("sharp"), require.resolve("sharp"));
});

test(
  "legacy ndarray image decode and encode retain pixel orientation, colours and alpha",
  { timeout: 5000 },
  async () => {
    const width = 3;
    const height = 2;
    const raw = Buffer.from([
      255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0, 16, 32, 64, 1, 200, 150,
      100, 254, 4, 8, 12, 255,
    ]);
    const source = await sharp(raw, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer();
    const pixels = await getPixels(source, "image/png");
    assert.deepEqual(pixels.shape, [width, height, 4]);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        for (let channel = 0; channel < 4; channel++) {
          assert.equal(
            pixels.get(x, y, channel),
            raw[(y * width + x) * 4 + channel],
          );
        }
    const encoded = await savePixels(pixels, "image/png");
    const decoded = await sharp(encoded)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.deepEqual(
      {
        width: decoded.info.width,
        height: decoded.info.height,
        channels: decoded.info.channels,
      },
      { width, height, channels: 4 },
    );
    assert.deepEqual(decoded.data, raw);
  },
);

test(
  "malformed image bytes fail through both native and legacy consumer APIs",
  { timeout: 5000 },
  async () => {
    const malformed = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      Buffer.alloc(24),
    ]);
    await assert.rejects(sharp(malformed).metadata(), Error);
    await assert.rejects(getPixels(malformed, "image/png"), Error);
  },
);
