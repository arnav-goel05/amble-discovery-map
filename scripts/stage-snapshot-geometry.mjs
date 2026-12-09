#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  loadApprovedSnapshotPublic,
  resolveActiveSnapshotAsset,
} from "./lib/approved-snapshot.mjs";
import {
  createR2ControlPlane,
  createWranglerCommandRunner,
} from "./lib/r2-binding-inventory.mjs";

// Release preparation only: immutable geometry staging does not promote an app.
// Verify the complete inventory before the first write, and pin its active pointer.
export async function stageSnapshotGeometry({
  root,
  execute = false,
  putObject,
  progress = () => {},
}) {
  const active = loadApprovedSnapshotPublic({ root });
  if (!active.geometryInventory)
    throw Error("Snapshot has no immutable geometry inventory");
  const pointerPath = path.join(root, "data/approved-snapshot.json");
  const pointer = fs.readFileSync(pointerPath, "utf8");
  const assertPointer = () => {
    if (fs.readFileSync(pointerPath, "utf8") !== pointer)
      throw Error("Active snapshot changed during geometry staging");
  };
  const objects = [];
  for (const asset of active.geometryInventory.assets) {
    const filePath = resolveActiveSnapshotAsset({
      root,
      snapshotId: active.snapshotId,
      reference: asset.path,
      active,
    });
    const bytes = fs.readFileSync(filePath);
    if (
      bytes.length !== asset.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== asset.sha256
    )
      throw Error(`Geometry hash/size mismatch: ${asset.path}`);
    objects.push({
      key: `poi-tiles/snapshot-geometry/${asset.sha256}.b3dm`,
      filePath,
      bytes: asset.bytes,
      sha256: asset.sha256,
    });
  }
  assertPointer();
  const report = {
    schemaVersion: "snapshot-geometry-staging-v1",
    snapshotId: active.snapshotId,
    manifestHash: active.manifestHash,
    plannedObjects: objects.length,
    plannedBytes: objects.reduce((sum, item) => sum + item.bytes, 0),
    uploadedObjects: 0,
    uploadedBytes: 0,
    complete: false,
    planOnly: !execute,
    actualBilled: null,
    billingStatus: "unknown",
    startedAt: new Date().toISOString(),
  };
  const reportDir = path.join(
    root,
    "outputs/snapshot-geometry-publication",
    active.snapshotId,
  );
  fs.mkdirSync(reportDir, { recursive: true });
  const persist = () =>
    fs.writeFileSync(
      path.join(reportDir, "staging-receipt.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
  persist();
  if (execute) {
    if (typeof putObject !== "function")
      throw Error("Geometry staging requires an uploader");
    // Bounded writes; content-addressed keys never replace a different identity.
    for (let start = 0; start < objects.length; start += 4) {
      assertPointer();
      const results = await Promise.allSettled(
        objects.slice(start, start + 4).map(async (item) => {
          const bytes = fs.readFileSync(item.filePath);
          if (
            bytes.length !== item.bytes ||
            createHash("sha256").update(bytes).digest("hex") !== item.sha256
          )
            throw Error("Geometry changed before upload");
          await putObject({
            key: item.key,
            filePath: item.filePath,
            contentType: "application/octet-stream",
            cacheControl: "public, max-age=31536000, immutable",
          });
          report.uploadedObjects++;
          report.uploadedBytes += item.bytes;
          persist();
          progress(report.uploadedObjects, objects.length);
        }),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
    assertPointer();
    report.complete = true;
    report.completedAt = new Date().toISOString();
    persist();
  }
  return report;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--execute"))
    throw Error("Only --execute is supported");
  const r2 = createR2ControlPlane({
    runCommand: createWranglerCommandRunner({ root }),
  });
  console.log(
    JSON.stringify(
      await stageSnapshotGeometry({
        root,
        execute: args.includes("--execute"),
        putObject: r2.putObject,
        progress: (count, total) =>
          console.error(`Staged ${count}/${total} immutable snapshot objects`),
      }),
      null,
      2,
    ),
  );
}
