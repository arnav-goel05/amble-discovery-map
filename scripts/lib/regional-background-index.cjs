"use strict";

const PROJECTION = "regional-v2";
// Cover the default Marina Bay camera and the surrounding tiles used by its
// oblique view. Every branch outside this envelope remains reachable by URL.
const openingRegion = [103.823, 1.263, 103.88, 1.325].map(
  (degrees) => (degrees * Math.PI) / 180,
);
// Large bounding volumes can enter the renderer's frustum before their
// buildings do. Keep splitting those branches into smaller request units.
const MAX_BRANCH_SPAN = (0.04 * Math.PI) / 180;

function canDefer(tile) {
  const region = tile.boundingVolume?.region;
  if (
    !region ||
    tile.content ||
    tile.transform ||
    tile.viewerRequestVolume ||
    !tile.children?.length ||
    Math.max(region[2] - region[0], region[3] - region[1]) > MAX_BRANCH_SPAN
  )
    return false;
  const [west, south, east, north] = openingRegion;
  return (
    region[2] < west ||
    region[0] > east ||
    region[3] < south ||
    region[1] > north
  );
}

function regionalBackgroundIndex(tileset, url) {
  if (url.searchParams.get("backgroundIndex") !== PROJECTION || !tileset.root)
    return tileset;

  const branch = url.searchParams.get("backgroundBranch");
  if (branch !== null) {
    if (!/^\d{1,5}(?:\.\d{1,5}){0,19}$/.test(branch)) return null;
    let root = tileset.root;
    let inheritedRefine = root.refine;
    for (const [depth, index] of branch.split(".").entries()) {
      // Only expose the first deferred branch along a path.
      if (depth > 0 && canDefer(root)) return null;
      root = root.children?.[Number(index)];
      if (!root) return null;
      inheritedRefine = root.refine ?? inheritedRefine;
    }
    if (!canDefer(root)) return null;
    return {
      ...tileset,
      geometricError: root.geometricError,
      root: { ...root, refine: inheritedRefine },
    };
  }

  const project = (tile, path) => {
    if (path && canDefer(tile)) {
      const { children: _children, ...header } = tile;
      const params = new URLSearchParams({
        backgroundIndex: PROJECTION,
        backgroundBranch: path,
      });
      return { ...header, content: { uri: `${url.pathname}?${params}` } };
    }
    if (!tile.children?.length) return tile;
    return {
      ...tile,
      children: tile.children.map((child, i) =>
        project(child, path ? `${path}.${i}` : String(i)),
      ),
    };
  };

  return { ...tileset, root: project(tileset.root, "") };
}

module.exports = { PROJECTION, regionalBackgroundIndex };
