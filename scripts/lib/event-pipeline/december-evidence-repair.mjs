import { createHash } from "node:crypto";
import { visibleContentHash } from "../../event-normalizer.mjs";
import publicActivityContract from "../public-event-catalogue.cjs";
import { validateActivityProjection } from "./activity-projection.mjs";

const PASS_ID = "Fever Singapore:/m/113920#2026-12-10T00:00:00+08:00";
const PASS_EVIDENCE =
  "781fa25e11e2003d832b5c14befc49187d8ef76a970f240e4c4c56c59b010166";

// This bounded transformation is diagnostic. It cannot stage or activate a
// snapshot: callers must separately reconcile, project and pass every gate.
export function repairDecemberEvidence({ events, passEvidenceBytes }) {
  if (
    !Buffer.isBuffer(passEvidenceBytes) ||
    createHash("sha256").update(passEvidenceBytes).digest("hex") !==
      PASS_EVIDENCE
  )
    throw new Error("december_repair_pass_evidence_mismatch");
  const evidence = JSON.parse(passEvidenceBytes.toString("utf8"));
  const record = evidence.records?.[0];
  if (
    evidence.records?.length !== 1 ||
    record?.sourceId !== "/m/113920" ||
    record.schedule?.kind !== "selectable"
  )
    throw new Error("december_repair_pass_evidence_invalid");
  const matches = events.filter((e) => (e.occurrenceId ?? e.id) === PASS_ID);
  if (matches.length !== 1)
    throw new Error("december_repair_pass_identity_mismatch");
  const event = matches[0];
  if (
    event.sourceEventId !== "/m/113920#2026-12-10T00:00:00+08:00" ||
    event.publicPlacement !== "off_map" ||
    event.schedule?.kind !== "exact" ||
    event.schedule.start !== "2026-12-10T00:00:00+08:00" ||
    event.sessions?.length !== 1 ||
    event.sessions[0].schedule?.kind !== "exact"
  )
    throw new Error("december_repair_pass_baseline_mismatch");
  const schedule = {
    ...record.schedule,
    start: null,
    end: null,
    finalKnownOccurrence: null,
    displayText: "Various dates available",
    sessionRefs: [],
  };
  const repaired = {
    ...event,
    schedule,
    startsAt: null,
    endsAt: null,
    startDateTime: null,
    endDateTime: null,
    dateText: null,
    timeText: null,
    sessions: event.sessions.map((session) => ({
      ...session,
      schedule: { ...schedule },
    })),
  };
  repaired.contentHash = visibleContentHash(repaired);
  return {
    events: events.map((item) => (item === event ? repaired : item)),
    applied: [
      {
        occurrenceId: PASS_ID,
        change: "provider_managed_schedule",
        evidenceSha256: PASS_EVIDENCE,
      },
    ],
    holds: [
      {
        identity: "activity:a83e16b81c3cdfc77455c3ac",
        reason: "conflicting_inspiral_clock_evidence",
      },
      {
        identity: "Fever Singapore:/m/135285#1",
        reason: "exact_venue_not_verified",
      },
      {
        identity: "activity:fa19d361ec79f33586b44169",
        reason: "parent_geometry_binding_not_verified",
      },
      { identity: PASS_ID, reason: "pass_location_binding_not_verified" },
    ],
    publicationEligible: false,
  };
}

// Reproject only the one proven occurrence and its existing activity/session.
// Keep all unrelated objects and IDs; fail closed on changed source membership.
export function repairDecemberCatalogues({
  internal,
  publicCatalogue,
  passEvidenceBytes,
  occurrenceEvidence = null,
  landmarks = null,
}) {
  const repaired = repairDecemberEvidence({
    events: [...internal.mapped, ...internal.offMap],
    passEvidenceBytes,
  });
  const activityId = "activity:6bc67211661297c2abfef63b";
  const target = repaired.events.find(
    (event) => (event.occurrenceId ?? event.id) === PASS_ID,
  );
  const privateMatches = internal.activities.records.filter(
    (activity) => activity.activityId === activityId,
  );
  const publicMatches = publicCatalogue.records.filter(
    (activity) => activity.activityId === activityId,
  );
  const [privateActivity] = privateMatches;
  const [publicActivity] = publicMatches;
  if (
    privateMatches.length !== 1 ||
    publicMatches.length !== 1 ||
    privateActivity.occurrenceIds?.length !== 1 ||
    privateActivity.occurrenceIds[0] !== PASS_ID ||
    privateActivity.sessions?.length !== 1 ||
    publicActivity.sessions?.length !== 1 ||
    privateActivity.sessions[0].sessionId !==
      publicActivity.sessions[0].sessionId ||
    privateActivity.sessions[0].occurrenceIds?.length !== 1 ||
    privateActivity.sessions[0].occurrenceIds[0] !== PASS_ID ||
    privateActivity.sessions[0].schedule?.kind !== "exact" ||
    publicActivity.sessions[0].schedule?.kind !== "exact"
  )
    throw new Error("december_repair_activity_baseline_mismatch");
  const schedule = target.schedule;
  const publicSchedule = {
    kind: schedule.kind,
    start: null,
    end: null,
    recurrence: null,
    displayText: schedule.displayText,
    finalKnownOccurrence: null,
  };
  const summary = {
    kind: "selectable",
    label: schedule.displayText,
    sessionCount: 1,
  };
  const nextPrivate = {
    ...privateActivity,
    sessions: [{ ...privateActivity.sessions[0], schedule: { ...schedule } }],
    scheduleSummary: summary,
  };
  const nextPublic = {
    ...publicActivity,
    sessions: [{ ...publicActivity.sessions[0], schedule: publicSchedule }],
    scheduleSummary: { ...summary },
  };
  const catalogues = {
    internal: {
      ...internal,
      mapped: internal.mapped.map((e) =>
        (e.occurrenceId ?? e.id) === PASS_ID ? target : e,
      ),
      offMap: internal.offMap.map((e) =>
        (e.occurrenceId ?? e.id) === PASS_ID ? target : e,
      ),
      activities: {
        ...internal.activities,
        records: internal.activities.records.map((a) =>
          a === privateActivity ? nextPrivate : a,
        ),
      },
    },
    publicCatalogue: {
      ...publicCatalogue,
      records: publicCatalogue.records.map((a) =>
        a === publicActivity ? nextPublic : a,
      ),
    },
    applied: repaired.applied,
    holds: repaired.holds,
  };
  return occurrenceEvidence
    ? reconcileOccurrenceHolds(catalogues, occurrenceEvidence, landmarks)
    : catalogues;
}

const INSPIRAL = "activity:a83e16b81c3cdfc77455c3ac";
const ARTSCIENCE = "activity:fa19d361ec79f33586b44169";
const SHOW_DATE = "2027-04-24";

const occurrenceReview = {
  catchInspiral: {
    id: "Catch.sg:/Event/Inspiral-Carpets-Live-in-Singapore-inspiral0427#2027-04-24#1",
    sourceId: "/Event/Inspiral-Carpets-Live-in-Singapore-inspiral0427",
    ref: "raw/catch/details/f5ad20b5bea88d6979884b4a34d22436d31b2b3a307f212a51a4160614d1d399.json",
    sha256: "fc717ce4bf71614ceda468225bece3bab679b59652a8e6713e74f7fa44cce21c",
  },
  sisticInspiral: {
    id: "SISTIC:inspiral0427#2027-04-24T19:00:00+08:00",
    sourceId: "inspiral0427",
    ref: "raw/sistic/details/a2adb8ceba9d70374949d4047d35b95f5f6803b9299927d1e801799438a158bb.json",
    sha256: "300d7ac7176c8bc933f8d3738c4430794ba736b945d235783d69d8257f8c4e0a",
  },
  artscience: {
    id: "Visit Singapore All Happenings:visit-singapore-card:a8780c75ca135e9935ec6414#1",
    sourceId: "visit-singapore-card:a8780c75ca135e9935ec6414",
    ref: "raw/visit-singapore-rendered/details/40481f3a8ea73a0a4f11ffc7decff85336855405d4e6e9f366f028e07b65f524.json",
    sha256: "c2a42759a6bf38c4995f9d73908f9d234f9576e557e700485a51e1124716faac",
  },
};

export const decemberOccurrenceEvidenceRefs = Object.freeze(
  Object.fromEntries(
    Object.entries(occurrenceReview).map(([name, review]) => [
      name,
      review.ref,
    ]),
  ),
);

function requireRepair(condition, code) {
  if (!condition) throw new Error(`december_repair_${code}`);
}

function singleMatch(records, predicate, code) {
  const matches = records.filter(predicate);
  requireRepair(matches.length === 1, code);
  return matches[0];
}

function verifyOccurrenceEvidence(bytes, review) {
  requireRepair(
    Buffer.isBuffer(bytes) &&
      createHash("sha256").update(bytes).digest("hex") === review.sha256,
    "occurrence_evidence_mismatch",
  );
  const evidence = JSON.parse(bytes.toString("utf8"));
  const [record] = evidence.records ?? [];
  requireRepair(
    evidence.records.length === 1 && record?.sourceId === review.sourceId,
    "occurrence_evidence_identity_mismatch",
  );
  return { record, ref: `${review.ref}#/records/0`, sha256: review.sha256 };
}

function assertScope(event, review, evidence, placement, mappingStatus) {
  requireRepair(
    event.sourceOccurrenceIds?.length === 1 &&
      event.sourceOccurrenceIds[0] === review.id &&
      event.sources?.length === 1 &&
      event.sources[0].recordRef === evidence.ref &&
      event.provenanceRefs?.includes(evidence.ref) &&
      event.lifecycleState === "active" &&
      event.publicPlacement === placement &&
      event.mappingStatus === mappingStatus,
    "occurrence_baseline_mismatch",
  );
}

function datePrecision(schedule) {
  requireRepair(
    schedule?.kind === "exact" &&
      schedule.start === `${SHOW_DATE}T00:00:00+08:00` &&
      schedule.end === schedule.start,
    "catch_inspiral_schedule_mismatch",
  );
  return { ...schedule, startPrecision: "date", endPrecision: "date" };
}

function holdRecord(activity, occurrence, reasonCode, evidence) {
  return {
    activityId: activity.activityId,
    occurrenceId: occurrence.occurrenceId,
    lifecycleState: "held",
    publicPlacement: "none",
    mappingStatus: "pending_review",
    freshness: occurrence.freshness,
    reasonCode,
    evidenceRef: evidence.ref,
    evidenceSha256: evidence.sha256,
    originalOccurrence: occurrence,
    originalActivity: activity,
  };
}

function reconcileOccurrenceHolds(catalogues, evidenceBytes, landmarks) {
  const { internal, publicCatalogue } = catalogues;
  const { catchInspiral, sisticInspiral, artscience } = occurrenceReview;
  const saved = Object.fromEntries(
    Object.entries(occurrenceReview).map(([name, review]) => [
      name,
      verifyOccurrenceEvidence(evidenceBytes[name], review),
    ]),
  );
  requireRepair(
    saved.catchInspiral.record.dateText === SHOW_DATE &&
      !saved.catchInspiral.record.timeText &&
      saved.sisticInspiral.record.dateText === "Sat, 24 Apr 2027, 8pm" &&
      saved.sisticInspiral.record.timeText === "7pm" &&
      saved.artscience.record.venue === "ArtScience Laboratory",
    "occurrence_evidence_semantics_mismatch",
  );

  const catchEvent = singleMatch(
    internal.mapped,
    (event) => event.occurrenceId === catchInspiral.id,
    "catch_inspiral_identity_mismatch",
  );
  const sisticEvent = singleMatch(
    internal.offMap,
    (event) => event.occurrenceId === sisticInspiral.id,
    "sistic_inspiral_identity_mismatch",
  );
  const labEvent = singleMatch(
    internal.offMap,
    (event) => event.occurrenceId === artscience.id,
    "artscience_identity_mismatch",
  );
  assertScope(
    catchEvent,
    catchInspiral,
    saved.catchInspiral,
    "mapped",
    "approved",
  );
  assertScope(
    sisticEvent,
    sisticInspiral,
    saved.sisticInspiral,
    "off_map",
    "pending_review",
  );
  assertScope(
    labEvent,
    artscience,
    saved.artscience,
    "off_map",
    "pending_review",
  );
  requireRepair(
    catchEvent.approvedLocationId === "foochow-building",
    "catch_inspiral_location_mismatch",
  );

  const activities = internal.activities.records;
  const show = singleMatch(
    activities,
    (activity) => activity.activityId === INSPIRAL,
    "inspiral_activity_mismatch",
  );
  const lab = singleMatch(
    activities,
    (activity) => activity.activityId === ARTSCIENCE,
    "artscience_activity_mismatch",
  );
  requireRepair(
    show.occurrenceIds?.length === 2 &&
      show.occurrenceIds.includes(catchInspiral.id) &&
      show.occurrenceIds.includes(sisticInspiral.id) &&
      show.sessions?.length === 2 &&
      show.venueGroups?.length === 2 &&
      show.sourceOffers?.length === 2 &&
      lab.occurrenceIds?.length === 1 &&
      lab.occurrenceIds[0] === artscience.id &&
      lab.venueGroups?.every((group) => group.publicPlacement === "off_map"),
    "affected_activity_membership_mismatch",
  );
  const session = singleMatch(
    show.sessions,
    (item) =>
      item.occurrenceIds?.length === 1 &&
      item.occurrenceIds[0] === catchInspiral.id,
    "catch_inspiral_session_mismatch",
  );
  const group = singleMatch(
    show.venueGroups,
    (item) =>
      item.publicPlacement === "mapped" &&
      item.approvedLocationId === catchEvent.approvedLocationId,
    "catch_inspiral_group_mismatch",
  );
  const offer = singleMatch(
    show.sourceOffers,
    (item) => item.source === catchEvent.sourceName,
    "catch_inspiral_offer_mismatch",
  );
  requireRepair(
    group.sessionIds?.length === 1 &&
      group.sessionIds[0] === session.sessionId &&
      session.venueGroupIds?.length === 1 &&
      session.venueGroupIds[0] === group.venueGroupId &&
      offer.scope === "sessions" &&
      offer.sessionIds?.length === 1 &&
      offer.sessionIds[0] === session.sessionId &&
      catchEvent.sessions?.length === 1,
    "catch_inspiral_link_mismatch",
  );
  // Both holds are off-map. Verify their removal leaves all approved landmark links valid.
  publicActivityContract.validatePublicLandmarks(landmarks, publicCatalogue);

  const nextCatch = {
    ...catchEvent,
    schedule: datePrecision(catchEvent.schedule),
    sessions: catchEvent.sessions.map((item) => ({
      ...item,
      schedule: datePrecision(item.schedule),
    })),
  };
  const nextShow = {
    ...show,
    occurrenceIds: [catchInspiral.id],
    sourceParentActivityIds: show.sourceParentActivityIds.filter(
      (id) => id === catchEvent.parentActivityId,
    ),
    sourceParentListingIds: [catchEvent.parentListingId],
    sources: [catchEvent.sourceName],
    sessions: [{ ...session, schedule: datePrecision(session.schedule) }],
    venueGroups: [group],
    sourceOffers: [offer],
    scheduleSummary: {
      kind: "exact",
      label: "Sat, 24 April 2027",
      sessionCount: 1,
    },
    groupingDecision: {
      ...show.groupingDecision,
      memberOccurrenceIds: [catchInspiral.id],
    },
  };
  const nextActivities = activities
    .filter((activity) => activity !== lab)
    .map((activity) => (activity === show ? nextShow : activity));
  const projected = publicActivityContract.projectPublicActivityCatalogue(
    { records: [nextShow] },
    { snapshotId: publicCatalogue.snapshotId },
  ).records[0];
  const publicRecords = publicCatalogue.records
    .filter((activity) => activity.activityId !== ARTSCIENCE)
    .map((activity) =>
      activity.activityId === INSPIRAL ? projected : activity,
    );
  const counts =
    publicActivityContract.countPublicActivityRecords(publicRecords);
  const nextPublic = { ...publicCatalogue, records: publicRecords, counts };
  publicActivityContract.validatePublicActivityCatalogue(nextPublic);
  publicActivityContract.validatePublicLandmarks(landmarks, nextPublic);

  const offMap = internal.offMap.filter(
    (event) => event !== sisticEvent && event !== labEvent,
  );
  const active = internal.mapped.length + offMap.length;
  const activityCounts = {
    activities: counts.activities,
    sessions: counts.sessions,
    venueGroups: counts.venueGroups,
    sourceOffers: counts.sourceOffers,
  };
  const nextPrivateActivities = {
    ...internal.activities,
    records: nextActivities,
    counts: {
      ...internal.activities.counts,
      ...activityCounts,
      inputOccurrences: active,
      occurrences: active,
    },
  };
  validateActivityProjection(
    nextPrivateActivities,
    internal.activityGroupingReviews,
  );

  const occurrenceHolds = [
    holdRecord(
      show,
      sisticEvent,
      "conflicting_inspiral_clock_evidence",
      saved.sisticInspiral,
    ),
    holdRecord(
      lab,
      labEvent,
      "parent_geometry_binding_not_verified",
      saved.artscience,
    ),
  ];
  return {
    internal: {
      ...internal,
      mapped: internal.mapped.map((event) =>
        event === catchEvent ? nextCatch : event,
      ),
      offMap,
      counts: {
        ...internal.counts,
        ...activityCounts,
        active,
        offMap: offMap.length,
      },
      activities: nextPrivateActivities,
      recoveryHolds: {
        ...internal.recoveryHolds,
        records: [
          ...(internal.recoveryHolds?.records ?? []),
          ...occurrenceHolds,
        ],
      },
    },
    publicCatalogue: nextPublic,
    applied: [
      ...catalogues.applied,
      {
        occurrenceId: catchInspiral.id,
        change: "date_only_schedule_precision",
        evidenceSha256: saved.catchInspiral.sha256,
      },
    ],
    holds: [
      ...catalogues.holds.filter(
        (hold) => hold.identity !== INSPIRAL && hold.identity !== ARTSCIENCE,
      ),
      ...occurrenceHolds.map(
        ({ occurrenceId, reasonCode, evidenceSha256 }) => ({
          identity: occurrenceId,
          reason: reasonCode,
          evidenceSha256,
        }),
      ),
    ],
  };
}
