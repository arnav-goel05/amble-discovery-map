import fs from "node:fs";
import path from "node:path";
const canonical = (value) => value.replace(/^(?:tiles|optimized-tiles)\//, "");
export function stagedBackgroundUris(assetsRoot) {
  const root = path.join(assetsRoot, "optimized-tiles"),
    uris = [];
  const visit = (directory) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith(".b3dm"))
        uris.push(path.relative(root, file).split(path.sep).join("/"));
    }
  };
  visit(root);
  return uris.sort();
}
export function geometryDependencyClosure(
  records,
  changedIds,
  restoredUris = [],
) {
  const affected = new Set(restoredUris.map(canonical)),
    selected = new Set(changedIds);
  for (const poi of records)
    if (selected.has(poi.id))
      for (const tile of Object.keys(poi.tiles ?? {}))
        affected.add(canonical(tile));
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const poi of records) {
      if (
        !selected.has(poi.id) &&
        Object.keys(poi.tiles ?? {}).some((tile) =>
          affected.has(canonical(tile)),
        )
      ) {
        selected.add(poi.id);
        expanded = true;
      }
      if (selected.has(poi.id))
        for (const tile of Object.keys(poi.tiles ?? {}))
          if (!affected.has(canonical(tile))) {
            affected.add(canonical(tile));
            expanded = true;
          }
    }
  }
  return {
    records: records.filter((poi) => selected.has(poi.id)),
    dependencyPoiIds: records
      .filter((poi) => selected.has(poi.id) && !changedIds.includes(poi.id))
      .map((poi) => poi.id),
    affectedSourceUris: [...affected].sort(),
  };
}
