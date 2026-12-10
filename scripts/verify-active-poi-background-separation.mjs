#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import buildingRelease from "../data/building-asset-release.json" with { type: "json" };
import {
  activeSnapshotGeometry,
  verifyActiveSnapshotGeometry,
} from "./lib/active-snapshot-geometry-release.mjs";
import { loadApprovedSnapshotPublic } from "./lib/approved-snapshot.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pointerPath = path.join(root, "data/approved-snapshot.json");
const args = [path.join(root, "scripts/verify-poi-background-separation.mjs")];

if (activeSnapshotGeometry({ root })) {
  const baseTileset = JSON.parse(
    fs.readFileSync(
      path.join(root, "outputs/release-geometry/base-tileset.json"),
    ),
  );
  console.log(
    JSON.stringify(
      await verifyActiveSnapshotGeometry({
        root,
        baseTileset,
        baseRelease: buildingRelease,
      }),
    ),
  );
} else {
  if (fs.existsSync(pointerPath)) {
    const active = loadApprovedSnapshotPublic({ root, pointerPath });
    args.push("--registry", path.join(active.directory, active.poisRef));
    args.push(
      "--source-evidence",
      path.join(root, "data/poi-source-identity-evidence.json"),
      "--snapshot-id",
      active.snapshotId,
    );
  }

  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: "inherit",
  });

  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
