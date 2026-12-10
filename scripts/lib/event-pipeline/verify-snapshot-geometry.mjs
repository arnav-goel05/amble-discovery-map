import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { capHighlightedTextures } from "../highlighted-textures.mjs";
import { highlightedTextureCap } from "../highlighted-texture-config.cjs";
import { parseB3dmGmlIds } from "../poi-source-identity-evidence.mjs";
import { loadPreparedSnapshotGeometry } from "./snapshot-geometry-producer.mjs";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => value.replace(/^(?:tiles|optimized-tiles)\//, "");
const same = (a, b) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
export async function verifySnapshotGeometry({
  root,
  runDir,
  assetsRoot,
  pois,
  sourceEvidence,
}) {
  const maximumTextureDimension = highlightedTextureCap();
  const prepared = loadPreparedSnapshotGeometry(runDir),
    descriptor = prepared.descriptor;
  const expectedSources = new Map(
    sourceEvidence.records.map((row) => [canonical(row.sourceTile), row]),
  );
  const selected = new Map(),
    sourceCache = new Map();
  const source = (uri) => {
    if (sourceCache.has(uri)) return sourceCache.get(uri);
    const proof = expectedSources.get(uri);
    if (!proof) throw Error(`Missing source proof for ${uri}`);
    const bytes = fs.readFileSync(
      path.join(root, "public/poi-tiles/source", uri),
    );
    if (sha(bytes) !== proof.sourceSha256)
      throw Error(`Source SHA changed for ${uri}`);
    const ids = parseB3dmGmlIds(bytes);
    if (!same(ids, proof.gmlIds))
      throw Error(`Source GML identity changed for ${uri}`);
    sourceCache.set(uri, ids);
    return ids;
  };
  for (const poi of pois)
    for (const [tile, batches] of Object.entries(poi.tiles ?? {})) {
      const uri = canonical(tile),
        ids = source(uri),
        set = selected.get(uri) ?? new Set();
      for (const batch of batches) {
        if (!ids[batch])
          throw Error(`Invalid approved source batch ${uri}:${batch}`);
        set.add(ids[batch]);
      }
      selected.set(uri, set);
    }
  let inspected = 0;
  const expectedRendered = new Map();
  const expectedRenderedIds = new Set();
  const expectedSourceBindings = new Map();
  for (const poi of pois) {
    const relative = path.join("public/poi-tiles", poi.id),
      directory = fs.existsSync(
        path.join(assetsRoot, relative, "extraction-manifest.json"),
      )
        ? path.join(assetsRoot, relative)
        : path.join(root, relative);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(directory, "extraction-manifest.json")),
    );
    if (manifest.poiId !== poi.id || !manifest.tiles?.length)
      throw Error(`Missing exact extraction proof for ${poi.id}`);
    const actualBindings = new Map();
    const finestBySpatialKey = new Map();
    for (const entry of manifest.tiles) {
      const uri = canonical(entry.sourceTile),
        proof = expectedSources.get(uri),
        ids = source(uri),
        batches =
          poi.tiles[`tiles/${uri}`] ?? poi.tiles[`optimized-tiles/${uri}`];
      if (
        !batches ||
        !same(batches, entry.originalBatchIds) ||
        actualBindings.has(uri)
      )
        throw Error(`Extraction source binding differs for ${poi.id}:${uri}`);
      actualBindings.set(uri, true);
      if (
        entry.sourceSha256 !== proof.sourceSha256 ||
        !(entry.poiTriangles > 0)
      )
        throw Error(
          `Extraction source/geometry proof differs for ${poi.id}:${uri}`,
        );
      if (
        typeof entry.poiFile !== "string" ||
        path.basename(entry.poiFile) !== entry.poiFile
      )
        throw Error("Unsafe POI fragment reference");
      const bytes = fs.readFileSync(path.join(directory, entry.poiFile)),
        expected = batches.map((batch) => ids[batch]);
      if (
        sha(bytes) !== entry.poiSha256 ||
        !same(parseB3dmGmlIds(bytes), expected) ||
        !same(entry.gmlIds, expected)
      )
        throw Error(`Actual POI identity/hash differs for ${poi.id}:${uri}`);
      const match = uri.match(/^(.*)_(\d+)\.b3dm$/);
      if (!match) throw Error(`Invalid source LOD identity for ${uri}`);
      const key = match[1],
        level = Number(match[2]);
      const previous = finestBySpatialKey.get(key);
      if (!previous || level < previous.level)
        finestBySpatialKey.set(key, {
          level,
          file: path.join(directory, entry.poiFile),
          sourceHash: entry.poiSha256,
          ids: expected,
          sourceUri: uri,
        });
      inspected++;
    }
    for (const fragment of finestBySpatialKey.values()) {
      const original = fs.readFileSync(fragment.file);
      if (sha(original) !== fragment.sourceHash)
        throw Error(`POI fragment changed during verification for ${poi.id}`);
      const renderedHash = sha(
        await capHighlightedTextures(original, maximumTextureDimension),
      );
      const binding = `${poi.id}\0${renderedHash}`;
      expectedRendered.set(binding, (expectedRendered.get(binding) ?? 0) + 1);
      expectedSourceBindings.set(
        `${poi.id}\0${fragment.sourceUri}`,
        renderedHash,
      );
      for (const id of fragment.ids) expectedRenderedIds.add(id);
    }
    if (actualBindings.size !== Object.keys(poi.tiles ?? {}).length)
      throw Error(`Incomplete extraction source coverage for ${poi.id}`);
  }
  const actualRendered = new Map(),
    actualRenderedIds = new Set();
  const overlay = JSON.parse(prepared.overlay);
  const visit = (node, parent = {}) => {
    const poiId = node.extras?.poiId ?? parent.poiId;
    const sourceTile = node.extras?.sourceTile ?? parent.sourceTile;
    const reference = node.content?.uri ?? node.content?.url;
    if (reference) {
      const asset = prepared.geometryAssets.find(
        (entry) => entry.path === reference,
      );
      const binding = `${poiId}\0${asset?.sha256}`;
      if (
        !asset ||
        !expectedRendered.has(binding) ||
        (sourceTile &&
          expectedSourceBindings.get(`${poiId}\0${canonical(sourceTile)}`) !==
            asset.sha256)
      )
        throw Error(
          "Rendered overlay contains a foreign or unapproved fragment",
        );
      const bytes = fs.readFileSync(asset.sourcePath);
      if (sha(bytes) !== asset.sha256 || bytes.length !== asset.bytes)
        throw Error("Rendered overlay fragment hash changed");
      actualRendered.set(binding, (actualRendered.get(binding) ?? 0) + 1);
      for (const id of parseB3dmGmlIds(bytes)) actualRenderedIds.add(id);
    }
    for (const child of node.children ?? [])
      visit(child, { poiId, sourceTile });
  };
  visit(overlay.root);
  const counts = (map) => [...map].sort(([a], [b]) => a.localeCompare(b));
  if (
    JSON.stringify(counts(actualRendered)) !==
      JSON.stringify(counts(expectedRendered)) ||
    !same(actualRenderedIds, expectedRenderedIds)
  )
    throw Error(
      "Rendered overlay omits, duplicates or changes approved finest source fragments",
    );
  const overrides = descriptor.backgroundOverrides ?? {};
  const relevant = new Set([...selected.keys(), ...Object.keys(overrides)]);
  for (const uri of relevant) {
    const ids = source(uri),
      removed = selected.get(uri) ?? new Set(),
      expected = ids.filter((id) => !removed.has(id));
    const reference = overrides[uri];
    const file = reference
      ? path.join(runDir, "frontend/snapshot-geometry", reference)
      : path.join(path.dirname(descriptor.renderBase.path), uri);
    const bytes = fs.readFileSync(file);
    if (reference) {
      const asset = prepared.geometryAssets.find(
        (row) => row.path === reference,
      );
      if (!asset || sha(bytes) !== asset.sha256)
        throw Error(`Staged background hash differs for ${uri}`);
    }
    if (!same(parseB3dmGmlIds(bytes), expected))
      throw Error(
        `Effective background differs from pristine minus all approved selections: ${uri}`,
      );
  }
  return {
    status: "success",
    pois: pois.length,
    poiFragments: inspected,
    backgroundSources: relevant.size,
    legacyBackgroundReads: 0,
  };
}
