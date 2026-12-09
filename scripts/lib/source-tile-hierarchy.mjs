import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export function sourceHierarchyPath(root, override = null) {
  return override
    ? path.resolve(override)
    : path.join(root, "public/poi-tiles/source/tileset.json");
}

export function readSourceTileHierarchy(file, requiredTiles = []) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024)
    throw new Error("Source hierarchy must be a bounded regular manifest file");
  const bytes = fs.readFileSync(file);
  const tileset = JSON.parse(bytes);
  if (!tileset?.root) throw new Error("Source hierarchy has no root");
  const byUri = new Map();
  const visit = (tile) => {
    if (tile.extras?.omittedContentUris?.length)
      throw new Error(
        "Pruned rendering hierarchy cannot supply pristine source metadata",
      );
    // Current canonical OneMap geometry uses absolute regions and no transforms.
    // Reject unsupported transforms rather than silently changing mesh placement.
    if (tile.transform)
      throw new Error(
        "Source hierarchy transforms require explicit geometry support",
      );
    const uri = tile.content?.uri ?? tile.content?.url;
    if (uri != null) {
      const canonical = uri.replace(/^tiles\//, "");
      if (
        !/^\d+\/\d+\/\d+(?:_\d+)?\.b3dm$/.test(canonical) ||
        byUri.has(canonical)
      )
        throw new Error(
          "Source hierarchy has an unsafe or duplicate content URI",
        );
      byUri.set(canonical, tile);
    }
    for (const child of tile.children ?? []) visit(child);
  };
  visit(tileset.root);
  for (const required of requiredTiles) {
    const canonical = required.replace(/^(?:tiles|optimized-tiles)\//, "");
    if (!byUri.has(canonical))
      throw new Error(
        `Could not find ${required} in pristine source hierarchy`,
      );
  }
  return {
    tileset,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byUri,
  };
}
