import assert from "node:assert/strict";
import test from "node:test";

import worker, {
  cachedR2TileResponse,
  isCacheableHashedAssetRequest,
  isCacheableTileRequest,
  isPrivatePath,
  originRequest,
  r2TileResponse,
  tileObjectKey,
} from "../cloudflare/workers-vpc-proxy.mjs";

test("cloud-native geometry delivery caches immutable versioned responses and honors conditional requests", async () => {
  let gets = 0;
  const stored = new Map();
  const cache = {
    async match(request) {
      return stored.get(request.url)?.clone();
    },
    async put(request, response) {
      stored.set(request.url, response);
    },
  };
  const bucket = {
    async get(key, { onlyIf }) {
      gets += 1;
      const object = r2Object("{}", { key });
      if (onlyIf.has("if-none-match") || onlyIf.has("if-match"))
        delete object.body;
      return object;
    },
  };
  const request = new Request(
    "https://example.com/optimized-tiles/releases/abcdef12/tileset.json",
  );
  const first = await cachedR2TileResponse(request, bucket, {}, cache);
  assert.match(
    first.headers.get("cache-control"),
    /max-age=31536000, immutable/,
  );
  await cachedR2TileResponse(request, bucket, {}, cache);
  assert.equal(gets, 1);
  const unchanged = await cachedR2TileResponse(
    new Request(request, { headers: { "if-none-match": 'W/"tile-etag"' } }),
    bucket,
    {},
    cache,
  );
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.has("content-length"), false);
  const failed = await cachedR2TileResponse(
    new Request(request, { headers: { "if-match": '"wrong"' } }),
    bucket,
    {},
    cache,
  );
  assert.equal(failed.status, 412);
  assert.equal(gets, 3);
});

test("missing geometry and failed cache storage are not cached successes", async () => {
  let stores = 0;
  const request = new Request(
    "https://example.com/optimized-tiles/missing.b3dm",
  );
  const cache = {
    match: async () => null,
    put: async () => {
      stores += 1;
      throw new Error("cache unavailable");
    },
  };
  assert.equal(
    await cachedR2TileResponse(request, { get: async () => null }, {}, cache),
    null,
  );
  assert.equal(stores, 0);
  assert.equal(
    (
      await cachedR2TileResponse(
        request,
        { get: async () => r2Object("ok") },
        {},
        cache,
      )
    ).status,
    200,
  );
});

test("the proxy preserves routes and queries while targeting the private local server", () => {
  const request = new Request(
    "https://amble.example.workers.dev/optimized-tiles/6/1.b3dm?version=2",
    {
      headers: { "x-example": "kept" },
    },
  );
  const proxied = originRequest(request);
  assert.equal(
    proxied.url,
    "http://127.0.0.1:4173/optimized-tiles/6/1.b3dm?version=2",
  );
  assert.equal(proxied.headers.get("x-example"), "kept");
  assert.equal(
    proxied.headers.get("x-forwarded-host"),
    "amble.example.workers.dev",
  );
  assert.equal(proxied.headers.get("x-forwarded-proto"), "https");
});

test("only full GET tile responses are eligible for edge caching", () => {
  assert.equal(
    isCacheableTileRequest(
      new Request("https://example.com/optimized-tiles/1.b3dm"),
    ),
    true,
  );
  assert.equal(
    isCacheableTileRequest(
      new Request("https://example.com/poi-tiles/place/1.b3dm"),
    ),
    true,
  );
  assert.equal(
    isCacheableTileRequest(
      new Request("https://example.com/optimized-tiles/1.b3dm", {
        headers: { Range: "bytes=0-99" },
      }),
    ),
    false,
  );
  assert.equal(
    isCacheableTileRequest(
      new Request("https://example.com/", { method: "POST" }),
    ),
    false,
  );
});

test("tile paths map directly to stable R2 object keys", () => {
  assert.equal(
    tileObjectKey(
      new Request("https://example.com/optimized-tiles/7/1/2_0.b3dm?version=2"),
    ),
    "optimized-tiles/7/1/2_0.b3dm",
  );
  assert.equal(
    tileObjectKey(
      new Request("https://example.com/poi-tiles/event-venues/tileset.json"),
    ),
    "poi-tiles/event-venues/tileset.json",
  );
  assert.equal(
    tileObjectKey(new Request("https://example.com/api/snapshot")),
    null,
  );
});

const r2Object = (
  body,
  { key = "optimized-tiles/tileset.json", size = 2, range = null } = {},
) => ({
  body,
  httpEtag: '"tile-etag"',
  key,
  range,
  size,
  writeHttpMetadata(headers) {
    headers.set(
      "content-type",
      key.endsWith(".json") ? "application/json" : "application/octet-stream",
    );
  },
});

test("R2 serves full and ranged tile responses with browser metadata", async () => {
  const bucket = {
    async head() {
      return r2Object(undefined, { size: 4 });
    },
    async get(_key, options) {
      return options.range.has("range")
        ? r2Object(new Uint8Array([2, 3]), {
            key: "optimized-tiles/1.b3dm",
            size: 4,
            range: { offset: 1, length: 2 },
          })
        : r2Object("{}", { size: 2 });
    },
  };
  const full = await r2TileResponse(
    new Request("https://example.com/optimized-tiles/tileset.json"),
    bucket,
  );
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("x-amble-tile-source"), "r2");
  assert.equal(full.headers.get("etag"), '"tile-etag"');
  assert.match(full.headers.get("cache-control"), /max-age=300/);

  const partial = await r2TileResponse(
    new Request("https://example.com/optimized-tiles/1.b3dm", {
      headers: { range: "bytes=1-2" },
    }),
    bucket,
  );
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), "bytes 1-2/4");
  assert.equal(partial.headers.get("content-length"), "2");
});

test("the Worker prefers R2 tiles and falls back to the private origin for missing objects", async () => {
  let originCalls = 0;
  const env = {
    TILES_BUCKET: {
      async get(key) {
        return key.endsWith("present.b3dm")
          ? r2Object("r2", { key, size: 2 })
          : null;
      },
    },
    LOCAL_APP: {
      async fetch() {
        originCalls += 1;
        return new Response("origin");
      },
    },
  };
  const fromR2 = await worker.fetch(
    new Request("https://example.com/optimized-tiles/present.b3dm"),
    env,
    {},
  );
  assert.equal(await fromR2.text(), "r2");
  assert.equal(fromR2.headers.get("x-amble-tile-source"), "r2");
  assert.equal(originCalls, 0);

  const fromOrigin = await worker.fetch(
    new Request("https://example.com/optimized-tiles/missing.b3dm"),
    env,
    {},
  );
  assert.equal(await fromOrigin.text(), "origin");
  assert.equal(originCalls, 1);
});

test("only content-hashed static assets are eligible for edge caching", () => {
  assert.equal(
    isCacheableHashedAssetRequest(
      new Request("https://example.com/assets/main.9b8f562b.js"),
    ),
    true,
  );
  assert.equal(
    isCacheableHashedAssetRequest(
      new Request("https://example.com/assets/font.2153b52c.woff2"),
    ),
    true,
  );
  assert.equal(
    isCacheableHashedAssetRequest(new Request("https://example.com/main.js")),
    false,
  );
  assert.equal(
    isCacheableHashedAssetRequest(
      new Request("https://example.com/assets/main.js"),
    ),
    false,
  );
  assert.equal(
    isCacheableHashedAssetRequest(
      new Request("https://example.com/assets/main.9b8f562b.js", {
        headers: { Range: "bytes=0-99" },
      }),
    ),
    false,
  );
});

test("admin routes stay private on the public workers.dev proxy", async () => {
  assert.equal(isPrivatePath("/admin.html"), true);
  assert.equal(isPrivatePath("/api/admin/session"), true);
  assert.equal(isPrivatePath("/api/restaurants"), false);
  const response = await worker.fetch(
    new Request("https://example.workers.dev/api/admin/session"),
    {},
    {},
  );
  assert.equal(response.status, 404);
});

test("the Worker returns the private service response and fails closed when it is offline", async () => {
  let received;
  const env = {
    LOCAL_APP: {
      async fetch(request) {
        received = request;
        return new Response("online", {
          headers: { "cache-control": "no-cache" },
        });
      },
    },
  };
  const response = await worker.fetch(
    new Request("https://example.workers.dev/api/snapshot"),
    env,
    {},
  );
  assert.equal(await response.text(), "online");
  assert.equal(received.url, "http://127.0.0.1:4173/api/snapshot");

  const offline = await worker.fetch(
    new Request("https://example.workers.dev/"),
    {
      LOCAL_APP: {
        fetch: async () => {
          throw new Error("offline");
        },
      },
    },
    {},
  );
  assert.equal(offline.status, 502);
  assert.equal(offline.headers.get("cache-control"), "no-store");
});

test("HEAD and mixed validators honor HTTP precondition precedence and timestamp precision", async () => {
  const metadata = {
    ...r2Object(undefined),
    uploaded: new Date("2026-11-14T00:00:00.900Z"),
  };
  const bucket = { head: async () => metadata, get: async () => metadata };
  const url = "https://example.com/optimized-tiles/a.b3dm";
  for (const method of ["GET", "HEAD"]) {
    assert.equal(
      (
        await r2TileResponse(
          new Request(url, {
            method,
            headers: { "if-none-match": 'W/"tile-etag"' },
          }),
          bucket,
        )
      ).status,
      304,
    );
    assert.equal(
      (
        await r2TileResponse(
          new Request(url, {
            method,
            headers: { "if-match": '"wrong"', "if-none-match": '"tile-etag"' },
          }),
          bucket,
        )
      ).status,
      412,
    );
    assert.equal(
      (
        await r2TileResponse(
          new Request(url, {
            method,
            headers: { "if-modified-since": "Sat, 14 Nov 2026 00:00:00 GMT" },
          }),
          bucket,
        )
      ).status,
      304,
    );
  }
});

test("ranges reject unsatisfiable intervals and If-Range mismatches safely return full objects", async () => {
  const requests = [];
  const metadata = r2Object(undefined, { size: 4 });
  const bucket = {
    head: async () => metadata,
    get: async (_key, options) => {
      requests.push(options);
      return options.range?.has("range")
        ? r2Object("ab", { size: 4, range: { offset: 0, length: 2 } })
        : r2Object("abcd", { size: 4 });
    },
  };
  const url = "https://example.com/optimized-tiles/a.b3dm";
  const unsatisfiable = await r2TileResponse(
    new Request(url, { headers: { range: "bytes=8-9" } }),
    bucket,
  );
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get("content-range"), "bytes */4");
  assert.equal(requests.length, 0);
  for (const validator of [
    '"wrong"',
    'W/"tile-etag"',
    "Sat, 14 Nov 2026 00:00:00 GMT",
  ]) {
    const response = await r2TileResponse(
      new Request(url, {
        headers: { range: "bytes=0-1", "if-range": validator },
      }),
      bucket,
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "abcd");
    assert.equal(response.headers.has("content-range"), false);
  }
  const match = await r2TileResponse(
    new Request(url, {
      headers: { range: "bytes=0-1", "if-range": '"tile-etag"' },
    }),
    bucket,
  );
  assert.equal(match.status, 206);
  assert.equal(await match.text(), "ab");
});

test("a changed If-Range object is re-read in full and never poisons the full-object cache", async () => {
  let gets = 0;
  let stores = 0;
  const bucket = {
    head: async () => r2Object(undefined, { size: 4 }),
    get: async () => {
      gets += 1;
      const object = r2Object(gets === 1 ? "xy" : "wxyz", {
        size: 4,
        range: gets === 1 ? { offset: 0, length: 2 } : null,
      });
      object.httpEtag = '"new-etag"';
      return object;
    },
  };
  const response = await cachedR2TileResponse(
    new Request("https://example.com/optimized-tiles/a.b3dm", {
      headers: { range: "bytes=0-1", "if-range": '"tile-etag"' },
    }),
    bucket,
    {},
    {
      match: async () => {
        throw new Error("range must bypass cache");
      },
      put: async () => {
        stores += 1;
      },
    },
  );
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "wxyz");
  assert.equal(gets, 2);
  assert.equal(stores, 0);
});

test("conditional tile requests bypass the legacy and cloud-native cache admission", () => {
  for (const header of [
    "if-match",
    "if-none-match",
    "if-modified-since",
    "if-unmodified-since",
  ]) {
    assert.equal(
      isCacheableTileRequest(
        new Request("https://example.com/optimized-tiles/a.b3dm", {
          headers: { [header]: '"tag"' },
        }),
      ),
      false,
    );
  }
});
