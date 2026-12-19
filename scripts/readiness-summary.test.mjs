import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { readinessCountErrors, readinessCountFields } from "../app/lib/readiness-counts-shape.mjs";

const summary = JSON.parse(await readFile("experiments/test-readiness-summary.json", "utf8"));
const report = JSON.parse(await readFile("experiments/test-coverage.json", "utf8"));
const counts = JSON.parse(await readFile("experiments/test-readiness-counts.json", "utf8"));

const tiers = [
  "ledger-only",
  "linked-description",
  "protocol-complete",
  "workstation-executable",
];
const evidenceStatuses = ["established", "plausible", "speculative", "disputed", "unknown"];

test("compact readiness summary reconciles with the complete report", () => {
  assert.equal(summary.schema, 1);
  assert.equal(summary.generatedFrom, "experiments/test-coverage.json");
  assert.equal(summary.claims.total, report.counts.claims);
  assert.equal(summary.claims.protocolCovered, report.counts.protocolCovered);
  assert.equal(summary.claims.executionReady, report.counts.executionReady);
  assert.deepEqual(summary.claims.tierCounts, report.counts.tierCounts);
  assert.deepEqual(summary.claims.tierStatusCounts, report.counts.tierStatusCounts);
  assert.equal(summary.artifacts.total, report.counts.artifacts);
  assert.equal(summary.artifacts.protocolComplete, report.counts.protocolCompleteArtifacts);
  assert.equal(summary.artifacts.smokeReady, report.counts.smokeReadyArtifacts);
  assert.equal(summary.artifacts.workstationReady, report.counts.executionReadyArtifacts);
});

test("RSD-T02 population claims have reciprocal written-only coverage", () => {
  const fixture = report.artifacts.find((artifact) => artifact.id === "fixture-026");
  assert.ok(fixture, "fixture-026 is missing from the coverage report");
  assert.equal(report.counts.dispositionCounts["existing-artifact-gap"], 0);
  assert.equal(report.counts.dispositionCounts["new-artifact-needed"], 0);

  for (const id of ["C-1565", "C-1566", "C-1567", "C-1568"]) {
    const claim = report.claims.find((record) => record.id === id);
    assert.ok(claim, `${id} is missing from the coverage report`);
    assert.equal(claim.tier, "protocol-complete", `${id} lost its written protocol`);
    assert.deepEqual(claim.artifacts, ["fixture-026"], `${id} has an unexpected artifact route`);
    assert.equal(claim.executionReady, false, `${id} must not inherit execution authority`);
    assert.ok(fixture.claimSideClaims.includes(id), `${id} is missing its claim-side F-026 link`);
    assert.ok(fixture.documentSideClaims.includes(id), `${id} is missing its F-026-side link`);
  }
});

test("claim tiers and evidence cells have exact denominators", () => {
  assert.equal(
    tiers.reduce((total, tier) => total + summary.claims.tierCounts[tier], 0),
    summary.claims.total,
  );
  for (const tier of tiers) {
    assert.equal(
      evidenceStatuses.reduce(
        (total, status) => total + summary.claims.tierStatusCounts[tier][status],
        0,
      ),
      summary.claims.tierCounts[tier],
    );
  }
});

test("artifact stages remain separate from claim tiers", () => {
  assert.equal(summary.artifacts.items.length, summary.artifacts.total);
  assert.equal(
    summary.artifacts.items.filter((artifact) => artifact.protocolComplete).length,
    summary.artifacts.protocolComplete,
  );
  assert.equal(
    summary.artifacts.items.filter((artifact) => artifact.executionReadiness === "smoke-ready").length,
    summary.artifacts.smokeReady,
  );
  assert.equal(
    summary.artifacts.items.filter((artifact) => artifact.executionReady).length,
    summary.artifacts.workstationReady,
  );
  assert.ok(
    summary.artifacts.items
      .filter((artifact) => artifact.executionReadiness === "smoke-ready")
      .every((artifact) => artifact.executionReady === false),
    "smoke readiness must never imply workstation execution readiness",
  );
});

test("every manifest-backed artifact exposes unique machine-checkable promotion gates", () => {
  const manifestBacked = summary.artifacts.items.filter((artifact) => artifact.executionManifest);
  assert.ok(manifestBacked.length > 0);
  for (const artifact of manifestBacked) {
    assert.ok(artifact.promotionChecks.length > 0, `${artifact.id} has no promotion checks`);
    assert.equal(
      new Set(artifact.promotionChecks.map((check) => check.id)).size,
      artifact.promotionChecks.length,
      `${artifact.id} has duplicate promotion gate IDs`,
    );
    assert.ok(
      artifact.promotionChecks.every(
        (check) => typeof check.passed === "boolean" && check.label && check.detail,
      ),
      `${artifact.id} has an incomplete promotion gate`,
    );
  }
});

test("readiness counts match the summary and pass the portal check", () => {
  assert.deepEqual(readinessCountErrors(counts), []);
  for (const [group, field] of readinessCountFields) {
    assert.equal(counts[group][field], summary[group][field], `${group}.${field}`);
  }
});

test("readiness counts check refuses a negative, missing or non-integer count", () => {
  const valid = structuredClone(counts);
  const negative = structuredClone(valid);
  negative.artifacts.workstationReady = -1;
  assert.deepEqual(readinessCountErrors(negative), ["artifacts.workstationReady must be a non-negative integer"]);
  const missing = structuredClone(valid);
  delete missing.claims.protocolCovered;
  assert.deepEqual(readinessCountErrors(missing), ["claims.protocolCovered is missing"]);
  const fraction = structuredClone(valid);
  fraction.claims.total = 0.5;
  assert.deepEqual(readinessCountErrors(fraction), ["claims.total must be a non-negative integer"]);
  assert.deepEqual(readinessCountErrors({ ...valid, generatedFrom: "elsewhere" }), ["unexpected source report"]);
  assert.deepEqual(readinessCountErrors([]), ["root must be an object"]);
});

test("readiness counts check accepts zero counts", () => {
  const zero = structuredClone(counts);
  for (const [group, field] of readinessCountFields) zero[group][field] = 0;
  assert.deepEqual(readinessCountErrors(zero), []);
});

test("execution readiness is limited to each manifest's explicit claim scope", () => {
  const candidate = summary.artifacts.items.find((artifact) => artifact.id === "candidate-010");
  assert.ok(candidate, "candidate-010 is missing from readiness summary");
  assert.deepEqual(candidate.executionClaims, ["C-170"]);
  assert.ok(candidate.linkedClaims > candidate.executionClaims.length);

  const scopeByArtifact = new Map(
    summary.artifacts.items.map((artifact) => [artifact.id, new Set(artifact.executionClaims ?? [])]),
  );
  for (const claim of report.claims.filter((record) => record.executionReady)) {
    assert.ok(
      claim.artifacts.some((artifact) => scopeByArtifact.get(artifact)?.has(claim.id)),
      `${claim.id} inherited execution readiness outside an explicit manifest scope`,
    );
  }
});
