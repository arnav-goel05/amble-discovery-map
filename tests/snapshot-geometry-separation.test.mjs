import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import {
  buildGlb,
  glbChunks,
  readB3dm,
  writeB3dm,
} from "../scripts/lib/background-lite-b3dm-container.mjs";
import { prepareSnapshotGeometry } from "../scripts/lib/event-pipeline/snapshot-geometry-producer.mjs";
import { verifySnapshotGeometry } from "../scripts/lib/event-pipeline/verify-snapshot-geometry.mjs";
import { fixtureRenderRelease } from "./helpers/render-base-fixture.mjs";
const hash = (b) => createHash("sha256").update(b).digest("hex");
const write = (file, bytes) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    Buffer.isBuffer(bytes) ? bytes : JSON.stringify(bytes),
  );
};
const texture = await sharp({
  create: { width: 1024, height: 512, channels: 4, background: "#44668880" },
})
  .png()
  .toBuffer();
const b3dm = (ids) =>
  writeB3dm(
    {
      header: { version: 1 },
      featureTableJson: Buffer.alloc(0),
      featureTableBinary: Buffer.alloc(0),
      batchTableJson: Buffer.from(JSON.stringify({ "gml:id": ids })),
      batchTableBinary: Buffer.alloc(0),
    },
    buildGlb(
      {
        asset: { version: "2.0" },
        buffers: [{ byteLength: texture.length }],
        bufferViews: [{ buffer: 0, byteLength: texture.length }],
        images: [{ bufferView: 0, mimeType: "image/png" }],
      },
      texture,
    ),
  );
const region = [0, 0, 1, 1, 0, 1];
function fixture(t) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "effective-geometry-proof-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runDir = path.join(root, "outputs/snapshot-fixture"),
    assetsRoot = path.join(runDir, "frontend/assets"),
    uri = "1/1/1_0.b3dm",
    raw = b3dm(["active-a", "active-b", "expired", "unrelated"]);
  write(path.join(root, "public/poi-tiles/source", uri), raw);
  const releasePath = fixtureRenderRelease(root, {
    asset: { version: "1.0" },
    root: { boundingVolume: { region }, geometricError: 0, content: { uri } },
  });
  const pois = ["a", "b"].map((id, index) => {
    const bytes = b3dm([`active-${id}`]),
      directory = path.join(root, "public/poi-tiles", id);
    write(path.join(directory, "fragment.b3dm"), bytes);
    write(path.join(directory, "extraction-manifest.json"), {
      poiId: id,
      tiles: [
        {
          sourceTile: `tiles/${uri}`,
          sourceSha256: hash(raw),
          originalBatchIds: [index],
          gmlIds: [`active-${id}`],
          poiFile: "fragment.b3dm",
          poiSha256: hash(bytes),
          poiTriangles: 1,
          backgroundSha256:
            "obsolete legacy background hash deliberately ignored by full graph proof",
        },
      ],
    });
    return { id, tiles: { [`tiles/${uri}`]: [index] } };
  });
  write(path.join(assetsRoot, "public/poi-tiles/event-venues/tileset.json"), {
    asset: { version: "1.0" },
    root: {
      boundingVolume: { region },
      geometricError: 0,
      children: pois.map((poi) => ({
        boundingVolume: { region },
        geometricError: 0,
        content: { uri: `../${poi.id}/fragment.b3dm` },
        extras: { poiId: poi.id, sourceTile: `tiles/${uri}` },
      })),
    },
  });
  write(
    path.join(assetsRoot, "optimized-tiles", uri),
    b3dm(["expired", "unrelated"]),
  );
  return {
    root,
    runDir,
    assetsRoot,
    releasePath,
    pois,
    sourceEvidence: {
      records: [
        {
          sourceTile: `tiles/${uri}`,
          sourceSha256: hash(raw),
          gmlIds: ["active-a", "active-b", "expired", "unrelated"],
        },
      ],
    },
    uri,
  };
}

test("full effective proof verifies both noop POIs, restores expired identity and needs no legacy backgrounds", async (t) => {
  const f = fixture(t);
  const prepared = await prepareSnapshotGeometry(f);
  const overlay = JSON.parse(
    fs.readFileSync(
      path.join(f.runDir, "frontend/snapshot-geometry/tileset.json"),
    ),
  );
  for (const tile of overlay.root.children) {
    const asset = prepared.geometryAssets.find(
      ({ path }) => path === tile.content.uri,
    );
    const { json, binary } = glbChunks(
      readB3dm(fs.readFileSync(asset.sourcePath)).glb,
    );
    const metadata = await sharp(
      binary.subarray(0, json.bufferViews[0].byteLength),
    ).metadata();
    assert.deepEqual(
      [metadata.width, metadata.height, metadata.hasAlpha],
      [512, 256, true],
    );
  }
  assert.deepEqual(await verifySnapshotGeometry(f), {
    status: "success",
    pois: 2,
    poiFragments: 2,
    backgroundSources: 1,
    legacyBackgroundReads: 0,
  });
});
test("effective graph rejects active identities reintroduced into background or unrelated identities lost", async (t) => {
  for (const ids of [["active-b", "expired", "unrelated"], ["expired"]]) {
    const f = fixture(t);
    write(path.join(f.assetsRoot, "optimized-tiles", f.uri), b3dm(ids));
    await prepareSnapshotGeometry(f);
    await assert.rejects(
      () => verifySnapshotGeometry(f),
      /pristine minus all approved/,
    );
  }
});

test("effective graph rejects an omitted approved overlay or a foreign valid payload even when extraction proofs remain valid", async (t) => {
  for (const mutation of ["omit", "foreign", "duplicate", "swap"]) {
    const f = fixture(t),
      file = path.join(
        f.assetsRoot,
        "public/poi-tiles/event-venues/tileset.json",
      ),
      overlay = JSON.parse(fs.readFileSync(file));
    if (mutation === "omit") overlay.root.children.pop();
    if (mutation === "duplicate")
      overlay.root.children.push(overlay.root.children[0]);
    if (mutation === "swap")
      [overlay.root.children[0].content, overlay.root.children[1].content] = [
        overlay.root.children[1].content,
        overlay.root.children[0].content,
      ];
    if (mutation === "foreign") {
      write(
        path.join(f.root, "public/poi-tiles/foreign/fragment.b3dm"),
        b3dm(["foreign-building"]),
      );
      overlay.root.children[0].content.uri = "../foreign/fragment.b3dm";
    }
    write(file, overlay);
    await prepareSnapshotGeometry(f);
    await assert.rejects(() => verifySnapshotGeometry(f), /Rendered overlay/);
  }
});
