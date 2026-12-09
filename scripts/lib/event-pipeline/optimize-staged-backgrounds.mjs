import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";
import {
  BACKGROUND_LITE_POLICY,
  policyId,
  verifyBackgroundLiteIntegrity,
} from "../background-lite-run.mjs";
import {
  inspectTextureSemantics,
  makeBackgroundTextureLite,
} from "../background-lite-b3dm.mjs";
import { readB3dm, glbChunks } from "../background-lite-b3dm-container.mjs";
import { parseB3dmGmlIds } from "../poi-source-identity-evidence.mjs";
import { stagedBackgroundUris } from "./geometry-dependencies.mjs";
const trustedReceipts = new Map();
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => value.replace(/^(?:tiles|optimized-tiles)\//, "");
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const atomic = (file, bytes) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + `.next-${process.pid}`;
  fs.writeFileSync(temp, bytes);
  fs.renameSync(temp, file);
};
async function dimensions(bytes, semantics) {
  const { json, binary } = glbChunks(readB3dm(bytes).glb),
    rows = [];
  for (const index of semantics.baseColourImages) {
    const image = json.images[index],
      view = json.bufferViews[image.bufferView],
      meta = await sharp(
        binary.subarray(
          view.byteOffset ?? 0,
          (view.byteOffset ?? 0) + view.byteLength,
        ),
      ).metadata();
    rows.push({
      image: index,
      width: meta.width,
      height: meta.height,
      format: meta.format,
      hasAlpha: meta.hasAlpha ?? false,
    });
  }
  return rows;
}

export async function optimizeStagedBackgrounds({
  runDir,
  assetsRoot,
  pois,
  sourceEvidence,
}) {
  if (path.resolve(assetsRoot) !== path.resolve(runDir, "frontend/assets"))
    throw Error(
      "Background optimization is restricted to run-local staged assets",
    );
  const actualAssetsRoot = fs.realpathSync(assetsRoot);
  if (
    actualAssetsRoot !== path.join(fs.realpathSync(runDir), "frontend/assets")
  )
    throw Error("Staged background assets may not resolve outside the run");
  const assertStagedFile = (file) => {
    if (
      fs.lstatSync(file).isSymbolicLink() ||
      !fs.realpathSync(file).startsWith(actualAssetsRoot + path.sep)
    )
      throw Error(
        "Staged background/manifest may not resolve outside staged assets",
      );
  };
  const activePolicyId = policyId(BACKGROUND_LITE_POLICY);
  if (activePolicyId !== "dcd5d769566da97b")
    throw Error("Accepted background policy identity changed");
  const proof = new Map(
    sourceEvidence.records.map((row) => [canonical(row.sourceTile), row]),
  );
  const selected = new Map();
  for (const poi of pois)
    for (const [tile, batches] of Object.entries(poi.tiles ?? {})) {
      const uri = canonical(tile),
        record = proof.get(uri);
      if (!record) throw Error(`Missing approved source proof: ${uri}`);
      const ids = selected.get(uri) ?? new Set();
      for (const batch of batches) {
        if (!record.gmlIds[batch])
          throw Error(`Invalid highlighted batch ${uri}:${batch}`);
        ids.add(record.gmlIds[batch]);
      }
      selected.set(uri, ids);
    }
  const manifests = [];
  for (const poi of pois) {
    const file = path.join(
      assetsRoot,
      "public/poi-tiles",
      poi.id,
      "extraction-manifest.json",
    );
    if (fs.existsSync(file)) {
      assertStagedFile(file);
      manifests.push({ file, document: read(file) });
    }
  }
  const reportPath = path.join(
    runDir,
    "checkpoints/background-optimization.json",
  );
  const prior = fs.existsSync(reportPath) ? read(reportPath) : null;
  if (prior) {
    const runFile = path.join(runDir, "run.json");
    const registered = fs.existsSync(runFile)
      ? read(runFile).artifacts?.["checkpoints/background-optimization.json"]
          ?.sha256
      : trustedReceipts.get(reportPath);
    if (!registered || registered !== sha(fs.readFileSync(reportPath)))
      throw Error(
        "Staged background receipt is not pinned to its generating run",
      );
  }
  const persist = (report) => {
    const bytes = JSON.stringify(report, null, 2) + "\n";
    atomic(reportPath, bytes);
    trustedReceipts.set(reportPath, sha(bytes));
  };
  if (
    prior &&
    (prior.schemaVersion !== "staged-background-policy-v1" ||
      prior.policyId !== activePolicyId)
  )
    throw Error("Unrecognized staged background optimization receipt");
  const old = new Map(
    (prior?.records ?? []).map((record) => [record.sourceUri, record]),
  );
  const records = [];
  for (const uri of stagedBackgroundUris(assetsRoot)) {
    const record = proof.get(uri);
    if (!record) throw Error(`Missing approved background source: ${uri}`);
    const file = path.join(assetsRoot, "optimized-tiles", uri),
      stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 128 * 1024 * 1024
    )
      throw Error("Invalid staged background file");
    assertStagedFile(file);
    const input = fs.readFileSync(file),
      inputSha256 = sha(input),
      ids = parseB3dmGmlIds(input),
      highlighted = selected.get(uri) ?? new Set();
    if (ids.some((id) => highlighted.has(id)))
      throw Error(
        `Background still contains current highlighted GML identity: ${uri}`,
      );
    const identityProof = sha(
      JSON.stringify({
        sourceSha256: record.sourceSha256,
        highlighted: [...highlighted].sort(),
        policyId: activePolicyId,
      }),
    );
    const previous = old.get(uri);
    const owners = manifests
      .map((manifest) => ({
        ...manifest,
        entries: (manifest.document.tiles ?? []).filter(
          (entry) => canonical(entry.sourceTile) === uri,
        ),
      }))
      .filter((manifest) => manifest.entries.length);
    const entries = owners.flatMap((owner) => owner.entries);
    if (
      previous?.identityProof === identityProof &&
      previous.outputSha256 === inputSha256
    ) {
      if (
        ![
          "identityPreserved",
          "retainedBuffersPreserved",
          "dracoPreserved",
          "geometryPreserved",
        ].every((key) => previous[key] === true) ||
        !previous.outputDimensions?.every(
          (row) => row.width <= 128 && row.height <= 128,
        )
      )
        throw Error("Invalid reusable background policy proof");
      if (entries.some((entry) => entry.backgroundSha256 !== inputSha256))
        throw Error(`Reusable background manifest hash is stale: ${uri}`);
      records.push({ ...previous, reused: true });
      continue;
    }
    if (
      previous?.identityProof === identityProof &&
      previous.sourceSha256 !== inputSha256
    )
      throw Error(
        `Staged background changed outside its recorded source/output hashes: ${uri}`,
      );
    if (
      entries.length
        ? entries.some((entry) => entry.backgroundSha256 !== inputSha256)
        : inputSha256 !== record.sourceSha256
    )
      throw Error(
        `Unverified separated/restored background input hash: ${uri}`,
      );
    const semantics = await inspectTextureSemantics(input);
    if (semantics.ambiguousImages.length)
      throw Error(`Ambiguous background texture ownership: ${uri}`);
    const sourceDimensions = await dimensions(input, semantics);
    const output = await makeBackgroundTextureLite(input, {
      maximumDimension: BACKGROUND_LITE_POLICY.maximumTextureDimension,
      quality: BACKGROUND_LITE_POLICY.jpegQuality,
      blurSigma: BACKGROUND_LITE_POLICY.blurSigma,
      preserveSourceColour: BACKGROUND_LITE_POLICY.preserveSourceColour,
    });
    const checks = verifyBackgroundLiteIntegrity(input, output);
    if (
      ![
        "identityPreserved",
        "retainedBuffersPreserved",
        "dracoPreserved",
        "geometryPreserved",
      ].every((key) => checks[key] === true)
    )
      throw Error(`Background geometry/identity changed: ${uri}`);
    const outputDimensions = await dimensions(output, semantics);
    if (
      outputDimensions.some((row) => row.width > 128 || row.height > 128) ||
      semantics.meaningfulAlphaImages.some(
        (index) =>
          !outputDimensions.find((row) => row.image === index)?.hasAlpha,
      )
    )
      throw Error(`Background texture dimension/alpha proof failed: ${uri}`);
    const outputSha256 = sha(output);
    atomic(file, output);
    for (const entry of entries) {
      entry.backgroundSha256 = outputSha256;
      entry.backgroundPolicyId = activePolicyId;
    }
    for (const manifest of owners)
      atomic(manifest.file, JSON.stringify(manifest.document, null, 2) + "\n");
    records.push({
      sourceUri: uri,
      identityProof,
      policyId: activePolicyId,
      sourceSha256: inputSha256,
      sourceBytes: input.length,
      outputSha256,
      outputBytes: output.length,
      sourceDimensions,
      outputDimensions,
      textureSemantics: semantics,
      ...checks,
      reused: false,
    });
    persist({
      schemaVersion: "staged-background-policy-v1",
      policyId: activePolicyId,
      policy: BACKGROUND_LITE_POLICY,
      records,
    });
  }
  const report = {
    schemaVersion: "staged-background-policy-v1",
    policyId: activePolicyId,
    policy: BACKGROUND_LITE_POLICY,
    sourceBytes: records.reduce((sum, row) => sum + row.sourceBytes, 0),
    outputBytes: records.reduce((sum, row) => sum + row.outputBytes, 0),
    records,
  };
  persist(report);
  return report;
}
