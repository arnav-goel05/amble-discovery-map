"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  sendJson,
  sendPublicError,
  successEnvelope,
} = require("./lib/http-contract.cjs");
const {
  validatePublicActivityCatalogue,
} = require("./lib/public-event-catalogue.cjs");
const {
  regionalBackgroundIndex,
} = require("./lib/regional-background-index.cjs");

const {
  localHighlightedTextures,
} = require("./lib/local-highlighted-textures.cjs");

const snapshotModule = import("./lib/approved-snapshot.mjs");
const buildingAssetRelease = require("../data/building-asset-release.json");
const PUBLIC_ACTIVITY_PROJECTION = "activity-ui-v1";
const projectedRef = (reference) =>
  `${reference}?projection=${PUBLIC_ACTIVITY_PROJECTION}`;

function serveGeometryAsset(request, response, file, asset) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size !== asset.bytes)
    throw new Error("Snapshot geometry asset is unavailable");
  const etag = `"${asset.sha256}"`;
  response.setHeader("Content-Type", "application/octet-stream");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  response.setHeader("ETag", etag);
  response.setHeader("Accept-Ranges", "bytes");
  if (
    String(request.headers["if-none-match"] ?? "")
      .split(",")
      .some(
        (value) =>
          value.trim() === "*" || value.trim().replace(/^W\//u, "") === etag,
      )
  ) {
    response.statusCode = 304;
    return response.end();
  }
  let start = 0;
  let end = stat.size - 1;
  const range =
    request.method === "GET" &&
    (!request.headers["if-range"] || request.headers["if-range"] === etag)
      ? /^bytes=(\d*)-(\d*)$/u.exec(request.headers.range ?? "")
      : null;
  if (range && (range[1] || range[2])) {
    start = range[1]
      ? Number(range[1])
      : Math.max(0, stat.size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start > end ||
      start >= stat.size
    ) {
      response.statusCode = 416;
      response.setHeader("Content-Range", `bytes */${stat.size}`);
      return response.end();
    }
    response.statusCode = 206;
    response.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
  } else response.statusCode = 200;
  response.setHeader("Content-Length", String(end - start + 1));
  if (request.method === "HEAD") return response.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on("error", () => response.destroy());
  response.on("close", () => stream.destroy());
  stream.pipe(response);
}

function publicTileset(tileset) {
  const copy = structuredClone(tileset);
  const visit = (tile) => {
    const content = tile?.content;
    if (content)
      for (const key of ["uri", "url"]) {
        if (
          typeof content[key] === "string" &&
          content[key].startsWith("/poi-tiles/")
        ) {
          content[key] = `../../../../${content[key].slice(1)}`;
        } else if (
          typeof content[key] === "string" &&
          content[key].startsWith("../")
        ) {
          content[key] = `../../../../poi-tiles/${content[key].slice(3)}`;
        }
      }
    for (const child of tile?.children ?? []) visit(child);
  };
  visit(copy.root);
  return copy;
}

function publicMetadata(snapshot) {
  const sourceHealth = Object.fromEntries(
    Object.entries(snapshot.sourceHealth || {}).map(([id, health]) => [
      id,
      {
        status: [
          "success",
          "failed",
          "blocked",
          "unavailable",
          "stale",
        ].includes(health?.status)
          ? health.status
          : "unavailable",
        ...(health?.lastSuccessfulAt &&
        !Number.isNaN(Date.parse(health.lastSuccessfulAt))
          ? { lastSuccessfulAt: health.lastSuccessfulAt }
          : {}),
      },
    ]),
  );
  return {
    schemaVersion: snapshot.schemaVersion,
    snapshotId: snapshot.snapshotId,
    publishedAt: snapshot.publishedAt,
    coveredWindow: snapshot.coveredWindow,
    freshness: snapshot.freshness,
    staleAfter: snapshot.staleAfter,
    sourceHealth,
    landmarksRef: projectedRef(snapshot.publicRefs.landmarks),
    poisRef: snapshot.publicRefs.pois,
    tilesetRef: snapshot.backgroundTilesetRef
      ? snapshot.publicRefs.tileset
      : `/${buildingAssetRelease.overlays.tilesetUrl}`,
    ...(snapshot.publicRefs.backgroundTileset
      ? { backgroundTilesetRef: snapshot.publicRefs.backgroundTileset }
      : {}),
    ...(snapshot.publicRefs.activities
      ? { activitiesRef: projectedRef(snapshot.publicRefs.activities) }
      : {}),
    previousSnapshotId: snapshot.previousSnapshotId,
    contentHash: snapshot.contentHash,
  };
}

function approvedSnapshotApiPlugin({
  root = path.resolve(__dirname, ".."),
  now = () => new Date(),
  capHighlightedTextures = false,
} = {}) {
  const textures = capHighlightedTextures
    ? localHighlightedTextures(root)
    : null;
  let highlightedProjection;
  const getHighlightedProjection = (active, snapshots) => {
    if (highlightedProjection?.manifestHash !== active.manifestHash) {
      const file = snapshots.resolveActiveSnapshotAsset({
        root,
        snapshotId: active.snapshotId,
        reference: active.tilesetRef,
        active,
      });
      const references = new Set();
      const tileset = textures.project(
        JSON.parse(fs.readFileSync(file, "utf8")),
        references,
      );
      highlightedProjection = {
        manifestHash: active.manifestHash,
        references,
        tileset,
      };
    }
    return highlightedProjection;
  };
  const middleware = async (request, response, next) => {
    let url;
    try {
      url = new URL(request.url, "http://localhost");
    } catch {
      return next();
    }
    if (
      url.pathname !== "/api/snapshot" &&
      !url.pathname.startsWith("/api/snapshot/assets/")
    )
      return next();
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      return sendJson(response, 405, {
        schemaVersion: "1.0",
        error: {
          code: "method_not_allowed",
          message: "Only GET and HEAD are supported.",
        },
      });
    }
    try {
      const snapshots = await snapshotModule;
      const loadSnapshot = /\/geometry\/[a-f0-9]{64}\.b3dm$/u.test(url.pathname)
        ? snapshots.loadApprovedSnapshotGeometry
        : snapshots.loadApprovedSnapshotPublic;
      const active = loadSnapshot({ root, now: now() });
      const source = { id: "approved-snapshot", costClass: "free" };
      if (url.pathname === "/api/snapshot") {
        const metadata = publicMetadata(active);
        if (textures && active.backgroundTilesetRef)
          metadata.tilesetRef += textures.query;
        const envelope = successEnvelope(metadata, {
          fetchedAt: active.publishedAt,
          stale: active.stale,
          warning: active.warning,
          source,
        });
        return request.method === "HEAD"
          ? (sendJson(response, 200, envelope), undefined)
          : sendJson(response, 200, envelope, { cacheControl: "no-cache" });
      }
      const prefix = "/api/snapshot/assets/";
      const pieces = url.pathname
        .slice(prefix.length)
        .split("/")
        .map((value) => decodeURIComponent(value));
      const snapshotId = pieces.shift();
      const reference = pieces.join("/");
      const file = snapshots.resolveActiveSnapshotAsset({
        root,
        snapshotId,
        reference,
        active,
      });
      const geometryAsset = active.geometryInventory?.assets.find(
        (asset) => asset.path === reference,
      );
      const textureVersion = url.searchParams.get("highlightTextures");
      if (geometryAsset) {
        if (textureVersion === null)
          return serveGeometryAsset(request, response, file, geometryAsset);
        if (
          !textures ||
          textureVersion !== textures.version ||
          !active.backgroundTilesetRef ||
          !getHighlightedProjection(active, snapshots).references.has(reference)
        )
          return sendPublicError(response, {
            code: "snapshot_asset_not_active",
          });
        const capped = await textures.assetFor(file, geometryAsset);
        response.setHeader(
          "X-Highlighted-Texture-Max-Px",
          String(textures.maximum),
        );
        return serveGeometryAsset(request, response, capped.file, capped.asset);
      }
      if (
        reference === active.tilesetRef ||
        reference === active.backgroundTilesetRef
      ) {
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        const tileset =
          reference === active.backgroundTilesetRef
            ? regionalBackgroundIndex(raw, url)
            : textureVersion !== null
              ? textures &&
                active.backgroundTilesetRef &&
                textureVersion === textures.version
                ? getHighlightedProjection(active, snapshots).tileset
                : null
              : active.backgroundTilesetRef
                ? raw
                : publicTileset(raw);
        if (!tileset)
          return sendPublicError(response, {
            code: "snapshot_asset_not_active",
          });
        response.statusCode = 200;
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.setHeader(
          "Cache-Control",
          "public, max-age=31536000, immutable",
        );
        response.setHeader("X-Content-Type-Options", "nosniff");
        if (request.method === "HEAD") return response.end();
        return response.end(`${JSON.stringify(tileset)}\n`);
      }
      const records = JSON.parse(fs.readFileSync(file, "utf8"));
      const publicRecords =
        reference === active.activitiesRef
          ? validatePublicActivityCatalogue(records)
          : records;
      const envelope = successEnvelope(publicRecords, {
        fetchedAt: active.publishedAt,
        stale: active.stale,
        warning: active.warning,
        source,
      });
      return sendJson(response, 200, envelope, {
        cacheControl: "public, max-age=31536000, immutable",
      });
    } catch (error) {
      return sendPublicError(response, error);
    }
  };
  return {
    name: "approved-snapshot-api",
    middleware,
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

module.exports = {
  approvedSnapshotApiPlugin,
  publicMetadata,
  publicTileset,
  validatePublicActivityCatalogue,
};
