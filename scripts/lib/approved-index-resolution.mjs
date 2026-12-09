const normalized = (value) =>
  String(value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
const validText = (value) =>
  typeof value === "string" && value.trim().length > 0;
const coordinate = (latitude, longitude) =>
  typeof latitude === "number" &&
  typeof longitude === "number" &&
  Number.isFinite(latitude) &&
  Number.isFinite(longitude) &&
  latitude >= 1.13 &&
  latitude <= 1.49 &&
  longitude >= 103.55 &&
  longitude <= 104.15;

function canonicalTile(value) {
  if (!validText(value)) return null;
  const ref = value.replace(/^public\/poi-tiles\/source\//, "tiles/");
  return /^tiles\/[A-Za-z0-9_./-]+\.b3dm$/.test(ref) &&
    !ref.split("/").some((part) => !part || part === "." || part === "..")
    ? ref
    : null;
}

// A partial index cannot establish uniqueness or absence. Reuse only the exact
// tile/batch/GML bindings already approved before this run; names never select.
export function approvedAliasBuilding(db, alias) {
  if (
    alias?.status !== "approved" ||
    !validText(alias.rawVenue) ||
    !validText(alias.canonicalVenue) ||
    !coordinate(alias.coordinates?.lat, alias.coordinates?.lng)
  )
    return null;
  if (alias.gmlIds !== undefined && !Array.isArray(alias.gmlIds)) return null;
  const ids =
    Array.isArray(alias.gmlIds) && alias.gmlIds.length
      ? alias.gmlIds
      : [alias.gmlId];
  if (
    !ids.length ||
    !ids.every(validText) ||
    new Set(ids).size !== ids.length ||
    (alias.gmlId && !ids.includes(alias.gmlId)) ||
    !Array.isArray(alias.sourceTiles) ||
    !alias.sourceTiles.length
  )
    return null;
  const rows = db
    .prepare(
      `SELECT * FROM places WHERE source='onemap-3d' AND gml_id IN (${ids.map(() => "?").join(",")})`,
    )
    .all(...ids);
  const selected = new Map(),
    sourceTiles = new Map();
  for (const source of alias.sourceTiles) {
    if (!source || typeof source !== "object") return null;
    const tilePath = canonicalTile(source.tilePath ?? source.path);
    if (
      !tilePath ||
      !Array.isArray(source.batchIds) ||
      !source.batchIds.length ||
      !source.batchIds.every((id) => Number.isSafeInteger(id) && id >= 0) ||
      new Set(source.batchIds).size !== source.batchIds.length
    )
      return null;
    for (const batchId of source.batchIds) {
      const candidates = rows.filter(
        (row) =>
          canonicalTile(row.tile_path) === tilePath && row.batch_id === batchId,
      );
      if (candidates.length !== 1) return null;
      const row = candidates[0];
      if (
        !ids.includes(row.gml_id) ||
        !validText(row.name) ||
        !coordinate(row.latitude, row.longitude) ||
        row.source_id !== `${tilePath.slice("tiles/".length)}:${batchId}`
      )
        return null;
      selected.set(`${tilePath}:${batchId}`, row);
      if (!sourceTiles.has(tilePath)) sourceTiles.set(tilePath, new Set());
      sourceTiles.get(tilePath).add(batchId);
    }
  }
  const covered = new Set([...selected.values()].map((row) => row.gml_id));
  if (ids.some((id) => !covered.has(id))) return null;
  return {
    key: `alias:${normalized(alias.rawVenue)}`,
    name: alias.canonicalVenue,
    acceptedGmlNames: [
      ...new Set([...selected.values()].map((row) => row.name)),
    ],
    gmlIds: [...ids],
    latitude: alias.coordinates.lat,
    longitude: alias.coordinates.lng,
    distanceMeters: 0,
    identityScore: 1,
    score: 100,
    sourceTiles: [...sourceTiles].map(([tilePath, batches]) => ({
      tilePath,
      batchIds: [...batches].sort((a, b) => a - b),
    })),
  };
}

export function approvedScopeResolution({
  db,
  alias,
  venueId,
  branch,
  coverage,
}) {
  const building =
    coverage.scopeComplete === true ? approvedAliasBuilding(db, alias) : null;
  return {
    venueId,
    venue: branch.venue,
    eventIds: [...branch.eventIds],
    locationEvidence: {
      postalCodes: [],
      addressCandidates: [],
      units: [],
      coordinateCandidates: [],
      recoveryEvidence: [],
    },
    status: building ? "candidate_matched" : "needs_review",
    reasonCode: building
      ? "approved_alias_revalidated"
      : "index_coverage_unavailable",
    publicPlacement: building ? "mapped" : null,
    mappingStatus: building ? "approved" : "pending_review",
    lifecycleState: "active",
    offMapSubtype: null,
    alias: alias ?? null,
    place: null,
    building,
    alternatives: [],
    reason: building
      ? "Existing approved alias passed exact OneMap tile, batch, GML and coordinate revalidation within the approved source scope"
      : "This index covers approved source objects only; it cannot establish a new venue match, uniqueness, absence or an off-map outcome",
    coverage,
  };
}
