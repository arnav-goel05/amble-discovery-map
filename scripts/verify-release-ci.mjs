#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";

const SHA = /^[a-f0-9]{40}$/u;
const REPOSITORY = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/iu;
const successful = (entry) =>
  entry?.status === "completed" && entry.conclusion === "success";

export async function verifyReleaseCi({ repository, candidateSha, get }) {
  if (!REPOSITORY.test(repository ?? "") || !SHA.test(candidateSha ?? ""))
    throw new Error(
      "Release CI verification requires a repository and full candidate SHA",
    );

  const prefix = `repos/${repository}/actions`;
  const query = new URLSearchParams({
    branch: "develop",
    head_sha: candidateSha,
    per_page: "1",
  });
  const response = await get(`${prefix}/workflows/ci.yml/runs?${query}`);
  const run = response?.workflow_runs?.[0];
  if (
    !successful(run) ||
    run.head_branch !== "develop" ||
    run.head_sha !== candidateSha ||
    run.head_repository?.full_name !== repository ||
    !Number.isSafeInteger(run.id) ||
    run.id <= 0 ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt <= 0
  )
    throw new Error(
      "The latest ordinary CI run must succeed on the exact develop candidate",
    );

  const jobsResponse = await get(
    `${prefix}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  const checks = jobsResponse?.jobs?.filter(
    ({ name }) => name === "Quality checks",
  );
  const check = checks?.[0];
  if (
    checks?.length !== 1 ||
    jobsResponse.total_count !== jobsResponse.jobs.length ||
    !successful(check) ||
    check.run_id !== run.id ||
    check.run_attempt !== run.run_attempt ||
    check.head_sha !== candidateSha
  )
    throw new Error(
      "The exact ordinary CI attempt must contain a successful Quality checks job",
    );

  return { candidateSha, ciRunId: run.id, ciRunAttempt: run.run_attempt };
}

async function getActionsEvidence(route) {
  const api = process.env.GITHUB_API_URL;
  const token = process.env.GH_TOKEN;
  if (!api || !token)
    throw new Error("GitHub Actions evidence requires an API URL and token");
  const response = await fetch(`${api.replace(/\/$/u, "")}/${route}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok)
    throw new Error(
      `GitHub Actions evidence request failed (HTTP ${response.status})`,
    );
  return response.json();
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const proof = await verifyReleaseCi({
    repository: process.env.GITHUB_REPOSITORY,
    candidateSha: process.env.RELEASE_CANDIDATE_SHA,
    get: getActionsEvidence,
  });
  console.log(JSON.stringify(proof));
}
