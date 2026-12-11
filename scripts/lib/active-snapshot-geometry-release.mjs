import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  loadApprovedSnapshotPublic,
  resolveActiveSnapshotAsset,
} from "./approved-snapshot.mjs";
import {
  indexPoiSourceIdentityEvidence,
  normalizeSourceTile,
  parseB3dmGmlIds,
} from "./poi-source-identity-evidence.mjs";

import { capHighlightedTextures } from "./highlighted-textures.mjs";

// The previously approved overlay may carry forward byte for byte in a
// data-only snapshot. Any changed overlay must prove the capped geometry.
const legacyUncappedOverlay =
  "5d42f7f02d472f72c93f41261ede16cc523fa43646091da172e27be931f0ce09";
const maximumHighlightDimension = 512;

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const same = (a, b) => isDeepStrictEqual([...a].sort(), [...b].sort());
const walk = (node, visit, anchor = "root") => {
  visit(node, anchor);
  for (const [index, child] of (node.children ?? []).entries())
    walk(child, visit, `${anchor}.${index}`);
};

export function assertSnapshotHydrationReceipt({
  receipt,
  active,
  baseRelease,
  candidateSha = process.env.RELEASE_CANDIDATE_SHA,
  now = Date.now(),
}) {
  const age = now - Date.parse(receipt?.verifiedAt);
  if (
    !receipt?.complete ||
    receipt.snapshotId !== active.snapshotId ||
    receipt.manifestHash !== active.manifestHash ||
    receipt.baseManifestHash !== baseRelease.background.manifestSha256 ||
    receipt.remoteVerified !== active.geometryInventory.assets.length ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > 2 * 60 * 60 * 1000 ||
    (candidateSha && receipt.candidateSha !== candidateSha)
  )
    throw Error(
      "Remote snapshot verification requires fresh exact-candidate hash-verified hydration evidence",
    );
}

export function activeSnapshotGeometry({ root }) {
  const active = loadApprovedSnapshotPublic({ root });
  if (!active.geometryAssetsRef) return null;
  const read = (ref) =>
    JSON.parse(fs.readFileSync(path.join(active.directory, ref)));
  return {
    active,
    pois: read(active.poisRef),
    background: read(active.backgroundTilesetRef),
    overlay: read(active.tilesetRef),
  };
}

export async function verifyActiveSnapshotGeometry({
  root,
  baseTileset,
  baseRelease,
}) {
  const input = activeSnapshotGeometry({ root });
  if (!input)
    throw Error("Active snapshot does not declare immutable geometry");
  const { active, pois, background, overlay } = input;
  if (
    background.extras?.snapshotBackgroundBaseRelease !==
      baseRelease.releaseId ||
    background.extras?.snapshotBackgroundBaseSha256 !==
      baseRelease.background.manifestSha256
  )
    throw Error(
      "Active snapshot background base identity differs from pinned release",
    );
  const proof = indexPoiSourceIdentityEvidence({
    evidence: JSON.parse(
      fs.readFileSync(
        path.join(root, "data/poi-source-identity-evidence.json"),
      ),
    ),
    expectedSnapshotId: active.snapshotId,
  });
  const verified = new Map();
  const bytesFor = (reference) => {
    if (verified.has(reference)) return verified.get(reference);
    const asset = active.geometryInventory.assets.find(
      (row) => row.path === reference,
    );
    if (!asset) throw Error(`Undeclared immutable geometry ${reference}`);
    const bytes = fs.readFileSync(
      resolveActiveSnapshotAsset({
        root,
        snapshotId: active.snapshotId,
        reference,
        active,
      }),
    );
    if (
      sha(bytes) !== asset.sha256 ||
      bytes.length !== asset.bytes ||
      bytes.toString("ascii", 0, 4) !== "b3dm" ||
      bytes.readUInt32LE(8) !== bytes.length
    )
      throw Error(
        `Immutable snapshot geometry hash/format mismatch: ${reference}`,
      );
    verified.set(reference, bytes);
    return bytes;
  };
  for (const asset of active.geometryInventory.assets) bytesFor(asset.path);
  const selected = new Map(),
    expectedOverlay = new Map();
  for (const poi of pois) {
    const extractionDirectory = path.join(
      root,
      "public",
      path.dirname(poi.data),
    );
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(extractionDirectory, "extraction-manifest.json"),
      ),
    );
    if (manifest.poiId !== poi.id || !manifest.tiles?.length)
      throw Error(`Missing extraction proof for ${poi.id}`);
    const covered = new Set(),
      finest = new Map();
    for (const entry of manifest.tiles) {
      const tile = normalizeSourceTile(entry.sourceTile),
        source = proof.get(tile),
        batches = poi.tiles[tile];
      if (
        !source ||
        !batches ||
        covered.has(tile) ||
        !same(batches, entry.originalBatchIds) ||
        source.sourceSha256 !== entry.sourceSha256
      )
        throw Error(`Extraction source binding mismatch: ${poi.id}:${tile}`);
      covered.add(tile);
      const ids = batches.map((batch) => source.gmlIds[batch]);
      if (
        ids.some((id) => !id) ||
        !same(ids, entry.gmlIds) ||
        !(entry.poiTriangles > 0)
      )
        throw Error(`Invalid approved geometry selection: ${poi.id}:${tile}`);
      const all = selected.get(tile) ?? new Set();
      for (const id of ids) all.add(id);
      selected.set(tile, all);
      const match = tile.match(/^(.*)_(\d+)\.b3dm$/);
      if (!match) throw Error(`Invalid source LOD ${tile}`);
      const previous = finest.get(match[1]);
      if (!previous || Number(match[2]) < previous.level)
        finest.set(match[1], {
          level: Number(match[2]),
          tile,
          hash: entry.poiSha256,
          file: entry.poiFile,
          ids,
        });
    }
    if (covered.size !== Object.keys(poi.tiles).length)
      throw Error(`Incomplete extraction coverage for ${poi.id}`);
    for (const fragment of finest.values()) {
      if (active.artifactHashes[active.tilesetRef] !== legacyUncappedOverlay) {
        if (
          typeof fragment.file !== "string" ||
          !/^[^/\\]+\.b3dm$/.test(fragment.file)
        )
          throw Error(
            `Invalid extraction fragment path for ${poi.id}:${fragment.tile}`,
          );
        if (!/^[a-f0-9]{64}$/.test(fragment.hash))
          throw Error(
            `Invalid extraction fragment digest for ${poi.id}:${fragment.tile}`,
          );
        const proofRef = `geometry-extraction-proof/${fragment.hash}.b3dm`;
        const sealedProof = active.artifactHashes[proofRef];
        if (sealedProof !== undefined && sealedProof !== fragment.hash)
          throw Error(
            `Invalid sealed extraction proof for ${poi.id}:${fragment.tile}`,
          );
        const originalReference = `geometry/${fragment.hash}.b3dm`;
        const original = sealedProof
          ? fs.readFileSync(path.join(active.directory, proofRef))
          : (verified.get(originalReference) ??
            fs.readFileSync(path.join(extractionDirectory, fragment.file)));
        if (
          sha(original) !== fragment.hash ||
          !same(parseB3dmGmlIds(original), fragment.ids)
        )
          throw Error(
            `Extraction fragment bytes differ for ${poi.id}:${fragment.tile}`,
          );
        fragment.hash = sha(
          await capHighlightedTextures(original, maximumHighlightDimension),
        );
      }
      expectedOverlay.set(`${poi.id}\0${fragment.tile}`, fragment);
    }
  }
  const overlaySeen = new Set();
  walk(overlay.root, (tile) => {
    const reference = tile.content?.uri ?? tile.content?.url;
    if (!reference) return;
    const key = `${tile.extras?.poiId}\0${tile.extras?.sourceTile}`,
      expected = expectedOverlay.get(key);
    if (!expected || overlaySeen.has(key))
      throw Error(
        "Snapshot overlay contains a duplicate or unknown finest fragment",
      );
    const expectedReference = `geometry/${expected.hash}.b3dm`;
    if (reference !== expectedReference)
      throw Error(
        `Snapshot highlight hash mismatch for ${tile.extras.poiId} at ${expected.tile}: expected ${expectedReference}, got ${reference}`,
      );
    if (!same(parseB3dmGmlIds(bytesFor(reference)), expected.ids))
      throw Error(
        "Snapshot overlay changes the approved finest fragment identities",
      );
    overlaySeen.add(key);
  });
  if (overlaySeen.size !== expectedOverlay.size)
    throw Error("Snapshot overlay omits approved finest fragments");
  const baseAnchors = new Map();
  walk(baseTileset.root, (tile, anchor) => baseAnchors.set(anchor, tile));
  const normalized = structuredClone(background),
    sources = new Set();
  delete normalized.extras.snapshotBackgroundBaseRelease;
  delete normalized.extras.snapshotBackgroundBaseSha256;
  if (!Object.keys(normalized.extras).length) delete normalized.extras;
  walk(normalized.root, (tile, anchor) => {
    const reference = tile.content?.uri ?? tile.content?.url;
    const original = baseAnchors.get(anchor);
    if (!original)
      throw Error("Snapshot background changes pinned hierarchy anchors");
    if (!reference) return;
    if (reference.startsWith("geometry/")) {
      const uri = tile.extras?.snapshotBackgroundSource,
        sourceTile = normalizeSourceTile(`tiles/${uri}`),
        source = proof.get(sourceTile);
      const originalUri = original.content?.uri ?? original.content?.url;
      if (
        !source ||
        sources.has(sourceTile) ||
        (originalUri !== uri &&
          !original.extras?.omittedContentUris?.includes(uri))
      )
        throw Error(
          "Snapshot override has foreign, duplicate or unproven source anchor",
        );
      const remaining = source.gmlIds.filter(
        (id) => !selected.get(sourceTile)?.has(id),
      );
      if (!same(parseB3dmGmlIds(bytesFor(reference)), remaining))
        throw Error(
          `Effective background differs from pristine minus approved selections: ${uri}`,
        );
      sources.add(sourceTile);
      tile.content = structuredClone(original.content);
      if (!original.content) delete tile.content;
      if (tile.extras) {
        delete tile.extras.snapshotBackgroundSource;
        if (!Object.keys(tile.extras).length) delete tile.extras;
      }
    } else {
      const prefix = `/optimized-tiles/releases/${baseRelease.releaseId}/`;
      if (!reference.startsWith(prefix))
        throw Error("Snapshot background references a foreign pinned release");
      const uri = reference.slice(prefix.length);
      if (selected.has(`tiles/${uri}`))
        throw Error(
          "Selected building remains in unseparated pinned background",
        );
      const field = tile.content.uri ? "uri" : "url";
      tile.content[field] = uri;
    }
  });
  if (!isDeepStrictEqual(normalized, baseTileset))
    throw Error(
      "Snapshot background changed unrelated pinned hierarchy or metadata",
    );
  if (
    sources.size !== proof.size ||
    [...selected.keys()].some((tile) => !sources.has(tile))
  )
    throw Error(
      "Snapshot source proof does not exactly cover current and restored geometry",
    );
  return {
    complete: true,
    snapshotId: active.snapshotId,
    pois: pois.length,
    overlayFragments: overlaySeen.size,
    backgroundSources: sources.size,
    geometryObjects: verified.size,
  };
}

export async function hydrateActiveSnapshotGeometry({
  root,
  baseRelease,
  origin = "https://amblefinds.com",
  concurrency = 12,
  fetchBytes,
  verifyRemote = false,
}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32)
    throw Error("Invalid snapshot geometry hydration concurrency");
  const input = activeSnapshotGeometry({ root });
  if (!input) throw Error("Immutable geometry snapshot required");
  const { active, background } = input;
  fs.rmSync(
    path.join(root, "outputs/release-geometry/hydration-receipt.json"),
    { force: true },
  );
  if (
    background.extras?.snapshotBackgroundBaseRelease !==
      baseRelease.releaseId ||
    background.extras?.snapshotBackgroundBaseSha256 !==
      baseRelease.background.manifestSha256
  )
    throw Error("Snapshot geometry base differs from pinned building release");
  const baseBytes = await fetchBytes(
    new URL(baseRelease.background.tilesetUrl, origin),
  );
  if (sha(baseBytes) !== baseRelease.background.manifestSha256)
    throw Error("Pinned building base manifest hash mismatch");
  const baseTileset = JSON.parse(baseBytes.toString("utf8"));
  const persist = (file, bytes) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.hydrate-${process.pid}`;
    try {
      fs.writeFileSync(temporary, bytes, { flag: "wx" });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  };
  let cursor = 0,
    downloaded = 0;
  const worker = async () => {
    while (cursor < active.geometryInventory.assets.length) {
      const asset = active.geometryInventory.assets[cursor++];
      const file = path.join(active.directory, asset.path);
      let parent = active.directory;
      for (const part of asset.path.split("/")) {
        parent = path.join(parent, part);
        try {
          if (fs.lstatSync(parent).isSymbolicLink())
            throw Error("Snapshot geometry hydration path is a symlink");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      try {
        const info = fs.lstatSync(file);
        if (
          info.isFile() &&
          !info.isSymbolicLink() &&
          info.size === asset.bytes &&
          sha(fs.readFileSync(file)) === asset.sha256 &&
          !verifyRemote
        )
          continue;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const bytes = await fetchBytes(
        new URL(`/poi-tiles/snapshot-geometry/${asset.sha256}.b3dm`, origin),
      );
      if (
        bytes.length !== asset.bytes ||
        sha(bytes) !== asset.sha256 ||
        bytes.toString("ascii", 0, 4) !== "b3dm" ||
        bytes.readUInt32LE(8) !== bytes.length
      )
        throw Error(
          `Published snapshot geometry hash/format mismatch: ${asset.path}`,
        );
      persist(file, bytes);
      downloaded++;
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, active.geometryInventory.assets.length) },
      worker,
    ),
  );
  const current = activeSnapshotGeometry({ root }).active;
  if (
    current.snapshotId !== active.snapshotId ||
    current.manifestHash !== active.manifestHash
  )
    throw Error("Active snapshot changed during geometry hydration");
  const verification = await verifyActiveSnapshotGeometry({
    root,
    baseTileset,
    baseRelease,
  });
  persist(
    path.join(
      root,
      "optimized-tiles/releases",
      baseRelease.releaseId,
      "tileset.json",
    ),
    baseBytes,
  );
  persist(
    path.join(root, "outputs/release-geometry/base-tileset.json"),
    baseBytes,
  );
  const report = {
    ...verification,
    downloaded,
    remoteVerified: verifyRemote ? downloaded : 0,
    manifestHash: active.manifestHash,
    baseManifestHash: baseRelease.background.manifestSha256,
    candidateSha: process.env.RELEASE_CANDIDATE_SHA ?? null,
    verifiedAt: new Date().toISOString(),
  };
  persist(
    path.join(root, "outputs/release-geometry/hydration-receipt.json"),
    Buffer.from(JSON.stringify(report, null, 2) + "\n"),
  );
  return report;
}
