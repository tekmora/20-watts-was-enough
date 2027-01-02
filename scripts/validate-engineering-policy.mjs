import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { parseDocument } from "yaml";

import { REQUIRED_NODE_VERSION } from "../experiments/workstation/lib/node-runtime-policy.mjs";
import {
  engineFileExceptionFindings,
  GENERATED_HOOK_JOB_SKIPS,
  isCalendarDay,
  TYPE_CHECK_EXCEPTIONS,
} from "./lib/engine-file-exceptions.mjs";
import { buildxStepFindings, loadPinAuthority, pinnedAction } from "./lib/pin-authority.mjs";
import {
  validatePortableOperationsTree,
  validatePortableWorkflowObject,
} from "./lib/portable-operations.mjs";
import { renovateActionNames, renovateLockstepFindings, trivyPinFindings } from "./lib/renovate-lockstep.mjs";
import { listRepositoryFiles } from "./lib/repository-inventory.mjs";
import { validateResearchDisclosure } from "./prepare-release-assets.mjs";

export { gitEnvironment } from "./lib/repository-inventory.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDirectory, "..");

const runtimePolicy = Object.freeze({
  goVersion: "1.27.5",
  nodeVersion: REQUIRED_NODE_VERSION,
  npmArchiveBytes: 3_072_353,
  npmArchiveSha256: "fa0711dd513fa1386bbad3962a292cb813461cb57dedf07d6eb7efe76dffe897",
  npmArchiveUrl: "https://registry.npmjs.org/npm/-/npm-12.2.3.tgz",
  npmVersion: "12.2.3",
  numpyDigest: "9c3e1ac3cd5d3329f4d38709ff4c21f0621bbe8779c094d6de8ec8347246fcdc",
  numpyFilename: "numpy-2.5.5-cp315-cp315-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl",
  numpyVersion: "2.5.5",
  pythonImplementation: "CPython",
  pythonVersion: "3.15.3",
});

// Workflows read the Node version from this file. runtimePolicy.nodeVersion
// stays the reviewed version the file must name.
const nodeVersionFile = ".node-version";

const sbomGenerator = "generator=docker.io/docker/buildkit-syft-scanner@sha256:ae4f3b554449e7e25548e7d8ccc029d17357348e30c6e3df01b92bc93654d6a9";

const releaseMutationGuard = "steps.release-preflight.outputs.release_state != 'published'";

const fixture007ImagePolicy = Object.freeze({
  cacheFrom: "type=gha,scope=fixture-007-image",
  cacheTo: "type=gha,mode=max,scope=fixture-007-image",
  ciBuildArgs: [
    "EXPERIMENT_ARTIFACT=fixture-007",
    "IMAGE_NAME=ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-007",
    "IMAGE_VERSION=development",
    "SOURCE_REVISION=${{ github.sha }}",
  ].join("\n") + "\n",
  ciTag: "20w-fixture-007:test",
  condition: `${releaseMutationGuard} && steps.image-status.outputs.fixture007_publish == 'true'`,
  context: "build/container-contexts/fixture-007",
  dockerfile: "experiments/workstation/Dockerfile.node-artifact",
  imageName: "ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-007",
  packageCommand: "go -C tooling run ./cmd/20w experiment package-node-image --root .. --artifact fixture-007 --output ../build/container-contexts/fixture-007",
  releaseBuildArgs: [
    "EXPERIMENT_ARTIFACT=fixture-007",
    "IMAGE_NAME=ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-007",
    "IMAGE_VERSION=${{ steps.release-ref.outputs.tag }}",
    "SOURCE_REVISION=${{ steps.release-ref.outputs.commit }}",
  ].join("\n") + "\n",
  releaseTag: "type=raw,value=${{ steps.release-ref.outputs.tag }}",
});

const fixture019ImagePolicy = Object.freeze({
  condition: `${releaseMutationGuard} && steps.image-status.outputs.fixture019_publish == 'true'`,
  context: "build/container-contexts/fixture-019",
  dockerfile: "experiments/workstation/fixture-019/Dockerfile",
  packageCommand: "go -C tooling run ./cmd/20w experiment package-node-image --root .. --artifact fixture-019 --output ../build/container-contexts/fixture-019",
});

// Compared whole: a comment, a second flag, `|| true` or a new assignment of
// GITHUB_REPOSITORY would each keep the text and lose the comparison.
const releasePlanScript = [
  "set -euo pipefail",
  "./build/release-inputs/20w-linux-amd64 version --json",
  "./build/release-inputs/20w-linux-amd64 validate docs --root .",
  'go -C tooling run ./cmd/20w experiment release-plan --root .. --json --image-repository "ghcr.io/${GITHUB_REPOSITORY,,}" > build/release-inputs/experiment-release-plan.json',
].join("\n");
const ciImageNameStep = Object.freeze({
  name: "Compare the manifest image names with this repository",
  run: 'go -C tooling run ./cmd/20w experiment release-plan --root .. --image-repository "ghcr.io/${GITHUB_REPOSITORY,,}"',
});

const canonicalRepositoryUrl = "https://github.com/cordanaLLM/20-watts-was-enough";

// Container definitions whose bytes no digest contract pins (decision 0085).
// The pinned PDF-tools and CLRS generator contracts are deliberately absent.
const unpinnedImageDefinitions = [
  "tooling/Dockerfile",
  "tooling/clrs-specialist/Dockerfile",
  "experiments/workstation/Dockerfile.node-artifact",
  "experiments/workstation/fixture-019/Dockerfile",
];

const requiredFiles = [
  nodeVersionFile,
  ".agents/skills/research-writing/SKILL.md",
  ".agents/skills/reader-editor/SKILL.md",
  ".agents/skills/research-design/SKILL.md",
  ".agents/skills/research-design/references/prior-art.md",
  ".agents/skills/research-design/references/visual-review.md",
  ".agents/skills/maintenance-automation/SKILL.md",
  ".agents/skills/maintenance-automation/agents/openai.yaml",
  ".agents/skills/maintenance-automation/references/automation-map.md",
  ".agents/skills/maintenance-automation/references/prior-art.md",
  ".agents/skills/publication-design/SKILL.md",
  ".agents/skills/publication-design/agents/openai.yaml",
  ".dockerignore",
  ".editorconfig",
  ".gitleaks.toml",
  ".github/AGENTS.md",
  ".github/CODEOWNERS",
  ".github/FUNDING.yml",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/ISSUE_TEMPLATE/evidence-correction.yml",
  ".github/ISSUE_TEMPLATE/experiment-protocol-problem.yml",
  ".github/ISSUE_TEMPLATE/experiment-run-failure.yml",
  ".github/ISSUE_TEMPLATE/mechanism-principle-proposal.yml",
  ".github/ISSUE_TEMPLATE/repository-tooling-problem.yml",
  ".github/ISSUE_TEMPLATE/site-documentation-problem.yml",
  ".github/ISSUE_TEMPLATE/translation-problem.yml",
  ".github/labeler.yml",
  ".github/issue-milestones.json",
  ".github/labels.json",
  ".github/public-transport.json",
  ".github/milestones.json",
  ".github/workflows/ci.yml",
  ".github/workflows/codeql.yml",
  ".github/workflows/github-pages.yml",
  ".github/workflows/labeler.yml",
  ".github/workflows/pr-title.yml",
  ".github/workflows/release.yml",
  ".github/workflows/release-build.yml",
  ".github/workflows/scorecard.yml",
  ".github/workflows/sync-repository-metadata.yml",
  ".github/workflows/soak.yml",
  "AGENTS.md",
  "CITATION.cff",
  "CLAUDE.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "docs/repository-map.md",
  "docs/design-system.md",
  "GOVERNANCE.md",
  "MAINTAINERS.md",
  "SECURITY.md",
  "SUPPORT.md",
  "app/AGENTS.md",
  "docs/principles.md",
  "experiments/AGENTS.md",
  "experiments/workstation/AGENTS.md",
  "experiments/workstation/Dockerfile.node-artifact",
  "experiments/workstation/fixture-019/Dockerfile",
  "experiments/workstation/fixture-019/python-environment.lock.json",
  "experiments/workstation/lib/execution-receipt.mjs",
  "experiments/workstation/lib/node-runtime-policy.mjs",
  "research/AGENTS.md",
  "research/disclosures/README.md",
  "research/disclosures/v0.2.0.md",
  "research/research-integrity-baseline.md",
  "renovate.json",
  "requirements-ci.txt",
  "scripts/AGENTS.md",
  "scripts/approved-action-pins.yml",
  "scripts/audit-code-shape.mjs",
  "scripts/audit-code-shape.test.mjs",
  "scripts/audit-prose-style.mjs",
  "scripts/audit-prose-style.test.mjs",
  "scripts/code-shape-baseline.json",
  "scripts/install-locked-npm.mjs",
  "scripts/install-locked-npm.test.mjs",
  "scripts/npm-runtime-lock.json",
  "scripts/run-workstation-scripts.mjs",
  "scripts/run-in-loopback-netns.mjs",
  "scripts/run-in-loopback-netns.test.mjs",
  "scripts/run-workstation-scripts.test.mjs",
  "scripts/validate-node-runtime.mjs",
  "tooling/AGENTS.md",
  "tooling/Dockerfile",
  "tooling/cmd/20w/github_metadata.go",
  "tooling/cmd/20w/github_pr_metadata.go",
  "tooling/cmd/20w/main.go",
  "tooling/cmd/build-release/main.go",
  "tooling/go.mod",
  "tooling/go.sum",
  "tooling/internal/githublabels/labels.go",
  "tooling/internal/githubissuemilestones/manifest.go",
  "tooling/internal/githubissuemilestones/sync.go",
  "tooling/internal/githubmilestones/manifest.go",
  "tooling/internal/githubmilestones/sync.go",
  "tooling/internal/githubprmetadata/sync.go",
  "tooling/internal/repositorymanifest/read.go",
];

const forbiddenLegacyHostingPaths = [
  ".openai/hosting.json",
  "app/content.ts",
  "app/layout.tsx",
  "app/lib/machine-translation.mjs",
  "app/page.tsx",
  "app/readiness/page.tsx",
  "build/sites-vite-plugin.ts",
  "next-env.d.ts",
  "next.config.ts",
  "scripts/validate-book-route-build.mjs",
  "vite.config.ts",
  "worker/index.ts",
];

const issueFormFiles = [
  ".github/ISSUE_TEMPLATE/evidence-correction.yml",
  ".github/ISSUE_TEMPLATE/experiment-protocol-problem.yml",
  ".github/ISSUE_TEMPLATE/experiment-run-failure.yml",
  ".github/ISSUE_TEMPLATE/mechanism-principle-proposal.yml",
  ".github/ISSUE_TEMPLATE/repository-tooling-problem.yml",
  ".github/ISSUE_TEMPLATE/site-documentation-problem.yml",
  ".github/ISSUE_TEMPLATE/translation-problem.yml",
];

const actionDigestPattern = /^[^\s@]+@[0-9a-f]{40}$/u;

function readText(root, relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function parseYaml(root, relativePath, findings) {
  const source = readText(root, relativePath);
  const document = parseDocument(source, {
    prettyErrors: true,
    strict: true,
    uniqueKeys: true,
  });

  for (const error of document.errors) {
    findings.push(`${relativePath}: invalid YAML: ${error.message}`);
  }

  return document.errors.length === 0 ? document.toJS() : null;
}

function collectUses(value, location = "root", output = []) {
  if (!value || typeof value !== "object") {
    return output;
  }
  const maximumWorkflowNodes = 100_000;
  const stack = [{ node: value, location, key: undefined }];
  for (let step = 0; step < maximumWorkflowNodes; step += 1) {
    if (stack.length === 0) {
      return output;
    }
    const current = stack.pop();
    if (current.key === "uses" && typeof current.node === "string") {
      output.push({ location: current.location, value: current.node });
    }
    if (Array.isArray(current.node)) {
      for (let i = current.node.length - 1; i >= 0; i -= 1) {
        stack.push({
          node: current.node[i],
          location: `${current.location}[${i}]`,
          key: undefined,
        });
      }
    } else if (current.node && typeof current.node === "object") {
      const entries = Object.entries(current.node);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [key, entry] = entries[i];
        stack.push({
          node: entry,
          location: `${current.location}.${key}`,
          key,
        });
      }
    }
  }
  throw new Error(`collectUses exceeded scalar upper bound of ${maximumWorkflowNodes} nodes`);
}

// The pinned actions/deploy-pages caps its deployment wait at 600000 ms and
// falls back to that value for an empty, zero, negative or non-numeric input
// (src/internal/deployment.js, MAX_TIMEOUT).
const deployPagesMaximumTimeoutMs = 600000;

/**
 * Checks that a job running actions/deploy-pages outlives the action's own
 * deployment wait by at least 1 minute (Decision 0126). A smaller job bound
 * lets the runner kill the job while the action still waits on the Pages
 * queue, which cancels a deployment the action would still finish. The
 * timeout input is read through an allow-list: only a positive decimal
 * integer is accepted, and the effective wait is capped as the action caps it.
 *
 * @param {object} job Workflow job mapping.
 * @param {string} jobName Job key in the workflow.
 * @param {string} relativePath Workflow path used in findings.
 * @param {object} step The deploy-pages step.
 * @returns {string[]} Findings; empty when the bound holds.
 */
function validateDeployPagesTimeout(job, jobName, relativePath, step) {
  const input = step.with?.timeout;
  if (input !== undefined && !/^[1-9][0-9]*$/u.test(String(input))) {
    return [`${relativePath}: job ${jobName} deploy-pages timeout input must be a positive integer of milliseconds`];
  }
  const actionMs = Math.min(input === undefined ? deployPagesMaximumTimeoutMs : Number(input), deployPagesMaximumTimeoutMs);
  if (!(job["timeout-minutes"] * 60000 >= actionMs + 60000)) {
    return [`${relativePath}: job ${jobName} timeout-minutes must exceed the deploy-pages timeout input by at least 1 minute`];
  }
  return [];
}

/**
 * Validates the bounds every workflow job shares: a mapping shape, a
 * positive timeout-minutes, checkout without persisted credentials, and a
 * deploy-pages job bound above the action's deployment wait.
 *
 * @param {object} job Workflow job mapping.
 * @param {string} jobName Job key in the workflow.
 * @param {string} relativePath Workflow path used in findings.
 * @returns {string[]} Findings; empty when the job passes.
 */
function validateWorkflowJob(job, jobName, relativePath) {
  const findings = [];
  if (!job || typeof job !== "object" || Array.isArray(job)) {
    return [`${relativePath}: job ${jobName} must be a mapping`];
  }
  if (job.uses === "./.github/workflows/release-build.yml") return findings;
  if (!Number.isFinite(job["timeout-minutes"]) || job["timeout-minutes"] <= 0) {
    findings.push(`${relativePath}: job ${jobName} needs a positive timeout-minutes`);
  }
  for (const [stepIndex, step] of (job.steps ?? []).entries()) {
    if (
      typeof step?.uses === "string"
      && step.uses.startsWith("actions/checkout@")
      && step.with?.["persist-credentials"] !== false
    ) {
      findings.push(`${relativePath}: job ${jobName} step ${stepIndex} must set checkout persist-credentials to false`);
    }
    if (typeof step?.uses === "string" && step.uses.startsWith("actions/deploy-pages@")) {
      findings.push(...validateDeployPagesTimeout(job, jobName, relativePath, step));
    }
  }
  return findings;
}

function validateWorkflowActionPins(workflow, relativePath, authority) {
  const findings = [];
  for (const action of collectUses(workflow)) {
    if (action.value.startsWith("./")) {
      continue;
    }
    if (!actionDigestPattern.test(action.value)) {
      findings.push(
        `${relativePath}: ${action.location} must pin an external action to a full commit SHA; got ${action.value}`,
      );
      continue;
    }
    const separator = action.value.lastIndexOf("@");
    const identity = action.value.slice(0, separator);
    const digest = action.value.slice(separator + 1);
    const approvedDigest = authority.actionPins.get(identity);
    if (approvedDigest === undefined) {
      findings.push(`${relativePath}: ${action.location} uses unapproved external action ${identity}`);
    } else if (digest !== approvedDigest) {
      findings.push(
        `${relativePath}: ${action.location} must use the approved ${identity}@${approvedDigest} pin; got ${action.value}`,
      );
    }
  }
  return findings;
}

/**
 * @param {object} workflow Parsed workflow mapping.
 * @returns {unknown[] | null} Explicit types, [] for missing or malformed types,
 *   or null when the workflow has no pull_request trigger.
 */
function pullRequestTypes(workflow) {
  if (!workflowTriggersOnPullRequest(workflow)) return null;
  const types = workflow.on.pull_request?.types;
  return Array.isArray(types) ? types : [];
}

function mergeGroupTriggerIsExact(trigger) {
  return JSON.stringify(trigger?.branches) === '["main"]'
    && JSON.stringify(trigger?.types) === '["checks_requested"]'
    && Object.keys(trigger).length === 2;
}

// A second job with the same name would report "skipped" on the pull request,
// which GitHub accepts as a passed required check. So the notice is a step.
function mergeGroupNoticeStepIsExact(step, message) {
  return step?.name === "Report that the pull request decided this check"
    && step?.if === "github.event_name == 'merge_group'"
    && step?.run === `echo "::notice::${message}"`
    && Object.keys(step).length === 3;
}

function requiredCheckNames(root, findings) {
  const relativePath = ".github/rulesets/main.json";
  let ruleset;
  try {
    ruleset = JSON.parse(readText(root, relativePath));
  } catch (error) {
    findings.push(`${relativePath}: cannot read the required checks: ${error.message}`);
    return [];
  }
  const names = (Array.isArray(ruleset?.rules) ? ruleset.rules : [])
    .filter((rule) => rule?.type === "required_status_checks")
    .flatMap((rule) => rule.parameters?.required_status_checks ?? [])
    .map((check) => check?.context);
  if (names.length === 0) findings.push(`${relativePath}: the ruleset requires no check`);
  return names;
}

// GitHub fills in an expression later, so a computed name counts for every
// check that its literal start and end allow.
function jobNameCanBe(name, check) {
  const text = String(name);
  if (!text.includes("${{")) return text === check;
  return check.startsWith(text.slice(0, text.indexOf("${{")))
    && check.endsWith(text.slice(text.lastIndexOf("}}") + 2));
}

// A replaced shell or container can report success without running the script.
// Bash runs the file that BASH_ENV names before the script.
function jobKeepsHostedShell(workflow, job) {
  return workflow.defaults === undefined && job?.defaults === undefined && job?.container === undefined
    && [workflow, job, ...(job?.steps ?? [])].every((level) => level?.env?.BASH_ENV === undefined)
    && (job?.steps ?? []).every((step) => [undefined, "bash"].includes(step?.shell));
}

// The merge queue waits for every required check on its own run, so a workflow
// without the trigger blocks every merge.
export function validateRequiredCheckMergeGroups(workflows, requiredChecks) {
  const findings = [];
  for (const check of requiredChecks) {
    const carriers = [...workflows].flatMap(([relativePath, workflow]) => (
      Object.values(workflow?.jobs ?? {})
        .filter((job) => jobNameCanBe(job?.name, check))
        .map((job) => ({ relativePath, workflow, job }))
    ));
    if (carriers.length !== 1) {
      findings.push(`.github/workflows: required check ${check} needs exactly one job with that name, found ${carriers.length}`);
      continue;
    }
    const [{ relativePath, workflow, job }] = carriers;
    // GitHub adds the matrix values or the called job to the reported name.
    if (job.name !== check || job.strategy !== undefined || job.uses !== undefined) {
      findings.push(`${relativePath}: required check ${check} needs a literal job name, no matrix and no called workflow`);
    }
    const trigger = workflow.on?.merge_group;
    // A bare `merge_group:` parses to null and covers every merge group.
    if (!Object.hasOwn(workflow.on ?? {}, "merge_group") || (trigger !== null && !mergeGroupTriggerIsExact(trigger))) {
      findings.push(`${relativePath}: required check ${check} needs a merge_group trigger, bare or with branches [main] and types [checks_requested]`);
    }
    // GitHub reports a skipped job as successful. A job is skipped by its own
    // condition, or when a job it needs is skipped.
    if (job.if !== "always()" && (job.if !== undefined || job.needs !== undefined)) {
      findings.push(`${relativePath}: required check ${check} must not be skippable by a job condition or a needed job`);
    }
    if (![job, ...(job.steps ?? [])].every(continueOnErrorIsDisabled)) {
      findings.push(`${relativePath}: required check ${check} must not continue on error`);
    }
    if (!jobKeepsHostedShell(workflow, job)) {
      findings.push(`${relativePath}: required check ${check} must not replace the shell or run in a container`);
    }
  }
  return findings;
}

function validatePullRequestTrigger(workflow, relativePath) {
  const types = pullRequestTypes(workflow);
  if (types === null || types.includes("ready_for_review")) return [];
  return [`${relativePath}: pull_request trigger must list ready_for_review so the merge train can restart a draft-held run`];
}

export function validateWorkflowObject(
  workflow,
  relativePath = "workflow.yml",
  authority = loadPinAuthority(defaultRoot).authority,
) {
  if (!workflow || typeof workflow !== "object") {
    return [`${relativePath}: workflow root must be a mapping`];
  }

  const findings = validatePullRequestTrigger(workflow, relativePath);
  if (!workflow.permissions || typeof workflow.permissions !== "object") {
    findings.push(`${relativePath}: declare explicit top-level permissions`);
  } else if (Object.values(workflow.permissions).includes("write")) {
    findings.push(`${relativePath}: top-level permissions must not grant write access`);
  }

  if (
    relativePath !== ".github/workflows/release-build.yml" && (
    !workflow.concurrency
    || typeof workflow.concurrency !== "object"
    || typeof workflow.concurrency.group !== "string"
    || workflow.concurrency.group.trim().length === 0
    || typeof workflow.concurrency["cancel-in-progress"] !== "boolean")
  ) {
    findings.push(`${relativePath}: concurrency must define a group and explicit cancel-in-progress boolean`);
  }

  const jobs = workflow.jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) {
    findings.push(`${relativePath}: jobs must be a non-empty mapping`);
  } else {
    for (const [jobName, job] of Object.entries(jobs)) {
      findings.push(...validateWorkflowJob(job, jobName, relativePath));
    }
  }

  findings.push(...validateWorkflowActionPins(workflow, relativePath, authority));
  findings.push(...buildxStepFindings(workflow, relativePath, authority));
  findings.push(...validatePortableWorkflowObject(workflow, relativePath));

  return findings;
}

export function validateScheduledSoakWorkflowObject(
  workflow,
  relativePath = ".github/workflows/soak.yml",
) {
  const triggers = workflow?.on;
  const names = triggers && typeof triggers === "object" && !Array.isArray(triggers)
    ? Object.keys(triggers).sort()
    : [];
  if (JSON.stringify(names) !== JSON.stringify(["schedule", "workflow_dispatch"])) {
    return [`${relativePath}: scheduled soak may run only on schedule and workflow_dispatch`];
  }
  // Checkov CKV_GHA_7: a manual run takes no inputs, so it soaks for the same fixed
  // duration the schedule does.
  if (triggers.workflow_dispatch?.inputs !== undefined) {
    return [`${relativePath}: scheduled soak workflow_dispatch must take no inputs`];
  }
  return [];
}

const publicRepositoryExpectedJobRunners = new Map([
  ["lane-go-windows", "windows-2025"],
  ["lane-go-macos", "macos-26"],
]);

export function validatePublicRepositoryRunnerWorkflowObject(
  workflow,
  relativePath = "workflow.yml",
) {
  const findings = [];
  for (const [jobName, job] of Object.entries(workflow?.jobs ?? {})) {
    if (job?.uses === "./.github/workflows/release-build.yml") continue;
    const expectedRunner = publicRepositoryExpectedJobRunners.get(jobName) ?? "ubuntu-26.04";
    if (job?.["runs-on"] !== expectedRunner) {
      findings.push(
        `${relativePath}: public-repository job ${jobName} must run on GitHub-hosted ${expectedRunner}`,
      );
    }
  }
  return findings;
}

export function validateScientificRuntimeWorkflowObject(
  workflow,
  lock,
  jobName,
  relativePath = "workflow.yml",
) {
  const findings = [];
  const steps = workflow?.jobs?.[jobName]?.steps;
  if (!Array.isArray(steps)) {
    return [`${relativePath}: job ${jobName} must provision the locked scientific runtime`];
  }
  const pythonVersion = lock?.python_version;
  const numpyVersion = lock?.packages?.numpy;
  const setup = steps.find((step) => step?.uses?.startsWith("actions/setup-python@"));
  if (setup?.with?.["python-version"] !== pythonVersion) {
    findings.push(`${relativePath}: job ${jobName} must use locked Python ${pythonVersion}`);
  }
  const install = steps.find((step) => (
    typeof step?.run === "string" && step.run.includes("python -m pip install")
  ));
  const expectedInstall = "python -m pip install --disable-pip-version-check --no-deps --require-hashes -r requirements-ci.txt";
  if (install?.run?.trim() !== expectedInstall) {
    findings.push(`${relativePath}: job ${jobName} must install hash-locked NumPy ${numpyVersion} without dependencies`);
  }
  return findings;
}

function validateScientificRuntimeLockPackages(lock, relativePath) {
  const findings = [];
  if (
    !lock.packages
    || typeof lock.packages !== "object"
    || Array.isArray(lock.packages)
    || Object.keys(lock.packages).length !== 1
    || lock.packages.numpy !== runtimePolicy.numpyVersion
  ) {
    findings.push(`${relativePath}: packages must contain only NumPy ${runtimePolicy.numpyVersion}`);
  }
  const numpyArtifact = lock.package_artifacts?.numpy;
  if (
    !lock.package_artifacts
    || typeof lock.package_artifacts !== "object"
    || Array.isArray(lock.package_artifacts)
    || Object.keys(lock.package_artifacts).length !== 1
    || numpyArtifact?.filename !== runtimePolicy.numpyFilename
    || numpyArtifact?.sha256 !== runtimePolicy.numpyDigest
  ) {
    findings.push(
      `${relativePath}: NumPy ${runtimePolicy.numpyVersion} must use the approved CPython 3.15 Linux x86_64 wheel and SHA-256 digest`,
    );
  }
  return findings;
}

export function validateScientificRuntimeLock(
  lock,
  relativePath = "experiments/workstation/fixture-019/python-environment.lock.json",
) {
  const findings = [];
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) {
    return [`${relativePath}: scientific runtime lock must be a mapping`];
  }
  const expectedFields = [
    ["schema", 1],
    ["artifact", "fixture-019"],
    ["python_implementation", runtimePolicy.pythonImplementation],
    ["python_version", runtimePolicy.pythonVersion],
    ["bit_generator", "PCG64DXSM"],
    ["network_install_during_run", false],
  ];
  for (const [field, expected] of expectedFields) {
    if (lock[field] !== expected) {
      findings.push(`${relativePath}: ${field} must be ${JSON.stringify(expected)}`);
    }
  }
  const expectedKeys = new Set([
    "artifact",
    "bit_generator",
    "network_install_during_run",
    "package_artifacts",
    "packages",
    "python_implementation",
    "python_version",
    "schema",
  ]);
  if (
    Object.keys(lock).length !== expectedKeys.size
    || Object.keys(lock).some((key) => !expectedKeys.has(key))
  ) {
    findings.push(`${relativePath}: scientific runtime lock contains an unknown or missing field`);
  }
  findings.push(...validateScientificRuntimeLockPackages(lock, relativePath));
  return findings;
}

export function validateNpmRuntimeLock(
  lock,
  relativePath = "scripts/npm-runtime-lock.json",
) {
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) {
    return [`${relativePath}: npm runtime lock must be a mapping`];
  }
  const findings = [];
  const expected = Object.freeze({
    schema: 1,
    version: runtimePolicy.npmVersion,
    url: runtimePolicy.npmArchiveUrl,
    size: runtimePolicy.npmArchiveBytes,
    sha256: runtimePolicy.npmArchiveSha256,
  });
  const expectedKeys = Object.keys(expected);
  if (
    Object.keys(lock).length !== expectedKeys.length
    || Object.keys(lock).some((key) => !Object.hasOwn(expected, key))
  ) {
    findings.push(`${relativePath}: npm runtime lock contains an unknown or missing field`);
  }
  for (const [field, value] of Object.entries(expected)) {
    if (lock[field] !== value) {
      findings.push(`${relativePath}: ${field} must be ${JSON.stringify(value)}`);
    }
  }
  return findings;
}

function validateScientificRequirements(root, findings) {
  const relativePath = "requirements-ci.txt";
  const numpyVersion = runtimePolicy.numpyVersion;
  const numpyDigest = runtimePolicy.numpyDigest;
  const [pythonMajor, pythonMinor] = runtimePolicy.pythonVersion.split(".");
  const expected = [
    `# CPython ${pythonMajor}.${pythonMinor} / Linux x86_64 scientific runtime used by GitHub-hosted jobs.`,
    `# The artifact digest is published by PyPI for NumPy ${numpyVersion}.`,
    `numpy==${numpyVersion} \\`,
    `    --hash=sha256:${numpyDigest}`,
    "",
  ].join("\n");
  if (readText(root, relativePath).replaceAll("\r\n", "\n") !== expected) {
    findings.push(`${relativePath}: must bind locked NumPy ${numpyVersion} to its approved PyPI artifact digest`);
  }
}

function nodeSetupReadsVersionFile(setup) {
  const inputs = setup?.with;
  return inputs?.["node-version-file"] === nodeVersionFile
    && inputs["node-version"] === undefined;
}

export function validateNodeVersionFile(text, relativePath = nodeVersionFile) {
  if (text === `${runtimePolicy.nodeVersion}\n`) return [];
  return [`${relativePath}: must contain exactly ${runtimePolicy.nodeVersion} and a final newline`];
}

export function validateNodeSetupWorkflowObject(workflow, relativePath = "workflow.yml") {
  const findings = [];
  for (const [jobName, job] of Object.entries(workflow?.jobs ?? {})) {
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    const literal = steps.some((step) => (
      typeof step?.uses === "string"
      && step.uses.startsWith("actions/setup-node@")
      && !nodeSetupReadsVersionFile(step)
    ));
    if (literal) {
      findings.push(`${relativePath}: job ${jobName} must read the Node version from ${nodeVersionFile}`);
    }
  }
  return findings;
}

export function validateJavaScriptRuntimeWorkflowObject(
  workflow,
  jobName,
  relativePath = "workflow.yml",
) {
  const findings = [];
  const steps = workflow?.jobs?.[jobName]?.steps;
  if (!Array.isArray(steps)) {
    return [`${relativePath}: job ${jobName} must provision the locked Node and npm runtime`];
  }
  const setupIndex = steps.findIndex((step) => step?.uses?.startsWith("actions/setup-node@"));
  const bootstrapIndex = steps.findIndex((step) => (
    step?.run?.trim() === "node scripts/install-locked-npm.mjs"
  ));
  const npmIndex = steps.findIndex((step) => step?.run?.trim() === (
    `test "$(npm --version)" = "${runtimePolicy.npmVersion}"`
  ));
  const installIndex = steps.findIndex((step) => step?.run?.trim() === "npm ci --no-audit");
  const setup = setupIndex >= 0 ? steps[setupIndex] : undefined;
  if (!nodeSetupReadsVersionFile(setup) || setup?.with?.cache !== "npm") {
    findings.push(
      `${relativePath}: job ${jobName} must read the Node version from ${nodeVersionFile} with the npm cache`,
    );
  }
  if (bootstrapIndex < 0 || bootstrapIndex <= setupIndex) {
    findings.push(
      `${relativePath}: job ${jobName} must install hash-locked npm ${runtimePolicy.npmVersion} after Node setup`,
    );
  }
  if (npmIndex < 0 || npmIndex <= bootstrapIndex) {
    findings.push(
      `${relativePath}: job ${jobName} must verify locked npm ${runtimePolicy.npmVersion} after installation`,
    );
  }
  if (installIndex < 0 || npmIndex < 0 || installIndex <= npmIndex) {
    findings.push(`${relativePath}: job ${jobName} must run npm ci --no-audit after verifying the locked npm version`);
  }
  return findings;
}

const npmDependencyCommands = new Set([
  "add",
  "audit",
  "cit",
  "ci",
  "clean-install",
  "clean-install-test",
  "i",
  "ic",
  "in",
  "ins",
  "inst",
  "insta",
  "instal",
  "install",
  "install-ci-test",
  "install-clean",
  "install-scripts",
  "install-test",
  "isnt",
  "isnta",
  "isntal",
  "isntall",
  "isntall-clean",
  "it",
  "sit",
]);
const unambiguousNpmDependencyCommands = new Set(
  [...npmDependencyCommands].filter((command) => !["i", "in", "it"].includes(command)),
);

const shellAssignmentPrefix = /[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s]+)(?:\s+|$)/uy;
const shellCommandWrapper = /(?:\/usr\/bin\/env|env|command|exec)(?=\s|$)/uy;
const shellWrapperFlag = /--?[^\s]*/uy;
const shellVariableCommand = /(?:"\$\{[^}\r\n]+\}"|"\$[A-Za-z_][A-Za-z0-9_]*"|\$\{[^}\r\n]+\}|\$[A-Za-z_][A-Za-z0-9_]*)(?=\s|$)/uy;

function skipShellWhitespace(value, start) {
  let index = start;
  while (index < value.length && /\s/u.test(value[index])) index += 1;
  return index;
}

function skipShellAssignments(value, start) {
  let index = start;
  while (index < value.length) {
    shellAssignmentPrefix.lastIndex = index;
    const match = shellAssignmentPrefix.exec(value);
    if (!match) break;
    index = match.index + match[0].length;
  }
  return index;
}

function variableShellCommandTail(segment) {
  let index = skipShellAssignments(segment, 0);
  shellCommandWrapper.lastIndex = index;
  const wrapper = shellCommandWrapper.exec(segment);
  if (wrapper) {
    index = skipShellWhitespace(segment, wrapper.index + wrapper[0].length);
    while (index < segment.length && segment[index] === "-") {
      shellWrapperFlag.lastIndex = index;
      const flag = shellWrapperFlag.exec(segment);
      if (!flag) break;
      index = skipShellWhitespace(segment, flag.index + flag[0].length);
    }
    index = skipShellAssignments(segment, index);
  }

  shellVariableCommand.lastIndex = index;
  const variable = shellVariableCommand.exec(segment);
  if (!variable) return undefined;
  return segment.slice(skipShellWhitespace(segment, variable.index + variable[0].length));
}

function collectNpmDirectInvocations(line) {
  const invocations = [];
  const npmPattern = /(?<![A-Za-z0-9_.-])(?:bun|bunx|npm|npm-cli\.js|npx|pnpm|yarn)(?=$|[\s;&|)])/gu;
  for (const match of line.matchAll(npmPattern)) {
    const commandSegment = line
      .slice((match.index ?? 0) + match[0].length)
      .split(/[;&|]/u, 1)[0];
    const tokens = commandSegment
      .match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+/gu)
      ?.map((token) => token
        .replace(/^[("'$[{]+/u, "")
        .replace(/[;)"'\]}]+$/u, "")) ?? [];
    const firstToken = tokens[0] ?? "";
    let command = firstToken;
    if (firstToken.startsWith("-")) {
      command = tokens.find((token) => npmDependencyCommands.has(token)) ?? "";
    }
    if (npmDependencyCommands.has(command)) {
      invocations.push({ command, line });
    } else if (firstToken !== "--version" && firstToken !== "run" && firstToken !== "run-script") {
      invocations.push({ command: "unsupported", line });
    }
  }
  return invocations;
}

function collectNpmVariableInvocations(line) {
  const invocations = [];
  for (const segment of line.split(/[;&|]/u).map((part) => part.trim())) {
    const commandTail = variableShellCommandTail(segment);
    if (commandTail !== undefined) {
      const tokens = commandTail
        .match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+/gu)
        ?.map((token) => token
          .replace(/^[("'$[{]+/u, "")
          .replace(/[)"'\]}]+$/u, "")) ?? [];
      const command = tokens[0]?.startsWith("-")
        ? tokens.find((token) => npmDependencyCommands.has(token))
        : tokens[0];
      if (npmDependencyCommands.has(command)) {
        invocations.push({ command: "unsupported", line });
      }
    }
  }
  const variableReference = /\$\{[^}\r\n]+\}|\$[A-Za-z_][A-Za-z0-9_]*/gu;
  for (const match of line.matchAll(variableReference)) {
    const tokens = line
      .slice((match.index ?? 0) + match[0].length)
      .replace(/^[\\'"}\])]+\s*/u, "")
      .match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+/gu)
      ?.map((token) => token
        .replace(/^[("'$[{]+/u, "")
        .replace(/[;)"'\]}]+$/u, "")) ?? [];
    const command = tokens[0]?.startsWith("-")
      ? tokens.find((token) => unambiguousNpmDependencyCommands.has(token))
      : tokens[0];
    if (unambiguousNpmDependencyCommands.has(command)) {
      invocations.push({ command: "unsupported", line });
    }
  }
  return invocations;
}

function npmInvocations(step) {
  if (typeof step?.run !== "string") {
    return [];
  }
  const invocations = [];
  const logicalLines = step.run
    .replaceAll(/\\\r?\n/gu, " ")
    .split(/\r?\n/u)
    .map((line) => line.trim());
  for (const line of logicalLines) {
    invocations.push(...collectNpmDirectInvocations(line));
    invocations.push(...collectNpmVariableInvocations(line));
  }
  return invocations;
}

function lockedNpmInstallSequenceIsExact(job) {
  const steps = job?.steps;
  if (!Array.isArray(steps)) return true;
  const sequenceMatchers = [
    (step) => actionUses(step, "actions/setup-node"),
    (step) => step?.run?.trim() === "node scripts/install-locked-npm.mjs",
    (step) => step?.run?.trim() === `test "$(npm --version)" = "${runtimePolicy.npmVersion}"`,
    (step) => step?.run?.trim() === "npm ci --no-audit",
  ];
  const sequenceIndices = sequenceMatchers.map((matches) => steps.flatMap(
    (step, stepIndex) => (matches(step) ? [stepIndex] : []),
  ));
  if (sequenceIndices[0].length === 0) return true;
  const firstIndex = sequenceIndices[0][0];
  return sequenceIndices.every((indices, offset) => (
    indices.length === 1 && indices[0] === firstIndex + offset
  ));
}

function inspectDependencyWorkflowJob(jobName, job, relativePath) {
  const auditSteps = [];
  const findings = [];
  if (!Array.isArray(job?.steps)) return { auditSteps, findings };
  let unsafeInstallDetected = false;
  let unsupportedNpmDetected = false;
  for (const [stepIndex, step] of job.steps.entries()) {
    const dependencyCommands = npmInvocations(step);
    const installCommands = dependencyCommands.filter(({ command }) => command !== "audit");
    if (installCommands.some(({ command, line }) => (
      command !== "unsupported" && (command !== "ci" || line !== "npm ci --no-audit")
    ))) {
      unsafeInstallDetected = true;
    }
    if (installCommands.some(({ command }) => command === "unsupported")) {
      unsupportedNpmDetected = true;
    }
    for (const { command, line } of dependencyCommands) {
      if (command !== "audit") continue;
      auditSteps.push({ jobName, stepIndex, step, line });
    }
  }
  if (unsafeInstallDetected) {
    findings.push(
      `${relativePath}: job ${jobName} must suppress npm ci's implicit audit with the exact npm ci --no-audit command`,
    );
  }
  if (unsupportedNpmDetected) {
    findings.push(
      `${relativePath}: job ${jobName} contains an unsupported npm invocation outside version, run, exact install, or exact audit commands`,
    );
  }
  if (!unsafeInstallDetected && !unsupportedNpmDetected && !lockedNpmInstallSequenceIsExact(job)) {
    findings.push(
      `${relativePath}: job ${jobName} must use one adjacent locked Node, npm, verification, and npm ci --no-audit sequence`,
    );
  }
  return { auditSteps, findings };
}

function validateEnforcingDependencyAuditStep(auditJob, auditJobName, audit, relativePath) {
  const findings = [];
  const installIndex = auditJob?.steps?.findIndex((step) => (
    step?.run?.trim() === "npm ci --no-audit"
  ));
  if (
    audit.jobName !== auditJobName
    || audit.line !== "npm audit --audit-level=high --package-lock-only --fetch-timeout=30000 --fetch-retries=1"
    || audit.step?.run?.trim() !== audit.line
    || !Number.isInteger(installIndex)
    || installIndex < 0
    || audit.stepIndex !== installIndex + 1
    || !continueOnErrorIsDisabled(auditJob)
    || audit.step?.if !== undefined
    || !continueOnErrorIsDisabled(audit.step)
  ) {
    findings.push(
      `${relativePath}: job ${auditJobName} must run the exact enforcing dependency audit after its no-audit install`,
    );
  }
  return findings;
}

export function validateDependencyAuditWorkflowObject(
  workflow,
  auditJobName,
  relativePath = "workflow.yml",
) {
  const findings = [];
  const jobs = workflow?.jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) {
    return [`${relativePath}: workflow must declare jobs for dependency-audit validation`];
  }

  const auditSteps = [];
  for (const [jobName, job] of Object.entries(jobs)) {
    const inspected = inspectDependencyWorkflowJob(jobName, job, relativePath);
    findings.push(...inspected.findings);
    auditSteps.push(...inspected.auditSteps);
  }

  if (auditJobName === undefined) {
    if (auditSteps.length > 0) {
      findings.push(
        `${relativePath}: workflows without a full audit gate must not run an explicit dependency audit`,
      );
    }
    return findings;
  }

  if (auditSteps.length !== 1) {
    findings.push(
      `${relativePath}: job ${auditJobName} must be the only job to run the lockfile dependency audit`,
    );
    return findings;
  }

  findings.push(...validateEnforcingDependencyAuditStep(
    jobs[auditJobName],
    auditJobName,
    auditSteps[0],
    relativePath,
  ));
  return findings;
}

export function validateGoRuntimeWorkflowObject(
  workflow,
  jobName,
  relativePath = "workflow.yml",
) {
  const findings = [];
  const steps = workflow?.jobs?.[jobName]?.steps;
  if (!Array.isArray(steps)) {
    return [`${relativePath}: job ${jobName} must provision the locked Go runtime`];
  }
  const setup = steps.find((step) => step?.uses?.startsWith("actions/setup-go@"));
  if (
    setup?.with?.["go-version-file"] !== "tooling/go.mod"
    || setup?.with?.["cache-dependency-path"] !== "tooling/go.sum"
  ) {
    findings.push(
      `${relativePath}: job ${jobName} must use Go ${runtimePolicy.goVersion} from tooling/go.mod with tooling/go.sum caching`,
    );
  }
  return findings;
}

// setup-go saves the build cache of a pull request, and its other jobs restore
// it. Container smoke runs a scanner nobody has reviewed yet, so it saves none.
// The planner selects the gates and Go analysis can write security events, so
// they restore none.
const uncachedGoJobs = Object.freeze({
  ".github/workflows/ci.yml": ["impact-plan", "container-smoke"],
  ".github/workflows/codeql.yml": ["analyze-go"],
});

function goJobIsUncached(job) {
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  const setups = steps.filter((step) => String(step?.uses).toLowerCase().startsWith("actions/setup-go@"));
  return (
    setups.length === 1
    && isDeepStrictEqual(setups[0].with, { "go-version-file": "tooling/go.mod", cache: false })
    && !steps.some((step) => String(step?.uses).toLowerCase().startsWith("actions/cache"))
  );
}

/**
 * Checks that no shared Go cache links an unreviewed tool with a privileged job.
 *
 * @param {object} workflow - Parsed workflow.
 * @param {string} relativePath - Workflow path, which selects the jobs.
 * @returns {string[]} One finding per job that shares a cache.
 */
export function validateUncachedGoJobs(workflow, relativePath) {
  return (uncachedGoJobs[relativePath] ?? [])
    .filter((jobName) => !goJobIsUncached(workflow?.jobs?.[jobName]))
    .map((jobName) => `${relativePath}: job ${jobName} must use Go from tooling/go.mod without a shared cache`);
}

function pagesPublicTransportJobBoundaryIsExact(job) {
  return (
    job?.needs === "deploy"
    && job?.["runs-on"] === "ubuntu-26.04"
    && job?.["timeout-minutes"] === 5
    && job?.if === undefined
    && continueOnErrorIsDisabled(job)
    && Object.keys(job?.permissions ?? {}).length === 1
    && job?.permissions?.contents === "read"
  );
}

function pagesPublicationTriggerIsExact(trigger) {
  const push = trigger?.push;
  return (
    Object.keys(trigger ?? {}).length === 1
    && Object.keys(push ?? {}).length === 1
    && Array.isArray(push?.branches)
    && push.branches.length === 1
    && push.branches[0] === "main"
  );
}

function pagesPublicTransportExecutionStepsAreExact(steps, expectedCommand) {
  const checkoutIndex = steps.findIndex((step) => step?.uses?.startsWith("actions/checkout@"));
  const setupIndex = steps.findIndex((step) => step?.uses?.startsWith("actions/setup-go@"));
  const verifyIndex = steps.findIndex((step) => step?.run?.trim() === expectedCommand);
  const checkout = checkoutIndex >= 0 ? steps[checkoutIndex] : undefined;
  const setup = setupIndex >= 0 ? steps[setupIndex] : undefined;
  const verify = verifyIndex >= 0 ? steps[verifyIndex] : undefined;
  return (
    checkout?.with?.["persist-credentials"] === false
    && checkout?.with?.ref === undefined
    && checkout?.if === undefined
    && continueOnErrorIsDisabled(checkout)
    && setup?.if === undefined
    && continueOnErrorIsDisabled(setup)
    && verify?.if === undefined
    && verify?.shell === "bash"
    && continueOnErrorIsDisabled(verify)
    && checkoutIndex >= 0
    && setupIndex > checkoutIndex
    && verifyIndex > setupIndex
  );
}

function pagesPublicTransportReceiptStepIsExact(steps, verifyCommand, authority) {
  const verifyIndex = steps.findIndex((step) => step?.run?.trim() === verifyCommand);
  const receiptIndex = steps.findIndex((step) => (
    step?.uses === pinnedAction(authority, "actions/upload-artifact")
  ));
  const receipt = receiptIndex >= 0 ? steps[receiptIndex] : undefined;
  return (
    verifyIndex >= 0
    && receiptIndex > verifyIndex
    && receipt?.if === "${{ always() }}"
    && continueOnErrorIsDisabled(receipt)
    && receipt?.with?.name === "public-transport-observation"
    && receipt?.with?.path === "public-transport-observation.txt"
    && receipt?.with?.["if-no-files-found"] === "error"
    && receipt?.with?.["retention-days"] === 30
  );
}

export function validatePagesPublicTransportWorkflowObject(
  workflow,
  relativePath = ".github/workflows/github-pages.yml",
  authority = loadPinAuthority(defaultRoot).authority,
) {
  const job = workflow?.jobs?.["verify-public-transport"];
  const steps = job?.steps;
  const expectedCommand = "go -C tooling run ./cmd/20w publication verify-public-transport --root .. 2>&1 | tee public-transport-observation.txt";
  const findings = [];
  if (!pagesPublicationTriggerIsExact(workflow?.on)) {
    findings.push(`${relativePath}: production Pages publication must run only from canonical main pushes`);
  }
  if (!pagesPublicTransportJobBoundaryIsExact(job) || !Array.isArray(steps)) {
    findings.push(`${relativePath}: Pages must run the bounded read-only public-transport check after deployment`);
    return findings;
  }

  if (!pagesPublicTransportExecutionStepsAreExact(steps, expectedCommand)) {
    findings.push(`${relativePath}: Pages must run the exact public-transport command from canonical source with no credential persistence or failure bypass`);
  }
  if (!pagesPublicTransportReceiptStepIsExact(steps, expectedCommand, authority)) {
    findings.push(`${relativePath}: Pages must retain the bounded public-transport observation for exactly 30 days`);
  }
  return findings;
}

const pagesRestoreCondition = "${{ always() && needs.deploy.result == 'success' && needs.verify-public-transport.result == 'failure' }}";

/**
 * Pins the Pages restore job: it runs only after a successful deployment
 * failed public verification, keeps the 11-minute deploy-pages bound of
 * Decision 0126, and carries exactly the permissions a redeploy needs.
 *
 * @param {object} job The restore-verified-site job mapping.
 * @returns {boolean} True when every pinned field matches.
 */
function pagesRestoreJobBoundaryIsExact(job) {
  const permissions = job?.permissions ?? {};
  return (
    Array.isArray(job?.needs)
    && job.needs.length === 2
    && job.needs.includes("deploy")
    && job.needs.includes("verify-public-transport")
    && job?.if === pagesRestoreCondition
    && job?.environment?.name === "github-pages"
    && job?.["runs-on"] === "ubuntu-26.04"
    && job?.["timeout-minutes"] === 11
    && continueOnErrorIsDisabled(job)
    && Object.keys(permissions).length === 3
    && permissions.actions === "read"
    && permissions.pages === "write"
    && permissions["id-token"] === "write"
  );
}

function pagesRestoreStepsAreExact(steps) {
  const unbypassed = (step) => step?.if === undefined && continueOnErrorIsDisabled(step);
  const findIndex = (predicate) => steps.findIndex((step) => unbypassed(step) && predicate(step));
  const verified = findIndex((step) => step?.id === "verified" && step?.run?.includes("status=success"));
  const download = findIndex((step) => (
    step?.uses?.startsWith("actions/download-artifact@")
    && step?.with?.name === "github-pages"
    && step?.with?.["run-id"] === "${{ steps.verified.outputs.run-id }}"
  ));
  const stage = findIndex((step) => (
    step?.uses?.startsWith("actions/upload-artifact@")
    && step?.with?.name === "github-pages-verified"
    && step?.with?.["if-no-files-found"] === "error"
  ));
  const deploy = findIndex((step) => (
    step?.uses?.startsWith("actions/deploy-pages@")
    && step?.with?.artifact_name === "github-pages-verified"
  ));
  return verified >= 0 && verified < download && download < stage && stage < deploy;
}

// A deployment that fails public verification must not stay live: the
// restore job redeploys the artifact of the last verified run, so the build
// artifact must outlive the gap between two Pages runs.
export function validatePagesVerifiedRestoreWorkflowObject(
  workflow,
  relativePath = ".github/workflows/github-pages.yml",
) {
  const findings = [];
  const upload = (workflow?.jobs?.build?.steps ?? []).find(
    (step) => step?.uses?.startsWith("actions/upload-pages-artifact@"),
  );
  if (upload?.with?.["retention-days"] !== 90) {
    findings.push(`${relativePath}: Pages must retain the published artifact for 90 days so a failed deployment can be restored`);
  }
  const job = workflow?.jobs?.["restore-verified-site"];
  if (!pagesRestoreJobBoundaryIsExact(job) || !Array.isArray(job?.steps)) {
    findings.push(`${relativePath}: Pages must restore the last verified site exactly when a deployment fails public verification`);
    return findings;
  }
  if (!pagesRestoreStepsAreExact(job.steps)) {
    findings.push(`${relativePath}: Pages restore must redeploy the artifact of the last verified run with no failure bypass`);
  }
  return findings;
}

export function validateCiFuzzingWorkflowObject(
  workflow,
  relativePath = ".github/workflows/ci.yml",
) {
  const expectedCommand = [
    "go -C tooling test ./internal/strictjson",
    "-run '^$'",
    "-fuzz '^FuzzValidate$'",
    "-fuzztime=30s",
    "-timeout=2m",
  ].join(" ");
  const findings = [];
  if (!arrayIncludes(workflow?.jobs?.["ci-success"]?.needs, "lane-go")) {
    findings.push(`${relativePath}: ci-success must require the fuzzing lane-go gate`);
  }
  findings.push(...goLaneFuzzFindings(workflow, expectedCommand, relativePath));
  return findings;
}

// Impact-mode pull requests that touch Go skip quality-full, so the Go lane
// runs the same bounded target after its tests.
function goLaneFuzzFindings(workflow, expectedCommand, relativePath) {
  const goLane = workflow?.jobs?.["lane-go"];
  const goSteps = Array.isArray(goLane?.steps) ? goLane.steps : [];
  const goTestIndex = goSteps.findIndex((step) => (
    step?.run?.trim() === goRaceTestCommand
    && step?.if === undefined
    && continueOnErrorIsDisabled(step)
  ));
  const goFuzzIndex = goSteps.findIndex((step) => (
    step?.name === "Fuzz the untrusted JSON boundary"
    && step.run === expectedCommand
    && step.env?.GOFLAGS === "-fuzzminimizetime=5s -parallel=2"
    && step?.if === undefined
    && continueOnErrorIsDisabled(step)
  ));
  if (
    !continueOnErrorIsDisabled(goLane)
    || goTestIndex < 0
    || goFuzzIndex < 0
    || goFuzzIndex <= goTestIndex
  ) {
    return [`${relativePath}: lane-go must run the exact bounded strict-JSON fuzz target after the Go tests`];
  }
  return [];
}

export function validateCiCodeShapeResetWorkflowObject(
  workflow,
  relativePath = ".github/workflows/ci.yml",
) {
  const steps = workflow?.jobs?.["quality-full"]?.steps;
  const step = Array.isArray(steps)
    ? steps.find((candidate) => candidate?.name === "Reject a code-shape baseline reset")
    : undefined;
  // Every event compares against a base: pull requests, merge groups and pushes name one,
  // and a dispatched run compares against its merge base with the default branch.
  const run = typeof step?.run === "string" ? step.run : "";
  if (
    step === undefined
    || step.if !== undefined
    || !continueOnErrorIsDisabled(step)
    || step.env?.BASE_SHA !== "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before }}"
    || !run.includes('git merge-base "origin/$DEFAULT_BRANCH" HEAD')
    || !run.includes('node scripts/audit-code-shape.mjs --base-revision "$BASE_SHA"')
  ) {
    return [
      `${relativePath}: quality-full must reject a code-shape baseline reset on every event, dispatched runs against their merge base`,
    ];
  }
  return [];
}

const ciNativeReleaseStepName = "Build and execute the native release binary";
const ciNativeReleaseCommand = [
  "set -euo pipefail",
  'revision="$(git rev-parse HEAD)"',
  'source_timestamp="$(git show -s --format=%cI "$revision")"',
  'go -C tooling run ./cmd/build-release --version v0.0.0 --revision "$revision" --built-at "$source_timestamp" --output-root ../build/native-release',
  './build/native-release/20w-linux-amd64 validate docs --root .',
].join("\n");

export function validateCiNativeReleaseWorkflowObject(
  workflow,
  relativePath = ".github/workflows/ci.yml",
) {
  const findings = [];
  for (const jobName of ["lane-go"]) {
    const steps = workflow?.jobs?.[jobName]?.steps;
    const list = Array.isArray(steps) ? steps : [];
    const fuzzIndex = list.findIndex((step) => step?.name === "Fuzz the untrusted JSON boundary");
    const buildIndex = list.findIndex((step) => (
      step?.name === ciNativeReleaseStepName
      && step?.run?.trim() === ciNativeReleaseCommand
      && step?.if === undefined
      && continueOnErrorIsDisabled(step)
    ));
    if (fuzzIndex < 0 || buildIndex <= fuzzIndex) {
      findings.push(`${relativePath}: ${jobName} must build and execute the native release binary after the Go checks`);
    }
  }
  return findings;
}

// Release builds withhold every target the build host cannot execute, so the
// Windows and macOS sources compile nowhere else (decision 0037 keeps the
// Windows implementation authoritative).
const goRaceTestCommand = "go -C tooling test -race -count=1 ./... && go -C tooling vet ./...";
const goLintCommand = "go -C tooling test -count=1 -tags=readguard_semgrep ./internal/readguard/ && go -C tooling tool -modfile=lint/go.mod golangci-lint run --allow-serial-runners --config .golangci.yml ./...";
const goCrossPlatformVetStep = "Type-check the Windows and macOS builds";
const goCrossPlatformVetCommand = [
  "GOOS=windows GOARCH=amd64 go -C tooling vet ./...",
  "GOOS=darwin GOARCH=arm64 go -C tooling vet ./...",
].join("\n");

const readGuardInstallStep = "Install the pinned Go read guard";
const readGuardInstallCommand = [
  'python -m venv "$RUNNER_TEMP/semgrep"',
  '"$RUNNER_TEMP/semgrep/bin/pip" install --no-deps --require-hashes -r tooling/.semgrep/requirements.txt',
  "printf '%s\\n' \"$RUNNER_TEMP/semgrep/bin\" >> \"$GITHUB_PATH\"",
].join("\n");

// lint:go runs Semgrep, so a job running it without the locked install
// fails, or passes with an unpinned Semgrep from PATH. isGateStep may match
// several steps; the install must precede the first of them.
export function validateReadGuardSemgrepWorkflowObject(workflow, jobName, isGateStep, relativePath = "workflow.yml") {
  const steps = workflow?.jobs?.[jobName]?.steps;
  const gateIndex = Array.isArray(steps) ? steps.findIndex(isGateStep) : -1;
  const installIndex = Array.isArray(steps)
    ? unconditionalStepIndex(steps, (step) => (
      step?.name === readGuardInstallStep && step?.run?.trim() === readGuardInstallCommand
    ))
    : -1;
  if (gateIndex < 0) {
    return [`${relativePath}: job ${jobName} must run the Go gate`];
  }
  if (installIndex < 0 || installIndex > gateIndex) {
    return [`${relativePath}: job ${jobName} must install the hash-locked Semgrep before the Go gate`];
  }
  return [];
}

// The Go lane runs the race tests and the read guard; the install must come
// before whichever of them runs first.
export function validateCiGoLaneSemgrepWorkflowObject(workflow, relativePath = ".github/workflows/ci.yml") {
  return validateReadGuardSemgrepWorkflowObject(
    workflow,
    "lane-go",
    (step) => [goRaceTestCommand, goLintCommand].includes(step?.run?.trim()),
    relativePath,
  );
}

export function validateGoGateScriptObject(scripts, relativePath = "package.json") {
  if (scripts?.["test:go"] !== goRaceTestCommand) {
    return [`${relativePath}: test:go must run the complete tooling test gate under the race detector and vet, bypassing the test cache with -count=1`];
  }
  if (scripts?.["lint:go"] !== goLintCommand) {
    return [`${relativePath}: lint:go must run the pinned read guard over the tooling module`];
  }
  return [];
}

function unconditionalStepIndex(steps, accepts) {
  return steps.findIndex((step) => accepts(step) && step?.if === undefined && continueOnErrorIsDisabled(step));
}

export function validateCiGoRaceAndPlatformWorkflowObject(
  workflow,
  relativePath = ".github/workflows/ci.yml",
) {
  const findings = [];
  const gates = [
    ["lane-go", (step) => step?.name === "Test and vet Go packages" && step?.run?.trim() === goRaceTestCommand],
  ];
  for (const [jobName, isTestStep] of gates) {
    const steps = workflow?.jobs?.[jobName]?.steps;
    const testIndex = Array.isArray(steps) ? unconditionalStepIndex(steps, isTestStep) : -1;
    const vetIndex = Array.isArray(steps)
      ? unconditionalStepIndex(steps, (step) => (
        step?.name === goCrossPlatformVetStep && step?.run?.trim() === goCrossPlatformVetCommand
      ))
      : -1;
    if (testIndex < 0) {
      findings.push(`${relativePath}: ${jobName} must run the Go tests under the race detector and bypass the test cache with -count=1`);
    }
    if (vetIndex < 0 || vetIndex <= testIndex) {
      findings.push(`${relativePath}: ${jobName} must type-check the Windows and macOS builds after the Go tests`);
    }
  }
  // The native lanes run the portable Go tests on the hosts themselves
  // (Decision 0103); a lane reduced to vet or an allowed failure proves nothing.
  for (const jobName of ["lane-go-windows", "lane-go-macos"]) {
    const lane = workflow?.jobs?.[jobName];
    const steps = Array.isArray(lane?.steps) ? lane.steps : [];
    const testIndex = unconditionalStepIndex(steps, (step) => step?.run?.trim() === crossPlatformGoTestCommand);
    if (!continueOnErrorIsDisabled(lane) || testIndex < 0) {
      findings.push(`${relativePath}: ${jobName} must run the portable Go tests unconditionally and bypass the test cache with -count=1`);
    }
  }
  return findings;
}

const crossPlatformGoTestCommand = "go -C tooling test -count=1 ./...";

const privateGoCommandEnvironment = Object.freeze({
  CGO_ENABLED: "0",
  GOOS: "linux",
  GOARCH: "amd64",
  GOENV: "off",
  GOWORK: "off",
  GOTOOLCHAIN: "local",
  GOFLAGS: "-mod=readonly",
  GOPROXY: "off",
  GOSUMDB: "off",
});

// The one workflow-level value a private Go job may inherit: the Praetor
// engine pin that .config/lefthook/engine.sh reads on the workstation
// (decision 0095). Only a full commit id is a pin; a tag or a short id moves
// or is ambiguous.
const enginePinName = "PRAETOR_REF";
const enginePinPattern = /^[0-9a-f]{40}$/u;

function workflowEnvironmentIsAbsentOrEnginePin(workflow) {
  const environment = workflow?.env;
  if (environment === undefined) return true;
  return environment !== null
    && typeof environment === "object"
    && !Array.isArray(environment)
    && Object.keys(environment).length === 1
    && typeof environment[enginePinName] === "string"
    && enginePinPattern.test(environment[enginePinName]);
}

function privateGoJobHasNoInheritedEnvironment(workflow, job) {
  return workflowEnvironmentIsAbsentOrEnginePin(workflow) && job?.env === undefined;
}

const pdfReproducibilityCiCommand = [
  "go -C tooling run ./cmd/pdf-proof",
  '--root .. --ref main --proof "$RENDERER_PROOF"',
  "--cache-dir build/cache/pdf-renderer",
  "--receipt build/evidence/pdf-renderer-reproducibility.json",
].join(" ");
const pdfRendererCacheInputs = Object.freeze({
  path: "build/cache/pdf-renderer",
  key: "pdf-renderer-buildkit-v1-linux-amd64-${{ hashFiles('tooling/pdf-renderer/lock.json', 'tooling/internal/boundedexec/**', 'tooling/internal/fileidentity/**', 'tooling/internal/pdfrender/**', 'tooling/internal/pdfrenderlock/**', 'tooling/internal/pdfrendercli/**', 'tooling/internal/strictjson/**', 'tooling/cmd/pdf-proof/**', 'tooling/go.mod', 'tooling/go.sum') }}",
});
const pdfRendererCacheRestore = Object.freeze({
  name: "Restore the PDF renderer build cache",
  id: "pdf-renderer-cache",
  if: "needs.impact-plan.outputs.renderer_proof == 'render-pair'",
  "timeout-minutes": 10,
  env: { SEGMENT_DOWNLOAD_TIMEOUT_MINS: "2" },
  with: pdfRendererCacheInputs,
});
const pdfRendererCacheGuard = Object.freeze({
  name: "Reject a non-exact PDF renderer cache restore",
  if: "needs.impact-plan.outputs.renderer_proof == 'render-pair'",
  "timeout-minutes": 1,
  env: {
    CACHE_MATCHED_KEY: "${{ steps.pdf-renderer-cache.outputs.cache-matched-key }}",
    CACHE_HIT: "${{ steps.pdf-renderer-cache.outputs.cache-hit }}",
  },
  run: [
    'if [ -n "$CACHE_MATCHED_KEY" ] && [ "$CACHE_HIT" != "true" ]; then',
    '  echo "::error::PDF renderer cache restore did not match the exact key"',
    "  exit 1",
    "fi",
  ].join("\n"),
});
const pdfRendererCacheSave = Object.freeze({
  name: "Save the verified PDF renderer build cache",
  if: "github.event_name == 'push' && github.ref == 'refs/heads/main' && steps.pdf-renderer-proof.outcome == 'success' && steps.pdf-renderer-cache.outputs.cache-hit != 'true'",
  "timeout-minutes": 10,
  with: pdfRendererCacheInputs,
});
const pdfReproducibilityCiEvidence = [
  "build/evidence/pdf-renderer-reproducibility.json",
  "build/evidence/pdf-renderer-reproducibility-mismatch",
].join("\n");
const publishedBookRenderCommand = "node scripts/validate-published-book-render.mjs --receipt build/evidence/pdf-renderer-reproducibility.json";
const pdfReproducibilityReleaseCommand = [
  "./build/release-inputs/20w-linux-amd64",
  "publication verify-pdf-reproducibility",
  '--root . --ref "$RELEASE_TAG"',
  '--revision "$RELEASE_COMMIT"',
  "--receipt build/release-inputs/pdf-renderer-reproducibility.json",
].join(" ");

function pdfReproducibilitySetupIsExact(step, authority) {
  return step?.name === "Set up the locked PDF Docker Buildx client"
    && step?.uses === pinnedAction(authority, "docker/setup-buildx-action")
    && step?.if === undefined
    && continueOnErrorIsDisabled(step)
    && Object.keys(step?.with ?? {}).length === 2
    && step.with.version === authority.buildx.version
    && step.with["driver-opts"] === authority.buildx.buildkit;
}

function pdfRendererCacheStepIsExact(step, expected) {
  if (!step || Object.keys(step).length !== Object.keys(expected).length) return false;
  return Object.entries(expected).every(([key, value]) => (
    typeof value === "object"
      ? Object.keys(step[key] ?? {}).length === Object.keys(value).length
        && propertiesMatch(step[key], value)
      : step[key] === value
  ));
}

function pdfRendererCacheStepsAreExact(steps, indices, authority) {
  const { setupIndex, verifyIndex, receiptIndex } = indices;
  const locate = (expected) => steps.findIndex((step) => pdfRendererCacheStepIsExact(step, expected));
  const restore = locate({
    ...pdfRendererCacheRestore,
    uses: pinnedAction(authority, "actions/cache/restore"),
  });
  const guard = locate(pdfRendererCacheGuard);
  const save = locate({
    ...pdfRendererCacheSave,
    uses: pinnedAction(authority, "actions/cache/save"),
  });
  return restore > setupIndex && guard === restore + 1 && verifyIndex === guard + 1
    && save === verifyIndex + 1 && receiptIndex === save + 1
    && steps.filter((step) => step?.id === "pdf-renderer-cache").length === 1
    && steps.filter((step) => step?.id === "pdf-renderer-proof").length === 1;
}

// The comparison with the published pair runs last and unconditionally, so a
// passing proof of a tree whose published PDF is stale still fails the job.
function publishedBookRenderStepIsExact(steps, receiptIndex) {
  const step = steps[receiptIndex + 1];
  return steps.length === receiptIndex + 2
    && step?.name === "Verify the published PDF against the fresh renders"
    && step?.run?.trim() === publishedBookRenderCommand
    && step?.if === undefined
    && step?.env === undefined
    && step?.["timeout-minutes"] === 2
    && continueOnErrorIsDisabled(step);
}

function pdfRendererSurroundingStepsAreExact(steps, indices, authority) {
  return pdfRendererCacheStepsAreExact(steps, indices, authority)
    && publishedBookRenderStepIsExact(steps, indices.receiptIndex);
}

/**
 * Accepts a CI job object requiring impact-plan dependency, renderer gate condition, 13-minute timeout, read-only contents permission, disabled continue-on-error, and exact ordered proof verification and artifact retention steps.
 * @param {object} job - CI job object to validate.
 * @param {object} authority - Approved action pins and locked Buildx client.
 * @returns {boolean} True if the job satisfies the exact PDF reproducibility CI boundary.
 */
function pdfReproducibilityCiJobIsExact(job, authority) {
  const steps = job?.steps ?? [];
  const setupIndex = steps.findIndex((step) => pdfReproducibilitySetupIsExact(step, authority));
  const verifyIndex = steps.findIndex((step) => (
    step?.name === "Verify the selected PDF reproducibility proof"
    && step?.id === "pdf-renderer-proof"
    && step?.run?.trim() === pdfReproducibilityCiCommand
    && Object.keys(step?.env ?? {}).length === Object.keys(privateGoCommandEnvironment).length + 1
    && propertiesMatch(step?.env, privateGoCommandEnvironment)
    && step?.env?.RENDERER_PROOF === "${{ needs.impact-plan.outputs.renderer_proof }}"
    && step?.if === undefined
    && continueOnErrorIsDisabled(step)
  ));
  const receiptIndex = steps.findIndex((step) => (
    step?.name === "Retain the PDF renderer reproducibility evidence"
  ));
  const receipt = receiptIndex >= 0 ? steps[receiptIndex] : undefined;
  return job?.needs === "impact-plan"
    && job?.if === "needs.impact-plan.outputs.renderer == 'true'"
    && job?.["timeout-minutes"] === 13
    && Object.keys(job?.permissions ?? {}).length === 1
    && job.permissions.contents === "read"
    && continueOnErrorIsDisabled(job)
    && setupIndex >= 0
    && verifyIndex > setupIndex
    && receiptIndex > verifyIndex
    && pdfRendererSurroundingStepsAreExact(steps, { setupIndex, verifyIndex, receiptIndex }, authority)
    && receipt?.if === "${{ always() && !cancelled() }}"
    && receipt?.uses === pinnedAction(authority, "actions/upload-artifact")
    && continueOnErrorIsDisabled(receipt)
    && Object.keys(receipt?.with ?? {}).length === 4
    && receipt.with.name === "pdf-renderer-reproducibility"
    && receipt.with.path === pdfReproducibilityCiEvidence
    && receipt.with["if-no-files-found"] === "error"
    && receipt.with["retention-days"] === 30;
}

/**
 * Validates that a workflow object enforces the exact PDF reproducibility boundary for CI or release-build workflows, pinning a 113-minute timeout and ordered setup, verification, and asset preparation in release mode.
 * Protects the real-Docker regression boundary without placing it in common or fast unit-test lanes.
 * @param {object} workflow - Workflow object to validate.
 * @param {string} relativePath - Relative path of the workflow file being validated.
 * @param {object} authority - Approved action pins and locked Buildx client.
 * @returns {string[]} Validation failure findings, empty if the workflow satisfies policy.
 */
export function validatePDFRendererReproducibilityWorkflowObject(
  workflow,
  relativePath,
  authority = loadPinAuthority(defaultRoot).authority,
) {
  if (relativePath === ".github/workflows/ci.yml") {
    const jobs = workflow?.jobs ?? {};
    const cacheActionCount = Object.values(jobs).flatMap((job) => job?.steps ?? [])
      .filter((step) => step?.uses?.startsWith("actions/cache")).length;
    const broadJobsContainHeavyProof = ["quality-full", "lane-release"].some((jobName) => (
      (jobs[jobName]?.steps ?? []).some((step) => (
        String(step?.run ?? "").includes("publication verify-pdf-reproducibility")
        || String(step?.run ?? "").includes("./cmd/pdf-proof")
      ))
    ));
    return privateGoJobHasNoInheritedEnvironment(workflow, jobs["pdf-renderer-reproducibility"])
      && cacheActionCount === 2
      && !broadJobsContainHeavyProof
      && pdfReproducibilityCiJobIsExact(jobs["pdf-renderer-reproducibility"], authority)
      ? []
      : [`${relativePath}: CI must run the exact selected PDF reproducibility proof only in its renderer-selected gate and retain its receipt plus mismatch bytes`];
  }
  if (relativePath === ".github/workflows/release-build.yml") {
    const job = workflow?.jobs?.release;
    const steps = job?.steps ?? [];
    const setupIndex = steps.findIndex((step) => pdfReproducibilitySetupIsExact(step, authority));
    const nativeIndex = steps.findIndex((step) => (
      step?.name === "Execute the native release binary and materialize the experiment plan"
    ));
    const verifyIndex = steps.findIndex((step) => (
      step?.name === "Rebuild the final PDF renderer twice without cache"
      && step?.run?.trim() === pdfReproducibilityReleaseCommand
      && step?.if === undefined
      && continueOnErrorIsDisabled(step)
      && Object.keys(step?.env ?? {}).length === 2
      && step.env.RELEASE_COMMIT === "${{ steps.release-ref.outputs.commit }}"
      && step.env.RELEASE_TAG === "${{ steps.release-ref.outputs.tag }}"
    ));
    const prepareIndex = steps.findIndex((step) => (
      step?.name === "Prepare version-bound release assets"
      && String(step?.run ?? "").includes("--additional-assets-root build/release-inputs")
    ));
    if (
      job?.["timeout-minutes"] === 113
      && continueOnErrorIsDisabled(job)
      && setupIndex >= 0
      && nativeIndex > setupIndex
      && verifyIndex > nativeIndex
      && prepareIndex > verifyIndex
    ) {
      return [];
    }
    return [`${relativePath}: tagged releases must run the exact two-builder PDF reproducibility acceptance and checksum its receipt as a release input`];
  }
  return [`${relativePath}: PDF reproducibility validator received an unsupported workflow`];
}

const ciImpactPlanEnvironment = Object.freeze({
  ...privateGoCommandEnvironment,
  BASE_SHA: "${{ github.event.pull_request.base.sha }}",
  BEFORE_SHA: "${{ github.event.merge_group.base_sha || github.event.before }}",
  CURRENT_SHA: "${{ github.sha }}",
  EVENT_NAME: "${{ github.event_name }}",
  HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
});

const ciImpactPlanSource = [
  "set -euo pipefail",
  "mkdir -p build",
  'if [[ "$EVENT_NAME" == "pull_request" ]]; then',
  "  go -C tooling run ./cmd/ci-plan plan --root .. \\",
  '    --base "$BASE_SHA" --head "$HEAD_SHA" --json \\',
  "    > build/ci-impact-plan.json",
  'elif [[ "$EVENT_NAME" == "push" || "$EVENT_NAME" == "merge_group" ]]; then',
  "  zero_sha=0000000000000000000000000000000000000000",
  "  valid_commit() {",
  '    local sha="$1"',
  '    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] && git cat-file -e "${sha}^{commit}" 2>/dev/null',
  "  }",
  '  if [[ "$BEFORE_SHA" != "$zero_sha" ]] \\',
  '    && valid_commit "$BEFORE_SHA" \\',
  '    && valid_commit "$CURRENT_SHA" \\',
  '    && git merge-base --is-ancestor "$BEFORE_SHA" "$CURRENT_SHA"; then',
  "    go -C tooling run ./cmd/ci-plan plan --root .. \\",
  '      --base "$BEFORE_SHA" --head "$CURRENT_SHA" --json \\',
  "      > build/ci-impact-plan.json",
  "  else",
  '    echo "::notice::Comparison with the previous commit is unavailable; running the fail-closed full plan."',
  "    go -C tooling run ./cmd/ci-plan plan --root .. --full --json \\",
  "      > build/ci-impact-plan.json",
  "  fi",
  "else",
  "  go -C tooling run ./cmd/ci-plan plan --root .. --full --json \\",
  "    > build/ci-impact-plan.json",
  "fi",
  "test -s build/ci-impact-plan.json",
  "go -C tooling run ./cmd/ci-plan project \\",
  '  < build/ci-impact-plan.json >> "$GITHUB_OUTPUT"',
].join("\n");

const ciCommitMessageEnvironment = Object.freeze({
  ...privateGoCommandEnvironment,
  BEFORE_SHA: "${{ github.event.merge_group.base_sha || github.event.before }}",
  CURRENT_SHA: "${{ github.sha }}",
  EVENT_NAME: "${{ github.event_name }}",
  HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
});

const ciCommitMessageSource = [
  "set -euo pipefail",
  "zero_sha=0000000000000000000000000000000000000000",
  'if [[ "$EVENT_NAME" == "pull_request" ]]; then',
  "  # The test merge commit has the base tip and the pull-request head as its parents.",
  '  base_tip="$(git rev-parse --verify "${CURRENT_SHA}^1^{commit}")"',
  '  merged_head="$(git rev-parse --verify "${CURRENT_SHA}^2^{commit}")"',
  '  if [[ "$merged_head" != "$HEAD_SHA" ]]; then',
  '    echo "::error::The checked-out merge commit does not merge the pull-request head."',
  "    exit 1",
  "  fi",
  "  go -C tooling run ./cmd/ci-plan messages --root .. \\",
  '    --base "$base_tip" --head "$HEAD_SHA"',
  'elif [[ ( "$EVENT_NAME" == "push" || "$EVENT_NAME" == "merge_group" ) && "$BEFORE_SHA" != "$zero_sha" ]] \\',
  '  && git merge-base --is-ancestor "$BEFORE_SHA" "$CURRENT_SHA"; then',
  "  go -C tooling run ./cmd/ci-plan messages --root .. \\",
  '    --base "$BEFORE_SHA" --head "$CURRENT_SHA"',
  "else",
  '  echo "::notice::No comparison range for this event; checking the tip commit message only."',
  '  go -C tooling run ./cmd/ci-plan messages --root .. --head "$CURRENT_SHA"',
  "fi",
].join("\n");

/**
 * Accepts a workflow and job object pinning the CI impact plan to ubuntu-26.04, a 5-minute timeout, read-only contents permission, disabled continue-on-error, and exact allowed job keys without defaults, container, or services.
 * @param {object} workflow - Workflow object containing the job.
 * @param {object} plan - CI impact plan job object to validate.
 * @returns {boolean} True if the impact plan job boundary matches policy exactly.
 */
function impactPlanJobBoundaryIsExact(workflow, plan) {
  return [
    workflow?.defaults === undefined,
    privateGoJobHasNoInheritedEnvironment(workflow, plan),
    plan?.name === "CI impact plan",
    plan?.["runs-on"] === "ubuntu-26.04",
    plan?.["timeout-minutes"] === 5,
    Object.keys(plan?.permissions ?? {}).length === 1,
    plan?.permissions?.contents === "read",
    plan?.if === undefined,
    continueOnErrorIsDisabled(plan),
    plan?.defaults === undefined,
    plan?.container === undefined,
    plan?.services === undefined,
    Object.keys(plan ?? {}).every((key) => [
      "name", "runs-on", "timeout-minutes", "permissions", "outputs", "steps",
    ].includes(key)),
  ].every(Boolean);
}

function impactPlanCheckoutIsExact(checkout) {
  return [
    actionUses(checkout, "actions/checkout"),
    checkout?.with?.["fetch-depth"] === 0,
    checkout?.with?.["persist-credentials"] === false,
    checkout?.if === undefined,
    checkout?.shell === undefined,
    continueOnErrorIsDisabled(checkout),
    Object.keys(checkout ?? {}).every((key) => ["name", "uses", "with"].includes(key)),
  ].every(Boolean);
}

function impactPlanGoSetupIsExact(setup) {
  return [
    actionUses(setup, "actions/setup-go"),
    setup?.with?.["go-version-file"] === "tooling/go.mod",
    setup?.with?.cache === false,
    setup?.if === undefined,
    setup?.shell === undefined,
    continueOnErrorIsDisabled(setup),
    Object.keys(setup ?? {}).every((key) => ["name", "uses", "with"].includes(key)),
  ].every(Boolean);
}

function impactPlanProjectionStepIsExact(planStep) {
  return [
    planStep?.id === "plan",
    Object.keys(planStep?.env ?? {}).length === Object.keys(ciImpactPlanEnvironment).length,
    propertiesMatch(planStep?.env, ciImpactPlanEnvironment),
    String(planStep?.run ?? "").trim() === ciImpactPlanSource,
    planStep?.if === undefined,
    planStep?.shell === undefined,
    continueOnErrorIsDisabled(planStep),
    Object.keys(planStep ?? {}).every((key) => ["name", "id", "env", "run"].includes(key)),
  ].every(Boolean);
}

function impactPlanCommitMessageStepIsExact(messageStep) {
  return [
    Object.keys(messageStep?.env ?? {}).length === Object.keys(ciCommitMessageEnvironment).length,
    propertiesMatch(messageStep?.env, ciCommitMessageEnvironment),
    String(messageStep?.run ?? "").trim() === ciCommitMessageSource,
    messageStep?.if === undefined,
    messageStep?.shell === undefined,
    continueOnErrorIsDisabled(messageStep),
    Object.keys(messageStep ?? {}).every((key) => ["name", "env", "run"].includes(key)),
  ].every(Boolean);
}

function impactPlanJobRunsExactProjection(workflow, plan) {
  const steps = plan?.steps ?? [];
  return [
    impactPlanJobBoundaryIsExact(workflow, plan),
    steps.length === 4,
    impactPlanCheckoutIsExact(steps[0]),
    impactPlanGoSetupIsExact(steps[1]),
    impactPlanProjectionStepIsExact(steps[2]),
  ].every(Boolean);
}

function validateCiImpactPlanJob(workflow, jobs, relativePath, findings) {
  const plan = jobs["impact-plan"];
  const expectedOutputs = {
    mode: "${{ steps.plan.outputs.mode }}",
    reason: "${{ steps.plan.outputs.reason }}",
    container: "${{ steps.plan.outputs.container }}",
    dependency: "${{ steps.plan.outputs.dependency }}",
    go: "${{ steps.plan.outputs.go }}",
    release: "${{ steps.plan.outputs.release }}",
    renderer: "${{ steps.plan.outputs.renderer }}",
    renderer_proof: "${{ steps.plan.outputs.renderer_proof }}",
    research: "${{ steps.plan.outputs.research }}",
    site: "${{ steps.plan.outputs.site }}",
    workstation_any: "${{ steps.plan.outputs.workstation_any }}",
    workstation_matrix: "${{ steps.plan.outputs.workstation_matrix }}",
  };
  recordExpectation(
    findings,
    Object.keys(plan?.outputs ?? {}).length === Object.keys(expectedOutputs).length
      && propertiesMatch(plan?.outputs, expectedOutputs),
    `${relativePath}: impact-plan must expose only the fixed validated Go projection`,
  );
  recordExpectation(
    findings,
    impactPlanJobRunsExactProjection(workflow, plan),
    `${relativePath}: pull requests and comparable main pushes must use exact impact diffs, while unavailable push ancestry and manual runs must fail closed`,
  );
  recordExpectation(
    findings,
    impactPlanCommitMessageStepIsExact(plan?.steps?.[3]),
    `${relativePath}: impact-plan must refuse tool or model attribution in every commit message that the accepted base does not reach`,
  );
}

const visualComparisonSource = "go -C tooling run ./cmd/20w publication visual-check --root ..";

function visualComparisonStepIsExact(step) {
  return pdfRendererCacheStepIsExact(step, {
    name: "Compare the pinned reader and portal captures",
    env: {
      CGO_ENABLED: "0", GOOS: "linux", GOARCH: "amd64", GOENV: "off", GOWORK: "off",
      GOTOOLCHAIN: "local", GOFLAGS: "-mod=readonly", GOPROXY: "off", GOSUMDB: "off",
    },
    run: visualComparisonSource,
  });
}

function visualComparisonStepsAreExact(steps) {
  if (!Array.isArray(steps)) return false;
  const comparisonName = "Compare the pinned reader and portal captures";
  const matches = steps.filter((step) => step?.name === comparisonName);
  const index = steps.findIndex((step) => step?.name === comparisonName);
  return matches.length === 1 && visualComparisonStepIsExact(matches[0])
    && steps.filter((step) => step?.run === visualComparisonSource).length === 1
    && pdfRendererCacheStepIsExact(steps[index - 1], {
      name: "Download locked Go modules",
      run: "go -C tooling mod download",
    });
}

// Decision 0128: every full plan and site or renderer impact runs the
// screenshot comparison, and no step may continue on error.
function validateCiVisualBaselinesJob(jobs, relativePath, findings) {
  const job = jobs["visual-baselines"];
  recordExpectation(
    findings,
    job?.needs === "impact-plan"
      && job?.if
        === "needs.impact-plan.outputs.mode == 'full' || (needs.impact-plan.outputs.mode == 'impact' && (needs.impact-plan.outputs.site == 'true' || needs.impact-plan.outputs.renderer == 'true'))"
      && continueOnErrorIsDisabled(job)
      && job?.defaults === undefined
      && (job.steps ?? []).every(continueOnErrorIsDisabled),
    `${relativePath}: visual-baselines must run for full plans or site or renderer impact and fail closed`,
  );
  recordExpectation(
    findings,
    visualComparisonStepsAreExact(job?.steps),
    `${relativePath}: visual-baselines must unconditionally download locked Go modules immediately before exactly one pinned comparison`,
  );
}

function validateCiImpactLaneJobs(jobs, relativePath, findings) {
  const impactMode = "needs.impact-plan.outputs.mode == 'impact'";
  validateCiVisualBaselinesJob(jobs, relativePath, findings);
  recordExpectation(
    findings,
    jobs["quality-full"]?.if === "needs.impact-plan.outputs.mode == 'full'",
    `${relativePath}: quality-full must run only for full plans`,
  );
  recordExpectation(
    findings,
    jobs["impact-common"]?.if
      === "needs.impact-plan.outputs.mode == 'full' || needs.impact-plan.outputs.mode == 'impact'",
    `${relativePath}: impact-common must run for full plans or every impact plan`,
  );
  const impactLanes = [
    ["lane-go", "go"],
    ["lane-release", "release"],
    ["lane-research", "research"],
    ["lane-site", "site"],
    ["lane-site-browser", "site"],
  ];
  for (const [jobName, selector] of impactLanes) {
    recordExpectation(
      findings,
      jobs[jobName]?.if
        === `needs.impact-plan.outputs.mode == 'full' || (${impactMode} && needs.impact-plan.outputs.${selector} == 'true')`,
      `${relativePath}: ${jobName} must run for full plans or its fixed selector`,
    );
  }
  // Native Go lanes also run in full plans, which shared-authority changes
  // select even when Go changed (Decision 0103).
  for (const jobName of ["lane-go-windows", "lane-go-macos"]) {
    recordExpectation(
      findings,
      jobs[jobName]?.if
        === `needs.impact-plan.outputs.mode == 'full' || (${impactMode} && needs.impact-plan.outputs.go == 'true')`,
      `${relativePath}: ${jobName} must run for full plans or its fixed Go selector`,
    );
  }
  recordExpectation(
    findings,
    jobs["container-smoke"]?.if
      === "needs.impact-plan.outputs.mode == 'full' || needs.impact-plan.outputs.container == 'true'",
    `${relativePath}: container-smoke must run for full plans or its fixed selector`,
  );
  const dependency = jobs["dependency-review"];
  recordExpectation(
    findings,
    dependency?.needs === "impact-plan"
      && dependency?.if
        === "github.event_name == 'pull_request' && (needs.impact-plan.outputs.mode == 'full' || needs.impact-plan.outputs.dependency == 'true')"
      && continueOnErrorIsDisabled(dependency)
      && (dependency?.steps ?? []).every(continueOnErrorIsDisabled),
    `${relativePath}: dependency review must run only for full pull requests or its fixed impact selector and must fail closed`,
  );
}

function workstationJobsUseBoundedMatrix(core, artifacts, workstationCondition) {
  const matrix = artifacts?.strategy?.matrix;
  return [
    core?.if === workstationCondition,
    artifacts?.if === workstationCondition,
    artifacts?.strategy?.["fail-fast"] === false,
    artifacts?.strategy?.["max-parallel"] === 8,
    Object.keys(matrix ?? {}).length === 1,
    matrix?.include
      === "${{ fromJSON(needs.impact-plan.outputs.workstation_matrix) }}",
  ].every(Boolean);
}

function workstationJobsFailClosed(core, artifacts) {
  return [
    continueOnErrorIsDisabled(core),
    continueOnErrorIsDisabled(artifacts),
    (core?.steps ?? []).every(continueOnErrorIsDisabled),
    (artifacts?.steps ?? []).every(continueOnErrorIsDisabled),
  ].every(Boolean);
}

function workstationDispatchIsExact(step) {
  return [
    step?.if === undefined,
    Object.keys(step?.env ?? {}).length === 1,
    step?.env?.SCRIPTS === "${{ matrix.scripts }}",
    String(step?.run ?? "").trim() === "node scripts/run-workstation-scripts.mjs",
  ].every(Boolean);
}

function validateCiImpactWorkstationJobs(jobs, relativePath, findings) {
  const workstationCondition = "needs.impact-plan.outputs.workstation_any == 'true'";
  const core = jobs["workstation-core"];
  const artifacts = jobs["workstation-artifacts"];
  recordExpectation(
    findings,
    workstationJobsUseBoundedMatrix(core, artifacts, workstationCondition),
    `${relativePath}: an empty workstation matrix must skip both workstation jobs and selected tests must use the bounded eight-concurrent-job matrix`,
  );
  const artifactStep = (artifacts?.steps ?? []).find((step) => (
    step?.name === "Run the allowlisted artifact test script"
  ));
  const coreStep = (core?.steps ?? []).find((step) => (
    step?.name === "Validate the workstation inventory and core"
  ));
  recordExpectation(
    findings,
    workstationJobsFailClosed(core, artifacts),
    `${relativePath}: workstation core, setup, and shard execution must fail closed`,
  );
  recordExpectation(
    findings,
    coreStep?.if === undefined
      && coreStep?.run?.trim()
        === "npm run validate:workstation && npm run test:workstation:core",
    `${relativePath}: workstation core must run its complete authority step unconditionally`,
  );
  recordExpectation(
    findings,
    workstationDispatchIsExact(artifactStep),
    `${relativePath}: workstation matrix execution must quote the Go-projected script without a second dispatch table`,
  );
  const pythonSteps = (artifacts?.steps ?? []).filter((step) => (
    step?.uses?.startsWith("actions/setup-python@")
      || String(step?.run ?? "").includes("requirements-ci.txt")
  ));
  recordExpectation(
    findings,
    pythonSteps.length === 2
      && pythonSteps.every((step) => (
        step.if === "contains(format(' {0}', matrix.scripts), ' test:workstation:fixture-019:shard-')"
      )),
    `${relativePath}: only Fixture 019 may provision the locked scientific runtime in the artifact matrix`,
  );
}

const ciImpactSuccessExpectedNeeds = [
  "impact-plan",
  "quality-full",
  "impact-common",
  "lane-go",
  "lane-go-windows",
  "lane-go-macos",
  "lane-release",
  "pdf-renderer-reproducibility",
  "lane-research",
  "lane-site",
  "lane-site-browser",
  "visual-baselines",
  "workstation-core",
  "workstation-artifacts",
  "container-smoke",
  "dependency-review",
  "secret-scan",
  "merge-group-api",
];

const ciImpactSuccessExpectedEnvironment = {
  EVENT_NAME: "${{ github.event_name }}",
  MODE: "${{ needs.impact-plan.outputs.mode }}",
  SELECT_CONTAINER: "${{ needs.impact-plan.outputs.container }}",
  SELECT_DEPENDENCY: "${{ needs.impact-plan.outputs.dependency }}",
  SELECT_GO: "${{ needs.impact-plan.outputs.go }}",
  SELECT_RELEASE: "${{ needs.impact-plan.outputs.release }}",
  SELECT_RENDERER: "${{ needs.impact-plan.outputs.renderer }}",
  SELECT_RESEARCH: "${{ needs.impact-plan.outputs.research }}",
  SELECT_SITE: "${{ needs.impact-plan.outputs.site }}",
  SELECT_WORKSTATION: "${{ needs.impact-plan.outputs.workstation_any }}",
  RESULT_PLAN: "${{ needs.impact-plan.result }}",
  RESULT_QUALITY_FULL: "${{ needs.quality-full.result }}",
  RESULT_IMPACT_COMMON: "${{ needs.impact-common.result }}",
  RESULT_GO: "${{ needs.lane-go.result }}",
  RESULT_GO_WINDOWS: "${{ needs.lane-go-windows.result }}",
  RESULT_GO_MACOS: "${{ needs.lane-go-macos.result }}",
  RESULT_RELEASE: "${{ needs.lane-release.result }}",
  RESULT_RENDERER: "${{ needs.pdf-renderer-reproducibility.result }}",
  RESULT_RESEARCH: "${{ needs.lane-research.result }}",
  RESULT_SITE: "${{ needs.lane-site.result }}",
  RESULT_SITE_BROWSER: "${{ needs.lane-site-browser.result }}",
  RESULT_VISUAL: "${{ needs.visual-baselines.result }}",
  RESULT_WORKSTATION_CORE: "${{ needs.workstation-core.result }}",
  RESULT_WORKSTATION_ARTIFACTS: "${{ needs.workstation-artifacts.result }}",
  RESULT_CONTAINER: "${{ needs.container-smoke.result }}",
  RESULT_DEPENDENCY_REVIEW: "${{ needs.dependency-review.result }}",
  RESULT_SECRET_SCAN: "${{ needs.secret-scan.result }}",
  RESULT_MERGE_GROUP_API: "${{ needs.merge-group-api.result }}",
};

function validateCiImpactSuccessNeedsAndEnvironment(success, successStep, relativePath, findings) {
  recordExpectation(
    findings,
    Array.isArray(success?.needs)
      && success.needs.length === ciImpactSuccessExpectedNeeds.length
      && ciImpactSuccessExpectedNeeds.every((job) => success.needs.includes(job)),
    `${relativePath}: ci-success must depend on every full, impact, matrix, container, and PR gate`,
  );
  recordExpectation(
    findings,
    [
      success?.if === "always()",
      continueOnErrorIsDisabled(success),
      successStep?.if === undefined,
      continueOnErrorIsDisabled(successStep),
      Object.keys(successStep?.env ?? {}).length === Object.keys(ciImpactSuccessExpectedEnvironment).length,
      propertiesMatch(successStep?.env, ciImpactSuccessExpectedEnvironment),
    ].every(Boolean),
    `${relativePath}: ci-success must unconditionally inspect the exact fail-closed state vector`,
  );
}

// Exact occurrence counts: full and impact cases each name these lines a
// fixed number of times. The tests cover the visual-baselines and pdf-renderer
// lines.
// Test: scripts/engineering-policy.test.mjs
// "CI success pins visual needs, result and exactly one check per mode"
// Test: scripts/engineering-policy.test.mjs
// "CI selected-lane aggregation and artifact dispatch fail closed"
const ciImpactSuccessLineCounts = Object.freeze([
  ['require_state visual-baselines "$RESULT_VISUAL" success', 1],
  ['require_selection visual-baselines "$RESULT_VISUAL" "$visual_selected"', 1],
  ['require_selection pdf-renderer-reproducibility "$RESULT_RENDERER" "$SELECT_RENDERER"', 2],
  ['require_selection dependency-review "$RESULT_DEPENDENCY_REVIEW" "$SELECT_DEPENDENCY"', 1],
  ['require_state dependency-review "$RESULT_DEPENDENCY_REVIEW" skipped', 2],
  ['require_state secret-scan "$RESULT_SECRET_SCAN" success\n', 1],
  ['require_state impact-common "$RESULT_IMPACT_COMMON" success', 2],
  ['require_state lane-go "$RESULT_GO" success', 1],
  ['require_state lane-release "$RESULT_RELEASE" success', 1],
  ['require_state lane-research "$RESULT_RESEARCH" success', 1],
  ['require_state lane-site "$RESULT_SITE" success', 1],
  ['require_state lane-site-browser "$RESULT_SITE_BROWSER" success', 1],
]);

const ciImpactVisualSelectionSource = [
  '    for selector in "$SELECT_SITE" "$SELECT_RENDERER"; do',
  '      case "$selector" in',
  '        true|false) ;;',
  '        *) echo "::error::visual-baselines selector is malformed: $selector"; exit 1 ;;',
  '      esac',
  '    done',
  '    visual_selected=false',
  '    if [[ "$SELECT_SITE" == "true" || "$SELECT_RENDERER" == "true" ]]; then',
  '      visual_selected=true',
  '    fi',
  '    require_selection visual-baselines "$RESULT_VISUAL" "$visual_selected"',
].join("\n");

const ciMergeGroupApiSelectionSource = [
  'if [[ "$EVENT_NAME" == "merge_group" ]]; then',
  '  require_state merge-group-api "$RESULT_MERGE_GROUP_API" success',
  "else",
  '  require_state merge-group-api "$RESULT_MERGE_GROUP_API" skipped',
  "fi\n",
].join("\n");

function validateCiImpactSuccessScript(successSource, relativePath, findings) {
  recordExpectation(
    findings,
    stringIncludesAll(successSource, [
      'require_state visual-baselines "$RESULT_VISUAL" success',
      ciImpactVisualSelectionSource,
      'require_state impact-plan "$RESULT_PLAN" success',
      'require_state dependency-review "$RESULT_DEPENDENCY_REVIEW" success',
      'require_state quality-full "$RESULT_QUALITY_FULL" success',
      'require_state workstation-core "$RESULT_WORKSTATION_CORE" success',
      'require_state workstation-artifacts "$RESULT_WORKSTATION_ARTIFACTS" success',
      'require_state impact-common "$RESULT_IMPACT_COMMON" success',
      'require_selection lane-go "$RESULT_GO" "$SELECT_GO"',
      'require_selection lane-go-windows "$RESULT_GO_WINDOWS" "$SELECT_GO"',
      'require_selection lane-go-macos "$RESULT_GO_MACOS" "$SELECT_GO"',
      'require_state lane-go-windows "$RESULT_GO_WINDOWS" success',
      'require_state lane-go-macos "$RESULT_GO_MACOS" success',
      'require_selection lane-release "$RESULT_RELEASE" "$SELECT_RELEASE"',
      'require_selection pdf-renderer-reproducibility "$RESULT_RENDERER" "$SELECT_RENDERER"',
      'require_selection lane-research "$RESULT_RESEARCH" "$SELECT_RESEARCH"',
      'require_selection lane-site "$RESULT_SITE" "$SELECT_SITE"',
      'require_selection lane-site-browser "$RESULT_SITE_BROWSER" "$SELECT_SITE"',
      'require_selection workstation-core "$RESULT_WORKSTATION_CORE" "$SELECT_WORKSTATION"',
      'require_selection workstation-artifacts "$RESULT_WORKSTATION_ARTIFACTS" "$SELECT_WORKSTATION"',
      'require_selection container-smoke "$RESULT_CONTAINER" "$SELECT_CONTAINER"',
      'require_selection dependency-review "$RESULT_DEPENDENCY_REVIEW" "$SELECT_DEPENDENCY"',
      'if [[ "$EVENT_NAME" != "pull_request" && "$EVENT_NAME" != "push" && "$EVENT_NAME" != "merge_group" ]]; then\n      echo "::error::impact mode is allowed only for pull requests, pushes, and merge groups"\n      exit 1\n    fi',
      'if [[ "$EVENT_NAME" == "pull_request" ]]; then\n      require_selection dependency-review "$RESULT_DEPENDENCY_REVIEW" "$SELECT_DEPENDENCY"\n    else\n      require_state dependency-review "$RESULT_DEPENDENCY_REVIEW" skipped\n    fi',
      '"$SELECT_CONTAINER" "$SELECT_DEPENDENCY" "$SELECT_GO"',
      'full plan exposed a non-false semantic selector: $selector',
      "full plan did not expose its closed workstation matrix",
      'false) require_state "$gate" "$actual" skipped ;;',
      '*) echo "::error::$gate selector is malformed: $selected"; exit 1 ;;',
    ])
      && ciImpactSuccessLineCounts.every(([line, count]) => (
        countOccurrences(successSource, line) === count
      ))
      && String(successSource ?? "").includes(
        'require_state impact-plan "$RESULT_PLAN" success\nrequire_state secret-scan "$RESULT_SECRET_SCAN" success\n'
          + ciMergeGroupApiSelectionSource,
      )
      && String(successSource ?? "").includes([
        'for selector in "$SELECT_CONTAINER" "$SELECT_DEPENDENCY" "$SELECT_GO" "$SELECT_RELEASE" \\',
        '      "$SELECT_RESEARCH" "$SELECT_SITE"; do',
      ].join("\n")),
    `${relativePath}: ci-success must reject unexpected states and any skipped selected lane`,
  );
}

const ciSecretScanCommand = "go tool gitleaks git --no-banner --redact --ignore-gitleaks-allow"
  + " --timeout 300 --exit-code 1 --log-opts=HEAD ../..";

function validateCiSecretScanJob(jobs, relativePath, findings) {
  const job = jobs["secret-scan"];
  const steps = job?.steps ?? [];
  const [checkout, go, canary, scan] = steps;
  recordExpectation(
    findings,
    [
      job?.if === undefined,
      job?.needs === undefined,
      Number.isInteger(job?.["timeout-minutes"]) && job["timeout-minutes"] <= 30,
      Object.keys(job?.permissions ?? {}).length === 1 && job?.permissions?.contents === "read",
      continueOnErrorIsDisabled(job),
      steps.length === 4,
      steps.every((step) => continueOnErrorIsDisabled(step) && step?.if === undefined),
      String(checkout?.uses ?? "").startsWith("actions/checkout@"),
      checkout?.with?.["fetch-depth"] === 0,
      checkout?.with?.["persist-credentials"] === false,
      String(go?.uses ?? "").startsWith("actions/setup-go@"),
      go?.with?.["go-version-file"] === "tooling/go.mod",
      canary?.run === "go -C tooling run ./cmd/20w security gitleaks-canary --root ..",
      canary?.["working-directory"] === undefined,
      scan?.["working-directory"] === "tooling/tools",
      scan?.run === ciSecretScanCommand,
    ].every(Boolean),
    `${relativePath}: secret-scan must prove the pinned gitleaks on a planted secret, then scan the full history reachable from HEAD and fail closed`,
  );
}

// The engine-written Go API workflow has no merge-group base, so this job
// supplies it. An empty base would select the newest release tag instead.
const ciMergeGroupApiCommand = 'go run tools/apicompat/gate/main.go -base="${BASE_SHA:?the merge group names no base commit}"';

function validateCiMergeGroupApiJob(jobs, relativePath, findings) {
  const job = jobs["merge-group-api"];
  const steps = job?.steps ?? [];
  const [checkout, go, gate] = steps;
  recordExpectation(
    findings,
    [
      Object.keys(job ?? {}).sort().join() === "if,name,permissions,runs-on,steps,timeout-minutes",
      job?.name === "Merge-group Go API",
      job?.if === "github.event_name == 'merge_group'",
      job?.needs === undefined,
      Object.keys(job?.permissions ?? {}).length === 1 && job?.permissions?.contents === "read",
      continueOnErrorIsDisabled(job),
      steps.length === 3,
      steps.every((step) => continueOnErrorIsDisabled(step) && step?.if === undefined),
      String(checkout?.uses ?? "").startsWith("actions/checkout@"),
      checkout?.with?.["fetch-depth"] === 0,
      checkout?.with?.["persist-credentials"] === false,
      Object.keys(checkout?.with ?? {}).length === 2,
      String(go?.uses ?? "").startsWith("actions/setup-go@"),
      Object.keys(gate?.env ?? {}).sort().join() === "BASE_SHA,GOTOOLCHAIN,TMPDIR",
      gate?.env?.BASE_SHA === "${{ github.event.merge_group.base_sha }}",
      gate?.["working-directory"] === undefined && gate?.shell === undefined,
      gate?.run === ciMergeGroupApiCommand,
    ].every(Boolean),
    `${relativePath}: merge-group-api must compare the Go API of a merge group with its base commit`,
  );
}

function validateCiImpactSuccessJob(jobs, relativePath, findings) {
  const success = jobs["ci-success"];
  const successStep = success?.steps?.find((step) => (
    step?.name === "Require every expected gate state"
  ));
  validateCiImpactSuccessNeedsAndEnvironment(success, successStep, relativePath, findings);
  validateCiImpactSuccessScript(successStep?.run, relativePath, findings);
}

export function validateCiImpactWorkflowObject(
  workflow,
  relativePath = ".github/workflows/ci.yml",
) {
  const findings = [];
  const trigger = workflow?.on;
  const pullRequest = trigger?.pull_request;
  const expectedTypes = ["opened", "synchronize", "reopened", "ready_for_review"];
  recordExpectation(
    findings,
    Object.keys(trigger ?? {}).length === 4
      && mergeGroupTriggerIsExact(trigger?.merge_group)
      && Array.isArray(trigger?.push?.branches)
      && trigger.push.branches.length === 1
      && trigger.push.branches[0] === "main"
      && Object.keys(trigger?.push ?? {}).length === 1
      && Array.isArray(pullRequest?.branches)
      && pullRequest.branches.length === 1
      && pullRequest.branches[0] === "main"
      && Array.isArray(pullRequest?.types)
      && pullRequest.types.length === expectedTypes.length
      && expectedTypes.every((type) => pullRequest.types.includes(type))
      && Object.keys(pullRequest ?? {}).length === 2
      && Object.prototype.hasOwnProperty.call(trigger ?? {}, "workflow_dispatch"),
    `${relativePath}: CI must run on main pushes, merge groups, manual dispatches, pull-request code updates, and ready_for_review`,
  );
  const jobs = workflow?.jobs ?? {};
  recordExpectation(
    findings,
    !Object.prototype.hasOwnProperty.call(jobs, "pr-title"),
    `${relativePath}: CI must delegate PR title validation to the standalone required workflow`,
  );
  validateCiImpactPlanJob(workflow, jobs, relativePath, findings);
  validateCiImpactLaneJobs(jobs, relativePath, findings);
  validateCiImpactWorkstationJobs(jobs, relativePath, findings);
  validateCiSecretScanJob(jobs, relativePath, findings);
  validateCiMergeGroupApiJob(jobs, relativePath, findings);
  validateCiImpactSuccessJob(jobs, relativePath, findings);
  return findings;
}

function codeQlRequiredLaneIsExact(job) {
  return (
    job?.needs === undefined
    && job?.if === undefined
    && continueOnErrorIsDisabled(job)
    && (job?.steps ?? []).every(continueOnErrorIsDisabled)
  );
}

function codeQlStepIsExact(step, name, action, expectedWith) {
  return (
    step?.name === name
    && actionUses(step, action)
    && Object.keys(step ?? {}).every((key) => ["name", "uses", "with"].includes(key))
    && Object.keys(step?.with ?? {}).length === Object.keys(expectedWith).length
    && propertiesMatch(step?.with, expectedWith)
    && step?.if === undefined
    && step?.shell === undefined
    && continueOnErrorIsDisabled(step)
  );
}

/**
 * Accepts a CodeQL job object pinning ubuntu-26.04, a 5-minute timeout, exact step count, permissions for contents:read, security-events:write, and actions:read, and no external needs, defaults, or container.
 * @param {object} job - CodeQL job object to validate.
 * @param {string} name - Expected display name of the job.
 * @param {number} expectedStepCount - Expected number of steps in the job.
 * @returns {boolean} True if the CodeQL job boundary matches policy exactly.
 */
function codeQlJobBoundaryIsExact(job, name, expectedStepCount) {
  return (
    job?.name === name
    && job?.needs === undefined
    && job?.if === undefined
    && job?.["runs-on"] === "ubuntu-26.04"
    && job?.["timeout-minutes"] === 5
    && Object.keys(job?.permissions ?? {}).length === 3
    && propertiesMatch(job?.permissions, {
      contents: "read",
      "security-events": "write",
      actions: "read",
    })
    && continueOnErrorIsDisabled(job)
    && job?.defaults === undefined
    && job?.container === undefined
    && job?.services === undefined
    && Array.isArray(job?.steps)
    && job.steps.length === expectedStepCount
    && Object.keys(job ?? {}).every((key) => [
      "name", "runs-on", "timeout-minutes", "permissions", "steps",
    ].includes(key))
  );
}

function javaScriptCodeQlJobIsExact(job) {
  const steps = job?.steps ?? [];
  return (
    codeQlJobBoundaryIsExact(job, "JavaScript and TypeScript analysis", 3)
    && codeQlStepIsExact(steps[0], "Check out canonical source", "actions/checkout", {
      "persist-credentials": false,
    })
    && codeQlStepIsExact(steps[1], "Initialize CodeQL", "github/codeql-action/init", {
      languages: "javascript-typescript",
      queries: "security-extended,security-and-quality",
    })
    && codeQlStepIsExact(steps[2], "Analyze", "github/codeql-action/analyze", {
      category: "/language:javascript-typescript",
    })
  );
}

function goCodeQlJobIsExact(job) {
  const steps = job?.steps ?? [];
  return (
    codeQlJobBoundaryIsExact(job, "Go analysis", 4)
    && codeQlStepIsExact(steps[0], "Check out canonical source", "actions/checkout", {
      "persist-credentials": false,
    })
    && codeQlStepIsExact(steps[1], "Use Go 1.27", "actions/setup-go", {
      "go-version-file": "tooling/go.mod",
      cache: false,
    })
    && codeQlStepIsExact(steps[2], "Initialize CodeQL", "github/codeql-action/init", {
      languages: "go",
      "build-mode": "autobuild",
      queries: "security-extended,security-and-quality",
    })
    && codeQlStepIsExact(steps[3], "Analyze", "github/codeql-action/analyze", {
      category: "/language:go",
    })
  );
}

export function validateCodeQlImpactWorkflowObject(
  workflow,
  relativePath = ".github/workflows/codeql.yml",
) {
  const findings = [];
  const jobs = workflow?.jobs ?? {};
  recordExpectation(
    findings,
    jobs["impact-plan"] === undefined
      && codeQlRequiredLaneIsExact(jobs.analyze)
      && codeQlRequiredLaneIsExact(jobs["analyze-go"]),
    `${relativePath}: both configured CodeQL languages must run on every protected commit`,
  );
  recordExpectation(
    findings,
    javaScriptCodeQlJobIsExact(jobs.analyze),
    `${relativePath}: JavaScript and TypeScript CodeQL must keep its exact fail-closed initialization and analysis boundary`,
  );
  return findings;
}

export function validateGoCodeQlWorkflowObject(
  workflow,
  relativePath = ".github/workflows/codeql.yml",
) {
  const findings = validateUncachedGoJobs(workflow, relativePath);
  const steps = workflow?.jobs?.["analyze-go"]?.steps ?? [];
  const initialize = steps.find((step) => step?.uses?.startsWith("github/codeql-action/init@"));
  const analyze = steps.find((step) => step?.uses?.startsWith("github/codeql-action/analyze@"));
  if (initialize?.with?.languages !== "go" || initialize?.with?.["build-mode"] !== "autobuild") {
    findings.push(`${relativePath}: analyze-go must initialize CodeQL autobuild for Go`);
  }
  if (analyze?.with?.category !== "/language:go") {
    findings.push(`${relativePath}: analyze-go must publish the /language:go category`);
  }
  if (!goCodeQlJobIsExact(workflow?.jobs?.["analyze-go"])) {
    findings.push(`${relativePath}: Go CodeQL must keep its exact fail-closed initialization and analysis boundary`);
  }
  return findings;
}

function repositoryMetadataTriggerIsExact(trigger) {
  const push = trigger?.push;
  const issues = trigger?.issues;
  return (
    Object.keys(trigger ?? {}).length === 3
    && Array.isArray(issues?.types)
    && issues.types.length === 2
    && ["closed", "reopened"].every((type) => issues.types.includes(type))
    && Object.keys(issues ?? {}).length === 1
    && arrayIncludes(push?.branches, "main")
    && arrayIncludes(push?.paths, ".github/labels.json")
    && arrayIncludes(push?.paths, ".github/milestones.json")
    && arrayIncludes(push?.paths, ".github/issue-milestones.json")
    && arrayIncludes(push?.paths, "tooling/cmd/20w/github_issue_lifecycle.go")
    && arrayIncludes(push?.paths, "tooling/cmd/20w/github_pr_metadata.go")
    && arrayIncludes(push?.paths, "tooling/internal/githubapi/**")
    && arrayIncludes(push?.paths, "tooling/internal/githubissuelifecycle/**")
    && arrayIncludes(push?.paths, "tooling/internal/githubprmetadata/**")
    && Object.prototype.hasOwnProperty.call(trigger ?? {}, "workflow_dispatch")
  );
}

function repositoryMetadataPermissionsAreExact(job) {
  return (
    propertiesMatch(job?.permissions, {
      contents: "read", issues: "write", "pull-requests": "write",
    })
    && Object.keys(job?.permissions ?? {}).length === 3
  );
}

function repositoryMetadataExecutionIsBounded(workflow, job) {
  const steps = job?.steps ?? [];
  const checkout = steps.find((step) => actionUses(step, "actions/checkout"));
  const setup = steps.find((step) => actionUses(step, "actions/setup-go"));
  return (
    workflow?.concurrency?.group === "repository-metadata-sync"
    && workflow?.concurrency?.["cancel-in-progress"] === false
    && workflow?.concurrency?.queue === "max"
    && Object.keys(workflow?.concurrency ?? {}).length === 3
    && job?.if === undefined
    && job?.defaults === undefined
    && job?.container === undefined
    && job?.services === undefined
    && continueOnErrorIsDisabled(job)
    && steps.length === 4
    && steps.every(continueOnErrorIsDisabled)
    && steps.every((step) => step?.shell === undefined)
    && checkout?.if === undefined
    && setup?.if === undefined
  );
}

function repositoryMetadataCommandIsExact(synchronization) {
  return (
    synchronization?.run === 'go -C tooling run ./cmd/20w github sync-metadata --root .. --repository "$GITHUB_REPOSITORY"'
    && synchronization?.if === "github.event_name != 'issues'"
    && synchronization?.shell === undefined
    && synchronization?.env?.GH_TOKEN === "${{ github.token }}"
    && Object.keys(synchronization?.env ?? {}).length === 1
  );
}

function repositoryLifecycleCommandIsExact(synchronization) {
  const expected = [
    "go -C tooling run ./cmd/20w github sync-issue-lifecycle",
    '--root .. --repository "$GITHUB_REPOSITORY"',
    '--issue "$ISSUE_NUMBER" --issue-action "$ISSUE_ACTION"',
  ].join(" ");
  return (
    synchronization?.run === expected
    && synchronization?.if === "github.event_name == 'issues'"
    && synchronization?.shell === undefined
    && propertiesMatch(synchronization?.env, {
      GH_TOKEN: "${{ github.token }}",
      ISSUE_ACTION: "${{ github.event.action }}",
      ISSUE_NUMBER: "${{ github.event.issue.number }}",
    })
    && Object.keys(synchronization?.env ?? {}).length === 3
  );
}

export function validateRepositoryMetadataSyncWorkflowObject(
  workflow,
  relativePath = ".github/workflows/sync-repository-metadata.yml",
) {
  const findings = validateGoRuntimeWorkflowObject(workflow, "sync", relativePath);
  const trigger = workflow?.on;
  if (!repositoryMetadataTriggerIsExact(trigger)) {
    findings.push(`${relativePath}: repository metadata synchronization must run for issue close/reopen events, all three canonical manifests and every owned metadata source on main, and manual repair`);
  }
  const job = workflow?.jobs?.sync;
  if (!repositoryMetadataPermissionsAreExact(job)) {
    findings.push(`${relativePath}: repository metadata synchronization needs only contents:read, issues:write, and pull-requests:write`);
  }
  if (!repositoryMetadataExecutionIsBounded(workflow, job)) {
    findings.push(`${relativePath}: repository metadata synchronization must use GitHub's maximum pending queue without cancellation or failure bypass`);
  }
  const checkout = (job?.steps ?? []).find((step) => actionUses(step, "actions/checkout"));
  if (checkout?.with?.ref !== "refs/heads/main") {
    findings.push(`${relativePath}: manual metadata repair must still check out canonical main`);
  }
  const synchronization = findStepByRunFragment(
    job?.steps ?? [],
    "github sync-metadata --root .. --repository",
  );
  if (!repositoryMetadataCommandIsExact(synchronization)) {
    findings.push(`${relativePath}: the trusted Go command must apply canonical labels, milestones, and mapped issue assignments with the job token`);
  }
  const lifecycle = findStepByRunFragment(
    job?.steps ?? [],
    '--issue "$ISSUE_NUMBER" --issue-action "$ISSUE_ACTION"',
  );
  if (!repositoryLifecycleCommandIsExact(lifecycle)) {
    findings.push(`${relativePath}: closed and reopened issues must pass trusted event identity to the bounded Go lifecycle repair`);
  }
  return findings;
}

function pullRequestMetadataTriggerIsExact(trigger) {
  const pullRequest = trigger?.pull_request;
  const expectedTypes = ["opened", "edited", "synchronize", "reopened", "closed", "ready_for_review"];
  return (
    Object.keys(trigger ?? {}).length === 2
    && mergeGroupTriggerIsExact(trigger?.merge_group)
    && Object.keys(pullRequest ?? {}).length === 1
    && Array.isArray(pullRequest?.types)
    && pullRequest.types.length === expectedTypes.length
    && expectedTypes.every((type) => pullRequest.types.includes(type))
  );
}

function pullRequestLabelerStepIsExact(labeler) {
  return (
    actionUses(labeler, "actions/labeler")
    && labeler?.if === "github.event.action != 'closed' && github.event.pull_request.head.repo.full_name == github.repository"
    && propertiesMatch(labeler?.with, { "sync-labels": true })
    && Object.keys(labeler?.with ?? {}).length === 1
  );
}

function pullRequestTrustedCheckoutIsExact(checkout) {
  return (
    actionUses(checkout, "actions/checkout")
    && checkout?.if === "github.event.pull_request.head.repo.full_name == github.repository"
    && propertiesMatch(checkout?.with, {
      ref: "refs/heads/main",
      "persist-credentials": false,
      "allow-unsafe-pr-checkout": false,
    })
    && Object.keys(checkout?.with ?? {}).length === 3
  );
}

function pullRequestGoSetupIsExact(setup) {
  return (
    actionUses(setup, "actions/setup-go")
    && setup?.if === "github.event.pull_request.head.repo.full_name == github.repository"
    && propertiesMatch(setup?.with, {
      "go-version-file": "tooling/go.mod",
      cache: false,
    })
    && Object.keys(setup?.with ?? {}).length === 2
  );
}

function pullRequestSynchronizationIsExact(synchronization, expectedCommand) {
  return (
    synchronization?.if === "github.event.pull_request.head.repo.full_name == github.repository"
    && synchronization?.run === expectedCommand
    && propertiesMatch(synchronization?.env, {
      GH_TOKEN: "${{ github.token }}",
      PULL_REQUEST: "${{ github.event.pull_request.number }}",
      PULL_REQUEST_ACTION: "${{ github.event.action == 'ready_for_review' && 'synchronize' || github.event.action }}",
      PULL_REQUEST_MERGED: "${{ github.event.pull_request.merged }}",
    })
    && Object.keys(synchronization?.env ?? {}).length === 4
  );
}

function pullRequestForkNoticeStepIsExact(notice, expectedNoticeCommand) {
  return (
    notice?.name === "Report metadata to set by hand"
    && notice?.if === "github.event_name != 'merge_group' && github.event.pull_request.head.repo.full_name != github.repository"
    && notice?.run === expectedNoticeCommand
    && propertiesMatch(notice?.env, {
      PULL_REQUEST: "${{ github.event.pull_request.number }}",
    })
    && Object.keys(notice?.env ?? {}).length === 1
  );
}

function pullRequestMetadataStepsAreExact(steps) {
  if (!Array.isArray(steps) || steps.length !== 6) return false;
  const [decided, labeler, checkout, setup, synchronization, notice] = steps;
  const expectedCommand = [
    "go -C tooling run ./cmd/20w github sync-pr-metadata",
    '--root .. --repository "$GITHUB_REPOSITORY"',
    '--pull-request "$PULL_REQUEST"',
    '--event-action "$PULL_REQUEST_ACTION"',
    '--merged "$PULL_REQUEST_MERGED"',
  ].join(" ");
  const expectedNoticeCommand =
    'echo "::notice::Fork pull request #${PULL_REQUEST} cannot receive automatic metadata writes; set path labels per .github/labeler.yml and milestone per .github/issue-milestones.json by hand."';
  return (
    mergeGroupNoticeStepIsExact(
      decided,
      "The pull-request metadata was applied on the pull request; a merge group has no labels or milestone to write.",
    )
    && pullRequestLabelerStepIsExact(labeler)
    && pullRequestTrustedCheckoutIsExact(checkout)
    && pullRequestGoSetupIsExact(setup)
    && pullRequestSynchronizationIsExact(synchronization, expectedCommand)
    && pullRequestForkNoticeStepIsExact(notice, expectedNoticeCommand)
    && [labeler, checkout, setup, synchronization, notice].every(continueOnErrorIsDisabled)
    && [labeler, checkout, setup, synchronization, notice].every((step) => step?.shell === undefined)
  );
}

function pullRequestMetadataPermissionsAreExact(workflow, job) {
  return (
    Object.keys(workflow?.permissions ?? {}).length === 1
    && workflow?.permissions?.contents === "read"
    && Object.keys(job?.permissions ?? {}).length === 3
    && propertiesMatch(job?.permissions, {
      contents: "read", issues: "write", "pull-requests": "write",
    })
  );
}

/**
 * Accepts a workflow and job object pinning pull-request metadata to ubuntu-26.04, a 5-minute timeout, disabled continue-on-error, and serialized per-PR concurrency with cancel-in-progress false and queue max.
 * @param {object} workflow - Workflow object defining concurrency controls.
 * @param {object} job - Pull request metadata job object to validate.
 * @returns {boolean} True if the metadata job boundary matches policy exactly.
 */
function pullRequestMetadataBoundaryIsExact(workflow, job) {
  return (
    job?.["runs-on"] === "ubuntu-26.04"
    && job?.["timeout-minutes"] === 5
    && job?.if === undefined
    && continueOnErrorIsDisabled(job)
    && workflow?.concurrency?.group === "${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}"
    && workflow?.concurrency?.["cancel-in-progress"] === false
    && workflow?.concurrency?.queue === "max"
    && Object.keys(workflow?.concurrency ?? {}).length === 3
  );
}

export function validatePullRequestMetadataWorkflowObject(
  workflow,
  relativePath = ".github/workflows/labeler.yml",
) {
  const findings = [];
  if (!pullRequestMetadataTriggerIsExact(workflow?.on)) {
    findings.push(`${relativePath}: pull_request types for metadata must be opened, edited, synchronize, reopened, closed, and ready_for_review, beside the main merge_group trigger`);
  }
  const job = workflow?.jobs?.label;
  if (!pullRequestMetadataPermissionsAreExact(workflow, job)) {
    findings.push(`${relativePath}: pull-request metadata needs only contents:read, issues:write, and pull-requests:write at job scope`);
  }
  if (!pullRequestMetadataBoundaryIsExact(workflow, job)) {
    findings.push(`${relativePath}: pull-request metadata must keep its bounded hosted runner and maximum per-pull-request pending queue`);
  }
  if (!pullRequestMetadataStepsAreExact(job?.steps)) {
    findings.push(`${relativePath}: pull-request metadata must skip path labeling on close, check out only trusted main, build without a cache, and run the exact bounded Go projection and lifecycle cleanup`);
  }
  return findings;
}

function validateReleaseRefSource(source, relativePath) {
  const findings = [];
  const expectations = [
    [
      source.includes("git show-ref --verify --quiet refs/remotes/origin/main"),
      `${relativePath}: release-ref must fail closed when origin/main is unavailable`,
    ],
    [
      source.includes('git merge-base --is-ancestor "$release_commit" refs/remotes/origin/main'),
      `${relativePath}: tagged release commits must be contained in origin/main`,
    ],
    [
      source.includes('git rev-parse "${EVENT_SHA}^{commit}"'),
      `${relativePath}: tag-push releases must bind the triggering event SHA`,
    ],
    [
      source.includes('"$EVENT_REF" != "refs/tags/${RELEASE_TAG}"')
        && source.includes('"$event_commit" != "$release_commit"'),
      `${relativePath}: release runs must bind the exact tag ref and commit`,
    ],
  ];
  for (const [accepted, message] of expectations) {
    if (!accepted) findings.push(message);
  }
  return findings;
}

const exactReleaseTagTest = String.raw`[[ ! "$release_tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.(0|[1-9][0-9]*))?$ ]]`;

function validateRequestedReleaseTag(steps, relativePath) {
  const requested = steps[0];
  const source = requested?.id === "requested-tag" ? requested.run : undefined;
  return typeof source === "string" && source.includes(exactReleaseTagTest)
    ? []
    : [`${relativePath}: the first release step must refuse every tag that is not exactly vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-rc.N`];
}

function findRunStepIndex(steps, fragments) {
  return steps.findIndex((step) => (
    typeof step?.run === "string"
    && fragments.every((fragment) => step.run.includes(fragment))
  ));
}

const releasePDFRenderStepName = "Render the immutable tag-bound book";
const releasePDFRenderCommand = 'npm run generate:book-pdf -- --ref "$RELEASE_TAG" --revision "$RELEASE_COMMIT"';

function releasePDFRenderStepIndex(steps) {
  const named = steps
    .map((step, index) => ({ index, step }))
    .filter(({ step }) => step?.name === releasePDFRenderStepName);
  if (named.length !== 1) return -1;
  const { index, step } = named[0];
  return step?.run?.trim() === releasePDFRenderCommand
    && step?.if === undefined
    && continueOnErrorIsDisabled(step)
    && Object.keys(step?.env ?? {}).length === 2
    && step.env.RELEASE_COMMIT === "${{ steps.release-ref.outputs.commit }}"
    && step.env.RELEASE_TAG === "${{ steps.release-ref.outputs.tag }}"
    ? index
    : -1;
}

function releaseVerificationStepIndices(steps) {
  return {
    binary: findRunStepIndex(steps, ["go -C tooling run ./cmd/build-release"]),
    execute: findRunStepIndex(steps, [
      "./build/release-inputs/20w-linux-amd64 version --json",
      "experiment release-plan --root .. --json",
    ]),
    prepare: findRunStepIndex(steps, ['npm run prepare:release -- --tag "$RELEASE_TAG"']),
    render: releasePDFRenderStepIndex(steps),
  };
}

function validateReleasePDFBuilder(steps, indices, relativePath, authority) {
  const findings = [];
  const setup = findStepByName(steps, "Set up the locked PDF Docker Buildx client");
  const setupPosition = stepPosition(steps, "Set up the locked PDF Docker Buildx client");
  const gatePosition = stepPosition(steps, "Run the full repository gate");
  recordExpectation(
    findings,
    indices.render >= 0,
    `${relativePath}: release PDF render must use its exact reviewed step, verified tag and commit outputs, and bounded command without a failure bypass`,
  );
  recordExpectation(
    findings,
    actionUses(setup, "docker/setup-buildx-action")
      && propertiesMatch(setup?.with, {
        version: authority.buildx.version,
        "driver-opts": authority.buildx.buildkit,
      })
      && gatePosition >= 0
      && setupPosition > gatePosition
      && indices.render > setupPosition,
    `${relativePath}: tag-bound PDF rendering must provision the locked Buildx client and BuildKit image after the source gate`,
  );
  return findings;
}

function validateNativeReleaseBuild(steps, indices, relativePath) {
  const findings = [];
  if (indices.render < 0) {
    findings.push(`${relativePath}: release assets require a tag-bound PDF render`);
  }
  const binaryStep = indices.binary >= 0 ? steps[indices.binary] : undefined;
  if (indices.binary < 0 || indices.binary <= indices.render) {
    findings.push(`${relativePath}: native 20w binaries must be built after the tag-bound PDF render`);
    return findings;
  }
  for (const fragment of [
    'source_timestamp="$(git show -s --format=%cI "$RELEASE_COMMIT")"',
    '--version "$RELEASE_TAG"',
    '--revision "$RELEASE_COMMIT"',
    '--built-at "$source_timestamp"',
    "--output-root ../build/release-inputs",
  ]) {
    if (!binaryStep.run.includes(fragment)) {
      findings.push(`${relativePath}: native binary build must include ${fragment}`);
    }
  }
  if (
    binaryStep.env?.RELEASE_COMMIT !== "${{ steps.release-ref.outputs.commit }}"
    || binaryStep.env?.RELEASE_TAG !== "${{ steps.release-ref.outputs.tag }}"
  ) {
    findings.push(`${relativePath}: native binary build must bind the verified release tag and commit`);
  }
  return findings;
}

// A plain step has a name and a script and nothing else. A condition, shell,
// environment, directory or tolerated failure can each disarm the script, on
// the step as well as on its job. What an earlier step does to the runner is not
// checked here.
function isPlainScriptStep(workflow, jobName, step, script) {
  return typeof step?.run === "string"
    && step.run.trim() === script
    && Object.keys(step).every((key) => key === "name" || key === "run")
    && workflow.defaults === undefined
    && Object.keys(workflow.env ?? {}).every((key) => key === "PRAETOR_REF")
    && ["container", "continue-on-error", "defaults", "env"].every((key) => workflow.jobs[jobName][key] === undefined);
}

function validateReleasePreparation(workflow, steps, indices, relativePath) {
  const findings = [];
  const preparationFollowsBinary = indices.prepare >= 0
    && indices.binary >= 0
    && indices.prepare > indices.binary;
  if (!preparationFollowsBinary) {
    findings.push(`${relativePath}: release preparation must follow the native binary build`);
  } else if (!steps[indices.prepare].run.includes("--additional-assets-root build/release-inputs")) {
    findings.push(`${relativePath}: release preparation must ingest the native binaries as additional assets`);
  }
  const executionFollowsBinary = indices.execute >= 0
    && indices.binary >= 0
    && indices.execute > indices.binary;
  const executionPrecedesPreparation = indices.prepare < 0 || indices.execute < indices.prepare;
  if (!executionFollowsBinary || !executionPrecedesPreparation) {
    findings.push(`${relativePath}: the exercised Linux amd64 binary must validate source and materialize the manifest release plan before asset preparation`);
  } else if (!steps[indices.execute].run.includes(
    "> build/release-inputs/experiment-release-plan.json",
  )) {
    findings.push(`${relativePath}: the release plan redirect must stay inside the repository release-input directory`);
  }
  if (indices.execute >= 0 && !isPlainScriptStep(workflow, "release", steps[indices.execute], releasePlanScript)) {
    findings.push(`${relativePath}: the release plan step must be exactly the reviewed script that compares the image names with the repository`);
  }
  return findings;
}

function releaseInventoryIsChecksumDerived(publication) {
  const inventoryCommand = [
    '"$tool" release asset-inventory \\',
    "  --assets build/release/assets \\",
    '  --phase publication > "$expected_inventory"',
  ].join("\n");
  const remoteLookup = '"$tool" release state \\';
  const assetFetch = '"$tool" release fetch-assets \\';
  if (!stringIncludesAll(publication, [
    "export LC_ALL=C",
    "tool=build/release-tools/20w",
    inventoryCommand,
    'mapfile -t expected_assets < "$expected_inventory"',
    "revalidate_local_assets",
    'local inventory="$comparison_root/local-revalidated.txt"',
    'diff --unified=0 "$expected_inventory" "$inventory"',
    remoteLookup,
    assetFetch,
    '--expected-assets build/release/assets',
    '--release-id "$release_id"',
    '--phase publication',
    '--output "$download_root"',
  ])) return false;
  return !publication.includes("expected_assets=(")
    && !publication.includes("checksum_line_pattern=")
    && !publication.includes("gh api")
    && publication.indexOf(inventoryCommand) < publication.indexOf(remoteLookup);
}

function releasePrereleaseStateIsBound(source) {
  return stringIncludesAll(source?.split("\n").map((line) => line.trim()).join("\n"), [
    "expected_prerelease=false",
    'case "$RELEASE_TAG" in\n*-rc.*) expected_prerelease=true ;;\nesac',
    'if [[ "$release_prerelease" != "$expected_prerelease" ]]; then',
    "release prerelease state does not match the tag",
  ]) && diagnosticImmediatelyExits(source, "release prerelease state does not match the tag");
}

function releaseAssetPublicationIsSafe(publication) {
  const forbiddenMutations = [
    "--clobber", "gh release delete", "gh release delete-asset",
    "gh api", "git push --force",
    "git push --delete", "git tag -d", "git tag -f", "git update-ref",
  ];
  const missingUpload = 'gh release upload "$RELEASE_TAG" "${missing_assets[@]}"';
  const existingVerification = 'verify_complete_remote_assets "$comparison_root/draft-complete"';
  const releaseEdit = 'gh release edit "$RELEASE_TAG"';
  const releaseCreate = 'gh release create "$RELEASE_TAG" "${assets[@]}" "${release_flags[@]}"';
  const newVerification = 'verify_complete_remote_assets "$comparison_root/new-draft-complete"';
  if (!stringIncludesAll(publication, [
    '"$tool" release state \\',
    '--repository "$GITHUB_REPOSITORY"',
    'if [[ "$EVENT_NAME" != "workflow_dispatch"',
    "load_remote_assets",
    'diff --unified=0 "$expected_inventory" "$remote_inventory"',
    '"$tool" release fetch-assets',
    '--release-id "$release_id"',
    '--expected-assets build/release/assets',
    '--phase publication',
    '--output "$download_root"',
    'compare_asset "$name" "$download_root/$name"',
    'expected_sha="$(sha256sum "$expected" | awk \'{print $1}\')"',
    'downloaded_sha="$(sha256sum "$downloaded" | awk \'{print $1}\')"',
    'cmp --silent -- "$expected" "$downloaded"',
    '"$tool" release asset-inventory',
    '--assets "$download_root"',
    '--phase publication',
    'verify_asset_attestation "$download_root/$name"',
    "revalidate_local_assets",
    "remote_by_name",
    'missing_assets+=("build/release/assets/${name}")',
    missingUpload, "verify_complete_remote_assets", releaseEdit, releaseCreate,
    "remote release asset differs from the local asset", "--draft", "--draft=false", "--verify-tag",
    'release_prerelease" != "$expected_prerelease"', 'release_immutable" != "true"',
    'case "$PREFLIGHT_STATE" in', "published)", "exit 0",
  ])) return false;
  if (!releasePrereleaseStateIsBound(publication)
    || !stringIncludesAll(publication, [
      'release_flags=(--prerelease="$expected_prerelease")',
      'if [[ "$expected_prerelease" == "true" ]]; then\n  release_flags+=(--latest=false)\nfi',
    ])) return false;
  if (forbiddenMutations.some((fragment) => publication.includes(fragment))) return false;
  return countOccurrences(publication, "gh release upload") === 1
    && countOccurrences(publication, "revalidate_local_assets") >= 5
    && publication.indexOf(missingUpload) < publication.indexOf(existingVerification)
    && publication.indexOf(existingVerification) < publication.indexOf(releaseEdit)
    && publication.indexOf(releaseCreate) < publication.indexOf(newVerification);
}

function publishedValidationLaneIsReadOnly(publication) {
  if (typeof publication !== "string") return false;
  const lines = publication.split("\n");
  const start = lines.findIndex((line) => line.trim() === "published)");
  const end = lines.findIndex((line, index) => index > start && line.trim() === "exit 0");
  if (start < 0 || end < 0) return false;
  const lane = lines.slice(start, end + 1).join("\n");
  const forbidden = [
    "gh api", "gh release create", "gh release edit",
    "gh release upload", "gh release delete", "git push", "git tag", "docker buildx",
    "docker push", "curl ", "wget ",
  ];
  return stringIncludesAll(lane, [
    '"${verify_tag[@]}"',
    'verify_complete_remote_assets "$comparison_root/published-recheck"',
    "immutable release changed during final validation",
    "exit 0",
  ]) && forbidden.every((fragment) => !lane.includes(fragment));
}

function diagnosticImmediatelyExits(source, diagnostic) {
  if (typeof source !== "string") return false;
  const lines = source.split("\n");
  const diagnosticIndex = lines.findIndex((line) => line.includes(diagnostic));
  if (diagnosticIndex < 0) return false;
  const next = lines.slice(diagnosticIndex + 1).find((line) => line.trim() !== "");
  return next?.trim() === "exit 1";
}

function releasePreflightIsFailClosed(preflight) {
  if (!stringIncludesAll(preflight, [
    "release asset-inventory",
    "--phase source",
    "release verify-tag",
    '--repository "$GITHUB_REPOSITORY"',
    '--commit "$RELEASE_COMMIT"',
    "release compare-publication-manifest",
    "release state \\",
    "release fetch-assets \\",
    '--release-id "$release_id"',
    "--expected-assets ../build/release/assets",
    "--phase source",
    '--output "$existing_root"',
    '--tag "$RELEASE_TAG"',
    '--revision "$RELEASE_COMMIT"',
    "release_state=absent",
    "release_state=draft",
    "release_state=published",
    "release prerelease state does not match the tag",
    "published immutable release assets are incomplete",
    "oci-images.json",
    "release validate-oci-images",
    'cmp --silent -- "$expected" "$downloaded"',
  ])) return false;
  const forbiddenMutations = [
    "gh api",
    "gh release ", "git push", "git tag", "docker buildx", "curl ", "wget ",
  ];
  return releasePrereleaseStateIsBound(preflight)
    && forbiddenMutations.every((fragment) => !preflight.includes(fragment))
    && !preflight.includes("checksum_line_pattern=") && [
    "existing release asset differs from the local asset",
    "published immutable release assets are incomplete",
  ].every((diagnostic) => diagnosticImmediatelyExits(preflight, diagnostic));
}

function releaseFinalComparisonIsFailClosed(publication) {
  return [
    "remote release asset differs from the local asset",
    "remote release assets do not match the checksum-derived inventory",
    "local release asset authority changed before publication mutation",
    "remote release checksum authority changed during verification",
    "published release did not become immutable after five checks",
  ].every((diagnostic) => diagnosticImmediatelyExits(publication, diagnostic));
}

function releaseCandidatesRemainDrafts(preflight, publication) {
  const normalise = (source) => source?.split("\n").map((line) => line.trim()).join("\n");
  const refusal = 'echo "::error::rc releases must remain drafts"\nexit 1\nfi';
  const notice = 'echo "::notice::rc release ${release_id} stays a draft; no DOI is minted"\nexit 0\nfi';
  const guard = 'if [[ "$expected_prerelease" == "true" ]]; then';
  const existingStop = [
    'verify_complete_remote_assets "$comparison_root/draft-complete"',
    'require_draft_state', '"${verify_tag[@]}"', guard, notice,
    'revalidate_local_assets',
    'gh release edit "$RELEASE_TAG" "${release_flags[@]}" \\',
  ].join("\n");
  const newStop = [
    '"${verify_tag[@]}"', guard, 'require_draft_state "$published_id"',
    '"${verify_tag[@]}"', notice, 'revalidate_local_assets',
    'gh release edit "$RELEASE_TAG" "${release_flags[@]}" --verify-tag --draft=false',
  ].join("\n");
  return stringIncludesAll(normalise(preflight), [
    'if [[ "$expected_prerelease" == "true" && "$release_draft" != "true" ]]; then\n' + refusal,
  ]) && stringIncludesAll(normalise(publication), [
    'published)\n' + guard + '\n' + refusal, existingStop, newStop,
  ]) && countOccurrences(publication, "--draft=false") === 2
    && countOccurrences(publication, "wait_for_immutable_publication") === 2
    && publication.indexOf('verify_complete_remote_assets "$comparison_root/new-draft-complete"')
      < publication.indexOf('require_draft_state "$published_id"');
}

function validateImmutableReleaseBoundary(releaseSteps, relativePath, findings) {
  const preparePosition = stepPosition(releaseSteps, "Prepare version-bound release assets");
  const cosignPosition = stepPosition(releaseSteps, "Install the pinned cosign client");
  const preflightPosition = stepPosition(releaseSteps, "Preflight the remote release without mutation");
  const buildxPosition = stepPosition(releaseSteps, "Set up Docker Buildx");
  const preflight = findStepById(releaseSteps, "release-preflight")?.run;
  const publication = findStepByName(
    releaseSteps,
    "Publish or validate the immutable GitHub release",
  )?.run;
  recordExpectation(
    findings,
    releaseCandidatesRemainDrafts(preflight, publication),
    `${relativePath}: rc releases must remain drafts; verified rc paths must exit before publication and published rc preflights must fail`,
  );
  recordExpectation(
    findings,
    preparePosition >= 0 && cosignPosition > preparePosition && preflightPosition === cosignPosition + 1
      && buildxPosition > preflightPosition
      && releasePreflightIsFailClosed(preflight),
    `${relativePath}: existing releases must pass the read-only asset and peeled-tag preflight before publication mutations`,
  );
  recordExpectation(
    findings,
    releaseInventoryIsChecksumDerived(publication),
    `${relativePath}: release asset inventory must derive safe sorted unique basenames from validated SHA256SUMS before remote access`,
  );
  recordExpectation(
    findings,
    releaseAssetPublicationIsSafe(publication)
      && releaseFinalComparisonIsFailClosed(publication)
      && publishedValidationLaneIsReadOnly(publication),
    `${relativePath}: same-tag release assets must use the closed inventory, compare existing bytes, upload only missing files, and never replace or delete`,
  );
  recordExpectation(
    findings,
    countOccurrences(publication, '"${verify_tag[@]}"') >= 5
      && publication?.includes('"$tool" release verify-tag')
      && publication?.includes('--repository "$GITHUB_REPOSITORY"')
      && publication?.includes('gh release create "$RELEASE_TAG" "${assets[@]}" "${release_flags[@]}"')
      && publication?.includes("--draft \\")
      && publication?.includes('gh release edit "$RELEASE_TAG" "${release_flags[@]}" --verify-tag --draft=false')
      && publication?.includes('gh release edit "$RELEASE_TAG" "${release_flags[@]}" \\')
      && publication?.includes("--notes-file build/release/published-release-notes.md")
      && publication?.includes("published release did not become immutable")
      && publication?.includes('release_prerelease" != "$expected_prerelease"'),
    `${relativePath}: release publication must verify the peeled tag and complete draft before immutable publication with tag-derived prerelease state`,
  );
}

function validateOCIImageAuthorityStepOrder(releaseSteps, relativePath, findings) {
  const materialize = findStepByName(releaseSteps, "Materialize the immutable OCI image authority");
  const resolve = findStepById(releaseSteps, "release-images");
  const publicationPosition = stepPosition(
    releaseSteps,
    "Publish or validate the immutable GitHub release",
  );
  const orderedNames = [
    "Bind final release tags to the admitted digests",
    "Prove final image digests are anonymously pullable",
    "Materialize the immutable OCI image authority",
    "Sign the final release checksums",
    "Verify the checksum signature and complete asset inventory",
    "Resolve the immutable OCI image authority",
    "Validate persisted release image identities and tag bindings",
    "Verify persisted image provenance against the tag source",
    "Revalidate persisted image digests anonymously",
    "Attest the complete release asset inventory",
    "Verify the complete release-asset attestations against the tag source",
  ];
  const positions = orderedNames.map((name) => stepPosition(releaseSteps, name));
  recordExpectation(
    findings,
    materialize?.if === releaseMutationGuard
      && stringIncludesAll(materialize?.run, [
        "release write-oci-images", "--tooling-digest", "--fixture-007-digest",
        "--fixture-019-digest", "oci-images.json", "existing-draft-SHA256SUMS",
        "release validate-oci-images",
      ])
      && resolve?.if === undefined
      && stringIncludesAll(resolve?.run, [
        "release validate-oci-images", "--input build/release/assets/oci-images.json",
        "--github-output", '>> "$GITHUB_OUTPUT"',
      ])
      && positions.every((position) => position >= 0)
      && positions.every((position, index) => index === 0 || positions[index - 1] < position)
      && publicationPosition > positions.at(-1),
    `${relativePath}: oci-images.json must become the checksum-bound authority only after final anonymous digest admission`,
  );
}

function validatePersistedOCIImageRevalidation(releaseSteps, relativePath, findings) {
  const persistedIdentity = findStepByName(
    releaseSteps,
    "Validate persisted release image identities and tag bindings",
  );
  const persistedProvenance = findStepByName(
    releaseSteps,
    "Verify persisted image provenance against the tag source",
  );
  const persistedAnonymous = findStepByName(
    releaseSteps,
    "Revalidate persisted image digests anonymously",
  );
  const assetVerification = findStepByName(
    releaseSteps,
    "Verify the complete release-asset attestations against the tag source",
  );
  recordExpectation(
    findings,
    [persistedIdentity, persistedProvenance, persistedAnonymous, assetVerification]
      .every((step) => step && step.if === undefined)
      && stringIncludesAll(persistedIdentity?.run, [
        "release inspect-image", "--require-existing", "persisted_digest=${expected_digest}",
        "fixture-007", "fixture-019", "NO_RESULT",
      ])
      && stringIncludesAll(persistedProvenance?.run, [
        "gh attestation verify", '--source-digest "$RELEASE_COMMIT"',
        '--source-ref "refs/tags/$RELEASE_TAG"',
      ])
      && stringIncludesAll(persistedAnonymous?.run, [
        'printf \'%s\\n\' \'{"auths":{}}\' > "$anonymous_config/config.json"',
        'DOCKER_CONFIG="$anonymous_config" docker pull "$image"',
        "persisted release image", "exit 1",
        'registry_manifest_is_anonymous "$image"',
        'https://ghcr.io/token?scope=repository:${repository}:pull',
        'https://ghcr.io/v2/${repository}/manifests/${digest}',
        "--max-time 30",
      ])
      && ![
        "docker login", "GHCR_TOKEN", "GHCR_USERNAME", "github.token",
      ].some((fragment) => persistedAnonymous?.run?.includes(fragment))
      && persistedAnonymous?.env?.GHCR_TOKEN === undefined
      && persistedAnonymous?.env?.GHCR_USERNAME === undefined
      && diagnosticImmediatelyExits(persistedAnonymous?.run, "persisted release image"),
    `${relativePath}: immutable published reruns must revalidate persisted assets, images, provenance, and anonymous pulls without mutation`,
  );
}

function validateOCIImageAssetBoundary(releaseSteps, relativePath, findings) {
  validateOCIImageAuthorityStepOrder(releaseSteps, relativePath, findings);
  validatePersistedOCIImageRevalidation(releaseSteps, relativePath, findings);
}

function validateReleaseAssetProvenance(workflow, relativePath) {
  const releaseSteps = workflow?.jobs?.release?.steps ?? [];
  const findings = [];
  const preflight = findStepById(releaseSteps, "release-preflight");
  const publication = findStepByName(
    releaseSteps,
    "Publish or validate the immutable GitHub release",
  );
  const attestation = findStepByName(releaseSteps, "Attest the complete release asset inventory");
  if (
    !stringIncludesAll(preflight?.run, [
      "release asset-inventory", "--assets ../build/release/assets", "--phase source",
    ])
    || !stringIncludesAll(publication?.run, [
      '"$tool" release asset-inventory', "--assets build/release/assets", "--phase publication",
    ])
    || !actionUses(attestation, "actions/attest-build-provenance")
    || attestation?.if !== releaseMutationGuard
    || attestation?.with?.["subject-path"] !== "build/release/assets/*"
  ) {
    findings.push(`${relativePath}: checksums and provenance must cover the exact generated release asset directory`);
  }
  const assetVerification = findStepByName(
    releaseSteps,
    "Verify the complete release-asset attestations against the tag source",
  )?.run;
  if (!stringIncludesAll(assetVerification, [
    "gh attestation verify", '--source-digest "$RELEASE_COMMIT"',
    '--source-ref "refs/tags/$RELEASE_TAG"', "for asset in build/release/assets/*; do",
    'verify_asset "$asset"',
  ])) {
    findings.push(`${relativePath}: attached release assets must verify against the exact tag source before publication`);
  }
  validateImmutableReleaseBoundary(releaseSteps, relativePath, findings);
  validateOCIImageAssetBoundary(releaseSteps, relativePath, findings);
  return findings;
}

export function validateReleaseWorkflowObject(
  workflow,
  relativePath = ".github/workflows/release-build.yml",
  authority = loadPinAuthority(defaultRoot).authority,
) {
  const findings = [];
  const releaseRefStep = workflow?.jobs?.release?.steps?.find(
    (step) => step?.id === "release-ref",
  );
  const source = releaseRefStep?.run;
  if (typeof source !== "string") {
    return [`${relativePath}: verify job needs the release-ref ancestry step`];
  }
  findings.push(...validateReleaseRefSource(source, relativePath));
  const steps = workflow?.jobs?.release?.steps ?? [];
  findings.push(...validateRequestedReleaseTag(steps, relativePath));
  const indices = releaseVerificationStepIndices(steps);
  findings.push(...validateReleasePDFBuilder(steps, indices, relativePath, authority));
  findings.push(...validateNativeReleaseBuild(steps, indices, relativePath));
  findings.push(...validateReleasePreparation(workflow, steps, indices, relativePath));
  findings.push(...validateReleaseAssetProvenance(workflow, relativePath));
  return findings;
}

function recordExpectation(findings, accepted, message) {
  if (!accepted) findings.push(message);
}

function arrayIncludes(values, expected) {
  if (!Array.isArray(values)) return false;
  return values.includes(expected);
}

function propertiesMatch(value, expected) {
  if (!value || typeof value !== "object") return false;
  return Object.entries(expected).every(([key, expectedValue]) => (
    value[key] === expectedValue
  ));
}

function actionUses(step, actionName) {
  if (typeof step?.uses !== "string") return false;
  return step.uses.startsWith(`${actionName}@`);
}

function stringIncludesAll(value, fragments) {
  if (typeof value !== "string") return false;
  return fragments.every((fragment) => value.includes(fragment));
}

function continueOnErrorIsDisabled(subject) {
  return subject?.["continue-on-error"] === undefined
    || subject["continue-on-error"] === false;
}

function findStepById(steps, id) {
  return steps.find((step) => step?.id === id);
}

function findStepByName(steps, name) {
  return steps.find((step) => step?.name === name);
}

function findStepByInput(steps, key, value) {
  return steps.find((step) => step?.with?.[key] === value);
}

function findStepByRunFragment(steps, fragment) {
  return steps.find((step) => (
    typeof step?.run === "string" && step.run.includes(fragment)
  ));
}

function findRegistryAttestation(steps, imageName) {
  return steps.find((step) => propertiesMatch(step?.with, {
    "push-to-registry": true,
    "subject-name": imageName,
  }));
}

function countOccurrences(value, fragment) {
  return typeof value === "string" ? value.split(fragment).length - 1 : 0;
}

function validateBuildxSetup(steps, relativePath, authority, findings) {
  const setup = steps.find((step) => actionUses(step, "docker/setup-buildx-action"));
  recordExpectation(
    findings,
    propertiesMatch(setup?.with, {
      version: authority.buildx.version,
      "driver-opts": authority.buildx.buildkit,
    }),
    `${relativePath}: Docker Buildx and BuildKit must use the reviewed version and image digest`,
  );
}

function validateHardenedDockerRuns(source, minimumRuns, relativePath, subject, findings) {
  recordExpectation(
    findings,
    [
      countOccurrences(source, "docker run") >= minimumRuns,
      countOccurrences(source, "--pull never") >= minimumRuns,
      countOccurrences(source, "--network none") >= minimumRuns,
      countOccurrences(source, "--read-only") >= minimumRuns,
      countOccurrences(source, "--cap-drop ALL") >= minimumRuns,
      countOccurrences(source, "--security-opt no-new-privileges") >= minimumRuns,
    ].every(Boolean),
    `${relativePath}: ${subject} must use the bounded offline read-only container profile`,
  );
}

function loadReleaseImageDeclarations(root, findings) {
  const manifestRoot = path.join(root, "experiments", "workstation", "manifests");
  let names;
  try {
    names = fs.readdirSync(manifestRoot).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    findings.push(`experiments/workstation/manifests: cannot read release declarations: ${error.message}`);
    return [];
  }
  const declarations = [];
  for (const name of names) {
    try {
      const manifest = JSON.parse(readText(root, `experiments/workstation/manifests/${name}`));
      if (manifest.distribution?.state === "release-image") {
        declarations.push({ artifact: manifest.artifact, ...manifest.distribution });
      }
    } catch (error) {
      findings.push(`experiments/workstation/manifests/${name}: invalid release declaration: ${error.message}`);
    }
  }
  return declarations;
}

function workflowImageName(artifact) {
  return `ghcr.io/\${{ env.IMAGE_REPOSITORY }}-${artifact}`;
}

function untaggedRegistryOutput(imageName) {
  return `type=registry,name=${imageName},push-by-digest=true,name-canonical=true`;
}

const registryRepositoryDerivation = Object.freeze({
  diagnostic: "repository identity does not lowercase to a bounded OCI owner/name",
  name: "Derive the lowercase registry repository",
  rawImageNames: ["ghcr.io/${GITHUB_REPOSITORY}", "ghcr.io/${{ github.repository }}"],
  runFragments: [
    "set -euo pipefail",
    'image_repository="${GITHUB_REPOSITORY,,}"',
    'if [[ ! "$image_repository" =~ ^[a-z0-9]([a-z0-9._-]{0,99}[a-z0-9])?/[a-z0-9]([a-z0-9._-]{0,99}[a-z0-9])?$ ]]; then',
    'printf \'IMAGE_REPOSITORY=%s\\n\' "$image_repository" >> "$GITHUB_ENV"',
  ],
});

function validateRegistryRepositoryDerivation(steps, relativePath, findings, firstConsumer) {
  const derivation = findStepByName(steps, registryRepositoryDerivation.name);
  const position = stepPosition(steps, registryRepositoryDerivation.name);
  const consumerPosition = stepPosition(steps, firstConsumer);
  recordExpectation(
    findings,
    derivation?.if === undefined
      && derivation?.uses === undefined
      && stringIncludesAll(derivation?.run, registryRepositoryDerivation.runFragments)
      && diagnosticImmediatelyExits(derivation?.run, registryRepositoryDerivation.diagnostic)
      && position >= 0
      && consumerPosition > position,
    `${relativePath}: registry image names must derive from one validated lowercase IMAGE_REPOSITORY before the first image step`,
  );
  const serialized = JSON.stringify(steps);
  recordExpectation(
    findings,
    registryRepositoryDerivation.rawImageNames.every((fragment) => !serialized.includes(fragment)),
    `${relativePath}: registry image names must not interpolate the case-preserving repository identity`,
  );
}

function validateReleaseRepositoryIdentityConsumers(steps, relativePath, findings) {
  const lowercaseRepository = '--repository "$IMAGE_REPOSITORY"';
  const preservedRepository = '--repository "$GITHUB_REPOSITORY"';
  const accepted = [
    ["Preflight the remote release without mutation", 1, 3],
    ["Materialize the immutable OCI image authority", 2, 0],
    ["Resolve the immutable OCI image authority", 1, 0],
    ["Publish or validate the immutable GitHub release", 0, 3],
  ].every(([name, lowercase, preserved]) => {
    const run = findStepByName(steps, name)?.run;
    const manifestCommands = countOccurrences(run, "release write-oci-images")
      + countOccurrences(run, "release validate-oci-images");
    return countOccurrences(run, lowercaseRepository) === lowercase
      && manifestCommands === lowercase
      && countOccurrences(run, preservedRepository) === preserved;
  });
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: OCI image manifests must bind the lowercase IMAGE_REPOSITORY while GitHub release lookups keep the case-preserving repository`,
  );
}

function stepPosition(steps, name) {
  return steps.findIndex((step) => step?.name === name);
}

function validateManifestReleaseImageParity(root, workflow, relativePath, findings) {
  const declarations = loadReleaseImageDeclarations(root, findings);
  const releaseSteps = workflow?.jobs?.release?.steps ?? [];
  const declared = new Set(declarations.map(({ artifact }) => artifact));
  const workflowArtifacts = new Set(
    releaseSteps
      .map((step) => /^build-((?:candidate|fixture)-[0-9]{3})-image$/u.exec(step?.id)?.[1])
      .filter(Boolean),
  );
  recordExpectation(
    findings,
    declared.size > 0
      && declared.size === workflowArtifacts.size
      && [...declared].every((artifact) => workflowArtifacts.has(artifact)),
    `${relativePath}: experiment image build set must exactly match manifest release-image declarations`,
  );
  for (const declaration of declarations) {
    const build = findStepById(releaseSteps, `build-${declaration.artifact}-image`);
    const metadata = findStepById(releaseSteps, `${declaration.artifact}-image-metadata`);
    const expectedContext = declaration.build_context === "closed-go-package"
      ? `build/container-contexts/${declaration.artifact}`
      : ".";
    recordExpectation(
      findings,
      propertiesMatch(build?.with, {
        context: expectedContext,
        file: declaration.dockerfile,
        platforms: declaration.platforms.join(","),
      }) && metadata?.with?.images === workflowImageName(declaration.artifact),
      `${relativePath}: ${declaration.artifact} workflow build must match its manifest distribution boundary`,
    );
  }
  return declarations;
}

function validateCiManifestReleaseImageParity(root, workflow, relativePath, findings) {
  const declarations = loadReleaseImageDeclarations(root, findings);
  const steps = workflow?.jobs?.["container-smoke"]?.steps ?? [];
  for (const declaration of declarations) {
    const build = findStepByInput(steps, "tags", `20w-${declaration.artifact}:test`);
    const expectedContext = declaration.build_context === "closed-go-package"
      ? `build/container-contexts/${declaration.artifact}`
      : ".";
    recordExpectation(
      findings,
      propertiesMatch(build?.with, {
        context: expectedContext,
        file: declaration.dockerfile,
      }) && stringIncludesAll(build?.with?.["build-args"], [
        `IMAGE_NAME=${workflowImageName(declaration.artifact)}`,
        "IMAGE_VERSION=development",
        "SOURCE_REVISION=${{ github.sha }}",
      ]),
      `${relativePath}: ${declaration.artifact} CI build must match its manifest distribution boundary`,
    );
  }
}

function validateCiFixtureImageSteps(steps, relativePath, findings) {
  const build = findStepByInput(steps, "tags", "20w-fixture-019:test");
  const inputs = build?.with;
  recordExpectation(
    findings,
    [
      actionUses(build, "docker/build-push-action"),
      propertiesMatch(inputs, {
        context: fixture019ImagePolicy.context,
        file: fixture019ImagePolicy.dockerfile,
        load: true,
        push: false,
        tags: "20w-fixture-019:test",
      }),
    ].every(Boolean),
    `${relativePath}: container-smoke must build only the scoped Fixture 019 test image`,
  );
  recordExpectation(
    findings,
    stringIncludesAll(inputs?.["build-args"], [
      "IMAGE_NAME=ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-019",
      "IMAGE_VERSION=development",
      "SOURCE_REVISION=${{ github.sha }}",
    ]),
    `${relativePath}: Fixture 019 test image must bind its image name, development version, and source revision`,
  );
  recordExpectation(
    findings,
    propertiesMatch(inputs, {
      "cache-from": "type=gha,scope=fixture-019-image",
      "cache-to": "type=gha,mode=max,scope=fixture-019-image",
    }),
    `${relativePath}: Fixture 019 test image must use a per-artifact cache scope`,
  );
}

function validateCiFixture019Context(steps, relativePath, findings) {
  const packaging = findStepByName(steps, "Package the closed Fixture 019 runtime context");
  recordExpectation(
    findings,
    packaging?.run === fixture019ImagePolicy.packageCommand,
    `${relativePath}: Fixture 019 test image must use its exact closed Go-packaged runtime context`,
  );
}

function validateCiFixture007Context(steps, relativePath, findings) {
  const packaging = findStepByName(steps, "Package the closed Fixture 007 runtime context");
  recordExpectation(
    findings,
    packaging?.run === fixture007ImagePolicy.packageCommand,
    `${relativePath}: Fixture 007 test image must use its exact closed Go-packaged runtime context`,
  );
}

function validateCiFixture007Build(steps, relativePath, findings) {
  const build = findStepByName(steps, "Build the Fixture 007 image");
  const inputs = build?.with;
  recordExpectation(
    findings,
    actionUses(build, "docker/build-push-action") && propertiesMatch(inputs, {
      context: fixture007ImagePolicy.context,
      file: fixture007ImagePolicy.dockerfile,
      load: true,
      push: false,
      tags: fixture007ImagePolicy.ciTag,
    }),
    `${relativePath}: container-smoke must build only the scoped Fixture 007 test image from its closed context`,
  );
  recordExpectation(
    findings,
    inputs?.["build-args"] === fixture007ImagePolicy.ciBuildArgs,
    `${relativePath}: Fixture 007 test image must keep its exact artifact, registry, version, and revision arguments`,
  );
  recordExpectation(
    findings,
    propertiesMatch(inputs, {
      "cache-from": fixture007ImagePolicy.cacheFrom,
      "cache-to": fixture007ImagePolicy.cacheTo,
    }),
    `${relativePath}: Fixture 007 test image must use its per-artifact cache scope`,
  );
}

function validateCiFixture007Smoke(steps, relativePath, findings) {
  const smoke = findStepByName(steps, "Execute the bounded Fixture 007 smoke path");
  const source = smoke?.run;
  recordExpectation(
    findings,
    stringIncludesAll(source, [
      "20w-fixture-007:test smoke --profile smoke --output /workspace/results/ci-fixture-007",
      "20w-fixture-007:test analyze --output /workspace/results/ci-fixture-007",
      "20w-fixture-007:test validate --output /workspace/results/ci-fixture-007",
      "--entrypoint node 20w-fixture-007:test --version",
      `"v${runtimePolicy.nodeVersion}"`,
      "type=volume",
    ]),
    `${relativePath}: Fixture 007 must run smoke, analyze, and validate against one persistent result volume`,
  );
  validateHardenedDockerRuns(source, 4, relativePath, "Fixture 007", findings);
}

function validateCiFixture007Image(steps, relativePath, findings) {
  validateCiFixture007Context(steps, relativePath, findings);
  validateCiFixture007Build(steps, relativePath, findings);
  validateCiFixture007Smoke(steps, relativePath, findings);
}

function validateCiToolingImageSteps(steps, relativePath, findings) {
  const build = findStepByInput(steps, "tags", "20w-tooling:test");
  const inputs = build?.with;
  const accepted = [
    actionUses(build, "docker/build-push-action"),
    propertiesMatch(inputs, {
      "cache-from": "type=gha,scope=20w-tooling-image",
      "cache-to": "type=gha,mode=max,scope=20w-tooling-image",
      context: ".",
      file: "tooling/Dockerfile",
      load: true,
      push: false,
    }),
    stringIncludesAll(inputs?.["build-args"], [
      "IMAGE_VERSION=development",
      "SOURCE_REVISION=${{ github.sha }}",
      "SOURCE_TIMESTAMP=unknown",
    ]),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: container-smoke must build the separate static 20w tooling image`,
  );

  const source = findStepByRunFragment(steps, "20w-tooling:test version --json")?.run;
  recordExpectation(
    findings,
    stringIncludesAll(source, [
      "20w-tooling:test version --json",
      "20w-tooling:test validate docs --root /repo",
      "20w-tooling:test experiment list --root /repo --json",
      "src=$GITHUB_WORKSPACE,dst=/repo,readonly",
    ]),
    `${relativePath}: static 20w image must be tested offline against a read-only repository mount`,
  );
  validateHardenedDockerRuns(source, 3, relativePath, "static 20w image", findings);
}

function validateCiImageRuntimeSteps(steps, relativePath, findings) {
  const runtimeSource = findStepByRunFragment(steps, "node --version")?.run;
  recordExpectation(
    findings,
    stringIncludesAll(runtimeSource, [
      "--entrypoint sh 20w-fixture-019:test",
      `= "v${runtimePolicy.nodeVersion}"`,
      `= "Python ${runtimePolicy.pythonVersion}"`,
      `numpy.__version__ == \\"${runtimePolicy.numpyVersion}\\"`,
      "20w-fixture-019:test prepare --profile smoke",
    ]),
    `${relativePath}: Fixture 019 image runtime and smoke preparation must be checked offline`,
  );
  validateHardenedDockerRuns(runtimeSource, 2, relativePath, "Fixture 019 runtime checks", findings);
  const smokeSource = findStepByName(steps, "Execute the bounded Fixture 019 smoke path")?.run;
  recordExpectation(
    findings,
    stringIncludesAll(smokeSource, [
      "20w-fixture-019:test smoke --profile smoke --output /workspace/results/ci-fixture-019 --resume false",
      "20w-fixture-019:test analyze --output /workspace/results/ci-fixture-019",
      "20w-fixture-019:test validate --output /workspace/results/ci-fixture-019",
      "type=volume",
    ]),
    `${relativePath}: Fixture 019 must run smoke, analyze, and validate against one persistent result volume`,
  );
  validateHardenedDockerRuns(smokeSource, 3, relativePath, "Fixture 019", findings);
}

function validateCiImageNameStep(workflow, relativePath, findings) {
  const { steps } = workflow.jobs["container-smoke"];
  const step = findStepByName(steps, ciImageNameStep.name);
  recordExpectation(
    findings,
    isPlainScriptStep(workflow, "container-smoke", step, ciImageNameStep.run),
    `${relativePath}: container-smoke must compare the manifest image names with the repository it runs in`,
  );
}

export function validateCiExperimentImageWorkflowObject(
  workflow,
  relativePath = ".github/workflows/ci.yml",
  root = defaultRoot,
  authority = loadPinAuthority(root).authority,
) {
  const findings = [];
  const steps = workflow?.jobs?.["container-smoke"]?.steps;
  if (!Array.isArray(steps)) {
    return [`${relativePath}: container-smoke job must validate the scoped Fixture 007 and Fixture 019 images`];
  }
  validateBuildxSetup(steps, relativePath, authority, findings);
  validateRegistryRepositoryDerivation(steps, relativePath, findings, "Build the CLRS shakedown specialist image");
  validateCiImageNameStep(workflow, relativePath, findings);
  validateCiManifestReleaseImageParity(root, workflow, relativePath, findings);
  validateCiFixture007Image(steps, relativePath, findings);
  validateCiFixture019Context(steps, relativePath, findings);
  validateCiFixtureImageSteps(steps, relativePath, findings);
  validateCiToolingImageSteps(steps, relativePath, findings);
  validateCiImageRuntimeSteps(steps, relativePath, findings);
  recordExpectation(
    findings,
    arrayIncludes(workflow?.jobs?.["ci-success"]?.needs, "container-smoke"),
    `${relativePath}: ci-success must require the scoped container-smoke gate`,
  );
  return findings;
}

function validateReleaseTimestamp(verifyJob, relativePath, findings) {
  const releaseRefSource = findStepById(verifyJob?.steps ?? [], "release-ref")?.run;
  const accepted = [
    stringIncludesAll(releaseRefSource, [
      "--format=%cI",
      "--format=%ct",
      "release_commit",
      '>> "$GITHUB_OUTPUT"',
    ]),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: release must derive timestamp and SOURCE_DATE_EPOCH from the tagged commit`,
  );
}

function validateReleaseToolingImage(steps, relativePath, findings) {
  const condition = `${releaseMutationGuard} && steps.image-status.outputs.tooling_publish == 'true'`;
  const imageName = "ghcr.io/${{ env.IMAGE_REPOSITORY }}-20w";
  const metadata = findStepById(steps, "tooling-image-metadata");
  const build = findStepById(steps, "build-tooling-image");
  const attestation = findRegistryAttestation(steps, imageName);
  const accepted = [
    propertiesMatch(metadata, { if: condition }),
    actionUses(metadata, "docker/metadata-action"),
    propertiesMatch(metadata?.with, {
      images: imageName,
      flavor: "latest=false",
      tags: fixture007ImagePolicy.releaseTag,
    }),
    stringIncludesAll(metadata?.with?.labels, [
      "org.opencontainers.image.created=${{ steps.release-ref.outputs.timestamp }}",
      "org.opencontainers.image.revision=${{ steps.release-ref.outputs.commit }}",
      `io.github.lusoris.20-watts-was-enough.image-name=${imageName}`,
    ]),
    propertiesMatch(build, { if: condition }),
    actionUses(build, "docker/build-push-action"),
    propertiesMatch(build?.with, {
      "cache-from": "type=gha,scope=20w-tooling-image",
      "cache-to": "type=gha,mode=max,scope=20w-tooling-image",
      context: ".",
      file: "tooling/Dockerfile",
      labels: "${{ steps.tooling-image-metadata.outputs.labels }}",
      outputs: untaggedRegistryOutput(imageName),
      platforms: "linux/amd64",
      provenance: "mode=max",
      sbom: sbomGenerator,
    }),
    !Object.hasOwn(build?.with ?? {}, "push"),
    !Object.hasOwn(build?.with ?? {}, "tags"),
    stringIncludesAll(build?.with?.["build-args"], [
      "IMAGE_NAME=ghcr.io/${{ env.IMAGE_REPOSITORY }}-20w",
      "IMAGE_VERSION=${{ steps.release-ref.outputs.tag }}",
      "SOURCE_REVISION=${{ steps.release-ref.outputs.commit }}",
      "SOURCE_TIMESTAMP=${{ steps.release-ref.outputs.timestamp }}",
    ]),
    build?.env?.SOURCE_DATE_EPOCH === "${{ steps.release-ref.outputs.epoch }}",
    propertiesMatch(attestation, {
      if: condition,
    }),
    actionUses(attestation, "actions/attest-build-provenance"),
    propertiesMatch(attestation?.with, {
      "subject-digest": "${{ steps.build-tooling-image.outputs.digest }}",
    }),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: static 20w tooling image must use a separate untagged, admitted digest`,
  );
}

function validateReleaseFixtureStatus(steps, relativePath, findings) {
  const status = findStepById(steps, "image-status");
  const accepted = [
    propertiesMatch(status?.env, {
      GHCR_TOKEN: "${{ github.token }}",
      GHCR_USERNAME: "${{ github.actor }}",
      RELEASE_COMMIT: "${{ steps.release-ref.outputs.commit }}",
      RELEASE_TAG: "${{ steps.release-ref.outputs.tag }}",
      RELEASE_TIMESTAMP: "${{ steps.release-ref.outputs.timestamp }}",
    }),
    stringIncludesAll(status?.run, [
      "tool=build/release-tools/20w",
      "release inspect-image",
      "for fixture in fixture-007 fixture-019",
      'ghcr.io/${IMAGE_REPOSITORY}-${fixture}',
      '--revision "$RELEASE_COMMIT"',
      '--expected-label "io.github.lusoris.20-watts-was-enough.result-authority=NO_RESULT"',
      '--github-output-prefix "$prefix"',
    ]),
    countOccurrences(status?.run, "--platform linux/amd64") >= 2,
    !status?.run?.includes("linux/arm64"),
    !status?.run?.includes("imagetools inspect"),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: Fixture 019 release tags must be checked and preserved before publication`,
  );
}

function validateReleaseFixtureMetadata(steps, relativePath, findings, condition, imageName) {
  const metadata = findStepById(steps, "fixture-019-image-metadata");
  const accepted = [
    propertiesMatch(metadata, { if: condition }),
    actionUses(metadata, "docker/metadata-action"),
    propertiesMatch(metadata?.with, {
      images: imageName,
      flavor: "latest=false",
      tags: fixture007ImagePolicy.releaseTag,
    }),
    stringIncludesAll(metadata?.with?.labels, [
      "org.opencontainers.image.created=${{ steps.release-ref.outputs.timestamp }}",
      "org.opencontainers.image.revision=${{ steps.release-ref.outputs.commit }}",
      "io.github.lusoris.20-watts-was-enough.result-authority=NO_RESULT",
    ]),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: Fixture 019 metadata must use its per-artifact image identity and verified tag`,
  );
}

function validateReleaseFixtureBuild(steps, relativePath, findings, condition) {
  const build = findStepById(steps, "build-fixture-019-image");
  const imageName = "ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-019";
  const accepted = [
    propertiesMatch(build, { if: condition }),
    actionUses(build, "docker/build-push-action"),
    propertiesMatch(build?.with, {
      "cache-from": "type=gha,scope=fixture-019-image",
      "cache-to": "type=gha,mode=max,scope=fixture-019-image",
      context: fixture019ImagePolicy.context,
      file: fixture019ImagePolicy.dockerfile,
      labels: "${{ steps.fixture-019-image-metadata.outputs.labels }}",
      outputs: untaggedRegistryOutput(imageName),
      platforms: "linux/amd64",
      provenance: "mode=max",
      sbom: sbomGenerator,
    }),
    !Object.hasOwn(build?.with ?? {}, "push"),
    !Object.hasOwn(build?.with ?? {}, "tags"),
    stringIncludesAll(build?.with?.["build-args"], [
      "IMAGE_NAME=ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-019",
      "IMAGE_VERSION=${{ steps.release-ref.outputs.tag }}",
      "SOURCE_REVISION=${{ steps.release-ref.outputs.commit }}",
    ]),
    build?.env?.SOURCE_DATE_EPOCH === "${{ steps.release-ref.outputs.epoch }}",
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: release must build the untagged linux/amd64 Fixture 019 candidate`,
  );
}

function validateReleaseFixture019Context(steps, relativePath, findings) {
  const packaging = findStepByName(steps, "Package the closed Fixture 019 runtime context");
  recordExpectation(
    findings,
    propertiesMatch(packaging, { if: fixture019ImagePolicy.condition })
      && packaging?.run === fixture019ImagePolicy.packageCommand,
    `${relativePath}: Fixture 019 release must package its exact closed runtime context after the existing-tag check`,
  );
}

function validateReleaseFixtureAttestation(steps, relativePath, findings, imageName) {
  const attestation = findRegistryAttestation(steps, imageName);
  const accepted = [
    propertiesMatch(attestation, {
      if: fixture019ImagePolicy.condition,
    }),
    actionUses(attestation, "actions/attest-build-provenance"),
    propertiesMatch(attestation?.with, {
      "subject-digest": "${{ steps.build-fixture-019-image.outputs.digest }}",
      "subject-name": imageName,
    }),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: Fixture 019 provenance must attest only its current-run build output`,
  );
}

function validateReleaseFixtureImage(steps, relativePath, findings) {
  const condition = fixture019ImagePolicy.condition;
  const imageName = "ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-019";
  validateReleaseFixtureStatus(steps, relativePath, findings);
  validateReleaseFixture019Context(steps, relativePath, findings);
  validateReleaseFixtureMetadata(steps, relativePath, findings, condition, imageName);
  validateReleaseFixtureBuild(steps, relativePath, findings, condition);
  validateReleaseFixtureAttestation(steps, relativePath, findings, imageName);
}

function validateReleaseFixture007Status(steps, relativePath, findings) {
  const status = findStepById(steps, "image-status");
  const accepted = [
    propertiesMatch(status?.env, {
      GHCR_TOKEN: "${{ github.token }}",
      GHCR_USERNAME: "${{ github.actor }}",
      RELEASE_COMMIT: "${{ steps.release-ref.outputs.commit }}",
      RELEASE_TAG: "${{ steps.release-ref.outputs.tag }}",
      RELEASE_TIMESTAMP: "${{ steps.release-ref.outputs.timestamp }}",
    }),
    stringIncludesAll(status?.run, [
      "release inspect-image",
      "for fixture in fixture-007 fixture-019",
      'ghcr.io/${IMAGE_REPOSITORY}-${fixture}',
      '--expected-label "io.github.lusoris.20-watts-was-enough.result-authority=NO_RESULT"',
      '--github-output-prefix "$prefix"',
    ]),
    !status?.run?.includes("imagetools inspect"),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: Fixture 007 release tags must be checked and preserved before publication`,
  );
}

function validateReleaseFixture007Context(steps, relativePath, findings) {
  const packaging = findStepByName(steps, "Package the closed Fixture 007 runtime context");
  recordExpectation(
    findings,
    propertiesMatch(packaging, { if: fixture007ImagePolicy.condition })
      && packaging?.run === fixture007ImagePolicy.packageCommand,
    `${relativePath}: Fixture 007 release must package its exact closed runtime context after the existing-tag check`,
  );
}

function validateReleaseFixture007Metadata(steps, relativePath, findings) {
  const metadata = findStepById(steps, "fixture-007-image-metadata");
  const accepted = [
    propertiesMatch(metadata, { if: fixture007ImagePolicy.condition }),
    actionUses(metadata, "docker/metadata-action"),
    propertiesMatch(metadata?.with, {
      images: fixture007ImagePolicy.imageName,
      flavor: "latest=false",
      tags: fixture007ImagePolicy.releaseTag,
    }),
    stringIncludesAll(metadata?.with?.labels, [
      "org.opencontainers.image.created=${{ steps.release-ref.outputs.timestamp }}",
      "org.opencontainers.image.revision=${{ steps.release-ref.outputs.commit }}",
      "io.github.lusoris.20-watts-was-enough.result-authority=NO_RESULT",
    ]),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: Fixture 007 metadata must use its per-artifact image identity and verified tag`,
  );
}

function validateReleaseFixture007Build(steps, relativePath, findings) {
  const build = findStepById(steps, "build-fixture-007-image");
  const inputs = build?.with;
  const accepted = [
    propertiesMatch(build, { if: fixture007ImagePolicy.condition }),
    actionUses(build, "docker/build-push-action"),
    propertiesMatch(inputs, {
      context: fixture007ImagePolicy.context,
      file: fixture007ImagePolicy.dockerfile,
      labels: "${{ steps.fixture-007-image-metadata.outputs.labels }}",
      outputs: untaggedRegistryOutput(fixture007ImagePolicy.imageName),
      platforms: "linux/amd64",
      provenance: "mode=max",
      sbom: sbomGenerator,
    }),
    !Object.hasOwn(inputs ?? {}, "push"),
    !Object.hasOwn(inputs ?? {}, "tags"),
    build?.env?.SOURCE_DATE_EPOCH === "${{ steps.release-ref.outputs.epoch }}",
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: release must build the untagged linux/amd64 Fixture 007 candidate from its closed context`,
  );
  recordExpectation(
    findings,
    inputs?.["build-args"] === fixture007ImagePolicy.releaseBuildArgs,
    `${relativePath}: Fixture 007 release image must keep its exact artifact, registry, tag, and revision arguments`,
  );
  recordExpectation(
    findings,
    propertiesMatch(inputs, {
      "cache-from": fixture007ImagePolicy.cacheFrom,
      "cache-to": fixture007ImagePolicy.cacheTo,
    }),
    `${relativePath}: Fixture 007 release image must use its per-artifact cache scope`,
  );
}

function validateReleaseFixture007Attestation(steps, relativePath, findings) {
  const attestation = findRegistryAttestation(steps, fixture007ImagePolicy.imageName);
  const accepted = [
    propertiesMatch(attestation, {
      if: fixture007ImagePolicy.condition,
    }),
    actionUses(attestation, "actions/attest-build-provenance"),
    propertiesMatch(attestation?.with, {
      "subject-digest": "${{ steps.build-fixture-007-image.outputs.digest }}",
      "subject-name": fixture007ImagePolicy.imageName,
    }),
  ].every(Boolean);
  recordExpectation(
    findings,
    accepted,
    `${relativePath}: Fixture 007 provenance must attest only its current-run build output`,
  );
}

function validateReleaseFixture007Image(steps, relativePath, findings) {
  validateReleaseFixture007Status(steps, relativePath, findings);
  validateReleaseFixture007Context(steps, relativePath, findings);
  validateReleaseFixture007Metadata(steps, relativePath, findings);
  validateReleaseFixture007Build(steps, relativePath, findings);
  validateReleaseFixture007Attestation(steps, relativePath, findings);
}

function validateReleaseDigestSelectionAndInspection(steps, relativePath, findings) {
  const selection = findStepById(steps, "admission-images");
  recordExpectation(
    findings,
    stringIncludesAll(selection?.run, [
      "select_digest",
      'case "$publish" in',
      'true) selected="$built"',
      'false) selected="$existing"',
      "^sha256:[0-9a-f]{64}$",
      "$TOOLING_PUBLISH",
      "$FIXTURE_007_PUBLISH",
      "$FIXTURE_019_PUBLISH",
    ]),
    `${relativePath}: release admission must select one exact existing or newly built digest per image`,
  );

  const digestInspection = findStepByName(steps, "Validate the exact image digests before admission")?.run;
  recordExpectation(
    findings,
    stringIncludesAll(digestInspection, [
      "release inspect-image",
      '--digest "$TOOLING_DIGEST"',
      '--digest "$digest"',
      "--require-existing",
      'ghcr.io/${IMAGE_REPOSITORY}-20w',
      'ghcr.io/${IMAGE_REPOSITORY}-${fixture}',
      '--revision "$RELEASE_COMMIT"',
      '--expected-label "io.github.lusoris.20-watts-was-enough.result-authority=NO_RESULT"',
    ])
      && countOccurrences(digestInspection, "--platform linux/amd64") >= 2
      && !digestInspection?.includes("linux/arm64"),
    `${relativePath}: exact candidate digests must pass authenticated platform and label inspection before admission`,
  );
}

function validateReleaseAdmittedExecution(steps, relativePath, findings) {
  const execution = findStepByName(steps, "Run the admitted candidates by immutable digest")?.run;
  recordExpectation(
    findings,
    stringIncludesAll(execution, [
      'ghcr.io/${IMAGE_REPOSITORY}-20w@${TOOLING_DIGEST}',
      'ghcr.io/${IMAGE_REPOSITORY}-fixture-007@${FIXTURE_007_DIGEST}',
      'ghcr.io/${IMAGE_REPOSITORY}-fixture-019@${FIXTURE_019_DIGEST}',
      '"$tooling" version --json',
      '"go_version":"go1.27.5"',
      '"os":"linux"',
      '"architecture":"amd64"',
      '"$RELEASE_TAG" "$RELEASE_COMMIT" "$RELEASE_TIMESTAMP"',
      'if [[ "$tooling_identity" != "$expected_tooling_identity" ]]; then',
      "admitted 20w binary identity does not match the tag, commit, timestamp, Go version, OS, and architecture",
      '--entrypoint node "$fixture_007" --version',
      `"v${runtimePolicy.nodeVersion}"`,
      `if [[ "$fixture_007_node" != "v${runtimePolicy.nodeVersion}" ]]; then`,
      '--entrypoint sh "$fixture_019" -c',
      `"Python ${runtimePolicy.pythonVersion}"`,
      `numpy.__version__ == \\"${runtimePolicy.numpyVersion}\\"`,
      " smoke --profile smoke ",
      '"$action" --output',
      "type=volume",
    ]),
    `${relativePath}: candidate images must run tooling plus smoke, analyze, and validate by digest before tagging`,
  );
  validateHardenedDockerRuns(execution, 7, relativePath, "admitted candidate images", findings);
}

function validateReleaseDigestAdmission(steps, relativePath, findings) {
  validateReleaseDigestSelectionAndInspection(steps, relativePath, findings);
  validateReleaseAdmittedExecution(steps, relativePath, findings);
}

function validateReleaseAttestationAndTagging(steps, relativePath, findings) {
  const provenanceStep = findStepByName(steps, "Verify admitted image provenance against the tag source");
  const provenance = provenanceStep?.run;
  recordExpectation(
    findings,
    findStepById(steps, "attestation-status") === undefined
      && !steps.some((step) => step?.if?.includes("_repair"))
      && provenanceStep?.if === releaseMutationGuard
      && stringIncludesAll(provenance, [
      "gh attestation verify",
      '--source-digest "$RELEASE_COMMIT"',
      '--source-ref "refs/tags/$RELEASE_TAG"',
      'ghcr.io/${IMAGE_REPOSITORY}-fixture-007',
      'ghcr.io/${IMAGE_REPOSITORY}-fixture-019',
    ]),
    `${relativePath}: existing image digests must fail closed unless source-bound provenance already verifies`,
  );

  const publication = findStepByName(steps, "Attach missing release tags to admitted digests")?.run;
  recordExpectation(
    findings,
    stringIncludesAll(publication, [
      "publish_tag",
      'if [[ "$publish" == "false" ]]',
      "release inspect-image",
      "candidate_status=absent",
      "refusing to overwrite an image tag that became present during admission",
      "docker buildx imagetools create",
      '--tag "${image_name}:${RELEASE_TAG}"',
      '"${image_name}@${digest}"',
    ]) && steps.filter((step) => step?.run?.includes("docker buildx imagetools create")).length === 1,
    `${relativePath}: release tags must use the single absence-checked publication path after admission`,
  );
}

function validateReleaseFinalImageResolution(steps, relativePath, findings) {
  const final = findStepById(steps, "final-images")?.run;
  recordExpectation(
    findings,
    stringIncludesAll(final, [
      "inspect_final_image",
      "--require-existing",
      "inspect_final_image finaltooling",
      '--github-output-prefix "$prefix"',
      "for fixture in fixture-007 fixture-019",
      'ghcr.io/${IMAGE_REPOSITORY}-${fixture}',
    ])
      && countOccurrences(final, "--platform linux/amd64") >= 2
      && !final?.includes("linux/arm64"),
    `${relativePath}: final image tags must converge through bounded authenticated inspection`,
  );

  const binding = findStepByName(steps, "Bind final release tags to the admitted digests");
  recordExpectation(
    findings,
    stringIncludesAll(binding?.run, [
      "require_digest_match",
      'if [[ "$admitted" != "$resolved" ]]',
      "$TOOLING_ADMITTED",
      "$FIXTURE_007_ADMITTED",
      "$FIXTURE_019_ADMITTED",
    ]),
    `${relativePath}: final image tags must resolve to the exact admitted digests`,
  );
}

function validateReleaseAnonymousPull(steps, relativePath, findings) {
  const anonymousPull = findStepByName(steps, "Prove final image digests are anonymously pullable");
  recordExpectation(
    findings,
    stringIncludesAll(anonymousPull?.run, [
      'mktemp -d "${RUNNER_TEMP}/20w-anonymous-docker.XXXXXX"',
      'printf \'%s\\n\' \'{"auths":{}}\' > "$anonymous_config/config.json"',
      'rm -rf -- "$anonymous_config"',
      "trap cleanup EXIT",
      'ghcr.io/${IMAGE_REPOSITORY}-20w@${TOOLING_DIGEST}',
      'ghcr.io/${IMAGE_REPOSITORY}-fixture-007@${FIXTURE_007_DIGEST}',
      'ghcr.io/${IMAGE_REPOSITORY}-fixture-019@${FIXTURE_019_DIGEST}',
      'for image in "${images[@]}"',
      'DOCKER_CONFIG="$anonymous_config" docker pull "$image"',
      "new packages as private",
      'registry_manifest_is_anonymous "$image"',
      'https://ghcr.io/token?scope=repository:${repository}:pull',
      'https://ghcr.io/v2/${repository}/manifests/${digest}',
      "--max-time 30",
      "set all three release packages to Public",
      "manually rerun this exact tag",
    ])
      && ![
        "docker login",
        "GHCR_TOKEN",
        "GHCR_USERNAME",
        "github.token",
      ].some((fragment) => anonymousPull?.run?.includes(fragment))
      && anonymousPull?.env?.GHCR_TOKEN === undefined
      && anonymousPull?.env?.GHCR_USERNAME === undefined
      && diagnosticImmediatelyExits(anonymousPull?.run, "is not anonymously pullable."),
    `${relativePath}: final release image digests must pass anonymous pulls with an empty Docker configuration`,
  );
}

function validateReleaseStepOrder(steps, relativePath, findings) {
  const orderedNames = [
    "Select exact image digests for admission",
    "Validate the exact image digests before admission",
    "Run the admitted candidates by immutable digest",
    "Verify admitted image provenance against the tag source",
    "Attach missing release tags to admitted digests",
    "Resolve and validate the final release image tags",
    "Bind final release tags to the admitted digests",
    "Prove final image digests are anonymously pullable",
    "Add immutable container identities to the release notes",
  ];
  const positions = orderedNames.map((name) => stepPosition(steps, name));
  const attestationPositions = [
    "ghcr.io/${{ env.IMAGE_REPOSITORY }}-20w",
    "ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-007",
    "ghcr.io/${{ env.IMAGE_REPOSITORY }}-fixture-019",
  ].map((imageName) => steps.indexOf(findRegistryAttestation(steps, imageName)));
  recordExpectation(
    findings,
    positions.every((position) => position >= 0)
      && positions.every((position, index) => index === 0 || positions[index - 1] < position)
      && attestationPositions.every((position) => position > positions[2] && position < positions[3]),
    `${relativePath}: release image tagging must follow digest inspection, execution, attestation, and provenance verification`,
  );

  const publicationPosition = stepPosition(steps, "Publish or validate the immutable GitHub release");
  const bindingPosition = stepPosition(steps, "Bind final release tags to the admitted digests");
  const anonymousPullPosition = stepPosition(steps, "Prove final image digests are anonymously pullable");
  recordExpectation(
    findings,
    bindingPosition >= 0
      && anonymousPullPosition > bindingPosition
      && publicationPosition > anonymousPullPosition,
    `${relativePath}: anonymous digest pulls must follow final binding and precede GitHub Release publication`,
  );
}

function validateReleaseNotesContent(steps, relativePath, findings) {
  const notes = findStepByName(steps, "Add immutable container identities to the release notes")?.run;
  recordExpectation(
    findings,
    notes?.includes('cp build/release/release-notes.md "$notes"'),
    `${relativePath}: published release notes must preserve the generated changelog and disclosure link`,
  );
  recordExpectation(
    findings,
    stringIncludesAll(notes, [
      "Immutable container images",
      'ghcr.io/${IMAGE_REPOSITORY}-20w@${TOOLING_DIGEST}',
      'ghcr.io/${IMAGE_REPOSITORY}-fixture-007@${FIXTURE_007_DIGEST}',
      'ghcr.io/${IMAGE_REPOSITORY}-fixture-019@${FIXTURE_019_DIGEST}',
      "TOOLING_DIGEST",
      "FIXTURE_007_DIGEST",
      "FIXTURE_019_DIGEST",
      "linux/amd64",
      "NO_RESULT",
    ]) && !notes?.includes("linux/arm64"),
    `${relativePath}: release notes must carry exact image digests, platforms, revision, and NO_RESULT authority`,
  );
}

function validateReleaseFinalBindingAndNotes(steps, relativePath, findings) {
  validateReleaseFinalImageResolution(steps, relativePath, findings);
  validateReleaseAnonymousPull(steps, relativePath, findings);
  validateReleaseStepOrder(steps, relativePath, findings);
  validateReleaseNotesContent(steps, relativePath, findings);
}

function validateReleaseImageProvenanceAndExecution(steps, relativePath, findings) {
  validateReleaseDigestAdmission(steps, relativePath, findings);
  validateReleaseAttestationAndTagging(steps, relativePath, findings);
  validateReleaseFinalBindingAndNotes(steps, relativePath, findings);
}

export function validateReleaseExperimentImageWorkflowObject(
  workflow,
  relativePath = ".github/workflows/release-build.yml",
  root = defaultRoot,
  authority = loadPinAuthority(root).authority,
) {
  const findings = [];
  const releaseJob = workflow?.jobs?.release;
  const steps = releaseJob?.steps;
  if (!Array.isArray(steps)) {
    return [`${relativePath}: release job must publish the scoped Fixture 007 and Fixture 019 images`];
  }
  recordExpectation(
    findings,
    releaseJob.permissions?.packages === "write",
    `${relativePath}: release job needs packages write permission for per-artifact images`,
  );
  validateBuildxSetup(steps, relativePath, authority, findings);
  validateRegistryRepositoryDerivation(steps, relativePath, findings, "Preflight the remote release without mutation");
  validateReleaseRepositoryIdentityConsumers(steps, relativePath, findings);
  validateManifestReleaseImageParity(root, workflow, relativePath, findings);
  validateReleaseTimestamp(workflow?.jobs?.release, relativePath, findings);
  validateReleaseToolingImage(steps, relativePath, findings);
  validateReleaseFixture007Image(steps, relativePath, findings);
  validateReleaseFixtureImage(steps, relativePath, findings);
  validateReleaseImageProvenanceAndExecution(steps, relativePath, findings);
  return findings;
}

export function validateIssueForm(form, relativePath = "issue-form.yml") {
  const findings = [];
  const requiredStrings = ["name", "description", "title"];

  if (!form || typeof form !== "object") {
    return [`${relativePath}: issue form root must be a mapping`];
  }

  for (const key of requiredStrings) {
    if (typeof form[key] !== "string" || form[key].trim().length === 0) {
      findings.push(`${relativePath}: ${key} must be a non-empty string`);
    }
  }

  if (!Array.isArray(form.body) || form.body.length === 0) {
    findings.push(`${relativePath}: body must be a non-empty sequence`);
    return findings;
  }

  const ids = new Set();
  for (const [index, item] of form.body.entries()) {
    if (!item || typeof item !== "object") {
      findings.push(`${relativePath}: body[${index}] must be a mapping`);
      continue;
    }
    if (item.id === undefined) {
      continue;
    }
    if (typeof item.id !== "string" || !/^[a-z][a-z0-9_-]*$/u.test(item.id)) {
      findings.push(`${relativePath}: body[${index}].id is invalid`);
      continue;
    }
    if (ids.has(item.id)) {
      findings.push(`${relativePath}: duplicate field id ${item.id}`);
    }
    ids.add(item.id);
  }

  return findings;
}

export function validateFundingConfig(config, relativePath = ".github/FUNDING.yml") {
  const findings = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return [`${relativePath}: funding configuration must be a mapping`];
  }

  // The settled fleet set: GitHub Sponsors, Ko-fi and Patreon, byte-equal to
  // the copy in vidiko/vmafx. GitHub logins are case-insensitive (the forge
  // renders `github: [Lusoris]` as https://github.com/lusoris).
  const expectedKeys = new Set(["github", "ko_fi", "patreon"]);
  for (const key of Object.keys(config)) {
    if (!expectedKeys.has(key)) {
      findings.push(`${relativePath}: unverified funding platform ${key}`);
    }
  }

  if (
    !Array.isArray(config.github)
    || config.github.length !== 1
    || typeof config.github[0] !== "string"
    || config.github[0].toLowerCase() !== "lusoris"
  ) {
    findings.push(`${relativePath}: github must contain only the verified lusoris sponsor identity`);
  }
  if (config.ko_fi !== "lusoris") {
    findings.push(`${relativePath}: ko_fi must use the verified lusoris identity`);
  }
  if (config.patreon !== "Lusoris") {
    findings.push(`${relativePath}: patreon must use the verified Lusoris identity`);
  }
  return findings;
}

export function validateIssueConfig(config, relativePath = ".github/ISSUE_TEMPLATE/config.yml") {
  const findings = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return [`${relativePath}: issue configuration must be a mapping`];
  }
  if (config.blank_issues_enabled !== false) {
    findings.push(`${relativePath}: blank issues must remain disabled`);
  }

  const links = config.contact_links;
  if (!Array.isArray(links)) {
    findings.push(`${relativePath}: contact_links must be a sequence`);
    return findings;
  }

  const requiredUrls = new Set([
    "https://github.com/cordanaLLM/20-watts-was-enough/security/advisories/new",
    "https://github.com/cordanaLLM/20-watts-was-enough/blob/main/SUPPORT.md",
  ]);
  const seenUrls = new Set();
  for (const [index, link] of links.entries()) {
    if (
      !link
      || typeof link !== "object"
      || typeof link.name !== "string"
      || link.name.trim().length === 0
      || typeof link.about !== "string"
      || link.about.trim().length === 0
      || typeof link.url !== "string"
    ) {
      findings.push(`${relativePath}: contact_links[${index}] must define non-empty name, url, and about strings`);
      continue;
    }
    if (seenUrls.has(link.url)) {
      findings.push(`${relativePath}: duplicate contact link ${link.url}`);
    }
    seenUrls.add(link.url);
  }
  for (const url of requiredUrls) {
    if (!seenUrls.has(url)) {
      findings.push(`${relativePath}: missing required contact link ${url}`);
    }
  }
  return findings;
}

export function validateToolingValidationScript(
  command,
  relativePath = "package.json",
) {
  const expected = [
    "go -C tooling run ./cmd/20w experiment validate --root ..",
    "go -C tooling run ./cmd/20w github sync-metadata --root .. --check",
    "go -C tooling run ./cmd/20w publication render-pdf --root .. --check",
    "go -C tooling run ./cmd/20w publication verify-pdf-tools --root ..",
    "go -C tooling run ./cmd/20w publication verify-public-transport --root .. --check",
  ].join(" && ");
  if (command === expected) return [];
  return [
    `${relativePath}: validate:tooling must validate experiment, GitHub metadata, publication-render, PDF-tools, and public-transport authority offline in that order`,
  ];
}

function workstationShardCommand(files) {
  return [
    "node --test --experimental-test-isolation=none --test-concurrency=1",
    ...files,
  ].join(" ");
}

const aggregateTestScripts = Object.freeze([
  "test:go", "lint:go", "validate:tooling", "validate:policy", "validate:topics", "validate:impact", "test:runtime", "test:policy",
  "test:release", "check:code-shape", "test:code-shape", "check:prose", "test:prose",
  "typecheck", "lint", "test:site-unit", "test:site-browser", "validate:translations", "test:translations",
  "validate:docs", "test:sources", "validate:coverage", "validate:plots", "validate:mechanism-index", "test:mechanism-index",
  "validate:stage0-conditions", "test:stage0-conditions", "validate:taxonomies", "validate:math",
  "validate:workstation", "test:workstation", "check:test-coverage", "test:readiness", "test:research-gates",
  "build", "validate:site-build", "test:site-build",
]);

function npmRunChain(scripts) {
  return scripts.map((script) => `npm run ${script}`).join(" && ");
}

function validateWorkstationShardManifestCoverage(
  scripts,
  expectedShardNames,
  workstationManifests,
  relativePath,
) {
  const findings = [];
  for (const fixture of ["019", "026", "029"]) {
    const implementation = workstationManifests?.[fixture]?.implementation;
    const tests = implementation?.tests;
    const fullTests = implementation?.full_tests;
    const fixtureShardNames = expectedShardNames.filter((name) => (
      name.startsWith(`test:workstation:fixture-${fixture}:shard-`)
    ));
    const shardFiles = fixtureShardNames.flatMap((name) => (
      String(scripts[name] ?? "").split(" ").filter((entry) => entry.endsWith(".test.mjs"))
    ));
    const shardCounts = new Map();
    for (const file of shardFiles) shardCounts.set(file, (shardCounts.get(file) ?? 0) + 1);
    const inventoriesMatch = Array.isArray(tests)
      && Array.isArray(fullTests)
      && tests.length === fullTests.length
      && tests.every((file, index) => file === fullTests[index]);
    const everyTestShardedOnce = inventoriesMatch
      && shardFiles.length === fullTests.length
      && fullTests.every((file) => shardCounts.get(file) === 1);
    if (!everyTestShardedOnce) {
      findings.push(
        `${relativePath}: Fixture ${fixture} tests and full_tests must match and every registered test must appear in exactly one shard`,
      );
    }
  }
  return findings;
}

function validateWorkstationAggregateScripts(scripts, relativePath) {
  const findings = [];
  if (scripts["test:workstation"] !== "go -C tooling run ./cmd/20w ci run-workstation --root ..") {
    findings.push(`${relativePath}: test:workstation must use the bounded Go catalogue runner`);
  }
  const fullWithoutWorkstation = npmRunChain([
    "validate:runtime",
    ...aggregateTestScripts.filter((script) => ![
      "validate:workstation", "test:workstation",
    ].includes(script)),
  ]);
  if (scripts["check:full-without-workstation"] !== fullWithoutWorkstation) {
    findings.push(
      `${relativePath}: check:full-without-workstation must retain the complete non-workstation aggregate gate`,
    );
  }
  if (
    scripts.check !== "npm test"
    || scripts.pretest !== "npm run validate:runtime"
    || scripts.test !== npmRunChain(aggregateTestScripts)
  ) {
    findings.push(`${relativePath}: the local aggregate gate must retain the complete workstation suite`);
  }
  return findings;
}

function expectedFixture026PrimaryShardEntries() {
  return [
    ["test:workstation:fixture-026:shard-1", workstationShardCommand([
      "experiments/workstation/fixture-026/rsd-t02-runner-resume.test.mjs",
    ])],
    ["test:workstation:fixture-026:shard-2", workstationShardCommand([
      "experiments/workstation/fixture-026/rsd-t02-runner.test.mjs",
    ])],
    ["test:workstation:fixture-026:shard-3", workstationShardCommand([
      "experiments/workstation/fixture-026/rsd-t02-public-development-isolated-durable-population-runner.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-transform-policies.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-pilot-transcript-calibration.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-system-family-generator.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-run-lock.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-fixed-instance-durable-store.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-population-contract.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-floor.test.mjs",
      "experiments/workstation/fixture-026/scientific-grid.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-stage3-design.test.mjs",
    ])],
    ["test:workstation:fixture-026:shard-4", workstationShardCommand([
      "experiments/workstation/fixture-026/rsd-t02-runner-ledger-format.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-arm-bank.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-isolated-policy.test.mjs",
      "experiments/workstation/fixture-026/build-rsd-t02-policy-bundle.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-null-prototypes.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-generator.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-pulse-panel-runner.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-null-maturation-contract.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-power-plan.test.mjs",
      "experiments/workstation/fixture-026/opened-file.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-contract.test.mjs",
    ])],
  ];
}

function expectedFixture026SecondaryShardEntries() {
  return [
    ["test:workstation:fixture-026:shard-5", workstationShardCommand([
      "experiments/workstation/fixture-026/rsd-t02-pulse.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-public-development-population-runner.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-fixed-instance-runner.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-null-prototype-adapter.test.mjs",
    ])],
    ["test:workstation:fixture-026:shard-6", workstationShardCommand([
      "experiments/workstation/fixture-026/rsd-t02-runner-boundaries.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-event.test.mjs",
      "experiments/workstation/fixture-026/contract.test.mjs",
      "experiments/workstation/fixture-026/runner.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-evaluator.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-models.test.mjs",
      "experiments/workstation/fixture-026/rsd-t02-holm4.test.mjs",
    ])],
    ["test:workstation:fixture-026:shard-7", workstationShardCommand([
      "experiments/workstation/fixture-026/rsd-t02-fixed-instance-isolated-durable-runner.test.mjs",
    ])],
    ["test:workstation:fixture-026:shard-8", workstationShardCommand([
      "experiments/workstation/fixture-026/rsd-t02-runner-ledger-semantics.test.mjs",
    ])],
  ];
}

function expectedFixture019ShardEntries() {
  return [
    ["test:workstation:fixture-019:shard-1", workstationShardCommand([
      "experiments/workstation/fixture-019/runner.test.mjs",
      "experiments/workstation/fixture-019/python-runtime.test.mjs",
      "experiments/workstation/fixture-019/checkpoint.test.mjs",
      "experiments/workstation/fixture-019/contract.test.mjs",
    ])],
    ["test:workstation:fixture-019:shard-2", workstationShardCommand([
      "experiments/workstation/fixture-019/t01-runner.test.mjs",
      "experiments/workstation/fixture-019/t01-contract.test.mjs",
      "experiments/workstation/fixture-019/t01-estimators.test.mjs",
      "experiments/workstation/fixture-019/t01-generator.test.mjs",
      "experiments/workstation/fixture-019/analysis.test.mjs",
      "experiments/workstation/fixture-019/evaluator-agreement.test.mjs",
      "experiments/workstation/fixture-019/promotion-evidence.test.mjs",
      "experiments/workstation/fixture-019/scoring.test.mjs",
      "experiments/workstation/fixture-019/simulator-boundaries.test.mjs",
    ])],
  ];
}

function expectedWorkstationShardCommands() {
  return new Map([
    ...expectedFixture019ShardEntries(),
    ...expectedFixture026PrimaryShardEntries(),
    ...expectedFixture026SecondaryShardEntries(),
    ["test:workstation:fixture-029:shard-1", workstationShardCommand([
      "experiments/workstation/fixture-029/suite-runner.test.mjs",
      "experiments/workstation/fixture-029/contract.test.mjs",
      "experiments/workstation/fixture-029/runner-io.test.mjs",
    ])],
    ["test:workstation:fixture-029:shard-2", workstationShardCommand([
      "experiments/workstation/fixture-029/suite-runner-integrity.test.mjs",
      "experiments/workstation/fixture-029/cmb-x01-runner.test.mjs",
      "experiments/workstation/fixture-029/cmb-x01-contract.test.mjs",
      "experiments/workstation/fixture-029/runner.test.mjs",
    ])],
  ]);
}

function validateWorkstationShardCommands(scripts, workstationManifests, relativePath) {
  const findings = [];
  const expected = expectedWorkstationShardCommands();
  const actualShardNames = Object.keys(scripts)
    .filter((name) => /^test:workstation:fixture-(019|026|029):shard-/.test(name))
    .sort();
  const expectedShardNames = [...expected.keys()].sort();
  if (
    actualShardNames.length !== expectedShardNames.length
    || actualShardNames.some((name, index) => name !== expectedShardNames[index])
  ) {
    findings.push(`${relativePath}: workstation shard script identities must be exactly the twelve allowlisted names`);
  }
  for (const [name, command] of expected) {
    if (scripts[name] !== command) {
      findings.push(`${relativePath}: ${name} must retain its exact bounded test inventory`);
    }
  }
  findings.push(...validateWorkstationShardManifestCoverage(
    scripts,
    expectedShardNames,
    workstationManifests,
    relativePath,
  ));
  return findings;
}

export function validateWorkstationShardScriptsObject(
  manifest,
  workstationManifests,
  relativePath = "package.json",
) {
  const scripts = manifest?.scripts ?? {};
  const findings = [];
  findings.push(...validateWorkstationAggregateScripts(scripts, relativePath));
  findings.push(...validateWorkstationShardCommands(scripts, workstationManifests, relativePath));
  return findings;
}

/**
 * The CI impact authority is loaded and validated by ci-plan before any plan
 * is built. Running it in the aggregate gate and every impact plan catches an
 * invalid .github/ci-impact.json locally instead of in the CI impact plan job.
 */
export function validateImpactAuthorityScriptsObject(manifest, relativePath = "package.json") {
  const scripts = manifest?.scripts ?? {};
  const findings = [];
  if (scripts["validate:impact"] !== "go -C tooling run ./cmd/ci-plan plan --root .. --full") {
    findings.push(`${relativePath}: validate:impact must run go -C tooling run ./cmd/ci-plan plan --root .. --full`);
  }
  if (!String(scripts["check:impact-common"] ?? "").split(" && ").includes("npm run validate:impact")) {
    findings.push(`${relativePath}: check:impact-common must run validate:impact for every impact plan`);
  }
  return findings;
}

/**
 * Decision 0084 migration step 2: the topic registry validator and its tests
 * run in every impact plan, because a change to any registered topic path can
 * break the registry without matching the global impact rule.
 */
export function validateTopicRegistryScriptsObject(manifest, relativePath = "package.json") {
  const scripts = manifest?.scripts ?? {};
  const findings = [];
  if (scripts["validate:topics"] !== "node scripts/validate-topics.mjs") {
    findings.push(`${relativePath}: validate:topics must run node scripts/validate-topics.mjs`);
  }
  if (!String(scripts["test:policy"] ?? "").split(" ").includes("scripts/validate-topics.test.mjs")) {
    findings.push(`${relativePath}: test:policy must run scripts/validate-topics.test.mjs`);
  }
  if (!String(scripts["check:impact-common"] ?? "").split(" && ").includes("npm run validate:topics")) {
    findings.push(`${relativePath}: check:impact-common must run validate:topics for every impact plan`);
  }
  return findings;
}

const taxonomyImporterCheck = "python scripts/import-science-taxonomies.py --check";

export function validateTaxonomyImporterScriptObject(manifest, relativePath = "package.json") {
  const commands = String(manifest?.scripts?.["validate:taxonomies"] ?? "").split(" && ");
  if (!commands.includes(taxonomyImporterCheck)) {
    return [`${relativePath}: validate:taxonomies must rebuild the taxonomy JSON from its official sources`];
  }
  return [];
}

export function validateResearchLanePythonWorkflowObject(workflow, relativePath = "workflow.yml") {
  const steps = workflow?.jobs?.["lane-research"]?.steps;
  if (!Array.isArray(steps)) {
    return [`${relativePath}: job lane-research must run the research checks`];
  }
  const setup = steps.findIndex((step) => step?.uses?.startsWith("actions/setup-python@"));
  const checks = steps.findIndex((step) => step?.run === "npm run check:lane-research");
  if (setup < 0 || steps[setup].with?.["python-version"] !== runtimePolicy.pythonVersion || checks < setup) {
    return [`${relativePath}: job lane-research must use locked Python ${runtimePolicy.pythonVersion} before the research checks`];
  }
  return [];
}

const requiredPackageScripts = [
  "check",
  "check:code-shape",
  "check:prose",
  "test:code-shape",
  "test:go",
  "test:runtime",
  "test:prose",
  "test:release",
  "typecheck",
  "validate:policy",
  "validate:runtime",
  "validate:tooling",
  "test:policy",
];

function loadWorkstationManifests(root, findings) {
  const workstationManifests = {};
  for (const fixture of ["019", "026", "029"]) {
    const manifestPath = `experiments/workstation/manifests/fixture-${fixture}.json`;
    try {
      workstationManifests[fixture] = JSON.parse(readText(root, manifestPath));
    } catch (error) {
      findings.push(`${manifestPath}: invalid JSON: ${error.message}`);
    }
  }
  return workstationManifests;
}

function validatePackageScripts(manifest, relativePath) {
  const findings = [];
  const scripts = manifest.scripts ?? {};
  for (const script of requiredPackageScripts) {
    if (typeof scripts[script] !== "string" || scripts[script].trim().length === 0) {
      findings.push(`${relativePath}: missing required script ${script}`);
    }
  }

  for (const [name, command] of Object.entries(scripts)) {
    if (typeof command === "string" && command.includes("--test-isolation=")) {
      findings.push(
        `${relativePath}: script ${name} uses the unsupported --test-isolation spelling; use --experimental-test-isolation`,
      );
    }
  }

  if (manifest.engines?.node !== runtimePolicy.nodeVersion) {
    findings.push(`${relativePath}: engines.node must be exactly ${runtimePolicy.nodeVersion}`);
  }
  if (manifest.packageManager !== `npm@${runtimePolicy.npmVersion}`) {
    findings.push(`${relativePath}: packageManager must be npm@${runtimePolicy.npmVersion}`);
  }
  findings.push(...validateGoGateScriptObject(scripts, relativePath));
  findings.push(...validateToolingValidationScript(scripts["validate:tooling"], relativePath));
  if (
    typeof scripts.test !== "string"
    || !scripts.test.startsWith("npm run test:go && npm run lint:go && npm run validate:tooling && ")
  ) {
    findings.push(`${relativePath}: the aggregate test gate must begin with Go tests, the read guard and real catalogue validation`);
  }
  if (scripts.pretest !== "npm run validate:runtime") {
    findings.push(`${relativePath}: pretest must fail fast on the exact Node runtime policy`);
  }
  if (!scripts.test.includes("npm run test:runtime")) {
    findings.push(`${relativePath}: the aggregate test gate must exercise the Node runtime policy tests`);
  }
  return findings;
}

function validatePackageDependenciesAndMetadata(manifest, relativePath) {
  const findings = [];
  const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
  const retiredHostingDependencies = new Set([
    "@cloudflare/vite-plugin",
    "@next/eslint-plugin-next",
    "next",
    "vinext",
    "wrangler",
  ]);
  for (const section of ["dependencies", "devDependencies"]) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      if (typeof version !== "string" || !exactVersion.test(version)) {
        findings.push(`${relativePath}: ${section}.${name} must use an exact version; got ${JSON.stringify(version)}`);
      }
      if (retiredHostingDependencies.has(name)) {
        findings.push(`${relativePath}: ${section}.${name} belongs to the retired ChatGPT Site runtime`);
      }
    }
  }

  if (manifest.private !== true) {
    findings.push(`${relativePath}: private must remain true to prevent accidental npm publication`);
  }
  if (manifest.license !== "SEE LICENSE IN LICENSING.md") {
    findings.push(`${relativePath}: split licensing must point to LICENSING.md`);
  }
  return findings;
}

export function validateFullCiFanOutCoverageObject(
  manifest,
  workflow,
  manifestPath = "package.json",
  workflowPath = ".github/workflows/ci.yml",
) {
  const findings = [];
  const scripts = manifest?.scripts ?? {};
  const coveredEntries = new Set();

  const laneJobs = [
    ["impact-common", "check:impact-common"],
    ["lane-release", "check:lane-release"],
    ["lane-research", "check:lane-research"],
    ["lane-site", "check:lane-site"],
    ["lane-site-browser", "check:lane-site-browser"],
  ];

  for (const [jobName, scriptName] of laneJobs) {
    const job = workflow?.jobs?.[jobName];
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    const stepRunsScript = continueOnErrorIsDisabled(job)
      && unconditionalStepIndex(
        steps,
        (step) => step?.run?.trim() === `npm run ${scriptName}`,
      ) >= 0;
    if (!stepRunsScript) {
      findings.push(`${workflowPath}: ${jobName} must run npm run ${scriptName}`);
    }
    const commands = String(scripts[scriptName] ?? "")
      .split(" && ")
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const cmd of commands) {
      coveredEntries.add(cmd);
    }
  }

  const goJob = workflow?.jobs?.["lane-go"];
  const goSteps = Array.isArray(goJob?.steps) ? goJob.steps : [];
  for (const [script, command] of [["test:go", goRaceTestCommand], ["lint:go", goLintCommand]]) {
    if (continueOnErrorIsDisabled(goJob)
      && unconditionalStepIndex(goSteps, (step) => step?.run?.trim() === command) >= 0) {
      coveredEntries.add(`npm run ${script}`);
    }
  }

  const fullEntries = String(scripts["check:full-without-workstation"] ?? "")
    .split(" && ")
    .map((entry) => entry.trim())
    .filter(Boolean);

  for (const entry of fullEntries) {
    if (!coveredEntries.has(entry)) {
      findings.push(
        `${manifestPath}: full-mode lanes drop ${entry} from check:full-without-workstation`,
      );
    }
  }

  return findings;
}

const TEST_FILE_PATTERN = /\.test\.(?:mjs|cjs|js|ts|tsx|mts|cts)$/u;
const WORKSTATION_CATALOGUE_PATH = "tooling/internal/ciplan/workstation-catalogue.json";
const SHELL_TOKEN_PATTERN = /"([^"]*)"|'([^']*)'|(&&|\|\||[;|&])|([^\s"';|&]+)/gu;
const NODE_TEST_WRAPPERS = new Set(["scripts/run-in-loopback-netns.mjs"]);
const NODE_VALUE_OPTIONS = new Set([
  "--test-name-pattern", "--test-skip-pattern", "--test-reporter",
  "--test-reporter-destination", "--test-concurrency", "--test-timeout",
  "--test-shard", "--import", "--require", "-r", "--loader", "--experimental-loader",
]);

/**
 * Tokenise at most command.length matches, retaining quoted words and splitting
 * shell operators into segments; unquoted comments end the command.
 */
function shellSegments(command) {
  const segments = [[]];
  for (const match of command.matchAll(SHELL_TOKEN_PATTERN)) {
    if (match[4]?.startsWith("#")) break;
    if (match[3]) segments.push([]);
    else segments.at(-1).push(match[1] ?? match[2] ?? match[4]);
  }
  return segments.filter((words) => words.length > 0);
}

/**
 * Require node first, admit at most one allow-listed wrapper, then scan options
 * once, bounded by the prefix's word count, skipping separate option values.
 */
function hasNodeTestPrefix(words, testIndex) {
  if (words[0] !== "node") return false;
  const wrapped = NODE_TEST_WRAPPERS.has(words[1]) && words[2] === "node";
  for (let index = wrapped ? 3 : 1; index < testIndex; index += 1) {
    const word = words[index];
    if (NODE_VALUE_OPTIONS.has(word)) index += 1;
    else if (!word.startsWith("-")) return false;
  }
  return true;
}

/**
 * Recognise a node test runner, including wrappers, and collect operands while
 * skipping option values in one pass bounded by the segment's word count.
 */
function nodeTestOperands(words) {
  const testIndex = words.indexOf("--test");
  if (testIndex < 0 || !hasNodeTestPrefix(words, testIndex)) return null;
  const operands = [];
  for (let index = testIndex + 1; index < words.length; index += 1) {
    const word = words[index];
    if (NODE_VALUE_OPTIONS.has(word)) index += 1;
    else if (!word.startsWith("-")) operands.push(word);
  }
  return operands;
}

/**
 * Read npm script aliases and flag-prefixed targets without treating other npm
 * subcommands as script references; report unnamed run invocations.
 */
function npmScriptTargets(words) {
  const empty = { names: [], malformed: false };
  if (words[0] !== "npm") return empty;
  const arguments_ = words.slice(1).filter((word) => !word.startsWith("-"));
  if (arguments_[0] === "test") return { names: ["test"], malformed: false };
  if (!["run", "run-script"].includes(arguments_[0])) return empty;
  return { names: arguments_.slice(1, 2), malformed: arguments_.length < 2 };
}

/**
 * Match consecutive runner command tokens instead of substrings in test paths.
 */
function invokesWorkstationRunner(words) {
  return words.some((word, index) => word === "ci" && words[index + 1] === "run-workstation");
}

/**
 * Validate only catalogue fields used for reachability, retaining valid targets
 * and reporting malformed entries in a pass bounded by the job count.
 */
function catalogueScriptTargets(catalogue, findings) {
  if (!catalogue || typeof catalogue !== "object" || Array.isArray(catalogue)) {
    findings.push(`${WORKSTATION_CATALOGUE_PATH}: catalogue must be an object`);
    return [];
  }
  const names = [];
  if (typeof catalogue.core_script === "string") names.push(catalogue.core_script);
  else findings.push(`${WORKSTATION_CATALOGUE_PATH}: core_script must be a string`);
  if (!Array.isArray(catalogue.jobs)) {
    findings.push(`${WORKSTATION_CATALOGUE_PATH}: jobs must be an array`);
    return names;
  }
  for (const [index, job] of catalogue.jobs.entries()) {
    if (typeof job?.script === "string") names.push(job.script);
    else findings.push(`${WORKSTATION_CATALOGUE_PATH}: jobs[${index}].script must be a string`);
  }
  return names;
}

/**
 * Enqueue each declared string script once, bounding the queue by declarations.
 */
function enqueueDeclaredScripts(names, scriptNames, visited, queue) {
  for (const name of names) {
    if (scriptNames.has(name) && !visited.has(name)) {
      visited.add(name);
      queue.push(name);
    }
  }
}

/**
 * Follow npm references and lifecycle hooks once per declared script; catalogue
 * targets join the queue only after a reached command invokes the Go runner.
 */
function reachedTestCommands(scripts, catalogue, relativePath) {
  const findings = Object.entries(scripts)
    .filter(([, command]) => typeof command !== "string")
    .map(([name]) => `${relativePath}: script ${name} must be a string`);
  const scriptNames = new Set(Object.keys(scripts).filter((name) => typeof scripts[name] === "string"));
  if (!scriptNames.has("test")) findings.push(`${relativePath}: script test is missing`);
  const queue = scriptNames.has("test") ? ["test"] : [];
  const visited = new Set(queue);
  let catalogueReached = false;
  for (let index = 0; index < queue.length && index < scriptNames.size; index += 1) {
    const name = queue[index];
    const segments = shellSegments(scripts[name]);
    const targets = [`pre${name}`, `post${name}`];
    for (const words of segments) {
      const npm = npmScriptTargets(words);
      targets.push(...npm.names);
      if (npm.malformed) findings.push(`${relativePath}: script ${name} runs npm run without a script name`);
    }
    if (!catalogueReached && segments.some(invokesWorkstationRunner)) {
      catalogueReached = true;
      targets.push(...catalogueScriptTargets(catalogue, findings));
    }
    enqueueDeclaredScripts(targets, scriptNames, visited, queue);
  }
  return { commands: queue.map((name) => ({ name, command: scripts[name] })), findings };
}

/**
 * Collect node test-runner operands from reached commands and reject bare
 * default discovery.
 * Test: scripts/engineering-policy.test.mjs
 * "test file reachability rejects unnamed npm runs and default discovery"
 */
function reachedTestArguments(commands, findings, relativePath) {
  const arguments_ = [];
  for (const { name, command } of commands) {
    for (const words of shellSegments(command)) {
      const operands = nodeTestOperands(words);
      if (operands === null) continue;
      if (operands.length === 0) {
        findings.push(`${relativePath}: script ${name} runs node --test without test file operands`);
      }
      arguments_.push(...operands);
    }
  }
  return arguments_;
}

/**
 * Require every inventoried test file to be an operand of a reached node test
 * runner, retaining POSIX path-segment semantics for glob operands.
 */
export function validateTestFileReachabilityObject(manifest, testFiles, catalogue, relativePath = "package.json") {
  const { commands, findings } = reachedTestCommands(manifest?.scripts ?? {}, catalogue, relativePath);
  const arguments_ = reachedTestArguments(commands, findings, relativePath);
  findings.push(...testFiles.filter((file) => !arguments_.some((argument) => (
    file === argument || path.posix.matchesGlob(file, argument)
  ))).sort().map((file) => (
    `${relativePath}: test file ${file} is run by no script reached from the test script`
  )));
  return findings;
}

/**
 * Inventory existing tracked and unignored untracked test files with bounded
 * Git output and time, preventing discovery outside the requested root.
 */
export function listTrackedTestFiles(root) {
  return listRepositoryFiles(root).filter((file) => TEST_FILE_PATTERN.test(file));
}

/**
 * Load the catalogue and Git inventory without throwing at the package boundary;
 * distinguish read, JSON parse, and inventory failures by artifact context.
 */
export function validateTestFileReachability(root, manifest, findings, listFiles = listTrackedTestFiles) {
  let body;
  try {
    body = readText(root, WORKSTATION_CATALOGUE_PATH);
  } catch (error) {
    findings.push(`${WORKSTATION_CATALOGUE_PATH}: cannot read: ${error.message}`);
    return;
  }
  let catalogue;
  try {
    catalogue = JSON.parse(body);
  } catch (error) {
    findings.push(`${WORKSTATION_CATALOGUE_PATH}: invalid JSON: ${error.message}`);
    return;
  }
  let testFiles;
  try {
    testFiles = listFiles(root);
  } catch (error) {
    findings.push(`repository: test file inventory failed: ${error.message}`);
    return;
  }
  findings.push(...validateTestFileReachabilityObject(manifest, testFiles, catalogue));
}

function validatePackage(root, findings) {
  const relativePath = "package.json";
  let manifest;
  try {
    manifest = JSON.parse(readText(root, relativePath));
  } catch (error) {
    findings.push(`${relativePath}: invalid JSON: ${error.message}`);
    return;
  }

  const workstationManifests = loadWorkstationManifests(root, findings);
  findings.push(...validateWorkstationShardScriptsObject(
    manifest,
    workstationManifests,
    relativePath,
  ));
  findings.push(...validateTopicRegistryScriptsObject(manifest, relativePath));
  findings.push(...validateImpactAuthorityScriptsObject(manifest, relativePath));
  findings.push(...validateTaxonomyImporterScriptObject(manifest, relativePath));
  findings.push(...validatePackageScripts(manifest, relativePath));
  findings.push(...validatePackageDependenciesAndMetadata(manifest, relativePath));
  validateTestFileReachability(root, manifest, findings);

  const ciWorkflowPath = ".github/workflows/ci.yml";
  const ciWorkflow = parseYaml(root, ciWorkflowPath, []);
  if (ciWorkflow) {
    findings.push(...validateFullCiFanOutCoverageObject(
      manifest,
      ciWorkflow,
      relativePath,
      ciWorkflowPath,
    ));
  }
}

export function validateRetiredHostingPaths(root = defaultRoot) {
  return forbiddenLegacyHostingPaths
    .filter((relativePath) => fs.existsSync(path.join(root, relativePath)))
    .map((relativePath) => `${relativePath}: retired ChatGPT Site path must remain absent`);
}

export function validateUnpinnedImageSourceLabels(root = defaultRoot) {
  const findings = [];
  for (const relativePath of unpinnedImageDefinitions) {
    const source = fs.existsSync(path.join(root, relativePath)) ? readText(root, relativePath) : "";
    const values = [...source.matchAll(/org\.opencontainers\.image\.source=(?:"([^"]*)"|(\S*))/gu)]
      .map((match) => match[1] ?? match[2]);
    if (values.length !== 1 || values[0] !== canonicalRepositoryUrl) {
      findings.push(
        `${relativePath}: org.opencontainers.image.source must be ${canonicalRepositoryUrl} exactly once`,
      );
    }
  }
  return findings;
}

function validateGoModule(root, findings) {
  const relativePath = "tooling/go.mod";
  const expected = [
    "module github.com/cordanaLLM/20-watts-was-enough/tooling",
    "",
    `go ${runtimePolicy.goVersion}`,
    "",
    "require github.com/yuin/goldmark/v2 v2.2.1",
    "",
  ].join("\n");
  if (readText(root, relativePath).replaceAll("\r\n", "\n") !== expected) {
    findings.push(
      `${relativePath}: must declare the canonical module, Go ${runtimePolicy.goVersion}, and the reviewed Goldmark v2 dependency`,
    );
  }
  const expectedSums = [
    "github.com/yuin/goldmark/v2 v2.2.1 h1:eMEwoRzgYbBlKWfk+lC0qdM60u/Vj8urUlXM0enygkk=",
    "github.com/yuin/goldmark/v2 v2.2.1/go.mod h1:G6M4/qOFtfn01/o14BU1UR2Lo5N3S9Qo7xCuz/sHjGQ=",
    "",
  ].join("\n");
  if (readText(root, "tooling/go.sum").replaceAll("\r\n", "\n") !== expectedSums) {
    findings.push("tooling/go.sum: must contain only the reviewed Goldmark v2 checksums");
  }
}

function validatePrinciples(root, findings) {
  const relativePath = "docs/principles.md";
  const source = readText(root, relativePath);
  for (let rule = 1; rule <= 10; rule += 1) {
    if (!source.includes(`**P10-${rule}**`)) {
      findings.push(`${relativePath}: missing adapted rule P10-${rule}`);
    }
  }

  for (const heading of [
    "Scientific integrity contract",
    "Research conduct and disclosure",
    "Ethics, correction, and review",
    "Experiment and reproducibility contract",
    "Software and supply-chain contract",
    "Repository and release contract",
    "Licensing contract",
  ]) {
    if (!source.includes(heading)) {
      findings.push(`${relativePath}: missing section ${heading}`);
    }
  }
}

// A repository ignorePaths list replaces the one config:recommended brings,
// so the preset entries are listed again next to the excluded folder.
const renovatePresetIgnorePaths = Object.freeze([
  "**/node_modules/**",
  "**/bower_components/**",
  "**/vendor/**",
  "**/examples/**",
  "**/__tests__/**",
  "**/test/**",
  "**/tests/**",
  "**/__fixtures__/**",
]);
// The CLRS generator lock is resolved once against a fixed cutoff; it changes
// only as a reviewed re-resolution, never as an update proposal.
// Test: scripts/engineering-policy.test.mjs
// "the update bot leaves the CLRS generator folder alone and keeps the preset ignore list"
const renovateExcludedFolders = Object.freeze(["tooling/clrs-generator/**"]);
// A tool version passed as a workflow input (the bot's dependency type
// `uses-with`) is bound to a lock outside the workflow: Python to the
// fixture-019 environment, Buildx to the PDF renderer lock. It moves with that
// lock, so no update group may carry it.
const renovateWorkflowToolVersionExclusion = "!uses-with";
const renovatePlainManagerName = /^[a-z0-9][a-z0-9-]*$/u;

function renovateGroupLeavesWorkflowToolVersionsOut(rule) {
  const depTypes = Array.isArray(rule.matchDepTypes) ? rule.matchDepTypes : [];
  if (depTypes.includes(renovateWorkflowToolVersionExclusion)) {
    return true;
  }
  const managers = Array.isArray(rule.matchManagers) ? rule.matchManagers : [];
  return managers.length > 0 && managers.every((name) => (
    typeof name === "string" && renovatePlainManagerName.test(name) && name !== "github-actions"
  ));
}

function renovateGroupFindings(config, rules, relativePath) {
  const findings = [];
  if (config?.groupName !== undefined && config?.groupName !== null) {
    findings.push(`${relativePath}: groupName outside packageRules would group workflow tool versions with every other update`);
  }
  rules.forEach((rule, index) => {
    if (rule === null || typeof rule !== "object" || rule.groupName === undefined || rule.groupName === null) {
      return;
    }
    if (!renovateGroupLeavesWorkflowToolVersionsOut(rule)) {
      findings.push(
        `${relativePath}: packageRules[${index}] groups updates and must list ${renovateWorkflowToolVersionExclusion} in matchDepTypes or name only managers other than github-actions`,
      );
    }
  });
  return findings;
}

// The hosted bot updates lock files with tools it installs itself. Without an
// explicit constraint it ran a newer Node than the pinned one, and the strict
// engine check refused every lock update; the constraints name the pins.
// Test: scripts/engineering-policy.test.mjs
// "the update bot updates lock files with the pinned Node and npm"
function renovateToolConstraintFindings(config, relativePath) {
  const expected = { node: runtimePolicy.nodeVersion, npm: runtimePolicy.npmVersion };
  const constraints = config?.constraints;
  return Object.entries(expected)
    .filter(([tool, version]) => constraints?.[tool] !== version)
    .map(([tool, version]) => `${relativePath}: constraints.${tool} must be ${JSON.stringify(version)}`);
}

export function validateRenovateConfigObject(config, { actionNames, relativePath = "renovate.json" }) {
  const findings = [];
  findings.push(...renovateToolConstraintFindings(config, relativePath));
  const rules = Array.isArray(config?.packageRules) ? config.packageRules : [];
  if (rules.some((rule) => rule?.automerge === true)) {
    findings.push(`${relativePath}: automerge stays disabled until required CI and repository rules are verified`);
  }
  if (config?.timezone !== "Europe/Berlin") {
    findings.push(`${relativePath}: timezone must be Europe/Berlin`);
  }
  const ignorePaths = Array.isArray(config?.ignorePaths) ? config.ignorePaths : [];
  for (const folder of renovateExcludedFolders) {
    if (!ignorePaths.includes(folder)) {
      findings.push(`${relativePath}: ignorePaths must exclude ${folder}`);
    }
  }
  for (const preset of renovatePresetIgnorePaths) {
    if (!ignorePaths.includes(preset)) {
      findings.push(`${relativePath}: ignorePaths must keep the preset entry ${preset}`);
    }
  }
  findings.push(...renovateGroupFindings(config, rules, relativePath));
  findings.push(...renovateLockstepFindings(config, rules, { actionNames, relativePath }));
  return findings;
}

// validateWorkflowTree reports an entry that is not a regular file.
function workflowTexts(root) {
  const directory = ".github/workflows";
  return Object.fromEntries(fs.readdirSync(path.join(root, directory), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/u.test(entry.name))
    .map(({ name }) => [`${directory}/${name}`, readText(root, `${directory}/${name}`)]));
}

export function validateRenovate(root, findings) {
  const relativePath = "renovate.json";
  let config;
  try {
    config = JSON.parse(readText(root, relativePath));
  } catch (error) {
    findings.push(`${relativePath}: invalid JSON: ${error.message}`);
    return;
  }
  // validateWorkflowTree reports what is wrong with the pin sources.
  const actionNames = renovateActionNames(loadPinAuthority(root).authority.actionPins);
  findings.push(...validateRenovateConfigObject(config, { actionNames, relativePath }));
  findings.push(...trivyPinFindings(workflowTexts(root)));
}

function pullRequestTitleTriggerIsExact(trigger) {
  const expectedEvents = ["opened", "edited", "synchronize", "reopened", "ready_for_review"];
  return (
    Object.keys(trigger ?? {}).every((key) => ["branches", "types"].includes(key))
    && trigger?.branches?.length === 1
    && trigger.branches[0] === "main"
    && trigger?.types?.length === expectedEvents.length
    && expectedEvents.every((event) => trigger.types.includes(event))
  );
}

function pullRequestTitleWorkflowIsExact(workflow) {
  return (
    workflow?.name === "PR title"
    && Object.keys(workflow ?? {}).every((key) => [
      "name", "on", "permissions", "concurrency", "jobs",
    ].includes(key))
    && Object.keys(workflow?.on ?? {}).length === 2
    && mergeGroupTriggerIsExact(workflow?.on?.merge_group)
    && pullRequestTitleTriggerIsExact(workflow?.on?.pull_request)
    && Object.keys(workflow?.permissions ?? {}).length === 0
    && workflow?.concurrency?.group === supersededRunConcurrencyGroup
    && workflow?.concurrency?.["cancel-in-progress"] === true
    && Object.keys(workflow?.concurrency ?? {}).length === 2
    && workflow?.defaults === undefined
    && Object.keys(workflow?.jobs ?? {}).length === 1
  );
}

function pullRequestTitleJobIsExact(titleJob, expectedName = "PR title", expectedIf) {
  return (
    titleJob?.name === expectedName
    && titleJob?.if === expectedIf
    && titleJob?.["runs-on"] === "ubuntu-26.04"
    && titleJob?.["timeout-minutes"] === 5
    && continueOnErrorIsDisabled(titleJob)
    && titleJob?.defaults === undefined
    && titleJob?.container === undefined
    && titleJob?.services === undefined
    && Array.isArray(titleJob?.steps)
    && titleJob.steps.length === 2
    && mergeGroupNoticeStepIsExact(
      titleJob.steps[0],
      "The PR title check was decided on the pull request; a merge group has no title to check.",
    )
    && Object.keys(titleJob ?? {}).every((key) => (
      ["name", "runs-on", "timeout-minutes", "steps"].includes(key)
      || (key === "if" && expectedIf !== undefined)
    ))
  );
}

function pullRequestTitleRun(managedTypes) {
  return [
    `if ! printf '%s\\n' "$PR_TITLE" | grep -qE '^(${managedTypes.join("|")})(\\([^()]{1,64}\\))?(!)?:[[:space:]]+[^[:space:]]'; then`,
    "  echo \"::error::PR title must use Conventional Commits: <type>(<scope>): <description>\"",
    "  exit 1",
    "fi",
    "",
  ].join("\n");
}

function pullRequestTitleStepIsExact(titleStep, expectedRun) {
  return (
    titleStep?.name === "Require a Conventional Commit title"
    && titleStep?.run === expectedRun
    && titleStep?.env?.PR_TITLE === "${{ github.event.pull_request.title }}"
    && Object.keys(titleStep?.env ?? {}).length === 1
    && titleStep?.if === "github.event_name != 'merge_group'"
    && continueOnErrorIsDisabled(titleStep)
    && titleStep?.shell === undefined
    && Object.keys(titleStep ?? {}).every((key) => ["name", "if", "env", "run"].includes(key))
  );
}

export function validatePullRequestTitleTypeAuthority(
  workflow,
  manifest,
  workflowPath = ".github/workflows/pr-title.yml",
  manifestPath = ".github/labels.json",
) {
  const finding = `${workflowPath}: PR title types must exactly match managed type:* labels in ${manifestPath}`;
  const managedTypes = (manifest?.labels ?? [])
    .map((label) => label?.name)
    .filter((name) => typeof name === "string" && name.startsWith("type:"))
    .map((name) => name.slice("type:".length));
  const uniqueManagedTypes = new Set(managedTypes);
  const expectedRun = pullRequestTitleRun(managedTypes);
  if (
    managedTypes.length === 0
    || uniqueManagedTypes.size !== managedTypes.length
    || managedTypes.some((type) => !/^[a-z][a-z0-9-]{0,31}$/u.test(type))
    || !pullRequestTitleWorkflowIsExact(workflow)
    || !pullRequestTitleJobIsExact(workflow?.jobs?.["pr-title"])
    || !pullRequestTitleStepIsExact(workflow?.jobs?.["pr-title"]?.steps?.[1], expectedRun)
  ) {
    return [finding];
  }
  return [];
}

function validateLabelManifestEntries(manifestPath, manifestLabels, findings) {
  const labels = new Set();
  for (const [index, label] of manifestLabels.entries()) {
    if (!label || typeof label !== "object" || typeof label.name !== "string") {
      findings.push(`${manifestPath}: entry ${index} needs a string name`);
      continue;
    }
    if (Object.keys(label).some((key) => !["color", "description", "name"].includes(key))) {
      findings.push(`${manifestPath}: label ${label.name} contains an unknown field`);
    }
    if (labels.has(label.name)) {
      findings.push(`${manifestPath}: duplicate label ${label.name}`);
    }
    labels.add(label.name);
    if (typeof label.color !== "string" || !/^[0-9a-f]{6}$/iu.test(label.color)) {
      findings.push(`${manifestPath}: label ${label.name} needs a six-digit color`);
    }
    if (
      typeof label.description !== "string"
      || label.description.length === 0
      || label.description.length > 100
    ) {
      findings.push(`${manifestPath}: label ${label.name} needs a 1-100 character description`);
    }
  }
  return labels;
}

function validateLabels(root, findings, issueForms) {
  const manifestPath = ".github/labels.json";
  const manifest = parseYaml(root, manifestPath, findings);
  if (
    !manifest
    || typeof manifest !== "object"
    || Array.isArray(manifest)
    || manifest.schema !== 1
    || Object.keys(manifest).some((key) => !["schema", "labels"].includes(key))
    || !Array.isArray(manifest.labels)
    || manifest.labels.length === 0
  ) {
    findings.push(`${manifestPath}: label manifest must be a closed schema-1 object with a non-empty labels sequence`);
    return;
  }

  const labels = validateLabelManifestEntries(manifestPath, manifest.labels, findings);

  const labelerPath = ".github/labeler.yml";
  const labeler = parseYaml(root, labelerPath, findings);
  if (!labeler || typeof labeler !== "object" || Array.isArray(labeler)) {
    findings.push(`${labelerPath}: path labeler must be a mapping`);
  } else {
    for (const label of Object.keys(labeler)) {
      if (!labels.has(label)) {
        findings.push(`${labelerPath}: path rule references undefined label ${label}`);
      }
    }
  }

  for (const [relativePath, form] of issueForms) {
    const formLabels = Array.isArray(form?.labels) ? form.labels : [];
    for (const label of formLabels) {
      if (!labels.has(label)) {
        findings.push(`${relativePath}: issue form references undefined label ${label}`);
      }
    }
  }

  const titleWorkflowPath = ".github/workflows/pr-title.yml";
  const titleWorkflow = parseYaml(root, titleWorkflowPath, findings);
  if (titleWorkflow) {
    findings.push(...validatePullRequestTitleTypeAuthority(
      titleWorkflow,
      manifest,
      titleWorkflowPath,
      manifestPath,
    ));
  }
}

function loadScientificRuntimeLock(root, findings) {
  const relativePath = "experiments/workstation/fixture-019/python-environment.lock.json";
  try {
    return JSON.parse(readText(root, relativePath));
  } catch (error) {
    findings.push(`${relativePath}: invalid JSON: ${error.message}`);
    return undefined;
  }
}

function loadNpmRuntimeLock(root, findings) {
  const relativePath = "scripts/npm-runtime-lock.json";
  try {
    return JSON.parse(readText(root, relativePath));
  } catch (error) {
    findings.push(`${relativePath}: invalid JSON: ${error.message}`);
    return undefined;
  }
}

const releasePermissions = { contents: "write", "id-token": "write", attestations: "write", packages: "write" };

function releaseCallerTriggersAreExact(workflow) {
  return Object.keys(workflow?.on ?? {}).sort().join() === "push,workflow_dispatch"
    && workflow.on.push?.tags?.join() === "v*.*.*"
    && Object.keys(workflow.on.push).join() === "tags"
    && propertiesMatch(workflow.on.workflow_dispatch?.inputs?.tag, { type: "string", required: true })
    && Object.keys(workflow?.permissions ?? {}).length === 0
    && workflow?.concurrency?.group === "research-release-publication"
    && workflow?.concurrency?.["cancel-in-progress"] === false;
}

export function validateReleaseCallerWorkflowObject(workflow, relativePath = ".github/workflows/release.yml") {
  const job = workflow?.jobs?.release;
  const accepted = Object.keys(workflow?.jobs ?? {}).join() === "release"
    && releaseCallerTriggersAreExact(workflow)
    && job?.uses === "./.github/workflows/release-build.yml"
    && Object.keys(job ?? {}).sort().join() === "permissions,uses,with"
    && Object.keys(job?.with ?? {}).join() === "tag"
    && job?.with?.tag === "${{ inputs.tag || github.ref_name }}"
    && propertiesMatch(job?.permissions, releasePermissions)
    && Object.keys(job?.permissions ?? {}).length === 4;
  return accepted ? [] : [`${relativePath}: release caller must pass the requested tag and exact publication permissions to the local trusted builder under the serialized release triggers`];
}

export function validateReleaseBuilderWorkflowObject(workflow, relativePath = ".github/workflows/release-build.yml") {
  const job = workflow?.jobs?.release;
  const steps = job?.steps ?? [];
  const findings = [];
  const accepted = Object.keys(workflow?.on ?? {}).join() === "workflow_call"
    && Object.keys(workflow.on.workflow_call?.inputs ?? {}).join() === "tag"
    && propertiesMatch(workflow.on.workflow_call?.inputs?.tag, { type: "string", required: true })
    && Object.keys(workflow?.jobs ?? {}).join() === "release"
    && releaseBuilderJobIsExact(job)
    && steps.every(continueOnErrorIsDisabled)
    && !steps.some((step) => actionUses(step, "actions/download-artifact") || /gh\s+run\s+download/u.test(step?.run ?? ""))
    && steps.filter((step) => actionUses(step, "actions/checkout")).every((step, index) => index === 0 || step.with?.clean === false);
  recordExpectation(findings, accepted, `${relativePath}: trusted builder must accept only workflow_call, build in one bounded job with exact permissions, and preserve local assets without importing another job's artifacts`);
  validateReleaseSigningSteps(steps, relativePath, findings);
  validateReleaseSBOMSteps(steps, relativePath, findings);
  const provenanceChecks = steps.filter((step) => String(step.run ?? "").includes("gh attestation verify"));
  recordExpectation(findings, provenanceChecks.length === 4 && provenanceChecks.every((step) => (
    step.run.includes('--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/release-build.yml"')
    && !step.run.includes("/.github/workflows/release.yml")
  )), `${relativePath}: every release provenance check must trust the reusable builder identity`);
  return findings;
}

/**
 * Accepts a release builder job object pinning a 113-minute timeout, exact write permissions for contents, id-token, attestations, and packages, disabled continue-on-error, and no job dependencies or conditions.
 * @param {object} job - Release builder job object to validate.
 * @returns {boolean} True if the release builder job boundary matches policy exactly.
 */
function releaseBuilderJobIsExact(job) {
  return propertiesMatch(job?.permissions, releasePermissions)
    && Object.keys(job?.permissions ?? {}).length === 4
    && job?.["timeout-minutes"] === 113
    && job?.needs === undefined
    && job?.if === undefined
    && continueOnErrorIsDisabled(job);
}

const cosignReleasePattern = /^v3\.(\d+)\.(\d+)$/;

function isApprovedCosignRelease(release) {
  if (typeof release !== "string") return false;
  const match = cosignReleasePattern.exec(release);
  if (!match) return false;
  const minor = Number.parseInt(match[1], 10);
  const patch = Number.parseInt(match[2], 10);
  return minor > 1 || (minor === 1 && patch >= 3);
}

function validateReleaseSigningSteps(steps, relativePath, findings) {
  const installer = findStepByName(steps, "Install the pinned cosign client");
  recordExpectation(findings, actionUses(installer, "sigstore/cosign-installer")
    && isApprovedCosignRelease(installer?.with?.["cosign-release"]),
  `${relativePath}: release must install an exact cosign v3.x.y client >= v3.1.3`);
  for (const [label, suffix, output, flag] of [
    ["static 20w", "20w", "build-tooling-image", "tooling"],
    ["Fixture 007", "fixture-007", "build-fixture-007-image", "fixture007"],
    ["Fixture 019", "fixture-019", "build-fixture-019-image", "fixture019"],
  ]) {
    const sign = findStepByName(steps, `Sign the freshly built ${label} digest`);
    const attestIndex = steps.findIndex((step) => step.name === `Attest the freshly built ${label} digest`);
    recordExpectation(findings, sign?.if === `${releaseMutationGuard} && steps.image-status.outputs.${flag}_publish == 'true'`
      && sign?.env?.IMAGE_DIGEST === `\${{ steps.${output}.outputs.digest }}`
      && sign?.run === `cosign sign --yes --timeout 3m "ghcr.io/\${IMAGE_REPOSITORY}-${suffix}@\${IMAGE_DIGEST}"`
      && steps.indexOf(sign) > attestIndex && attestIndex >= 0,
    `${relativePath}: cosign must sign only the freshly attested ${label} digest`);
  }
  const sign = findStepByName(steps, "Sign the final release checksums");
  const verify = findStepByName(steps, "Verify the checksum signature and complete asset inventory");
  recordExpectation(findings, sign?.if === releaseMutationGuard
    && stringIncludesAll(sign?.run, ['if [[ ! -f "$bundle" ]]', 'cosign sign-blob --yes --timeout 3m --bundle "$bundle" build/release/assets/SHA256SUMS'])
    && stringIncludesAll(verify?.run, ["cosign verify-blob", "SHA256SUMS.sigstore.json", "/.github/workflows/release-build.yml@refs/tags/${RELEASE_TAG}", "--certificate-oidc-issuer https://token.actions.githubusercontent.com", "--phase publication"])
    && verify?.if === undefined
    && steps.indexOf(sign) > steps.findIndex((step) => step.name === "Materialize the immutable OCI image authority")
    && steps.indexOf(verify) > steps.indexOf(sign)
    && steps.indexOf(verify) < steps.findIndex((step) => step.name === "Attest the complete release asset inventory"),
  `${relativePath}: final checksums need a verified reusable-workflow signature bundle before asset attestation and publication`);
}

function validateReleaseSBOMSteps(steps, relativePath, findings) {
  const source = findStepByName(steps, "Export the exact tagged source for its SBOM");
  const generate = findStepByName(steps, "Generate the tagged-source SPDX SBOM");
  const attest = findStepByName(steps, "Attest the source SBOM to the release assets");
  recordExpectation(findings, source?.if === releaseMutationGuard
    && stringIncludesAll(source?.run, ["git archive HEAD | tar -x -C build/sbom-source"])
    && actionUses(generate, "anchore/sbom-action") && generate?.if === releaseMutationGuard
    && propertiesMatch(generate?.with, {
      path: "build/sbom-source", format: "spdx-json", "output-file": "build/source.spdx.json",
      "upload-artifact": false, "upload-release-assets": false, "dependency-snapshot": false,
    })
    && actionUses(attest, "actions/attest-sbom") && attest?.if === releaseMutationGuard
    && propertiesMatch(attest?.with, { "subject-path": "build/release/assets/*", "sbom-path": "build/source.spdx.json" })
    && steps.indexOf(source) < steps.indexOf(generate) && steps.indexOf(generate) < steps.indexOf(attest),
  `${relativePath}: tagged-source SPDX SBOM must bind the final release assets without independent uploads`);
}

function validateReleaseWorkflowPolicy(workflow, relativePath, authorities, findings) {
  const { lock, pins } = authorities;
  findings.push(...validateReleaseWorkflowObject(workflow, relativePath, pins));
  findings.push(...validateReleaseExperimentImageWorkflowObject(workflow, relativePath, defaultRoot, pins));
  findings.push(...validateScientificRuntimeWorkflowObject(
    workflow,
    lock,
    "release",
    relativePath,
  ));
  findings.push(...validateJavaScriptRuntimeWorkflowObject(workflow, "release", relativePath));
  findings.push(...validateGoRuntimeWorkflowObject(workflow, "release", relativePath));
  findings.push(...validateReadGuardSemgrepWorkflowObject(
    workflow,
    "release",
    (step) => step?.run?.trim() === "npm run check",
    relativePath,
  ));
  findings.push(...validatePDFRendererReproducibilityWorkflowObject(workflow, relativePath, pins));
}

function validateCiWorkflowPolicy(workflow, relativePath, authorities, findings) {
  const { lock, pins } = authorities;
  findings.push(...validateCiImpactWorkflowObject(workflow, relativePath));
  findings.push(...validateUncachedGoJobs(workflow, relativePath));
  findings.push(...validateCiExperimentImageWorkflowObject(workflow, relativePath, defaultRoot, pins));
  findings.push(...validateCiFuzzingWorkflowObject(workflow, relativePath));
  findings.push(...validateCiCodeShapeResetWorkflowObject(workflow, relativePath));
  findings.push(...validateCiNativeReleaseWorkflowObject(workflow, relativePath));
  findings.push(...validateCiGoRaceAndPlatformWorkflowObject(workflow, relativePath));
  findings.push(...validateCiGoLaneSemgrepWorkflowObject(workflow, relativePath));
  findings.push(...validateResearchLanePythonWorkflowObject(workflow, relativePath));
  findings.push(...validateScientificRuntimeWorkflowObject(
    workflow,
    lock,
    "workstation-artifacts",
    relativePath,
  ));
  for (const jobName of [
    "quality-full",
    "impact-common",
    "lane-release",
    "lane-research",
    "lane-site",
    "lane-site-browser",
  ]) {
    findings.push(...validateJavaScriptRuntimeWorkflowObject(workflow, jobName, relativePath));
  }
  for (const jobName of ["lane-go", "lane-release", "lane-research"]) {
    findings.push(...validateGoRuntimeWorkflowObject(workflow, jobName, relativePath));
  }
  findings.push(...validatePDFRendererReproducibilityWorkflowObject(workflow, relativePath, pins));
}

// Workflows the Praetor engine writes and its audit compares byte for byte, so
// this repository cannot edit them to meet its own workflow policy (decision
// 0095). For exactly these paths the generic policy is replaced by the rules
// below: explicit read-only permissions, the hosted runner label, a job
// timeout, ready_for_review on pull requests and every action at a full commit
// SHA. Every other workflow file, whatever its name or origin, gets the full policy.
export const engineManagedWorkflowPaths = Object.freeze([
  ".github/workflows/praetor-api.yml",
  ".github/workflows/praetor-docs.yml",
]);

function permissionsGrantWrite(permissions) {
  if (typeof permissions === "string") return permissions !== "read-all";
  return permissions !== null
    && typeof permissions === "object"
    && Object.values(permissions).includes("write");
}

// The reviewed steps of each engine-written job without the action versions, which the
// update bot moves. After an engine update, review the new steps and set the digest that
// the finding names.
const compatibilityStepsDigest = "cc57f1c7a8d896f4e1684577f5a9115ddfb4f33c37e3aa9152521676b318ca52";
const engineManagedStepDigests = Object.freeze({
  ".github/workflows/praetor-api.yml": compatibilityStepsDigest,
  ".github/workflows/praetor-docs.yml": "d9aae1fd0e75038c9324d697699096f451eba00fcfea86952d5c9230d75ba7ee",
});

function engineManagedStepsDigest(steps) {
  const text = String(JSON.stringify(steps)).replace(/("uses":"[^"@]+)@[^"]*"/gu, '$1"');
  return createHash("sha256").update(text).digest("hex");
}

function validateEngineManagedWorkflowJob(job, jobName, relativePath) {
  if (!job || typeof job !== "object" || Array.isArray(job)) {
    return [`${relativePath}: job ${jobName} must be a mapping`];
  }
  const findings = [];
  if (!Number.isFinite(job["timeout-minutes"]) || job["timeout-minutes"] <= 0) {
    findings.push(`${relativePath}: job ${jobName} needs a positive timeout-minutes`);
  }
  if (job["runs-on"] !== "ubuntu-26.04") {
    findings.push(
      `${relativePath}: public-repository job ${jobName} must run on GitHub-hosted ubuntu-26.04`,
    );
  }
  if (job.permissions !== undefined && permissionsGrantWrite(job.permissions)) {
    findings.push(`${relativePath}: engine-managed job ${jobName} must not grant write access`);
  }
  const digest = engineManagedStepsDigest(job.steps);
  if (digest !== engineManagedStepDigests[relativePath]) {
    findings.push(`${relativePath}: job ${jobName} must keep its reviewed steps; their digest is now ${digest}`);
  }
  return findings;
}

export function validateEngineManagedWorkflowObject(workflow, relativePath) {
  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) {
    return [`${relativePath}: workflow root must be a mapping`];
  }
  const findings = validatePullRequestTrigger(workflow, relativePath);
  if (!workflow.permissions || typeof workflow.permissions !== "object") {
    findings.push(`${relativePath}: declare explicit top-level permissions`);
  } else if (permissionsGrantWrite(workflow.permissions)) {
    findings.push(`${relativePath}: top-level permissions must not grant write access`);
  }
  const jobs = workflow.jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs) || Object.keys(jobs).length === 0) {
    findings.push(`${relativePath}: jobs must be a non-empty mapping`);
  } else {
    for (const [jobName, job] of Object.entries(jobs)) {
      findings.push(...validateEngineManagedWorkflowJob(job, jobName, relativePath));
    }
  }
  for (const action of collectUses(workflow)) {
    if (!action.value.startsWith("./") && !actionDigestPattern.test(action.value)) {
      findings.push(
        `${relativePath}: ${action.location} must pin an external action to a full commit SHA; got ${action.value}`,
      );
    }
  }
  return findings;
}

// A superseded pull-request run cancels so it stops holding jobs under the
// organisation's job cap; a main run keys its group on the commit and always
// finishes, because the main rollup needs every commit's result. Paths are
// compared as whole strings and engine-managed workflows are skipped.
// Test: scripts/engineering-policy.test.mjs
// "superseded pull-request runs cancel on branches while main runs never cancel"
export const supersededRunConcurrencyGroup =
  "${{ github.workflow }}-${{ github.ref == 'refs/heads/main' && github.sha || github.ref }}";

export const supersededRunCancellationWorkflowPaths = Object.freeze([
  ".github/workflows/ci.yml",
  ".github/workflows/codeql.yml",
  ".github/workflows/scorecard.yml",
]);

// Metadata events queue in order; cancelling drops label/milestone writes.
export const serialisedPullRequestWorkflowPaths = Object.freeze([
  ".github/workflows/labeler.yml",
]);

function workflowTriggersOnPullRequest(workflow) {
  const on = workflow?.on;
  if (typeof on === "string") return on === "pull_request";
  if (Array.isArray(on)) return on.includes("pull_request");
  return on !== null && typeof on === "object" && Object.hasOwn(on, "pull_request");
}

export function validateSupersededRunCancellationWorkflowObject(
  workflow,
  relativePath = "workflow.yml",
) {
  if (!workflow || typeof workflow !== "object") {
    return [];
  }
  if (
    engineManagedWorkflowPaths.includes(relativePath)
    || serialisedPullRequestWorkflowPaths.includes(relativePath)
  ) {
    return [];
  }
  const applies = supersededRunCancellationWorkflowPaths.includes(relativePath)
    || workflowTriggersOnPullRequest(workflow);
  if (!applies) {
    return [];
  }
  const concurrency = workflow.concurrency;
  if (
    !concurrency
    || typeof concurrency !== "object"
    || Array.isArray(concurrency)
    || concurrency.group !== supersededRunConcurrencyGroup
    || concurrency["cancel-in-progress"] !== true
  ) {
    return [
      `${relativePath}: concurrency must cancel superseded runs on every ref except main (group ${supersededRunConcurrencyGroup}, cancel-in-progress true)`,
    ];
  }
  return [];
}

function validateWorkflowPolicy(workflow, relativePath, authorities, findings) {
  if (engineManagedWorkflowPaths.includes(relativePath)) {
    findings.push(...validateEngineManagedWorkflowObject(workflow, relativePath));
    return;
  }
  findings.push(...validateWorkflowObject(workflow, relativePath, authorities.pins));
  if (relativePath === ".github/workflows/soak.yml") {
    findings.push(...validateScheduledSoakWorkflowObject(workflow, relativePath));
  }
  findings.push(...validateSupersededRunCancellationWorkflowObject(workflow, relativePath));
  findings.push(...validatePublicRepositoryRunnerWorkflowObject(workflow, relativePath));
  findings.push(...validateNodeSetupWorkflowObject(workflow, relativePath));
  const auditJobName = relativePath === ".github/workflows/ci.yml"
    ? "quality-full"
    : relativePath === ".github/workflows/release-build.yml"
      ? "release"
      : undefined;
  findings.push(...validateDependencyAuditWorkflowObject(workflow, auditJobName, relativePath));
  if (relativePath === ".github/workflows/release.yml") {
    findings.push(...validateReleaseCallerWorkflowObject(workflow, relativePath));
  }
  if (relativePath === ".github/workflows/release-build.yml") {
    findings.push(...validateReleaseBuilderWorkflowObject(workflow, relativePath));
    validateReleaseWorkflowPolicy(workflow, relativePath, authorities, findings);
  }
  if (relativePath === ".github/workflows/ci.yml") {
    validateCiWorkflowPolicy(workflow, relativePath, authorities, findings);
  }
  if (relativePath === ".github/workflows/github-pages.yml") {
    findings.push(...validateJavaScriptRuntimeWorkflowObject(workflow, "build", relativePath));
    findings.push(...validateGoRuntimeWorkflowObject(
      workflow,
      "verify-public-transport",
      relativePath,
    ));
    findings.push(...validatePagesPublicTransportWorkflowObject(workflow, relativePath, authorities.pins));
    findings.push(...validatePagesVerifiedRestoreWorkflowObject(workflow, relativePath));
  }
  if (relativePath === ".github/workflows/codeql.yml") {
    findings.push(...validateCodeQlImpactWorkflowObject(workflow, relativePath));
    findings.push(...validateGoCodeQlWorkflowObject(workflow, relativePath));
  }
  if (relativePath === ".github/workflows/sync-repository-metadata.yml") {
    findings.push(...validateRepositoryMetadataSyncWorkflowObject(workflow, relativePath));
  }
  if (relativePath === ".github/workflows/labeler.yml") {
    findings.push(...validatePullRequestMetadataWorkflowObject(workflow, relativePath));
  }
}

export function validateWorkflowTree(root, scientificRuntimeLock) {
  const { authority, findings } = loadPinAuthority(root);
  const authorities = { lock: scientificRuntimeLock, pins: authority };
  const directory = path.join(root, ".github", "workflows");
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    return [".github/workflows: cannot enumerate workflow policy surface: " + error.message];
  }
  const workflows = new Map();
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!/\.ya?ml$/u.test(entry.name)) continue;
    const relativePath = path.posix.join(".github/workflows", entry.name);
    if (!entry.isFile()) {
      findings.push(relativePath + ": workflow policy surface must be a regular file");
      continue;
    }
    const workflow = parseYaml(root, relativePath, findings);
    // Every later rule iterates the steps, so a malformed value stops here.
    if (Object.values(workflow?.jobs ?? {}).some((job) => job?.steps !== undefined && !Array.isArray(job.steps))) {
      findings.push(`${relativePath}: the steps of a job must be a list`);
    } else if (workflow) {
      workflows.set(relativePath, workflow);
      validateWorkflowPolicy(workflow, relativePath, authorities, findings);
    }
  }
  findings.push(...validateRequiredCheckMergeGroups(workflows, requiredCheckNames(root, findings)));
  return findings;
}

function validateIssuePolicy(root, findings) {
  const issueForms = [];
  for (const relativePath of issueFormFiles) {
    const form = parseYaml(root, relativePath, findings);
    if (form) {
      issueForms.push([relativePath, form]);
      findings.push(...validateIssueForm(form, relativePath));
      if (relativePath === ".github/ISSUE_TEMPLATE/experiment-protocol-problem.yml") {
        findings.push(...validateExperimentReportIdentity(form, relativePath));
      }
      if (relativePath === ".github/ISSUE_TEMPLATE/experiment-run-failure.yml") {
        findings.push(...validateExperimentRunFailureForm(form, relativePath));
      }
    }
  }
  validateLabels(root, findings, issueForms);

  const issueConfigPath = ".github/ISSUE_TEMPLATE/config.yml";
  const issueConfig = parseYaml(root, issueConfigPath, findings);
  if (issueConfig) findings.push(...validateIssueConfig(issueConfig, issueConfigPath));

  const fundingPath = ".github/FUNDING.yml";
  const funding = parseYaml(root, fundingPath, findings);
  if (funding) findings.push(...validateFundingConfig(funding, fundingPath));
}

export function validateExperimentReportIdentity(
  form,
  relativePath = ".github/ISSUE_TEMPLATE/experiment-protocol-problem.yml",
) {
  const findings = [];
  const items = Array.isArray(form?.body) ? form.body : [];
  const digest = items.find((item) => item?.id === "released_image_digest");
  const releaseTag = items.find((item) => item?.id === "release_tag");
  const execution = items.find((item) => item?.id === "container_execution");
  if (
    digest?.type !== "input"
    || !digest.attributes?.description?.includes("image@sha256")
    || !digest.attributes?.description?.includes("tag alone is not sufficient")
  ) {
    findings.push(`${relativePath}: experiment reports must request an exact released image@sha256 identity`);
  }
  if (
    releaseTag?.type !== "input"
    || !releaseTag.attributes?.description?.includes("separately from the immutable digest")
  ) {
    findings.push(`${relativePath}: experiment reports must keep the release tag separate from the image digest`);
  }
  if (
    execution?.type !== "textarea"
    || !execution.attributes?.description?.includes("architecture")
    || !execution.attributes?.description?.includes("NO_RESULT receipt")
  ) {
    findings.push(`${relativePath}: experiment reports must capture the bounded container execution identity`);
  }
  return findings;
}

function descriptionIncludes(field, fragments) {
  const description = field?.attributes?.description;
  return typeof description === "string"
    && fragments.every((fragment) => description.includes(fragment));
}

function requiredRunFailureField(byId, id, type, relativePath, findings) {
  const field = byId.get(id);
  if (field?.type !== type || field.validations?.required !== true) {
    findings.push(`${relativePath}: ${id} must be a required ${type} field`);
  }
  return field;
}

function validateRunFailureImageIdentity(byId, relativePath, findings) {
  const image = byId.get("image_identity");
  if (
    image?.type !== "input"
    || image.validations?.required === true
    || !descriptionIncludes(image, ["If available", "image@sha256", "release tag"])
  ) {
    findings.push(`${relativePath}: image identity must optionally request an exact image@sha256 digest or release tag`);
  }
}

function validateRunFailurePlatform(byId, relativePath, findings) {
  const platform = requiredRunFailureField(byId, "platform", "input", relativePath, findings);
  if (!descriptionIncludes(platform, ["operating system", "architecture", "container runtime"])) {
    findings.push(`${relativePath}: platform must request operating system, architecture, and container runtime`);
  }
}

function validateRunFailureCommandAndLog(byId, relativePath, findings) {
  const command = requiredRunFailureField(byId, "command", "textarea", relativePath, findings);
  if (command?.attributes?.render !== "shell") {
    findings.push(`${relativePath}: command must be rendered as shell input`);
  }

  const failure = requiredRunFailureField(byId, "failure", "textarea", relativePath, findings);
  if (!descriptionIncludes(failure, ["run stopped", "shortest relevant", "log excerpt"])) {
    findings.push(`${relativePath}: failure must request the stopping point and shortest relevant log excerpt`);
  }
}

function validateRunFailureConfirmation(byId, relativePath, findings) {
  const confirmation = byId.get("confirmation");
  const options = Array.isArray(confirmation?.attributes?.options)
    ? confirmation.attributes.options
    : [];
  const requiresRedaction = options.some((option) => (
    option?.required === true && option?.label?.includes("I removed credentials")
  ));
  const requiresPublicConsent = options.some((option) => (
    option?.required === true
    && option?.label?.includes("public issue")
    && option.label.includes("consent")
  ));
  const requiresEveryCheck = options.every((option) => option?.required === true);
  if (
    confirmation?.type !== "checkboxes"
    || options.length !== 2
    || !requiresEveryCheck
    || !requiresRedaction
    || !requiresPublicConsent
  ) {
    findings.push(`${relativePath}: submission checks must require redaction and public-report consent`);
  }
}

export function validateExperimentRunFailureForm(
  form,
  relativePath = ".github/ISSUE_TEMPLATE/experiment-run-failure.yml",
) {
  const findings = [];
  const items = Array.isArray(form?.body) ? form.body : [];
  const byId = new Map(items.filter((item) => item?.id).map((item) => [item.id, item]));

  if (items.length > 7) {
    findings.push(`${relativePath}: failed-run intake must remain a short form with at most seven body items`);
  }

  requiredRunFailureField(byId, "experiment_ref", "input", relativePath, findings);
  validateRunFailureImageIdentity(byId, relativePath, findings);
  validateRunFailurePlatform(byId, relativePath, findings);
  validateRunFailureCommandAndLog(byId, relativePath, findings);
  validateRunFailureConfirmation(byId, relativePath, findings);

  return findings;
}

function validateCitationAndOwnership(root, findings) {
  const citation = parseYaml(root, "CITATION.cff", findings);
  if (citation?.["cff-version"] !== "1.2.0") {
    findings.push("CITATION.cff: cff-version must be 1.2.0");
  }
  if (citation?.["repository-code"] !== "https://github.com/cordanaLLM/20-watts-was-enough") {
    findings.push("CITATION.cff: repository-code must name the canonical repository");
  }

  const codeowners = readText(root, ".github/CODEOWNERS");
  if (!codeowners.includes("@lusoris")) {
    findings.push(".github/CODEOWNERS: @lusoris must own the repository policy surface");
  }

  const gitleaks = readText(root, ".gitleaks.toml");
  if (!/^\s*useDefault\s*=\s*true\s*$/mu.test(gitleaks)) {
    findings.push(".gitleaks.toml: extend the default gitleaks ruleset");
  }
}

export function validateCurrentResearchDisclosure(root = defaultRoot) {
  const findings = [];
  let packageManifest;
  try {
    packageManifest = JSON.parse(readText(root, "package.json"));
  } catch (error) {
    findings.push(`package.json: current-version disclosure cannot be resolved: ${error.message}`);
    return findings;
  }

  const version = packageManifest?.version;
  if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version)) {
    findings.push("package.json: version must use MAJOR.MINOR.PATCH before resolving the current disclosure");
    return findings;
  }

  const relativePath = `research/disclosures/v${version}.md`;
  const absolutePath = path.join(root, relativePath);
  if (!fs.existsSync(absolutePath)) {
    findings.push(`${relativePath}: current-version research disclosure is missing`);
    return findings;
  }
  const information = fs.lstatSync(absolutePath);
  if (!information.isFile() || information.isSymbolicLink()) {
    findings.push(`${relativePath}: current-version research disclosure must be a regular, unlinked file`);
    return findings;
  }
  try {
    validateResearchDisclosure(readText(root, relativePath), version, relativePath);
  } catch (error) {
    findings.push(error.message);
  }
  return findings;
}

// lefthook.yml is the engine's rendering; lefthook-local.yml holds this
// repository's own jobs and is merged over it. The local file may touch a
// generated job only through an exception declared in
// scripts/dated-exceptions.json: one hook, one job, `skip: true` and an end
// day, `expires` (decisions 0095 and 0136). After that day the skip is refused
// like an undeclared one.
// Test: scripts/engineering-policy.test.mjs
// "a local hook file may skip a generated job only by a dated exception"
// Test: scripts/engineering-policy.test.mjs
// "the local hook file cannot change generated jobs or hook settings"
// Test: scripts/engineering-policy.test.mjs
// "a synthetic pre-commit exception permits only a used, unexpired skip"
const generatedHookFile = "lefthook.yml";
const localHookFile = "lefthook-local.yml";
export const generatedHookJobSkips = GENERATED_HOOK_JOB_SKIPS;

// Decision 0129: skipping the generated gate requires its exact replacement.
export const pinnedNodeGate = Object.freeze({
  hook: "pre-push",
  job: "pinned-node-gate",
  run: "go -C tooling run ./cmd/20w hooks pre-push-gate --root ..",
  generatedJob: "gate",
  generatedRun: "sh .config/lefthook/engine.sh gate run --path=. --admit-unsupported",
});

function isMapping(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateGeneratedHookJobOverride(hook, name, command, today, skips, relativePath) {
  const exception = skips.find((entry) => entry.hook === hook && entry.job === name);
  if (exception === undefined) {
    return [`${relativePath}: ${hook} command ${name} changes a generated job without a declared exception`];
  }
  const findings = [];
  if (!isMapping(command) || Object.keys(command).length !== 1 || command.skip !== true) {
    findings.push(`${relativePath}: the exception for ${hook} command ${name} may only set skip: true`);
  }
  if (today > exception.expires) {
    findings.push(
      `${relativePath}: the skip of ${hook} command ${name} ended on ${exception.expires}; remove it or decide a new date`,
    );
  }
  return findings;
}

function validateLocalHook(hook, body, generated, today, skips, relativePath) {
  if (!isMapping(body) || Object.keys(body).length !== 1 || !isMapping(body.commands)) {
    return [`${relativePath}: hook ${hook} may only declare a commands mapping`];
  }
  const findings = [];
  const generatedCommands = isMapping(generated?.[hook]?.commands) ? generated[hook].commands : {};
  for (const [name, command] of Object.entries(body.commands)) {
    if (Object.hasOwn(generatedCommands, name)) {
      findings.push(...validateGeneratedHookJobOverride(hook, name, command, today, skips, relativePath));
    }
  }
  return findings;
}

function validatePinnedNodeGeneratedRun(generated, relativePath) {
  const generatedRun = generated[pinnedNodeGate.hook]?.commands?.[pinnedNodeGate.generatedJob]?.run;
  return generatedRun === pinnedNodeGate.generatedRun ? [] : [
    `${relativePath}: generated pre-push command gate runs ${generatedRun}; pinned-node-gate replays ${pinnedNodeGate.generatedRun}; change tooling/internal/pinnednode and this pin together`,
  ];
}

function validatePinnedNodeGate(local, generated, relativePath) {
  const commands = local[pinnedNodeGate.hook]?.commands;
  if (!isMapping(commands)) return [];
  const replacement = commands[pinnedNodeGate.job];
  if (commands[pinnedNodeGate.generatedJob]?.skip !== true) {
    return Object.hasOwn(commands, pinnedNodeGate.job)
      ? [`${relativePath}: pinned-node-gate without the gate skip runs the gate twice`]
      : [];
  }
  const findings = [];
  if (!isMapping(replacement) || Object.keys(replacement).length !== 1 || replacement.run !== pinnedNodeGate.run) {
    findings.push(`${relativePath}: pre-push command gate is skipped, so pinned-node-gate must run exactly ${pinnedNodeGate.run}`);
  }
  findings.push(...validatePinnedNodeGeneratedRun(generated, relativePath));
  return findings;
}

function validateUnusedHookJobSkips(local, skips, relativePath) {
  const findings = [];
  for (const exception of skips) {
    const commands = local[exception.hook]?.commands ?? {};
    if (Object.hasOwn(commands, exception.job)) continue;
    // The double-run diagnostic already reports this missing gate skip.
    // Test: scripts/engineering-policy.test.mjs
    // "the pinned-node gate replays the generated gate line"
    if (exception.hook === pinnedNodeGate.hook && exception.job === pinnedNodeGate.generatedJob
      && Object.hasOwn(commands, pinnedNodeGate.job)) continue;
    findings.push(
      `${relativePath}: the declared exception for ${exception.hook} command ${exception.job} is unused; remove it`,
    );
  }
  return findings;
}

export function validateLocalHookObject(
  local,
  generated,
  today,
  skips = generatedHookJobSkips,
  relativePath = localHookFile,
) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(today)) {
    return [`${relativePath}: the comparison date must be a calendar day; got ${today}`];
  }
  if (!isMapping(local) || !isMapping(generated)) {
    return [`${relativePath}: ${localHookFile} and ${generatedHookFile} must each be a mapping`];
  }
  const findings = [];
  for (const [hook, body] of Object.entries(local)) {
    findings.push(...validateLocalHook(hook, body, generated, today, skips, relativePath));
  }
  findings.push(...validatePinnedNodeGate(local, generated, relativePath));
  findings.push(...validateUnusedHookJobSkips(local, skips, relativePath));
  return findings;
}

function validateLocalHooks(root, today, findings) {
  if (!fs.existsSync(path.join(root, localHookFile))) return;
  if (!fs.existsSync(path.join(root, generatedHookFile))) {
    findings.push(`${localHookFile}: ${generatedHookFile} is missing, so no local job can be judged`);
    return;
  }
  const local = parseYaml(root, localHookFile, findings);
  const generated = parseYaml(root, generatedHookFile, findings);
  if (local && generated) {
    findings.push(...validateLocalHookObject(local, generated, today));
  }
}

// The exclude list of tsconfig.json may name a file only through a dated
// entry of TYPE_CHECK_EXCEPTIONS: one path, its diagnostics, a reason and a
// last day (decision 0095, point 10). After that day the exclude is refused
// like an undeclared one. The include globs are pinned as well, because a
// narrower glob would remove a file without naming it. compilerOptions is not
// checked here.
// Test: scripts/engineering-policy.test.mjs
// "the type check leaves out a file only by a dated exception"
// Test: scripts/engineering-policy.test.mjs
// "the type-check configuration cannot drop a file by another route"
const typeCheckConfigFile = "tsconfig.json";
const typeCheckInclude = Object.freeze(["**/*.ts", "**/*.tsx", "**/*.mts"]);
const typeCheckBaseExcludes = Object.freeze(["node_modules"]);

function typeCheckExcludeFindings(excludes, today, exceptions) {
  const findings = [];
  for (const [index, excluded] of excludes.entries()) {
    const entry = exceptions.find((candidate) => candidate.path === excluded);
    if (excludes.indexOf(excluded) !== index) {
      findings.push(`${typeCheckConfigFile}: exclude repeats ${excluded}`);
    } else if (typeCheckBaseExcludes.includes(excluded)) {
      continue;
    } else if (entry === undefined) {
      findings.push(`${typeCheckConfigFile}: exclude names ${excluded} without a declared exception`);
    } else if (today > entry.expires) {
      findings.push(
        `${typeCheckConfigFile}: the type-check exception for ${excluded} ended on ${entry.expires}; remove it or decide a new date`,
      );
    }
  }
  return findings;
}

function typeCheckMissingExcludeFindings(excludes, exceptions) {
  const findings = typeCheckBaseExcludes
    .filter((base) => !excludes.includes(base))
    .map((base) => `${typeCheckConfigFile}: exclude must keep ${base}`);
  for (const entry of exceptions.filter((candidate) => !excludes.includes(candidate.path))) {
    findings.push(`${typeCheckConfigFile}: the declared exception for ${entry.path} is unused; remove it`);
  }
  return findings;
}

export function validateTypeCheckConfigObject(config, today, exceptions = TYPE_CHECK_EXCEPTIONS) {
  const malformed = engineFileExceptionFindings(exceptions, "diagnostics");
  if (!isCalendarDay(today)) {
    malformed.push(`the comparison date must be a calendar day; got ${today}`);
  }
  if (malformed.length > 0) {
    return malformed.map((finding) => `${typeCheckConfigFile}: ${finding}`);
  }
  if (!isMapping(config) || !Array.isArray(config.exclude)) {
    return [`${typeCheckConfigFile}: exclude must be a list`];
  }
  const findings = [];
  if (JSON.stringify(config.include) !== JSON.stringify(typeCheckInclude) || Object.hasOwn(config, "files")) {
    findings.push(
      `${typeCheckConfigFile}: include must be exactly ${typeCheckInclude.join(", ")} and files must be absent`,
    );
  }
  findings.push(...typeCheckExcludeFindings(config.exclude, today, exceptions));
  findings.push(...typeCheckMissingExcludeFindings(config.exclude, exceptions));
  return findings;
}

function validateTypeCheckConfig(root, today, findings) {
  let config;
  try {
    config = JSON.parse(readText(root, typeCheckConfigFile));
  } catch (error) {
    findings.push(`${typeCheckConfigFile}: cannot be read as JSON: ${error.message}`);
    return;
  }
  findings.push(...validateTypeCheckConfigObject(config, today));
}

function currentCalendarDay() {
  return new Date().toISOString().slice(0, 10);
}

export function validateRepositoryPolicy(root = defaultRoot, today = currentCalendarDay()) {
  const findings = [];

  for (const relativePath of requiredFiles) {
    if (!fs.existsSync(path.join(root, relativePath))) {
      findings.push(`${relativePath}: required policy surface is missing`);
    }
  }
  findings.push(...validateCurrentResearchDisclosure(root));
  findings.push(...validateRetiredHostingPaths(root));
  findings.push(...validatePortableOperationsTree(root));

  if (findings.some((finding) => finding.includes("required policy surface is missing"))) {
    return findings;
  }

  validatePackage(root, findings);
  validateGoModule(root, findings);
  validatePrinciples(root, findings);
  validateRenovate(root, findings);

  const scientificRuntimeLock = loadScientificRuntimeLock(root, findings);
  const npmRuntimeLock = loadNpmRuntimeLock(root, findings);

  if (scientificRuntimeLock) {
    findings.push(...validateScientificRuntimeLock(scientificRuntimeLock));
  }
  if (npmRuntimeLock) {
    findings.push(...validateNpmRuntimeLock(npmRuntimeLock));
  }
  findings.push(...validateNodeVersionFile(readText(root, nodeVersionFile)));
  validateScientificRequirements(root, findings);
  findings.push(...validateWorkflowTree(root, scientificRuntimeLock));
  validateLocalHooks(root, today, findings);
  validateTypeCheckConfig(root, today, findings);
  validateIssuePolicy(root, findings);
  validateCitationAndOwnership(root, findings);
  findings.push(...validateUnpinnedImageSourceLabels(root));

  return findings;
}

export function formatFindings(findings) {
  if (findings.length === 0) {
    return "Engineering policy validation passed.";
  }
  return [
    `Engineering policy validation failed with ${findings.length} finding(s):`,
    ...findings.map((finding) => `- ${finding}`),
  ].join("\n");
}

function main() {
  const findings = validateRepositoryPolicy(defaultRoot);
  console.log(formatFindings(findings));
  if (findings.length > 0) {
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (invokedPath === import.meta.url) {
  main();
}
