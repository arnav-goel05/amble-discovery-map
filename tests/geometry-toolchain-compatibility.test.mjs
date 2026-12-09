import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  readB3dm,
  writeB3dm,
} from "../scripts/lib/background-lite-b3dm-container.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const positions = [0, 0, 0, 2, 0, 0, 0, 3, 0];
const align = (bytes, fill = 0) =>
  Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4, fill)]);

function glbFixture(image) {
  const vertexBytes = Buffer.from(new Float32Array(positions).buffer);
  const uvBytes = Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1]).buffer);
  const indexBytes = align(Buffer.from(new Uint16Array([0, 1, 2]).buffer));
  const binary = align(
    Buffer.concat([vertexBytes, uvBytes, indexBytes, image]),
  );
  const json = {
    asset: { version: "2.0", generator: "amble-isolated-toolchain-test" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      {
        mesh: 0,
        translation: [10, 20, 30],
        extras: { fixtureIdentity: "bounded-triangle" },
      },
    ],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 1 },
            indices: 2,
            material: 0,
            mode: 4,
          },
        ],
      },
    ],
    buffers: [{ byteLength: binary.length }],
    bufferViews: [
      {
        buffer: 0,
        byteOffset: 0,
        byteLength: vertexBytes.length,
        target: 34962,
      },
      {
        buffer: 0,
        byteOffset: vertexBytes.length,
        byteLength: uvBytes.length,
        target: 34962,
      },
      {
        buffer: 0,
        byteOffset: vertexBytes.length + uvBytes.length,
        byteLength: 6,
        target: 34963,
      },
      {
        buffer: 0,
        byteOffset: vertexBytes.length + uvBytes.length + indexBytes.length,
        byteLength: image.length,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [2, 3, 0],
      },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" },
      { bufferView: 2, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    images: [{ bufferView: 3, mimeType: "image/png" }],
    samplers: [{}],
    textures: [{ sampler: 0, source: 0 }],
    materials: [
      {
        name: "preserved-fixture-material",
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          baseColorFactor: [0.75, 0.5, 0.25, 1],
          metallicFactor: 0,
          roughnessFactor: 0.8,
        },
      },
    ],
  };
  const jsonBytes = align(Buffer.from(JSON.stringify(json)), 32);
  const bytes = Buffer.alloc(12 + 8 + jsonBytes.length + 8 + binary.length);
  bytes.write("glTF");
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(jsonBytes.length, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  jsonBytes.copy(bytes, 20);
  const offset = 20 + jsonBytes.length;
  bytes.writeUInt32LE(binary.length, offset);
  bytes.writeUInt32LE(0x004e4942, offset + 4);
  binary.copy(bytes, offset + 8);
  return bytes;
}

function parseGlb(bytes) {
  assert.equal(bytes.toString("ascii", 0, 4), "glTF");
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const length = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.toString("utf8", 20, 20 + length));
  const binary = bytes.subarray(20 + length + 8);
  return { json, binary };
}

function cli(executable, args) {
  const result = spawnSync(
    path.join(root, "node_modules/.bin", executable),
    args,
    {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, CI_EXTERNAL_SERVICES: "forbidden" },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${executable}: ${result.stderr}`);
}

async function decodedPositions(json, binary) {
  const draco = require("draco3dgltf");
  const module = await draco.createDecoderModule({});
  const decoder = new module.Decoder();
  const buffer = new module.DecoderBuffer();
  const mesh = new module.Mesh();
  const values = new module.DracoFloat32Array();
  const extension =
    json.meshes[0].primitives[0].extensions.KHR_draco_mesh_compression;
  const view = json.bufferViews[extension.bufferView];
  const bytes = binary.subarray(
    view.byteOffset || 0,
    (view.byteOffset || 0) + view.byteLength,
  );
  try {
    buffer.Init(new Int8Array(bytes), bytes.length);
    const status = decoder.DecodeBufferToMesh(buffer, mesh);
    assert.ok(status.ok(), status.error_msg());
    assert.equal(mesh.num_faces(), 1);
    assert.equal(mesh.num_points(), 3);
    const attribute = decoder.GetAttributeByUniqueId(
      mesh,
      extension.attributes.POSITION,
    );
    assert.ok(decoder.GetAttributeFloatForAllPoints(mesh, attribute, values));
    return Array.from({ length: 3 }, (_, index) =>
      Array.from({ length: 3 }, (_, axis) => values.GetValue(index * 3 + axis)),
    ).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  } finally {
    for (const value of [values, mesh, buffer, decoder]) module.destroy(value);
  }
}

test(
  "installed geometry CLIs preserve textured geometry through the exact Draco optimization chain",
  { timeout: 120_000 },
  async (t) => {
    const temporary = fs.mkdtempSync(
      path.join(os.tmpdir(), "amble-toolchain-fixture-"),
    );
    t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
    const sharp = require("sharp");
    const image = await sharp({
      create: {
        width: 2,
        height: 2,
        channels: 4,
        background: { r: 180, g: 90, b: 40, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const source = path.join(temporary, "source.b3dm");
    const extracted = path.join(temporary, "source.glb");
    const processed = path.join(temporary, "processed.glb");
    const result = path.join(temporary, "result.b3dm");
    fs.writeFileSync(
      source,
      writeB3dm(
        {
          header: { version: 1 },
          featureTableJson: Buffer.from('{"BATCH_LENGTH":0}  '),
          featureTableBinary: Buffer.alloc(0),
          batchTableJson: Buffer.alloc(0),
          batchTableBinary: Buffer.alloc(0),
        },
        glbFixture(image),
      ),
    );
    const sourceBytes = fs.readFileSync(source);
    cli("3d-tiles-tools", ["b3dmToGlb", "-f", "-i", source, "-o", extracted]);
    cli("gltf-pipeline", [
      "-i",
      extracted,
      "-o",
      processed,
      "-d",
      "--draco.quantizePositionBits",
      "14",
      "--draco.compressionLevel",
      "10",
    ]);
    cli("3d-tiles-tools", ["glbToB3dm", "-f", "-i", processed, "-o", result]);
    const tile = readB3dm(fs.readFileSync(result));
    const { json, binary } = parseGlb(tile.glb);
    assert.ok(json.extensionsRequired.includes("KHR_draco_mesh_compression"));
    assert.deepEqual(json.nodes[0].translation, [10, 20, 30]);
    assert.equal(json.nodes[0].extras.fixtureIdentity, "bounded-triangle");
    const primitive = json.meshes[0].primitives[0];
    const material = json.materials[primitive.material];
    assert.equal(material.name, "preserved-fixture-material");
    assert.deepEqual(
      material.pbrMetallicRoughness.baseColorFactor,
      [0.75, 0.5, 0.25, 1],
    );
    assert.equal(material.pbrMetallicRoughness.metallicFactor, 0);
    assert.equal(material.pbrMetallicRoughness.roughnessFactor, 0.8);
    const texture =
      json.textures[material.pbrMetallicRoughness.baseColorTexture.index];
    const embedded = json.images[texture.source];
    assert.equal(embedded.mimeType, "image/png");
    const view = json.bufferViews[embedded.bufferView];
    assert.deepEqual(
      binary.subarray(
        view.byteOffset || 0,
        (view.byteOffset || 0) + view.byteLength,
      ),
      image,
    );
    const expected = [
      [0, 0, 0],
      [0, 3, 0],
      [2, 0, 0],
    ];
    const actual = await decodedPositions(json, binary);
    for (let index = 0; index < 3; index += 1)
      for (let axis = 0; axis < 3; axis += 1)
        assert.ok(
          Math.abs(actual[index][axis] - expected[index][axis]) < 0.001,
          "14-bit Draco positions must retain fixture bounds/coordinates",
        );
    assert.deepEqual(fs.readFileSync(source), sourceBytes);
  },
);
