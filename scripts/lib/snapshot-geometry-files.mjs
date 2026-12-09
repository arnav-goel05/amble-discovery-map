import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import contract from "./snapshot-geometry-contract.cjs";

const fail = (message) => {
  const error = new Error(message);
  error.code = "snapshot_geometry_invalid";
  throw error;
};

export function snapshotGeometryFile(directory, asset) {
  const reference = asset.path;
  if (!contract.safeSnapshotGeometryReference(reference))
    fail("Unsafe snapshot geometry path");
  if (fs.lstatSync(directory).isSymbolicLink())
    fail("Snapshot geometry directory is a symlink");
  let current = directory;
  for (const part of reference.split("/")) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink())
      fail("Snapshot geometry path is a symlink");
  }
  const stat = fs.statSync(current);
  if (!stat.isFile() || stat.size !== asset.bytes)
    fail("Snapshot geometry file is missing, nonregular or has changed length");
  return current;
}

const signature = (file) => {
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
};

export function verifySnapshotGeometryFiles(directory, inventory) {
  contract.validateSnapshotGeometryInventory(inventory);
  return inventory.assets.map((asset) => {
    const file = snapshotGeometryFile(directory, asset);
    const before = signature(file);
    const bytes = fs.readFileSync(file);
    if (
      bytes.toString("ascii", 0, 4) !== "b3dm" ||
      bytes.readUInt32LE(4) !== 1 ||
      bytes.readUInt32LE(8) !== bytes.length ||
      crypto.createHash("sha256").update(bytes).digest("hex") !==
        asset.sha256 ||
      signature(file) !== before
    )
      fail("Snapshot geometry content/hash changed during publication");
    return { asset, signature: before };
  });
}

export function assertSnapshotGeometryUnchanged(directory, proof) {
  for (const { asset, signature: expected } of proof) {
    const file = snapshotGeometryFile(directory, asset);
    if (signature(file) !== expected)
      fail("Snapshot geometry changed after publication verification");
  }
}
