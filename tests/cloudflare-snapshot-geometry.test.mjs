import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { cloudSnapshotResponse } from "../cloudflare/cloud-native-worker.mjs";
import projection from "../scripts/lib/regional-background-index.cjs";

function fixture() {
  const bytes = Buffer.from("published immutable geometry fixture bytes");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const path = `geometry/${sha256}.b3dm`;
  const tileset = {
    asset: { version: "1.0" },
    root: { content: { uri: path } },
  };
  return {
    bytes,
    sha256,
    path,
    snapshot: {
      manifest: {
        schemaVersion: "3.0",
        snapshotId: "geometry-snapshot",
        publishedAt: "2026-11-15T00:00:00Z",
        staleAfter: "2099-01-01T00:00:00Z",
        landmarksRef: "landmarks.json",
        poisRef: "pois.json",
        tilesetRef: "tileset.json",
        backgroundTilesetRef: "background-tileset.json",
        geometryAssetsRef: "geometry-assets.json",
      },
      assets: {
        "landmarks.json": [],
        "pois.json": [],
        "tileset.json": tileset,
        "background-tileset.json": tileset,
        "geometry-assets.json": {
          schemaVersion: "snapshot-geometry-assets-v1",
          snapshotId: "geometry-snapshot",
          assets: [{ path, sha256, bytes: bytes.length }],
        },
      },
    },
  };
}

function request(snapshot, reference = null, init = {}) {
  return new Request(
    reference === null
      ? "https://amble.example/api/snapshot"
      : `https://amble.example/api/snapshot/assets/${snapshot.manifest.snapshotId}/${reference}`,
    init,
  );
}

test("cloud serves deferred background branches from the same active snapshot", async () => {
  const { snapshot, path } = fixture();
  const background = snapshot.assets["background-tileset.json"];
  const branch = {
    boundingVolume: { region: [1.81, 0.0235, 1.8103, 0.0238, 0, 60] },
    geometricError: 20,
    children: [{ content: { uri: path } }],
  };
  snapshot.assets["background-tileset.json"] = {
    ...background,
    geometricError: 100,
    root: { refine: "ADD", children: [branch] },
  };
  const rootRequest = request(
    snapshot,
    `background-tileset.json?backgroundIndex=${projection.PROJECTION}`,
  );
  const rootResponse = await cloudSnapshotResponse(rootRequest, undefined, {
    snapshot,
  });
  assert.equal(rootResponse.status, 200);
  const root = (await rootResponse.json()).root;
  const branchRequest = new Request(
    new URL(root.children[0].content.uri, rootRequest.url),
  );
  const response = await cloudSnapshotResponse(branchRequest, undefined, {
    snapshot,
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).root, { ...branch, refine: "ADD" });
});

test("cloud snapshot metadata and both geometry manifests use the same active snapshot", async () => {
  const { snapshot, path } = fixture();
  const response = await cloudSnapshotResponse(request(snapshot), undefined, {
    snapshot,
  });
  const { data } = await response.json();
  const prefix = "/api/snapshot/assets/geometry-snapshot/";
  assert.equal(data.backgroundTilesetRef, prefix + "background-tileset.json");
  assert.equal(data.tilesetRef, prefix + "tileset.json");
  for (const ref of ["background-tileset.json", "tileset.json"]) {
    const result = await cloudSnapshotResponse(
      request(snapshot, ref),
      undefined,
      { snapshot },
    );
    assert.equal(result.status, 200);
    assert.equal((await result.json()).root.content.uri, path);
    assert.match(result.headers.get("cache-control"), /immutable/);
  }
});

test("declared cloud snapshot geometry uses R2 and preserves HEAD, ranges and validators", async () => {
  const { snapshot, bytes, path, sha256 } = fixture();
  const keys = [];
  const metadata = {
    size: bytes.length,
    httpEtag: '"geometry-etag"',
    uploaded: new Date("2026-11-15T00:00:00Z"),
  };
  const env = {
    TILES_BUCKET: {
      async head(key) {
        keys.push(key);
        return metadata;
      },
      async get(key, options) {
        keys.push(key);
        const range = options.range?.get("range");
        return range
          ? {
              ...metadata,
              body: bytes.subarray(0, 4),
              range: { offset: 0, length: 4 },
            }
          : { ...metadata, body: bytes };
      },
    },
  };
  const get = await cloudSnapshotResponse(request(snapshot, path), undefined, {
    snapshot,
    env,
  });
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
  assert.match(get.headers.get("cache-control"), /immutable/);
  const head = await cloudSnapshotResponse(
    request(snapshot, path, { method: "HEAD" }),
    undefined,
    { snapshot, env },
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.get("content-length"), String(bytes.length));
  const partial = await cloudSnapshotResponse(
    request(snapshot, path, { headers: { range: "bytes=0-3" } }),
    undefined,
    { snapshot, env },
  );
  assert.equal(partial.status, 206);
  assert.equal(
    partial.headers.get("content-range"),
    `bytes 0-3/${bytes.length}`,
  );
  assert.deepEqual(
    Buffer.from(await partial.arrayBuffer()),
    bytes.subarray(0, 4),
  );
  const unchanged = await cloudSnapshotResponse(
    request(snapshot, path, {
      headers: { "if-none-match": '"geometry-etag"' },
    }),
    undefined,
    { snapshot, env },
  );
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), "");
  assert.ok(
    keys.every((key) => key === `poi-tiles/snapshot-geometry/${sha256}.b3dm`),
  );
});

test("cloud geometry rejects inactive or undeclared assets before any R2 read", async () => {
  const { snapshot, path } = fixture();
  const env = {
    TILES_BUCKET: {
      get() {
        throw new Error("Unexpected R2 read");
      },
    },
  };
  for (const ref of [
    `geometry/${"0".repeat(64)}.b3dm`,
    "constructor",
    "geometry-assets.json",
    "geometry/%252e%252e/private.b3dm",
  ]) {
    const response = await cloudSnapshotResponse(
      request(snapshot, ref),
      undefined,
      { snapshot, env },
    );
    assert.equal(response.status, 404);
  }
  const inactive = new Request(
    `https://amble.example/api/snapshot/assets/old-snapshot/${path}`,
  );
  assert.equal(
    (await cloudSnapshotResponse(inactive, undefined, { snapshot, env }))
      .status,
    404,
  );
});

test("cloud snapshot geometry fails closed on invalid manifests or unavailable R2 bytes", async () => {
  const { snapshot, path } = fixture();
  const missing = await cloudSnapshotResponse(
    request(snapshot, path),
    undefined,
    {
      snapshot,
      env: {
        TILES_BUCKET: {
          async get() {
            return null;
          },
        },
      },
    },
  );
  assert.equal(missing.status, 404);
  assert.equal(
    (await missing.json()).error.code,
    "snapshot_geometry_unavailable",
  );
  snapshot.assets["geometry-assets.json"].assets[0].path =
    "geometry/../private.b3dm";
  const invalid = await cloudSnapshotResponse(request(snapshot), undefined, {
    snapshot,
  });
  assert.equal(invalid.status, 503);
  assert.equal((await invalid.json()).error.code, "snapshot_geometry_invalid");
});
