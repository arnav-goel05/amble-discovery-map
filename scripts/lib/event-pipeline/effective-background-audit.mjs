import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { loadApprovedSnapshotGeometry } from "../approved-snapshot.mjs";
import { parseB3dmGmlIds } from "../poi-source-identity-evidence.mjs";
import { previousSnapshotInputProof } from "./snapshot-geometry-producer.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => {
  const uri = value.replace(/^(?:tiles|optimized-tiles)\//, "");
  if (!/^\d+\/\d+\/\d+_\d+\.b3dm$/.test(uri))
    throw Error("Unsafe effective background source URI");
  return uri;
};
const walk = (node, visit, indices = []) => {
  visit(node, indices.join("."));
  for (const [index, child] of (node.children ?? []).entries())
    walk(child, visit, [...indices, index]);
};
const same = (a, b) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// Audit only current sources not already scheduled for extraction. A semantic
// event noop does not establish that its pinned background is already separated.
export function auditEffectiveBackground({
  root,
  pois,
  sourceEvidence,
  renderBase,
  previousInput,
  skipSourceUris = [],
}) {
  root = fs.realpathSync(root);
  const files = new Map();
  const pin = (file, expected = null) => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw Error("Unsafe background audit input");
    const real = fs.realpathSync(file);
    if (!real.startsWith(root + path.sep))
      throw Error("Background audit input escapes root");
    const bytes = fs.readFileSync(file),
      hash = sha(bytes);
    if (expected && hash !== expected)
      throw Error("Background audit input SHA mismatch");
    const old = files.get(file);
    if (old && old.sha256 !== hash)
      throw Error("Background audit input changed while reading");
    files.set(file, { path: file, sha256: hash });
    return bytes;
  };
  const evidencePath = path.join(
    root,
    "data/poi-source-identity-evidence.json",
  );
  if (
    JSON.stringify(JSON.parse(pin(evidencePath))) !==
    JSON.stringify(sourceEvidence)
  )
    throw Error("Background audit source evidence changed during admission");
  pin(renderBase.file, renderBase.sha256);
  pin(renderBase.releasePath, renderBase.releaseSha256);
  if (
    JSON.stringify(previousSnapshotInputProof(root)) !==
    JSON.stringify(previousInput)
  )
    throw Error("Previous active snapshot changed before background audit");
  for (const item of previousInput?.files ?? []) pin(item.path, item.sha256);
  const base = new Map(),
    anchors = new Map();
  walk(renderBase.tileset.root, (node, anchor) => {
    const uri = node.content?.uri ?? node.content?.url;
    for (const candidate of [
      uri,
      ...(node.extras?.omittedContentUris ?? []),
    ].filter(Boolean)) {
      const key = canonical(candidate);
      if (base.has(key))
        throw Error("Duplicate effective background source anchor");
      base.set(
        key,
        candidate === uri
          ? path.join(path.dirname(renderBase.file), key)
          : null,
      );
      anchors.set(key, anchor);
    }
  });
  if (previousInput) {
    const previous = loadApprovedSnapshotGeometry({ root });
    if (previous.snapshotId !== previousInput.snapshotId)
      throw Error("Previous background snapshot changed");
    if (previous.backgroundTilesetRef) {
      const graph = JSON.parse(
        pin(
          path.join(previous.directory, previous.backgroundTilesetRef),
          previous.artifactHashes[previous.backgroundTilesetRef],
        ),
      );
      if (
        graph.extras?.snapshotBackgroundBaseRelease !== renderBase.releaseId ||
        graph.extras?.snapshotBackgroundBaseSha256 !== renderBase.sha256
      )
        throw Error("Previous background has an unproven pinned base");
      const seen = new Set();
      walk(graph.root, (node, anchor) => {
        const ref = node.content?.uri ?? node.content?.url;
        if (!ref) return;
        const prefix = `/optimized-tiles/releases/${renderBase.releaseId}/`;
        const uri = ref.startsWith(prefix)
          ? canonical(ref.slice(prefix.length))
          : canonical(node.extras?.snapshotBackgroundSource ?? "");
        if (anchors.get(uri) !== anchor || seen.has(uri))
          throw Error("Previous background source anchor mismatch");
        seen.add(uri);
        if (ref.startsWith(prefix)) return;
        const asset = previous.geometryInventory.assets.find(
          (item) => item.path === ref,
        );
        if (!asset)
          throw Error("Previous background inventory binding missing");
        base.set(uri, {
          path: path.join(previous.directory, asset.path),
          sha256: asset.sha256,
        });
      });
    }
  }
  const proof = new Map();
  for (const row of sourceEvidence.records ?? []) {
    const uri = canonical(row.sourceTile);
    if (proof.has(uri)) throw Error("Duplicate background source proof");
    proof.set(uri, row);
  }
  const selected = new Map(),
    owners = new Set();
  for (const poi of pois)
    for (const [source, batches] of Object.entries(poi.tiles ?? {})) {
      const uri = canonical(source),
        set = selected.get(uri) ?? new Set();
      if (!Array.isArray(batches) || !batches.length)
        throw Error("Invalid approved background batches");
      for (const batch of batches) {
        if (
          !Number.isInteger(batch) ||
          batch < 0 ||
          owners.has(`${uri}:${batch}`)
        )
          throw Error("Invalid or duplicate approved background batch");
        owners.add(`${uri}:${batch}`);
        set.add(batch);
      }
      selected.set(uri, set);
    }
  const skip = new Set(skipSourceUris.map(canonical)),
    records = [],
    mismatchSourceUris = [];
  for (const [uri, batches] of selected) {
    if (skip.has(uri)) continue;
    const evidence = proof.get(uri);
    if (!evidence || !/^[a-f0-9]{64}$/.test(evidence.sourceSha256 ?? ""))
      throw Error(`Missing effective background source proof: ${uri}`);
    const sourceFile = path.join(root, "public/poi-tiles/source", uri);
    const sourceIds = parseB3dmGmlIds(pin(sourceFile, evidence.sourceSha256));
    if (!Array.isArray(evidence.gmlIds) || !same(sourceIds, evidence.gmlIds))
      throw Error("Background pristine GML proof mismatch");
    for (const batch of batches)
      if (!sourceIds[batch])
        throw Error("Approved background batch is outside pristine source");
    if (!base.has(uri))
      throw Error(`Current source is absent from pinned background: ${uri}`);
    const input = base.get(uri),
      file = typeof input === "string" ? input : input?.path;
    const actual = file ? parseB3dmGmlIds(pin(file, input?.sha256)) : [];
    if (actual.some((id) => !sourceIds.includes(id)))
      throw Error("Effective background contains foreign GML identity");
    const expected = sourceIds.filter((_, batch) => !batches.has(batch)),
      mismatch = !same(actual, expected);
    if (mismatch) mismatchSourceUris.push(uri);
    records.push({
      sourceUri: uri,
      sourceSha256: evidence.sourceSha256,
      effectivePath: file ?? null,
      effectiveSha256: file ? files.get(file).sha256 : null,
      selectedGmlIds: [...batches].map((batch) => sourceIds[batch]).sort(),
      mismatch,
    });
  }
  return {
    schemaVersion: "effective-background-audit-v1",
    records,
    mismatchSourceUris: mismatchSourceUris.sort(),
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

export function assertEffectiveBackgroundAuditCurrent(report) {
  for (const item of report.files ?? []) {
    const stat = fs.lstatSync(item.path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      sha(fs.readFileSync(item.path)) !== item.sha256
    )
      throw Error(
        "Effective background audit input changed before publication",
      );
  }
}
