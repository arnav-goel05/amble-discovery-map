import test from "node:test";
import assert from "node:assert/strict";
import { approvedPointLocation } from "../scripts/lib/event-pipeline/approved-point.mjs";

const approved = {
  approvalStatus: "approved",
  jurisdiction: "SG",
  approvedLocationId: "park",
  evidenceRef: "evidence/park.json",
  locationKind: "area",
};
test("area uses its centre when inside and an interior point for a concave boundary", () => {
  const square = {
    type: "Polygon",
    coordinates: [
      [
        [103.8, 1.3],
        [103.84, 1.3],
        [103.84, 1.34],
        [103.8, 1.34],
        [103.8, 1.3],
      ],
    ],
  };
  const centre = approvedPointLocation({
    ...approved,
    boundary: square,
  }).coordinates;
  assert.ok(
    Math.abs(centre.lng - 103.82) < 1e-8 && Math.abs(centre.lat - 1.32) < 1e-8,
  );
  const concave = {
    type: "Polygon",
    coordinates: [
      [
        [103.8, 1.3],
        [103.84, 1.3],
        [103.84, 1.31],
        [103.81, 1.31],
        [103.81, 1.34],
        [103.8, 1.34],
        [103.8, 1.3],
      ],
    ],
  };
  const { lng, lat } = approvedPointLocation({
    ...approved,
    boundary: concave,
  }).coordinates;
  assert.ok(
    lng > 103.8 &&
      lat > 1.3 &&
      lng < 103.84 &&
      lat < 1.34 &&
      (lng < 103.81 || lat < 1.31),
  );
});

test("point and every area vertex must lie in the Singapore envelope", () => {
  for (const coordinates of [
    [0, 0],
    [103.8, 1.5],
    [104.2, 1.3],
  ]) {
    assert.equal(
      approvedPointLocation({
        ...approved,
        locationKind: "fixed_point",
        coordinates,
      }),
      null,
    );
  }
  for (const ring of [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 0],
    ],
    [
      [103.8, 1.3],
      [104.2, 1.3],
      [103.8, 1.4],
      [103.8, 1.3],
    ],
  ]) {
    assert.equal(
      approvedPointLocation({
        ...approved,
        boundary: { type: "Polygon", coordinates: [ring] },
      }),
      null,
    );
  }
});

test("unapproved and invalid point evidence fails closed", () => {
  for (const evidenceRef of [true, {}, "   "]) {
    assert.equal(
      approvedPointLocation({
        ...approved,
        evidenceRef,
        coordinates: [103.8, 1.3],
        locationKind: "fixed_point",
      }),
      null,
    );
  }
  for (const approvedLocationId of [true, {}, "   "]) {
    assert.equal(
      approvedPointLocation({
        ...approved,
        approvedLocationId,
        coordinates: [103.8, 1.3],
        locationKind: "fixed_point",
      }),
      null,
    );
  }
  assert.equal(
    approvedPointLocation({
      ...approved,
      approvalStatus: "pending",
      coordinates: [103.8, 1.3],
      locationKind: "fixed_point",
    }),
    null,
  );
  assert.equal(
    approvedPointLocation({
      ...approved,
      evidenceRef: "",
      coordinates: [103.8, 1.3],
      locationKind: "fixed_point",
    }),
    null,
  );
  assert.equal(
    approvedPointLocation({
      ...approved,
      coordinates: [103.8, 1.3],
      locationKind: "fixed_point",
    }).coordinates.lng,
    103.8,
  );
  assert.equal(
    approvedPointLocation({
      ...approved,
      boundary: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [0, 1],
          ],
        ],
      },
    }),
    null,
  );
});

test("pipeline resolution validates point approvals without inventing geometry", async () => {
  const { validateApprovedResolution, validateHighlightArtifacts } =
    await import("../scripts/event-pipeline.mjs");
  const approvalRecord = {
    status: "approved",
    jurisdiction: "SG",
    approvedLocationId: "park",
    evidenceRef: "evidence/park.json",
    locationKind: "fixed_point",
    coordinates: [103.8, 1.3],
  };
  const point = approvedPointLocation({
    ...approvalRecord,
    approvalStatus: approvalRecord.status,
  });
  const result = {
    stage: "resolve",
    status: "success",
    result: {
      ...point,
      approvalRecord,
      resolutionStatus: "approved",
      canonicalVenue: "Park",
    },
  };
  assert.doesNotThrow(() => validateApprovedResolution(result));
  for (const approval of [
    { ...approvalRecord, coordinates: [0, 0] },
    {
      ...approvalRecord,
      locationKind: "area",
      coordinates: undefined,
      boundary: {
        type: "Polygon",
        coordinates: [
          [
            [103.8, 1.3],
            [104.2, 1.3],
            [103.8, 1.4],
            [103.8, 1.3],
          ],
        ],
      },
    },
  ]) {
    assert.throws(() =>
      validateApprovedResolution({
        ...result,
        result: {
          ...result.result,
          locationKind: approval.locationKind,
          approvalRecord: approval,
        },
      }),
    );
  }
  assert.throws(() =>
    validateApprovedResolution({
      ...result,
      result: { ...result.result, coordinates: { lng: 103.9, lat: 1.3 } },
    }),
  );
  assert.throws(() =>
    validateApprovedResolution({
      ...result,
      result: { ...result.result, sourceTiles: [] },
    }),
  );
  const highlight = {
    stage: "highlight",
    status: "success",
    result: {
      geometry: "not_applicable",
      locationKind: "fixed_point",
      approvedLocationId: "park",
    },
  };
  assert.doesNotThrow(() =>
    validateHighlightArtifacts(highlight, process.cwd(), result.result),
  );
  assert.throws(() =>
    validateHighlightArtifacts(
      { ...highlight, result: { ...highlight.result, poiId: "fake" } },
      process.cwd(),
      result.result,
    ),
  );
  assert.throws(() => validateHighlightArtifacts(highlight));
});

test("location evidence hash survives membership changes but detects changed facts", async () => {
  const { computePointLocationEvidenceHash } =
    await import("../scripts/lib/event-pipeline/evidence-hash.mjs");
  const event = {
    id: "a",
    address: "397 Beach Road",
    sources: [{ source: "one" }],
  };
  const input = { venue: "Park", eventIds: ["a"], events: [event] };
  const hash = computePointLocationEvidenceHash(input);
  assert.equal(
    hash,
    computePointLocationEvidenceHash({
      ...input,
      eventIds: ["b"],
      events: [{ ...event, id: "b", sources: [{ source: "two" }] }],
    }),
  );
  assert.equal(
    hash,
    computePointLocationEvidenceHash({
      ...input,
      eventIds: ["a", "b"],
      events: [event, { ...event, id: "b" }],
    }),
  );
  assert.notEqual(
    hash,
    computePointLocationEvidenceHash({
      ...input,
      events: [{ ...event, address: "10 Other Road" }],
    }),
  );
  assert.notEqual(
    hash,
    computePointLocationEvidenceHash({
      ...input,
      events: [{ ...event, coordinates: { lat: 1.3, lng: 103.8 } }],
    }),
  );
});

test("point approval requires matching immutable evidence, not just a reference", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { pointApprovalEvidenceValid } =
    await import("../scripts/lib/event-pipeline/approved-point.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "point-evidence-"));
  try {
    const evidence = {
      status: "approved",
      jurisdiction: "SG",
      jurisdictionEvidence:
        "The source identifies this park as being in Singapore.",
      sourceUrl: "https://example.org/location",
      approvedLocationId: "park",
      locationKind: "fixed_point",
      coordinates: [103.8, 1.3],
    };
    const body = JSON.stringify(evidence);
    fs.writeFileSync(path.join(root, "evidence.json"), body);
    const record = {
      ...evidence,
      evidenceRef: "evidence.json",
      evidenceSha256: createHash("sha256").update(body).digest("hex"),
    };
    assert.equal(pointApprovalEvidenceValid(record, root), true);
    assert.equal(
      pointApprovalEvidenceValid({ ...record, jurisdiction: "MY" }, root),
      false,
    );
    const overseas = {
      ...record,
      coordinates: [103.76, 1.47],
      jurisdiction: "MY",
    };
    assert.equal(
      approvedPointLocation({ ...overseas, approvalStatus: "approved" }),
      null,
    );
    for (const altered of [
      { ...evidence, jurisdiction: "MY" },
      { ...evidence, jurisdictionEvidence: "" },
      { ...evidence, jurisdiction: undefined },
    ]) {
      const alteredBody = JSON.stringify(altered);
      fs.writeFileSync(path.join(root, "evidence.json"), alteredBody);
      assert.equal(
        pointApprovalEvidenceValid(
          {
            ...record,
            evidenceSha256: createHash("sha256")
              .update(alteredBody)
              .digest("hex"),
          },
          root,
        ),
        false,
      );
    }
    fs.writeFileSync(path.join(root, "evidence.json"), body);
    assert.equal(
      pointApprovalEvidenceValid(
        { ...record, coordinates: [103.9, 1.3] },
        root,
      ),
      false,
    );
    assert.equal(
      pointApprovalEvidenceValid(
        { ...record, evidenceRef: "../evidence.json" },
        root,
      ),
      false,
    );
    assert.equal(
      pointApprovalEvidenceValid(
        { ...record, evidenceSha256: "0".repeat(64) },
        root,
      ),
      false,
    );
    fs.writeFileSync(path.join(root, "evidence.json"), "{}");
    assert.equal(pointApprovalEvidenceValid(record, root), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
