"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ASSETS = Object.freeze([
  "data/discovery-areas.geojson",
  "data/transit-context.geojson",
]);

function compactMapContext(source) {
  const value = JSON.parse(String(source));
  if (value?.type !== "FeatureCollection" || !Array.isArray(value.features))
    throw new TypeError("Map context must be a GeoJSON FeatureCollection");
  return JSON.stringify(value);
}

// Emit compact bytes before Vite's asset loader calculates the content hash.
// Source files and approved geometry/manifest hashes remain unchanged.
function compactMapContextPlugin() {
  let root;
  let command;
  const fileFor = (id) => {
    const filename = id.split("?", 1)[0];
    return ASSETS.find((asset) => path.resolve(root, asset) === filename);
  };
  return {
    name: "compact-map-context",
    enforce: "pre",
    configResolved(config) {
      root = config.root;
      command = config.command;
    },
    load(id) {
      if (command !== "build" || !id.includes("?")) return null;
      const query = new URLSearchParams(id.slice(id.indexOf("?") + 1));
      const asset = fileFor(id);
      if (!asset || !query.has("url") || query.has("raw")) return null;
      const filename = path.resolve(root, asset);
      this.addWatchFile(filename);
      const reference = this.emitFile({
        type: "asset",
        name: path.basename(asset),
        source: compactMapContext(fs.readFileSync(filename, "utf8")),
      });
      return `export default import.meta.ROLLUP_FILE_URL_${reference};`;
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (!["GET", "HEAD"].includes(request.method)) return next();
        const url = new URL(request.url, "http://localhost");
        const asset = ASSETS.find((name) => url.pathname === `/${name}`);
        if (
          !asset ||
          ["url", "raw", "import"].some((name) => url.searchParams.has(name))
        )
          return next();
        try {
          const body = compactMapContext(
            fs.readFileSync(path.resolve(root, asset), "utf8"),
          );
          response.setHeader(
            "Content-Type",
            "application/geo+json; charset=utf-8",
          );
          response.setHeader("Cache-Control", "no-cache");
          response.setHeader("Content-Length", Buffer.byteLength(body));
          response.end(request.method === "HEAD" ? undefined : body);
        } catch (error) {
          next(error);
        }
      });
    },
  };
}

module.exports = { ASSETS, compactMapContext, compactMapContextPlugin };
