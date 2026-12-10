import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { capHighlightedTextures } from "../highlighted-textures.mjs";
import { highlightedTextureCap } from "../highlighted-texture-config.cjs";
import { copyGeometryFile } from "../geometry-file-copy.mjs";
import { loadApprovedSnapshotGeometry } from "../approved-snapshot.mjs";
import { stagedBackgroundUris } from "./geometry-dependencies.mjs";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const inside = (root, file) => file.startsWith(path.resolve(root) + path.sep);
const walk = (tile, visit, indices = []) => {
  visit(tile, indices);
  for (const [index, child] of (tile.children ?? []).entries())
    walk(child, visit, [...indices, index]);
};
const safeBaseUri = (value) =>
  typeof value === "string" && /^\d+\/\d+\/\d+_\d+\.b3dm$/.test(value);
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value) + "\n");
};

export function pinnedRenderBase({
  root,
  releasePath = path.join(root, "data/building-asset-release.json"),
}) {
  const release = read(releasePath);
  if (!/^[a-f0-9]{16}$/.test(release.releaseId ?? ""))
    throw Error("Invalid render release identity");
  const expected = `optimized-tiles/releases/${release.releaseId}/tileset.json`;
  if (release.background?.tilesetUrl?.split("?")[0] !== expected)
    throw Error("Render base must be an exact immutable release path");
  const file = path.join(root, expected),
    bytes = fs.readFileSync(file);
  if (hash(bytes) !== release.background.manifestSha256)
    throw Error("Pinned render base manifest hash mismatch");
  return {
    releaseId: release.releaseId,
    file,
    sha256: hash(bytes),
    tileset: JSON.parse(bytes),
    releasePath,
    releaseSha256: hash(fs.readFileSync(releasePath)),
  };
}

export function previousSnapshotInputProof(root) {
  root = fs.realpathSync(root);
  const pointerPath = path.join(root, "data/approved-snapshot.json");
  if (!fs.existsSync(pointerPath)) return null;
  const previous = loadApprovedSnapshotGeometry({ root }),
    pointerBytes = fs.readFileSync(pointerPath),
    pointer = JSON.parse(pointerBytes);
  if (
    pointer.snapshotId !== previous.snapshotId ||
    pointer.manifestHash !== previous.manifestHash
  )
    throw Error("Previous active snapshot changed during admission");
  const expected = [
    [path.join(previous.directory, "manifest.json"), previous.manifestHash],
    ...[previous.backgroundTilesetRef, previous.geometryAssetsRef]
      .filter(Boolean)
      .map((ref) => [
        path.join(previous.directory, ref),
        previous.artifactHashes[ref],
      ]),
  ];
  const files = [{ path: pointerPath, sha256: hash(pointerBytes) }];
  for (const [file, sha256] of expected) {
    if (hash(fs.readFileSync(file)) !== sha256)
      throw Error("Previous snapshot metadata changed during admission");
    files.push({ path: file, sha256 });
  }
  return { snapshotId: previous.snapshotId, files };
}

export async function prepareSnapshotGeometry({
  root,
  runDir,
  assetsRoot,
  releasePath,
}) {
  root = fs.realpathSync(root);
  runDir = fs.realpathSync(runDir);
  assetsRoot = fs.realpathSync(assetsRoot);
  const maximumTextureDimension = highlightedTextureCap();
  const base = pinnedRenderBase({ root, releasePath });
  const outputRoot = path.join(runDir, "frontend/snapshot-geometry");
  fs.rmSync(outputRoot, { recursive: true, force: true });
  fs.mkdirSync(outputRoot, { recursive: true });
  const assets = new Map(),
    sourceCache = new Map();
  const geometry = (sourcePath, independent = false, expectedSha256 = null) => {
    sourcePath = path.resolve(sourcePath);
    if (sourceCache.has(sourcePath)) {
      const reference = sourceCache.get(sourcePath);
      if (expectedSha256 && reference !== `geometry/${expectedSha256}.b3dm`)
        throw Error("Previous immutable background hash changed");
      return reference;
    }
    const info = fs.lstatSync(sourcePath);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size < 28 ||
      info.size > 128 * 1024 * 1024
    )
      throw Error("Invalid staged geometry source");
    const bytes = fs.readFileSync(sourcePath);
    if (
      bytes.toString("ascii", 0, 4) !== "b3dm" ||
      bytes.readUInt32LE(8) !== bytes.length
    )
      throw Error("Staged geometry is not a complete B3DM");
    const reference = storeGeometry(
      bytes,
      sourcePath,
      independent,
      expectedSha256,
    );
    sourceCache.set(sourcePath, reference);
    return reference;
  };
  const storeGeometry = (
    bytes,
    sourcePath,
    independent = false,
    expectedSha256 = null,
  ) => {
    const sha256 = hash(bytes),
      reference = `geometry/${sha256}.b3dm`,
      destination = path.join(outputRoot, reference);
    if (expectedSha256 && sha256 !== expectedSha256)
      throw Error("Previous immutable background hash changed");
    if (!assets.has(reference)) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      if (!sourcePath) fs.writeFileSync(destination, bytes);
      else {
        try {
          if (independent) copyGeometryFile(sourcePath, destination);
          else fs.linkSync(sourcePath, destination);
        } catch (error) {
          if (!["EXDEV", "EPERM", "ENOTSUP"].includes(error.code)) throw error;
          copyGeometryFile(sourcePath, destination);
        }
      }
      assets.set(reference, {
        path: reference,
        sourcePath: destination,
        sha256,
        bytes: bytes.length,
      });
    }
    return reference;
  };
  const background = structuredClone(base.tileset),
    backgroundIndex = new Map();
  const backgroundAnchors = new Map();
  background.extras = {
    ...background.extras,
    snapshotBackgroundBaseRelease: base.releaseId,
    snapshotBackgroundBaseSha256: base.sha256,
  };
  walk(background.root, (tile, indices) => {
    const uri = tile.content?.uri ?? tile.content?.url;
    if (uri) {
      if (!safeBaseUri(uri) || backgroundIndex.has(uri))
        throw Error("Unsafe or duplicate pinned render URI");
      backgroundIndex.set(uri, tile);
      backgroundAnchors.set(uri, indices.join("."));
    }
    for (const omitted of tile.extras?.omittedContentUris ?? []) {
      if (!safeBaseUri(omitted) || backgroundIndex.has(omitted))
        throw Error("Invalid omitted render source identity");
      backgroundIndex.set(omitted, tile);
      backgroundAnchors.set(omitted, indices.join("."));
    }
    if (uri) {
      const key = tile.content.uri ? "uri" : "url";
      tile.content[key] = `/optimized-tiles/releases/${base.releaseId}/${uri}`;
    }
  });
  const stagedBackground = path.join(assetsRoot, "optimized-tiles");
  const overrides = [];
  const backgroundOverrides = {};
  let previousSnapshotProof = null;
  const pointerPath = path.join(root, "data/approved-snapshot.json");
  if (fs.existsSync(pointerPath)) {
    const previous = loadApprovedSnapshotGeometry({ root });
    const manifestPath = path.join(previous.directory, "manifest.json");
    const pointerBytes = fs.readFileSync(pointerPath),
      pointer = JSON.parse(pointerBytes);
    if (
      pointer.snapshotId !== previous.snapshotId ||
      pointer.manifestHash !== previous.manifestHash ||
      hash(fs.readFileSync(manifestPath)) !== previous.manifestHash
    )
      throw Error("Previous active snapshot changed during geometry admission");
    previousSnapshotProof = {
      snapshotId: previous.snapshotId,
      files: [
        { path: pointerPath, sha256: hash(pointerBytes) },
        { path: manifestPath, sha256: previous.manifestHash },
      ],
    };
    if (previous.backgroundTilesetRef) {
      const backgroundPath = path.join(
        previous.directory,
        previous.backgroundTilesetRef,
      );
      const inventoryPath = path.join(
        previous.directory,
        previous.geometryAssetsRef,
      );
      const backgroundBytes = fs.readFileSync(backgroundPath),
        inventoryBytes = fs.readFileSync(inventoryPath);
      if (
        hash(backgroundBytes) !==
          previous.artifactHashes[previous.backgroundTilesetRef] ||
        hash(inventoryBytes) !==
          previous.artifactHashes[previous.geometryAssetsRef]
      )
        throw Error(
          "Previous active geometry metadata changed during admission",
        );
      previousSnapshotProof.files.push(
        {
          path: backgroundPath,
          sha256: previous.artifactHashes[previous.backgroundTilesetRef],
        },
        {
          path: inventoryPath,
          sha256: previous.artifactHashes[previous.geometryAssetsRef],
        },
      );
      const oldBackground = JSON.parse(backgroundBytes),
        currentOverrides = new Set(stagedBackgroundUris(assetsRoot));
      if (
        oldBackground.extras?.snapshotBackgroundBaseRelease !==
          base.releaseId ||
        oldBackground.extras?.snapshotBackgroundBaseSha256 !== base.sha256
      )
        throw Error("Previous background graph has an unproven pinned base");
      walk(oldBackground.root, (tile, indices) => {
        const reference = tile.content?.uri ?? tile.content?.url;
        if (!reference) return;
        const prefix = `/optimized-tiles/releases/${base.releaseId}/`;
        if (reference.startsWith(prefix)) {
          const uri = reference.slice(prefix.length);
          if (
            !safeBaseUri(uri) ||
            backgroundAnchors.get(uri) !== indices.join(".")
          )
            throw Error("Previous background lost its pinned hierarchy anchor");
          return;
        }
        const uri = tile.extras?.snapshotBackgroundSource;
        const asset = previous.geometryInventory.assets.find(
          (entry) => entry.path === reference,
        );
        if (
          !asset ||
          !safeBaseUri(uri) ||
          backgroundAnchors.get(uri) !== indices.join(".")
        )
          throw Error(
            "Previous local background has no exact source identity/anchor",
          );
        if (currentOverrides.has(uri)) return;
        const original = path.join(previous.directory, asset.path);
        if (hash(fs.readFileSync(original)) !== asset.sha256)
          throw Error("Previous immutable background bytes changed");
        const carried = geometry(original, true, asset.sha256),
          target = backgroundIndex.get(uri);
        target.content = { ...(target.content ?? {}), uri: carried };
        delete target.content.url;
        target.extras = { ...target.extras, snapshotBackgroundSource: uri };
        overrides.push(uri);
        backgroundOverrides[uri] = carried;
      });
    }
  }
  const stageWalk = (directory) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) stageWalk(file);
      else if (entry.name.endsWith(".b3dm")) {
        const uri = path
          .relative(stagedBackground, file)
          .split(path.sep)
          .join("/");
        if (!safeBaseUri(uri) || !backgroundIndex.has(uri))
          throw Error(
            `Staged background URI is absent from pinned render hierarchy: ${uri}`,
          );
        const tile = backgroundIndex.get(uri),
          reference = geometry(file);
        // A previously empty omitted node may acquire content again after restoration.
        if (
          tile.content &&
          (tile.content.uri ?? tile.content.url) !==
            `/optimized-tiles/releases/${base.releaseId}/${uri}`
        )
          throw Error("Multiple render contents cannot share a restored node");
        tile.content = { ...(tile.content ?? {}), uri: reference };
        tile.extras = { ...tile.extras, snapshotBackgroundSource: uri };
        delete tile.content.url;
        overrides.push(uri);
        backgroundOverrides[uri] = reference;
      }
    }
  };
  stageWalk(stagedBackground);
  const combinedPath = path.join(
    assetsRoot,
    "public/poi-tiles/event-venues/tileset.json",
  );
  const resolveAsset = (reference, from) => {
    if (
      typeof reference !== "string" ||
      /^(?:[a-z]+:|\/)/i.test(reference) ||
      reference.includes("?") ||
      reference.includes("#")
    )
      throw Error("Unexpected nonlocal candidate geometry reference");
    let target = path.resolve(path.dirname(from), reference);
    const stagedPoiRoot = path.join(assetsRoot, "public/poi-tiles");
    const existingPoiRoot = path.join(root, "public/poi-tiles");
    if (!inside(stagedPoiRoot, target) && !inside(existingPoiRoot, target))
      throw Error("Candidate geometry escapes approved POI assets");
    if (!fs.existsSync(target) && inside(stagedPoiRoot, target))
      target = path.join(root, path.relative(assetsRoot, target));
    if (!inside(stagedPoiRoot, target) && !inside(existingPoiRoot, target))
      throw Error("Candidate geometry escapes approved POI assets");
    if (!fs.existsSync(target))
      throw Error(`Missing candidate geometry asset: ${reference}`);
    const actual = fs.realpathSync(target);
    const allowedRoots = [stagedPoiRoot, existingPoiRoot]
      .filter((directory) => fs.existsSync(directory))
      .map((directory) => fs.realpathSync(directory));
    if (!allowedRoots.some((directory) => inside(directory, actual)))
      throw Error("Candidate geometry resolves outside approved POI assets");
    return actual;
  };
  const highlightedCache = new Map();
  const extractionProofRefs = new Set();
  const highlightedGeometry = async (source) => {
    if (!highlightedCache.has(source)) {
      const stat = fs.lstatSync(source);
      if (!stat.isFile() || stat.size > 128 * 1024 * 1024)
        throw Error("Invalid staged highlighted geometry source");
      const bytes = fs.readFileSync(source);
      const capped = await capHighlightedTextures(
        bytes,
        maximumTextureDimension,
      );
      if (capped !== bytes) {
        const reference = `geometry-extraction-proof/${hash(bytes)}.b3dm`;
        const destination = path.join(outputRoot, reference);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        if (!extractionProofRefs.has(reference))
          fs.writeFileSync(destination, bytes);
        extractionProofRefs.add(reference);
      }
      highlightedCache.set(
        source,
        storeGeometry(capped, capped === bytes ? source : null),
      );
    }
    return highlightedCache.get(source);
  };
  const inlined = new Set();
  const inlineChildren = async (children, from, depth) => {
    const result = [];
    for (const child of children) result.push(await inline(child, from, depth));
    return result;
  };
  const inline = async (tile, from, depth = 0) => {
    if (depth > 32) throw Error("External POI tileset nesting exceeds bound");
    const result = structuredClone(tile),
      uri = result.content?.uri ?? result.content?.url;
    if (uri) {
      const source = resolveAsset(uri, from);
      if (uri.endsWith(".json")) {
        if (inlined.has(source)) throw Error("External POI tileset cycle");
        inlined.add(source);
        const external = read(source);
        if (!external.root) throw Error("External POI tileset has no root");
        delete result.content;
        result.children = [
          ...(await inlineChildren(result.children ?? [], from, depth + 1)),
          await inline(external.root, source, depth + 1),
        ];
        inlined.delete(source);
        return result;
      }
      if (!uri.endsWith(".b3dm"))
        throw Error("Unsupported candidate geometry type");
      result.content = {
        ...result.content,
        uri: await highlightedGeometry(source),
      };
      delete result.content.url;
    }
    if (result.children)
      result.children = await inlineChildren(result.children, from, depth + 1);
    return result;
  };
  const overlay = read(combinedPath);
  overlay.root = await inline(overlay.root, combinedPath);
  const snapshotId = path.basename(runDir),
    geometryAssets = [...assets.values()].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  const inventory = {
    schemaVersion: "snapshot-geometry-assets-v1",
    snapshotId,
    assets: geometryAssets.map(({ path, sha256, bytes }) => ({
      path,
      sha256,
      bytes,
    })),
  };
  write(path.join(outputRoot, "background-tileset.json"), background);
  write(path.join(outputRoot, "tileset.json"), overlay);
  write(path.join(outputRoot, "geometry-assets.json"), inventory);
  const descriptor = {
    schemaVersion: "snapshot-geometry-inputs-v1",
    snapshotId,
    geometryAssets,
    highlightedTextureMaxPx: maximumTextureDimension,
    extractionProofRefs: [...extractionProofRefs].sort(),
    renderBase: {
      releaseId: base.releaseId,
      path: base.file,
      sha256: base.sha256,
      releasePath: base.releasePath,
      releaseSha256: base.releaseSha256,
    },
    backgroundSha256: hash(
      fs.readFileSync(path.join(outputRoot, "background-tileset.json")),
    ),
    overlaySha256: hash(fs.readFileSync(path.join(outputRoot, "tileset.json"))),
    overriddenBackgroundUris: overrides.sort(),
    backgroundOverrides,
    previousSnapshotProof,
  };
  write(
    path.join(runDir, "frontend/snapshot-geometry-inputs.json"),
    descriptor,
  );
  return descriptor;
}

export function loadPreparedSnapshotGeometry(runDir) {
  runDir = fs.realpathSync(runDir);
  const file = path.join(runDir, "frontend/snapshot-geometry-inputs.json");
  if (!fs.existsSync(file)) return null;
  const descriptor = read(file),
    root = path.join(runDir, "frontend/snapshot-geometry");
  if (
    descriptor.schemaVersion !== "snapshot-geometry-inputs-v1" ||
    descriptor.snapshotId !== path.basename(runDir)
  )
    throw Error("Invalid prepared snapshot geometry identity");
  if (
    descriptor.highlightedTextureMaxPx !== undefined &&
    descriptor.highlightedTextureMaxPx !== highlightedTextureCap()
  )
    throw Error("Highlighted texture cap changed since geometry was prepared");
  for (const [name, sha256] of [
    ["background-tileset.json", descriptor.backgroundSha256],
    ["tileset.json", descriptor.overlaySha256],
  ])
    if (hash(fs.readFileSync(path.join(root, name))) !== sha256)
      throw Error("Prepared geometry metadata changed");
  for (const asset of descriptor.geometryAssets)
    if (
      asset.sourcePath !== path.join(root, asset.path) ||
      !/^geometry\/[a-f0-9]{64}\.b3dm$/.test(asset.path)
    )
      throw Error("Prepared geometry source path is unsafe");
  for (const previous of descriptor.previousSnapshotProof?.files ?? [])
    if (hash(fs.readFileSync(previous.path)) !== previous.sha256)
      throw Error("Previous active snapshot publication input changed");
  const base = descriptor.renderBase;
  if (
    hash(fs.readFileSync(base.path)) !== base.sha256 ||
    hash(fs.readFileSync(base.releasePath)) !== base.releaseSha256
  )
    throw Error("Pinned render inputs changed");
  return {
    descriptor,
    geometryAssets: descriptor.geometryAssets,
    extractionProofArtifacts: () =>
      Object.fromEntries(
        (descriptor.extractionProofRefs ?? []).map((reference) => {
          const digest =
            /^geometry-extraction-proof\/([a-f0-9]{64})\.b3dm$/.exec(
              reference,
            )?.[1];
          if (!digest) throw Error("Invalid prepared extraction proof path");
          const bytes = fs.readFileSync(path.join(root, reference));
          if (hash(bytes) !== digest)
            throw Error("Prepared extraction proof changed");
          return [reference, bytes];
        }),
      ),
    background: fs.readFileSync(
      path.join(root, "background-tileset.json"),
      "utf8",
    ),
    overlay: fs.readFileSync(path.join(root, "tileset.json"), "utf8"),
  };
}
