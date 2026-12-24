// What renovate.json must keep so that action commits move with the approved
// list and Trivy moves with its checksum, in one pull request each. Buildx, Node
// and Python get pull requests of their own: a person moves their derived copies.

import { isDeepStrictEqual } from "node:util";

import { parseDocument } from "yaml";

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

// A further matcher, template or switch would change what the bot proposes, so
// only the texts for people may differ.
function sameEntry(entry, expected) {
  const texts = { description: undefined, prBodyNotes: undefined };
  return isDeepStrictEqual({ ...entry, ...texts }, { ...expected, ...texts });
}

function ownBranchFindings(rules, relativePath) {
  const lastGroup = rules.findLastIndex((rule) => typeof rule?.groupName === "string");
  return ownBranchRules.flatMap(({ label, match }) => {
    const index = rules.findLastIndex((rule) => sameEntry(rule, { ...match, groupName: null }));
    if (index < 0) {
      return [`${relativePath}: packageRules must give ${label} a branch of its own: ${JSON.stringify(match)} with groupName null and no other setting`];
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
function disabledFindings(config, rules, { actionNames, relativePath }) {
  const names = new Set([
    ...actionNames,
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
 * @param {{actionNames: Iterable<string>, relativePath: string}} context - Approved actions as renovate.json would name them, and the path named in the findings.
 * @returns {string[]} One finding per missing or weakened entry.
 */
export function renovateLockstepFindings(config, rules, { actionNames, relativePath }) {
  const findings = [];
  const managers = Array.isArray(config?.customManagers) ? config.customManagers : [];
  const actionsManager = { managerFilePatterns: [actionPinsPattern] };
  if (!isDeepStrictEqual(config?.["github-actions"], actionsManager)) {
    findings.push(`${relativePath}: github-actions must be ${JSON.stringify(actionsManager)} so the approved commits move with the workflows`);
  }
  if (config?.enabledManagers !== undefined) {
    findings.push(`${relativePath}: enabledManagers would turn off managers that move pins together`);
  }
  if (!managers.some((manager) => sameEntry(manager, trivyManager))) {
    findings.push(`${relativePath}: customManagers must move the Trivy version and its archive checksum together`);
  }
  if (!managers.some((manager) => sameEntry(manager, buildxManager))) {
    findings.push(`${relativePath}: customManagers must move the Buildx client of the PDF renderer lock`);
  }
  findings.push(...ownBranchFindings(rules, relativePath), ...disabledFindings(config, rules, { actionNames, relativePath }));
  return findings;
}

/**
 * Names the approved actions as the bot does: by repository, without the folder
 * of an action inside it.
 *
 * @param {Map<string, string>} actionPins - Approved commit by action.
 * @returns {Set<string>} Every action name and every repository name.
 */
export function renovateActionNames(actionPins) {
  return new Set([...actionPins.keys()].flatMap((action) => [action, action.split("/", 2).join("/")]));
}

const trivyDownload = /^[^#\n]*"https:\/\/github\.com\/aquasecurity\/trivy\/releases\/download\/\$\{TRIVY_VERSION\}\//mu;
const trivyComparison = /^[^#\n]*"\$TRIVY_SHA256"[^#\n]*\| sha256sum --check\b/mu;

// The text match alone would accept a comment, a longer variable name or a pin on
// an unrelated step. The step that downloads the archive and compares its checksum
// must exist, and every step whose script names a value must receive both.
function installerReceives(text, { currentValue, currentDigest }) {
  const document = parseDocument(text, { strict: true, uniqueKeys: true });
  if (document.errors.length > 0) {
    return false;
  }
  const users = Object.values(document.toJS()?.jobs ?? {})
    .flatMap((job) => (Array.isArray(job?.steps) ? job.steps : []))
    .filter((step) => typeof step?.run === "string" && /TRIVY_(?:VERSION|SHA256)/u.test(step.run));
  return users.some(({ run }) => trivyDownload.test(run) && trivyComparison.test(run))
    && users.every(({ env }) => env?.TRIVY_VERSION === currentValue && env.TRIVY_SHA256 === currentDigest);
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
    const pairs = [...text.matchAll(new RegExp(`${trivyMatch}$`, "gmu"))];
    const lines = [...text.matchAll(/TRIVY_(?:VERSION|SHA256)["']?\s*[:=]/gu)].length;
    return pairs.length === wantedPairs && lines === 2 * wantedPairs && pairs.every((pair) => installerReceives(text, pair.groups))
      ? []
      : [`${file}: Trivy must be pinned once, in ${trivyWorkflow}, as a TRIVY_VERSION line with the release tag followed by its TRIVY_SHA256 line, the shape renovate.json moves, on the step that downloads and checks the archive`];
  });
}
