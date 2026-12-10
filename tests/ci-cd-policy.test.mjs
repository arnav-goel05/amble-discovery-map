import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { validateCiCdPolicy } from "../scripts/verify-ci-policy.mjs";
import { verifyReleaseCi } from "../scripts/verify-release-ci.mjs";
import {
  assessReleaseCandidate,
  assessReleaseRefsUnchanged,
} from "../scripts/verify-release-candidate.mjs";

const workflow = async (name) =>
  readFile(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
const originals = {
  ci: await workflow("ci.yml"),
  release: await workflow("release-production.yml"),
  uptime: await workflow("production-uptime.yml"),
  incident: JSON.parse(
    await readFile(
      new URL("../data/incident-automation.json", import.meta.url),
      "utf8",
    ),
  ),
  packageJson: JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ),
  cloudflareBuildPhase: await readFile(
    new URL("../scripts/run-cloudflare-build-phase.mjs", import.meta.url),
    "utf8",
  ),
  releaseSkill: await readFile(
    new URL("../.agents/skills/release-production/SKILL.md", import.meta.url),
    "utf8",
  ),
  playwrightConfig: await readFile(
    new URL("../playwright.config.mjs", import.meta.url),
    "utf8",
  ),
  viteConfig: await readFile(
    new URL("../vite.config.cjs", import.meta.url),
    "utf8",
  ),
};
const clone = () => structuredClone(originals);
const main = "1".repeat(40);
const candidate = "2".repeat(40);

test("workflow policy enforces zero-external ordinary CI and bounded operations", () => {
  assert.deepEqual(validateCiCdPolicy(clone()), {
    ordinaryProductionRequests: 0,
    releaseHydrationPasses: 1,
    releasePublicObjectHeads: 0,
    uptimeAttempts: 1,
  });
});

test("ordinary CI rejects production hydration, remote inventory, and deployment", () => {
  for (const forbidden of [
    "npm run geometry:background:hydrate",
    "npm run cloudflare:r2:verify",
    "wrangler deploy",
  ]) {
    const inputs = clone();
    inputs.ci += `\n${forbidden}\n`;
    assert.throws(() => validateCiCdPolicy(inputs), /forbidden/);
  }
});

test("ordinary CI requires staged publication checks", () => {
  const omitted = clone();
  omitted.ci = omitted.ci.replaceAll(
    "test:event-pipeline-browser",
    "removed-stage-gate",
  );
  assert.throws(() => validateCiCdPolicy(omitted), /ordinary CI coverage/);
});

test("ordinary CI requires a full dependency audit without development omissions", () => {
  const missing = clone();
  missing.ci = missing.ci.replaceAll("security:audit", "removed-security-gate");
  assert.throws(() => validateCiCdPolicy(missing), /missing/);
  const inputs = clone();
  inputs.packageJson.scripts["security:audit"] += " --omit=dev";
  assert.throws(() => validateCiCdPolicy(inputs), /suppression/);
  const withoutExploitTests = clone();
  withoutExploitTests.packageJson.scripts["test:reliability:ci"] =
    withoutExploitTests.packageJson.scripts["test:reliability:ci"].replace(
      "tests/development-tool-security.spec.mjs",
      "removed-security-tests",
    );
  assert.throws(
    () => validateCiCdPolicy(withoutExploitTests),
    /critical dependency browser regressions/,
  );
});

test("ordinary CI owns isolated reliability and enforced performance gates", () => {
  for (const command of ["test:reliability:ci", "benchmark:quality"]) {
    const missing = clone();
    missing.ci = missing.ci.replaceAll(command, "removed-gate");
    assert.throws(() => validateCiCdPolicy(missing), /missing/);
    const duplicate = clone();
    duplicate.release += `\n npm run ${command}\n`;
    assert.throws(() => validateCiCdPolicy(duplicate), /reuse ordinary CI/);
  }
  const inputs = clone();
  inputs.packageJson.scripts["benchmark:quality"] +=
    " --url https://example.test";
  assert.throws(() => validateCiCdPolicy(inputs), /local-only target/);
});

test("ordinary CI runs its Cloudflare unit contracts once", () => {
  const duplicate = clone();
  duplicate.ci += "\nnpm run cloudflare:cloud:contracts";
  assert.throws(
    () => validateCiCdPolicy(duplicate),
    /duplicate Cloudflare unit/,
  );
  const missing = clone();
  missing.packageJson.scripts["test:unit"] = missing.packageJson.scripts[
    "test:unit"
  ].replace("tests/*.test.mjs", "tests/event-source-contract.test.mjs");
  assert.throws(() => validateCiCdPolicy(missing), /Cloudflare unit coverage/);
});

test("Cloudflare deployment cannot repeat release-only remote geometry verification", () => {
  const inputs = clone();
  inputs.packageJson.scripts["cloudflare:cloud:deploy"] =
    `npm run cloudflare:r2:verify -- --deployment && ${inputs.packageJson.scripts["cloudflare:cloud:deploy"]}`;
  assert.throws(
    () => validateCiCdPolicy(inputs),
    /clean-checkout deployment geometry policy/,
  );
});

test("Cloudflare application deployment cannot upload the integrity Worker", () => {
  const inputs = clone();
  inputs.packageJson.scripts["cloudflare:cloud:deploy"] =
    `npm run cloudflare:tile-integrity:deploy && ${inputs.packageJson.scripts["cloudflare:cloud:deploy"]}`;
  assert.throws(
    () => validateCiCdPolicy(inputs),
    /clean-checkout deployment geometry policy/,
  );
});

test("Cloudflare deploy phase cannot rebuild or repeat GitHub tests", () => {
  for (const command of [
    "npm run cloudflare:prepare",
    "npm run cloudflare:cloud:verify-build",
    "npm run cloudflare:cloud:contracts",
  ]) {
    const inputs = clone();
    inputs.packageJson.scripts["cloudflare:cloud:deploy"] =
      `${command} && ${inputs.packageJson.scripts["cloudflare:cloud:deploy"]}`;
    assert.throws(
      () => validateCiCdPolicy(inputs),
      /deployment phase isolation/,
    );
  }
});

test("Cloudflare build phase routes Workers Builds to compilation, not contracts", () => {
  const inputs = clone();
  inputs.cloudflareBuildPhase = inputs.cloudflareBuildPhase.replace(
    'args: ["run", "cloudflare:cloud:build"]',
    'args: ["run", "cloudflare:cloud:contracts"]',
  );
  assert.throws(
    () => validateCiCdPolicy(inputs),
    /Workers Builds compile-only phase/,
  );
});

test("Cloudflare build phase cannot repeat GitHub verification", () => {
  for (const command of [
    "npm run cloudflare:cloud:verify-build",
    "npm run cloudflare:cloud:contracts",
    "npm run cloudflare:r2:verify",
  ]) {
    const inputs = clone();
    inputs.packageJson.scripts["cloudflare:cloud:build"] += ` && ${command}`;
    assert.throws(
      () => validateCiCdPolicy(inputs),
      /connected build no-duplicate-check policy/,
    );
  }
});

test("Cloudflare clean-checkout build cannot regenerate production geometry", () => {
  for (const command of ["npm run build:poi-tileset", "optimized-tiles"]) {
    const inputs = clone();
    inputs.packageJson.scripts["cloudflare:prepare"] += ` && ${command}`;
    assert.throws(
      () => validateCiCdPolicy(inputs),
      /connected build clean-checkout geometry isolation/,
    );
  }
});

test("release skill requires bounded deployment proof and uses main by default", () => {
  for (const needle of [
    "gh workflow run release-production.yml --ref main",
    "`headSha` identifies the `main` revision",
    "after 25 minutes",
    "TILES_BUCKET",
  ]) {
    const inputs = clone();
    inputs.releaseSkill = inputs.releaseSkill.replace(needle, "removed");
    assert.throws(() => validateCiCdPolicy(inputs));
  }
});

test("ordinary CI formats the complete main-to-candidate release range", () => {
  const perPushOnly = clone();
  perPushOnly.ci = perPushOnly.ci.replace(
    'CI_BASE_SHA="$(git rev-parse origin/main)" npm run format:check',
    "npm run format:check",
  );
  assert.throws(
    () => validateCiCdPolicy(perPushOnly),
    /ordinary CI formatting range/,
  );
});

test("staged event-pipeline browser verification uses the compact geometry fixture", () => {
  for (const required of [
    "geometry:fixture:prepare",
    "PLAYWRIGHT_GEOMETRY_FIXTURE=1",
  ]) {
    const inputs = clone();
    inputs.packageJson.scripts["test:event-pipeline-browser"] =
      inputs.packageJson.scripts["test:event-pipeline-browser"].replace(
        required,
        "removed",
      );
    assert.throws(() => validateCiCdPolicy(inputs), /event-pipeline.*fixture/i);
  }
});

test("production release reuses ordinary CI before hydration and retains production verification", () => {
  const candidateCheck = 'node "$RUNNER_TEMP/amble-verify-release-ci.mjs"';
  for (const mutation of [
    (release) => release.replace(candidateCheck, "echo skipped"),
    (release) => release.replace(candidateCheck, "") + `\n${candidateCheck}`,
    (release) => release + "\ncontinue-on-error: true",
    (release) => release + "\nnpm run test:event-pipeline-browser",
    (release) => release + "\nnpm run test:unit\n",
    (release) => release + "\nnpm run cloudflare:r2:verify -- --local-only",
  ]) {
    const inputs = clone();
    inputs.release = mutation(inputs.release);
    assert.throws(() => validateCiCdPolicy(inputs), /release/);
  }
  for (const mandatory of [
    "npm run format:check",
    "npm run test:unit:production",
    "cloudflare:cloud:verify-build",
  ]) {
    const inputs = clone();
    inputs.release = inputs.release.replace(mandatory, "removed");
    assert.throws(() => validateCiCdPolicy(inputs), /release gate/);
  }
});

const releaseCiRepository = "example/amble";
const releaseCiRun = {
  id: 123,
  run_attempt: 2,
  head_sha: candidate,
  head_branch: "develop",
  head_repository: { full_name: releaseCiRepository },
  status: "completed",
  conclusion: "success",
};
const releaseCiCheck = {
  name: "Quality checks",
  run_id: 123,
  run_attempt: 2,
  head_sha: candidate,
  status: "completed",
  conclusion: "success",
};

function checkCiEvidence(runs, jobs) {
  return verifyReleaseCi({
    repository: releaseCiRepository,
    candidateSha: candidate,
    async get(route) {
      const url = new URL(route, "https://api.github.com/");
      const root = `/repos/${releaseCiRepository}/actions`;
      if (url.pathname === `${root}/workflows/ci.yml/runs`) {
        assert.equal(url.searchParams.get("branch"), "develop");
        assert.equal(url.searchParams.get("head_sha"), candidate);
        assert.equal(url.searchParams.get("per_page"), "1");
        return { workflow_runs: runs };
      }
      assert.equal(url.pathname, `${root}/runs/123/attempts/2/jobs`);
      return { total_count: jobs.length, jobs };
    },
  });
}

test("release accepts completed ordinary CI and the protected job for the candidate attempt", async () => {
  assert.deepEqual(await checkCiEvidence([releaseCiRun], [releaseCiCheck]), {
    candidateSha: candidate,
    ciRunId: 123,
    ciRunAttempt: 2,
  });
});

test("release rejects absent, wrong-branch, wrong-SHA, pending, and failing ordinary CI evidence", async () => {
  await assert.rejects(checkCiEvidence([], []), /latest ordinary CI/);
  for (const change of [
    { head_sha: main },
    { head_branch: "main" },
    { head_repository: { full_name: "unrelated/amble" } },
    { status: "in_progress" },
    { conclusion: "failure" },
  ]) {
    await assert.rejects(
      checkCiEvidence(
        [{ ...releaseCiRun, ...change }, releaseCiRun],
        [releaseCiCheck],
      ),
      /latest ordinary CI/,
    );
  }
});

test("release rejects missing, duplicate, pending, failing, or different-attempt protected checks", async () => {
  for (const jobs of [
    [],
    [releaseCiCheck, releaseCiCheck],
    [{ ...releaseCiCheck, status: "queued" }],
    [{ ...releaseCiCheck, conclusion: "failure" }],
    [{ ...releaseCiCheck, run_attempt: 1 }],
    [{ ...releaseCiCheck, head_sha: main }],
  ]) {
    await assert.rejects(
      checkCiEvidence([releaseCiRun], jobs),
      /Quality checks/,
    );
  }
});

test("browser CI cannot silently fall back from the materialized fixture", () => {
  const missingRoot = clone();
  missingRoot.playwrightConfig = missingRoot.playwrightConfig.replace(
    "CI_GEOMETRY_ROOT=outputs/ci-geometry",
    "",
  );
  assert.throws(
    () => validateCiCdPolicy(missingRoot),
    /browser fixture isolation/,
  );
  const fallback = clone();
  fallback.playwrightConfig = fallback.playwrightConfig.replace(
    "TILE_FALLBACK_ORIGIN=''",
    "TILE_FALLBACK_ORIGIN=https://amblefinds.com",
  );
  assert.throws(
    () => validateCiCdPolicy(fallback),
    /browser production fallback/,
  );
  const snapshotRoot = clone();
  snapshotRoot.viteConfig = snapshotRoot.viteConfig.replace(
    "approvedSnapshotApiPlugin({\n      root: configuredGeometryRoot,",
    "approvedSnapshotApiPlugin()",
  );
  assert.throws(
    () => validateCiCdPolicy(snapshotRoot),
    /snapshot fixture root/,
  );
});

test("release rejects automatic triggers, high-cardinality probes, and direct deploy", () => {
  for (const forbidden of [
    "\n  push:\n",
    "--object-heads",
    "wrangler deploy",
  ]) {
    const inputs = clone();
    inputs.release += forbidden;
    assert.throws(() => validateCiCdPolicy(inputs));
  }
});

test("Cloudflare deployment performs one post-deployment smoke attempt", () => {
  const duplicate = clone();
  duplicate.packageJson.scripts["cloudflare:cloud:deploy"] +=
    " && npm run test:render-smoke:production";
  assert.throws(
    () => validateCiCdPolicy(duplicate),
    /single post-deployment check/,
  );
  const retry = clone();
  retry.packageJson.scripts["cloudflare:cloud:smoke"] =
    retry.packageJson.scripts["cloudflare:cloud:smoke"].replace(
      "PRODUCTION_SMOKE_ATTEMPTS=1",
      "PRODUCTION_SMOKE_ATTEMPTS=3",
    );
  assert.throws(
    () => validateCiCdPolicy(retry),
    /post-deployment request budget/,
  );
});

test("uptime remains daily, single-attempt, deduplicated, and non-mutating", () => {
  for (const mutation of [
    ['cron: "0 1 * * *"', 'cron: "*/5 * * * *"'],
    ["PRODUCTION_SMOKE_ATTEMPTS: 1", "PRODUCTION_SMOKE_ATTEMPTS: 2"],
    [
      "Fail unhealthy monitor",
      "wrangler deploy\n      - name: Fail unhealthy monitor",
    ],
  ]) {
    const inputs = clone();
    inputs.uptime = inputs.uptime.replace(...mutation);
    assert.throws(() => validateCiCdPolicy(inputs));
  }
});

test("incident automation is daily, single-pass, develop-only, and cannot release", () => {
  const attempts = clone();
  attempts.incident.productionDiagnosticAttempts = 2;
  assert.throws(() => validateCiCdPolicy(attempts), /exactly one diagnostic/);
  const release = clone();
  release.incident.prohibited = release.incident.prohibited.filter(
    (operation) => operation !== "main-update",
  );
  assert.throws(
    () => validateCiCdPolicy(release),
    /missing prohibition main-update/,
  );
});

test("release candidate must be the exact full develop head and fast-forward main", () => {
  assert.deepEqual(
    assessReleaseCandidate({
      candidateSha: candidate,
      developSha: candidate,
      mainSha: main,
      mainIsAncestor: true,
    }),
    {
      schemaVersion: 1,
      candidateSha: candidate,
      developSha: candidate,
      mainSha: main,
    },
  );
  assert.throws(
    () =>
      assessReleaseCandidate({
        candidateSha: "short",
        developSha: "short",
        mainSha: main,
        mainIsAncestor: true,
      }),
    /full 40-character/,
  );
  assert.throws(
    () =>
      assessReleaseCandidate({
        candidateSha: candidate,
        developSha: "3".repeat(40),
        mainSha: main,
        mainIsAncestor: true,
      }),
    /not the current origin\/develop head/,
  );
  assert.throws(
    () =>
      assessReleaseCandidate({
        candidateSha: candidate,
        developSha: candidate,
        mainSha: main,
        mainIsAncestor: false,
      }),
    /cannot fast-forward/,
  );
});

test("release revalidation rejects either remote ref changing during tests", () => {
  const state = {
    candidateSha: candidate,
    developSha: candidate,
    mainSha: main,
  };
  assert.deepEqual(
    assessReleaseRefsUnchanged({
      state,
      candidateSha: candidate,
      developSha: candidate,
      mainSha: main,
      mainIsAncestor: true,
    }),
    {
      schemaVersion: 1,
      candidateSha: candidate,
      developSha: candidate,
      mainSha: main,
    },
  );
  assert.throws(
    () =>
      assessReleaseRefsUnchanged({
        state,
        candidateSha: candidate,
        developSha: candidate,
        mainSha: "4".repeat(40),
        mainIsAncestor: true,
      }),
    /origin\/main changed/,
  );
});
