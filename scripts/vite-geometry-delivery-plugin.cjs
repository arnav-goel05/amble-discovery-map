const fs = require("node:fs");
const path = require("node:path");
const TILE_PATH = /^\/(?:optimized-tiles|poi-tiles)\//;
function missingGeometry(request, response, status = 404) {
  const body = Buffer.from(
    JSON.stringify({
      error:
        status === 404
          ? "geometry_asset_missing"
          : "geometry_asset_unavailable",
    }),
  );
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Length", String(body.length));
  if (request.method === "HEAD") response.end();
  else response.end(body);
}
function geometryDeliveryPlugin({
  roots,
  fixtureFonts = false,
  fallbackOrigin,
  fetchImpl = globalThis.fetch,
}) {
  function resolveLocalTile(pathname) {
    const entry = roots.find(([prefix]) => pathname.startsWith(prefix));
    if (!entry) return null;
    const [prefix, root] = entry;
    let relative;
    try {
      relative = decodeURIComponent(pathname.slice(prefix.length));
    } catch {
      return null;
    }
    const candidate = path.resolve(root, relative);
    return candidate.startsWith(`${root}${path.sep}`) ? candidate : null;
  }

  function serveLocalTile(request, response, pathname) {
    const localPath = resolveLocalTile(pathname);
    if (
      !localPath ||
      !fs.existsSync(localPath) ||
      !fs.statSync(localPath).isFile()
    )
      return false;
    const size = fs.statSync(localPath).size;
    response.setHeader("Accept-Ranges", "bytes");
    response.setHeader(
      "Content-Type",
      localPath.endsWith(".json")
        ? "application/json"
        : "application/octet-stream",
    );
    const range = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? "");
    let start = 0;
    let end = size - 1;
    if (range) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), end) : end;
      if (start > end || start >= size) {
        response.statusCode = 416;
        response.setHeader("Content-Range", `bytes */${size}`);
        response.end();
        return true;
      }
      response.statusCode = 206;
      response.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    response.setHeader("Content-Length", String(end - start + 1));
    if (request.method === "HEAD") response.end();
    else fs.createReadStream(localPath, { start, end }).pipe(response);
    return true;
  }

  return {
    name: "remote-tile-fallback",
    configureServer(server) {
      const configuredOrigin = String(
        fallbackOrigin ??
          process.env.TILE_FALLBACK_ORIGIN ??
          "https://amblefinds.com",
      )
        .trim()
        .replace(/\/$/, "");
      let origin = null;
      try {
        if (configuredOrigin) origin = new URL(configuredOrigin);
      } catch {
        server.config.logger.warn("Ignoring invalid TILE_FALLBACK_ORIGIN.");
      }

      server.middlewares.use(async (request, response, next) => {
        let url;
        try {
          url = new URL(request.url, "http://localhost");
        } catch {
          return next();
        }
        if (fixtureFonts && url.pathname.startsWith("/__fixture-fonts/")) {
          // An empty protobuf is a valid empty glyph set. Fixture checks must not
          // fetch the production style's external font service.
          response.setHeader("Content-Type", "application/x-protobuf");
          response.setHeader("Content-Length", "0");
          response.end();
          return;
        }
        if (
          !["GET", "HEAD"].includes(request.method) ||
          !TILE_PATH.test(url.pathname)
        )
          return next();
        if (serveLocalTile(request, response, url.pathname)) return;
        if (!origin) return missingGeometry(request, response);

        try {
          const upstream = await fetchImpl(
            new URL(`${url.pathname}${url.search}`, origin),
            {
              method: request.method,
              headers: {
                accept: request.headers.accept || "*/*",
                "accept-encoding": "identity",
                ...(request.headers.range
                  ? { range: request.headers.range }
                  : {}),
              },
            },
          );
          if (upstream.status === 404) {
            await upstream.body?.cancel?.();
            return missingGeometry(request, response);
          }
          if (upstream.headers.get("content-type")?.includes("text/html")) {
            await upstream.body?.cancel?.();
            return missingGeometry(
              request,
              response,
              upstream.status >= 400 ? upstream.status : 502,
            );
          }
          response.statusCode = upstream.status;
          for (const [name, value] of upstream.headers) {
            if (
              ![
                "content-encoding",
                "content-length",
                "transfer-encoding",
              ].includes(name.toLowerCase())
            )
              response.setHeader(name, value);
          }
          if (request.method === "HEAD") return response.end();
          const body = Buffer.from(await upstream.arrayBuffer());
          response.setHeader("Content-Length", String(body.length));
          response.end(body);
        } catch (error) {
          server.config.logger.warn(
            `Tile fallback failed for ${url.pathname}: ${error.message}`,
          );
          missingGeometry(request, response, 502);
        }
      });
    },
  };
}

module.exports = { geometryDeliveryPlugin };
