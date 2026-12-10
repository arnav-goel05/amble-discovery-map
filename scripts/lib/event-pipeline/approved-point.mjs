import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
// This coarse envelope is only a coordinate sanity check; it includes overseas areas.
// An approved evidence record must independently establish Singapore jurisdiction.
// Approval is explicit: coordinates or a polygon alone are never evidence.
const validPoint = (point) =>
  Array.isArray(point) &&
  point.length >= 2 &&
  Number.isFinite(point[0]) &&
  Number.isFinite(point[1]) &&
  point[0] >= 103.55 &&
  point[0] <= 104.15 &&
  point[1] >= 1.13 &&
  point[1] <= 1.49;

function insideRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i],
      [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
      inside = !inside;
  }
  return inside;
}
const insidePolygon = (point, rings) =>
  insideRing(point, rings[0]) &&
  !rings.slice(1).some((ring) => insideRing(point, ring));

// Scan at bands between vertices: an interval midpoint is strictly interior,
// including for concave polygons and holes.
function interiorPoint(rings) {
  const ys = [...new Set(rings.flat().map((point) => point[1]))].sort(
    (a, b) => a - b,
  );
  let best = null;
  for (let i = 1; i < ys.length; i++) {
    const y = (ys[i - 1] + ys[i]) / 2;
    const xs = [];
    for (const ring of rings)
      for (let j = 0; j < ring.length; j++) {
        const a = ring[j],
          b = ring[(j + 1) % ring.length];
        if (a[1] > y !== b[1] > y)
          xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
      }
    xs.sort((a, b) => a - b);
    for (let j = 1; j < xs.length; j++) {
      const point = [(xs[j - 1] + xs[j]) / 2, y],
        width = xs[j] - xs[j - 1];
      if (width > (best?.width ?? 0) && insidePolygon(point, rings))
        best = { point, width };
    }
  }
  return best?.point ?? null;
}

export function approvedPointLocation(record = {}) {
  if (
    record.approvalStatus !== "approved" ||
    record.jurisdiction !== "SG" ||
    typeof record.approvedLocationId !== "string" ||
    !record.approvedLocationId.trim() ||
    typeof record.evidenceRef !== "string" ||
    !record.evidenceRef.trim()
  )
    return null;
  let point;
  if (record.locationKind === "fixed_point") point = record.coordinates;
  else if (record.locationKind === "area") {
    const rings =
      record.boundary?.type === "Polygon" ? record.boundary.coordinates : null;
    if (
      !Array.isArray(rings) ||
      !rings.length ||
      rings.some(
        (ring) =>
          !Array.isArray(ring) ||
          ring.length < 4 ||
          ring.some((p) => !validPoint(p)) ||
          ring[0][0] !== ring.at(-1)[0] ||
          ring[0][1] !== ring.at(-1)[1],
      )
    )
      return null;
    const outer = rings[0];
    let area = 0,
      x = 0,
      y = 0;
    for (let i = 1; i < outer.length; i++) {
      const a = outer[i - 1],
        b = outer[i],
        cross = a[0] * b[1] - b[0] * a[1];
      area += cross;
      x += (a[0] + b[0]) * cross;
      y += (a[1] + b[1]) * cross;
    }
    const centre = area ? [x / (3 * area), y / (3 * area)] : null;
    point =
      centre && insidePolygon(centre, rings) ? centre : interiorPoint(rings);
  } else return null;
  if (!validPoint(point)) return null;
  return {
    approvedLocationId: record.approvedLocationId,
    locationKind: record.locationKind,
    coordinates: { lng: point[0], lat: point[1] },
    publicPlacement: "mapped",
    mappingStatus: "approved",
  };
}

// Evidence is an immutable, reviewer-approved record of the location facts.
// The reference alone is never proof; check its digest and its subject.
export function pointApprovalEvidenceValid(record, root) {
  if (
    !root ||
    !record ||
    !/^[a-f0-9]{64}$/.test(record.evidenceSha256 ?? "") ||
    typeof record.evidenceRef !== "string" ||
    path.isAbsolute(record.evidenceRef)
  )
    return false;
  const file = path.resolve(root, record.evidenceRef);
  if (!file.startsWith(path.resolve(root) + path.sep)) return false;
  try {
    const realRoot = fs.realpathSync(root);
    const realFile = fs.realpathSync(file);
    if (!realFile.startsWith(realRoot + path.sep)) return false;
    const bytes = fs.readFileSync(realFile);
    if (
      createHash("sha256").update(bytes).digest("hex") !== record.evidenceSha256
    )
      return false;
    const evidence = JSON.parse(bytes);
    return (
      evidence.status === "approved" &&
      record.jurisdiction === "SG" &&
      evidence.jurisdiction === "SG" &&
      typeof evidence.jurisdictionEvidence === "string" &&
      !!evidence.jurisdictionEvidence.trim() &&
      typeof evidence.sourceUrl === "string" &&
      /^https?:\/\//.test(evidence.sourceUrl) &&
      evidence.approvedLocationId === record.approvedLocationId &&
      evidence.locationKind === record.locationKind &&
      JSON.stringify(evidence.coordinates ?? null) ===
        JSON.stringify(record.coordinates ?? null) &&
      JSON.stringify(evidence.boundary ?? null) ===
        JSON.stringify(record.boundary ?? null)
    );
  } catch {
    return false;
  }
}
