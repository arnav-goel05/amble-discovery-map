import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import sharp from "sharp";

// Test-process setting only: no Wrangler configuration or provider policy changes.
process.env.WRANGLER_SEND_METRICS = "false";

const worker = `
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/forward') {
      const response = await fetch(env.BACKEND_URL, {
        method: 'POST', body: await request.text(), headers: {'x-local-proof': 'worker'}
      });
      return new Response(response.body, {status: 201, headers: {'content-type': response.headers.get('content-type')}});
    }
    if (path === '/info') return Response.json(await env.IMAGES.info(request.body));
    if (path === '/transform') {
      const output = await env.IMAGES.input(request.body)
        .transform({width: 8, height: 6}).output({format: 'image/png'});
      return output.response();
    }
    return Response.json({runtime: 'local-workerd', ok: true});
  }
};`;

test(
  "local Miniflare retains request dispatch, loopback fetch and Images bindings after dependency patches",
  { timeout: 30_000 },
  async () => {
    const requests = [];
    const backend = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push({
        body: Buffer.concat(chunks).toString(),
        proof: request.headers["x-local-proof"],
      });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ echoed: requests.at(-1).body }));
    });
    let runtime;
    try {
      await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
      runtime = new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          script: worker,
          compatibilityDate: "2026-07-08",
          bindings: {
            BACKEND_URL: `http://127.0.0.1:${backend.address().port}/echo`,
          },
          // Every permitted outbound destination is loopback; no provider/account access.
          outboundService: async (request) => {
            const url = new URL(request.url);
            assert.equal(url.hostname, "127.0.0.1");
            assert.equal(url.port, String(backend.address().port));
            return fetch(url, {
              method: request.method,
              headers: request.headers,
              body: await request.arrayBuffer(),
            });
          },
          images: { binding: "IMAGES" },
          imagesPersist: false,
          cachePersist: false,
        }),
      );
      const readyUrl = await runtime.ready;
      const health = await fetch(new URL("/health", readyUrl), {
        signal: AbortSignal.timeout(5000),
      });
      assert.deepEqual(await health.json(), {
        runtime: "local-workerd",
        ok: true,
      });
      for (const body of ["first-local-request", "second-local-request"]) {
        const response = await runtime.dispatchFetch(
          "http://worker.test/forward",
          { method: "POST", body },
        );
        assert.equal(response.status, 201);
        assert.deepEqual(await response.json(), { echoed: body });
      }
      assert.deepEqual(requests, [
        { body: "first-local-request", proof: "worker" },
        { body: "second-local-request", proof: "worker" },
      ]);

      const input = await sharp({
        create: {
          width: 16,
          height: 12,
          channels: 4,
          background: { r: 255, g: 0, b: 0, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const infoResponse = await runtime.dispatchFetch(
        "http://worker.test/info",
        { method: "POST", body: input },
      );
      assert.equal(infoResponse.status, 200, await infoResponse.clone().text());
      const info = await infoResponse.json();
      assert.equal(info.format, "image/png");
      assert.equal(info.width, 16);
      assert.equal(info.height, 12);
      assert.equal(info.fileSize, input.length);
      const transformed = await runtime.dispatchFetch(
        "http://worker.test/transform",
        { method: "POST", body: input },
      );
      assert.equal(transformed.status, 200, await transformed.clone().text());
      assert.equal(transformed.headers.get("content-type"), "image/png");
      const output = Buffer.from(await transformed.arrayBuffer());
      const metadata = await sharp(output).metadata();
      assert.equal(metadata.format, "png");
      assert.equal(metadata.width, 8);
      assert.equal(metadata.height, 6);
      const pixel = await sharp(output).raw().toBuffer();
      assert.deepEqual([...pixel.subarray(0, 3)], [255, 0, 0]);

      await runtime.dispose();
      runtime = null;
      await assert.rejects(
        fetch(new URL("/health", readyUrl), {
          signal: AbortSignal.timeout(2000),
        }),
      );
    } finally {
      await runtime?.dispose();
      backend.closeAllConnections();
      await new Promise((resolve) => backend.close(resolve));
    }
  },
);
