// What renovate.json must keep so that every copy of a pin moves in one pull
// request. Without these entries the bot opens a pull request that moves some
// copies, and the policy check refuses it until a person moves the rest.

import { isDeepStrictEqual } from "node:util";

import { ACTION_PINS_PATH } from "./pin-authority.mjs";

const actionPinsPattern = `/^${ACTION_PINS_PATH.replaceAll(".", "\\.")}$/`;

const trivyWorkflow = ".github/workflows/ci.yml";
const trivyMatch = "TRIVY_VERSION: (?<currentValue>v[0-9]+\\.[0-9]+\\.[0-9]+)\\n          TRIVY_SHA256: (?<currentDigest>[0-9a-f]{64})";
const trivyManager = Object.freeze({
  customType: "regex",
  managerFilePatterns: ["/^\\.github/workflows/ci\\.yml$/"],
  matchStrings: [trivyMatch],
  autoReplaceStringTemplate: "TRIVY_VERSION: {{{newValue}}}\n          TRIVY_SHA256: {{{newDigest}}}",
  depNameTemplate: "aquasecurity/trivy",
  datasourceTemplate: "github-release-attachments",
});

const buildxManager = Object.freeze({
  customType: "regex",
  managerFilePatterns: ["/^tooling/pdf-renderer/lock\\.json$/"],
  matchStrings: ["\"buildx_version\": \"(?<currentValue>[^\"]+)\",\\s*\"buildx_revision\": \"(?<currentDigest>[0-9a-f]{40})\""],
  depNameTemplate: "buildx",
  packageNameTemplate: "docker/buildx",
  datasourceTemplate: "github-tags",
  extractVersionTemplate: "^v(?<version>.+)$",
});

const ownBranchRules = Object.freeze([
  Object.freeze({
    label: "Buildx",
    match: Object.freeze({ matchDepNames: ["buildx"] }),
  }),
  Object.freeze({
    label: "the Node and Python runtimes",
    match: Object.freeze({
      matchPackageNames: [
        "node",
        "python",
        "docker.io/library/node",
        "docker.io/library/python",
        "actions/node-versions",
        "actions/python-versions",
      ],
      matchUpdateTypes: ["major", "minor", "patch"],
    }),
  }),
]);

function carries(entry, expected) {
  return Object.entries(expected).every(([key, value]) => isDeepStrictEqual(entry?.[key], value));
}

// A further template or switch would change what the manager proposes.
function sameManager(manager, expected) {
  return isDeepStrictEqual({ ...manager, description: undefined }, { ...expected, description: undefined });
}

// Every matcher of a rule narrows it, so the matchers must be exactly these.
function rulesOwnBranch(rule, match) {
  const matchers = Object.keys(rule ?? {}).filter((key) => key.startsWith("match"));
  return rule?.groupName === null
    && matchers.length === Object.keys(match).length
    && carries(rule, match);
}

function ownBranchFindings(rules, relativePath) {
  const lastGroup = rules.findLastIndex((rule) => typeof rule?.groupName === "string");
  return ownBranchRules.flatMap(({ label, match }) => {
    const index = rules.findLastIndex((rule) => rulesOwnBranch(rule, match));
    if (index < 0) {
      return [`${relativePath}: packageRules must give ${label} a branch of its own: ${JSON.stringify(match)} with groupName null`];
    }
    if (index < lastGroup) {
      return [`${relativePath}: packageRules[${lastGroup}] groups updates after the rule that gives ${label} a branch of its own`];
    }
    return [];
  });
}

// A disabled update would leave its pins behind without a pull request. Only
// package rules and an ignoreDeps list that spell a name out are found. A
// pattern, a rule by manager or file, an ignored path and a version limit are not.
function disabledFindings(config, rules, relativePath) {
  const names = new Set([
    buildxManager.depNameTemplate,
    buildxManager.packageNameTemplate,
    trivyManager.depNameTemplate,
    ...ownBranchRules.flatMap(({ match }) => match.matchPackageNames ?? []),
  ]);
  const finding = (place, ...lists) => {
    const named = lists.flat().filter((name) => names.has(name));
    return named.length > 0 ? [`${relativePath}: ${place} disables the updates of ${named.join(", ")}`] : [];
  };
  return [
    ...finding("ignoreDeps", config?.ignoreDeps),
    ...rules.flatMap((rule, index) => (rule?.enabled === false
      ? finding(`packageRules[${index}]`, rule.matchDepNames, rule.matchPackageNames)
      : [])),
  ];
}

/**
 * Checks the managers and rules that move every copy of a pin together.
 *
 * @param {object} config - Parsed renovate.json.
 * @param {object[]} rules - Its package rules.
 * @param {string} relativePath - Path named in the findings.
 * @returns {string[]} One finding per missing or weakened entry.
 */
export function renovateLockstepFindings(config, rules, relativePath) {
  const findings = [];
  const managers = Array.isArray(config?.customManagers) ? config.customManagers : [];
  const actionsManager = { managerFilePatterns: [actionPinsPattern] };
  if (!isDeepStrictEqual(config?.["github-actions"], actionsManager)) {
    findings.push(`${relativePath}: github-actions must be ${JSON.stringify(actionsManager)} so the approved commits move with the workflows`);
  }
  if (config?.enabledManagers !== undefined) {
    findings.push(`${relativePath}: enabledManagers would turn off managers that move pins together`);
  }
  if (!managers.some((manager) => sameManager(manager, trivyManager))) {
    findings.push(`${relativePath}: customManagers must move the Trivy version and its archive checksum together`);
  }
  if (!managers.some((manager) => sameManager(manager, buildxManager))) {
    findings.push(`${relativePath}: customManagers must move the Buildx client of the PDF renderer lock`);
  }
  findings.push(...ownBranchFindings(rules, relativePath), ...disabledFindings(config, rules, relativePath));
  return findings;
}

/**
 * Finds a Trivy version or checksum line that the bot would leave behind.
 *
 * @param {Record<string, string>} workflows - Workflow text by path.
 * @returns {string[]} One finding per workflow whose lines leave the manager's shape.
 */
export function trivyPinFindings(workflows) {
  return Object.entries(workflows).flatMap(([file, text]) => {
    const wantedPairs = file === trivyWorkflow ? 1 : 0;
    const pairs = [...text.matchAll(new RegExp(`${trivyMatch}$`, "gmu"))].length;
    const lines = [...text.matchAll(/TRIVY_(?:VERSION|SHA256)["']?\s*[:=]/gu)].length;
    return pairs === wantedPairs && lines === 2 * wantedPairs
      ? []
      : [`${file}: Trivy must be pinned once, in ${trivyWorkflow}, as a TRIVY_VERSION line with the release tag followed by its TRIVY_SHA256 line, the shape renovate.json moves`];
  });
}
