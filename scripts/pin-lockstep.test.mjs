// Planted cases for pins that live in several files: each one leaves a single
// copy behind and expects the policy check to name it.

import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseApprovedActionPins } from "./lib/approved-action-pins.mjs";
import { ACTION_PINS_PATH, loadPinAuthority, lockedBuildx, pinnedAction, RENDERER_LOCK_PATH } from "./lib/pin-authority.mjs";
import { renovateActionNames, trivyPinFindings } from "./lib/renovate-lockstep.mjs";
import { validateRenovate, validateRenovateConfigObject, validateWorkflowTree } from "./validate-engineering-policy.mjs";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const source = (relativePath) => readFileSync(path.join(repositoryRoot, relativePath), "utf8");
const ciPath = ".github/workflows/ci.yml";
const releasePath = ".github/workflows/release-build.yml";
const scientificLock = JSON.parse(source("experiments/workstation/fixture-019/python-environment.lock.json"));
const otherCommit = "0123456789".repeat(4);
const otherImage = "a".repeat(64);

function replaceOnce(text, from, to) {
  assert.ok(text.includes(from), `planted case needs ${from}`);
  return text.replace(from, to);
}

// A root with the tracked workflows and pin sources, some files changed.
function plantedRoot(t, changes) {
  const root = mkdtempSync(path.join(tmpdir(), "20w-pin-lockstep-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  cpSync(path.join(repositoryRoot, ".github/workflows"), path.join(root, ".github/workflows"), { recursive: true });
  for (const relativePath of [ACTION_PINS_PATH, RENDERER_LOCK_PATH, ".github/rulesets/main.json", "renovate.json"]) {
    mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
    writeFileSync(path.join(root, relativePath), source(relativePath));
  }
  for (const [relativePath, change] of Object.entries(changes)) {
    writeFileSync(path.join(root, relativePath), change(source(relativePath)));
  }
  return root;
}

function findingsAfter(t, changes) {
  return validateWorkflowTree(plantedRoot(t, changes), scientificLock);
}

test("the tracked workflows match both pin sources", (t) => {
  assert.deepEqual(findingsAfter(t, {}), []);
});

test("a workflow whose action commit moved without the pins file is refused", (t) => {
  const { authority } = loadPinAuthority(repositoryRoot);
  const checkout = pinnedAction(authority, "actions/checkout");
  const findings = findingsAfter(t, {
    ".github/workflows/codeql.yml": (text) => replaceOnce(text, checkout, `actions/checkout@${otherCommit}`),
  });
  assert.equal(findings.length, 1, findings.join("\n"));
  assert.match(findings[0], /^\.github\/workflows\/codeql\.yml: .+ must use the approved actions\/checkout@/u);
});

test("a pins file that moved without one workflow names that workflow", (t) => {
  const { authority } = loadPinAuthority(repositoryRoot);
  const pinned = pinnedAction(authority, "actions/labeler");
  const moved = `actions/labeler@${otherCommit}`;
  const findings = findingsAfter(t, { [ACTION_PINS_PATH]: (text) => replaceOnce(text, pinned, moved) });
  assert.ok(findings.length > 0);
  for (const finding of findings) {
    assert.ok(finding.includes(`must use the approved ${moved} pin; got ${pinned}`), finding);
  }
});

test("an action moved in the pins file and in every workflow passes, the exact step checks included", (t) => {
  const { authority } = loadPinAuthority(repositoryRoot);
  // The two workflows that the Praetor engine writes stay behind: the list does not cover them.
  const workflows = readdirSync(path.join(repositoryRoot, ".github/workflows")).filter((name) => !name.startsWith("praetor-"));
  const everywhere = Object.fromEntries([
    ACTION_PINS_PATH, ...workflows.map((name) => `.github/workflows/${name}`),
  ].map((relativePath) => [relativePath, (text) => [...authority.actionPins.keys()]
    .reduce((current, identity) => current.replaceAll(pinnedAction(authority, identity), `${identity}@${otherCommit}`), text)]));
  assert.deepEqual(findingsAfter(t, everywhere), []);
});

test("a workflow Buildx version or BuildKit image that lags the renderer lock is refused", (t) => {
  const { buildx } = loadPinAuthority(repositoryRoot).authority;
  const [, tag] = /buildkit:(v[0-9.]+)@/u.exec(buildx.buildkit);
  const lagging = {
    version: [`version: ${buildx.version}`, "version: v0.1.0"],
    image: [buildx.buildkit, `image=moby/buildkit:${tag}@sha256:${otherImage}`],
  };
  for (const relativePath of [ciPath, releasePath]) {
    const copies = source(relativePath).split(lagging.image[0]).length - 1;
    assert.ok(copies >= 2, `${relativePath} has ${copies} copies`);
    for (const [name, [from, to]] of Object.entries(lagging)) {
      for (let copy = 0; copy < copies; copy += 1) {
        const findings = findingsAfter(t, {
          [relativePath]: (text) => text.split(from).reduce((left, right, index) => (
            `${left}${index === copy + 1 ? to : from}${right}`
          )),
        });
        assert.ok(findings.length > 0, `${relativePath} ${name} copy ${copy}`);
        assert.ok(findings.every((finding) => finding.startsWith(`${relativePath}: `)), findings.join("\n"));
      }
    }
  }
});

test("a renderer lock that moved, or broke while the workflows hold null, names both workflows", (t) => {
  const { buildx } = loadPinAuthority(repositoryRoot).authority;
  const unset = (text) => text.replaceAll(buildx.version, "null").replaceAll(buildx.buildkit, "null");
  const moved = { [RENDERER_LOCK_PATH]: (text) => text.replace(/"buildx_version": "[^"]+"/u, '"buildx_version": "99.0.0"') };
  const otherBuildkit = { [RENDERER_LOCK_PATH]: (text) => text.replace(/(moby\/buildkit:v[0-9.]+@sha256:)[0-9a-f]{64}/u, `$1${otherImage}`) };
  const broken = { [RENDERER_LOCK_PATH]: () => "{}", [ciPath]: unset, [releasePath]: unset };
  for (const findings of [moved, otherBuildkit, broken].map((change) => findingsAfter(t, change))) {
    assert.ok([ciPath, releasePath].every((name) => findings.some((finding) => finding.startsWith(`${name}: `))), findings.join("\n"));
  }
});

test("a missing or malformed pin source approves nothing", (t) => {
  const empty = mkdtempSync(path.join(tmpdir(), "20w-pin-empty-"));
  t.after(() => rmSync(empty, { force: true, recursive: true }));
  const { authority, findings } = loadPinAuthority(empty);
  assert.deepEqual(findings, [
    `${ACTION_PINS_PATH}: cannot be read: ENOENT`,
    `${RENDERER_LOCK_PATH}: cannot be read: ENOENT`,
  ]);
  assert.equal(authority.actionPins.size, 0);
  assert.equal(pinnedAction(authority, "actions/checkout"), "actions/checkout@unapproved");
  assert.deepEqual(authority.buildx, { version: Number.NaN, buildkit: Number.NaN });

  const image = `moby/buildkit:v1.2.3@sha256:${otherImage}`;
  const lock = (builder) => lockedBuildx(JSON.stringify({ builder }));
  const valid = { buildx_version: "0.1.2", buildkit_version: "1.2.3", buildkit_image: image };
  assert.deepEqual(lock(valid), { buildx: { version: "v0.1.2", buildkit: `image=${image}` }, findings: [] });
  for (const change of [
    { buildx_version: "v0.1.2" }, { buildx_version: "0.1" }, { buildx_version: undefined },
    { buildkit_version: "1.2.4" }, { buildkit_version: "..", buildkit_image: image.replace("1.2.3", "..") },
    { buildkit_version: 1.2, buildkit_image: image.replace("1.2.3", "1.2") }, { buildkit_image: "moby/buildkit:v1.2.3" }, { buildkit_image: undefined },
    { buildkit_version: undefined, buildkit_image: undefined }, { buildkit_image: {} }, { buildkit_image: [image] },
  ]) {
    const refused = lock({ ...valid, ...change });
    assert.equal(refused.findings.length, 1, JSON.stringify(change));
    assert.deepEqual(refused.buildx, { version: Number.NaN, buildkit: Number.NaN });
  }
  assert.equal(lockedBuildx("null").findings.length, 1);
  assert.match(lockedBuildx("{").findings[0], /invalid JSON/u);
});

test("the pins file accepts only the line shape the update bot moves", () => {
  const line = `  - uses: owner/action@${otherCommit} # v1.2.3`;
  const valid = `# why\napproved_actions:\n${line}\n  - uses: owner/repo/path@${otherCommit} # v4\n`;
  assert.deepEqual(parseApprovedActionPins(valid), {
    pins: new Map([["owner/action", otherCommit], ["owner/repo/path", otherCommit]]),
    findings: [],
  });
  const refused = {
    "empty text": "",
    "comments only": "# why\n",
    "another key": `actions:\n${line}\n`,
    "no list": "approved_actions:\n",
    "a second key": `approved_actions:\n${line}\nother: 1\n`,
    "no indent": `approved_actions:\n${line.trimStart()}\n`,
    "no version comment": `approved_actions:\n${line.replace(/ #.*$/u, "")}\n`,
    "39 digits": `approved_actions:\n${line.replace(otherCommit, otherCommit.slice(1))}\n`,
    "41 digits": `approved_actions:\n${line.replace(otherCommit, `${otherCommit}0`)}\n`,
    "upper case": `approved_actions:\n${line.replace(otherCommit, "A".repeat(40))}\n`,
    "a tag": `approved_actions:\n${line.replace(otherCommit, "v1.2.3")}\n`,
    "a duplicate": `approved_actions:\n${line}\n${line}\n`,
    "an anchor": `approved_actions: &pins\n${line}\n`,
    "a second key in an item": `approved_actions:\n${line}\n    with: {}\n`,
    "Windows line ends": `approved_actions:\r\n${line}\r\n`,
  };
  for (const [name, text] of Object.entries(refused)) {
    const { pins, findings } = parseApprovedActionPins(text);
    assert.ok(findings.length > 0, name);
    assert.ok(findings.every((finding) => finding.startsWith(`${ACTION_PINS_PATH}: `)), name);
    assert.equal(pins.size, 0, name);
  }
});

test("the workflow tree is checked for required checks that merge groups cannot run", (t) => {
  const findings = findingsAfter(t, {
    ".github/workflows/praetor-api.yml": (text) => replaceOnce(text, "  merge_group:\n", ""),
  });
  assert.deepEqual(findings, [
    ".github/workflows/praetor-api.yml: required check Go API Compatibility needs a merge_group trigger, bare or with branches [main] and types [checks_requested]",
  ]);
});

test("Trivy stays in the shape that moves its version and checksum together", () => {
  const text = source(ciPath);
  assert.deepEqual(trivyPinFindings({ [ciPath]: text, "other.yml": "jobs: {}\n" }), []);
  const [block] = /TRIVY_VERSION: .+\n +TRIVY_SHA256: .+/u.exec(text);
  const [version, checksum] = block.split("\n");
  const refused = {
    "version without its tag prefix": block.replace(": v", ": "),
    "quoted version": block.replace(/: (v.+)\n/u, ": \"$1\"\n"),
    "checksum missing": version,
    "checksum first": `${checksum.trimStart()}\n          ${version}`,
    "short checksum": block.slice(0, -1),
    "long checksum": `${block}0`,
    "text after the checksum": `${block} # v0.1.0`,
    "a second pair": `${block}\n          ${block}`,
    "a quoted version line": `${block}\n          "TRIVY_VERSION": v0.1.0`,
    "a shell assignment": `${block}\n          # TRIVY_VERSION=v0.1.0`,
    "a second version line": `${block}\n          TRIVY_VERSION: v0.1.0`,
    "a version line in a comment": `# ${block}`,
    "a longer variable name": `OLD_${block}`,
    "a workflow that does not parse": `${block}\n          BROKEN: [`,
  };
  for (const [name, planted] of Object.entries(refused)) {
    const findings = trivyPinFindings({ [ciPath]: text.replace(block, planted) });
    assert.equal(findings.length, 1, name);
    assert.ok(findings[0].startsWith(`${ciPath}: Trivy must be pinned once`), name);
  }
  const inScript = replaceOnce(text, `env:\n          ${block}\n        run: |`, `run: |\n          ${block}`);
  assert.equal(trivyPinFindings({ [ciPath]: inScript }).length, 1);
  const pin = `        env:\n          ${block}\n`;
  const withoutPin = replaceOnce(text, pin, "");
  const otherStep = "      - name: Scan the built images with Trivy\n";
  const elsewhere = {
    "a pin on another step": replaceOnce(withoutPin, otherStep, `${otherStep}${pin}`),
    "a pin on another step that prints it": replaceOnce(
      withoutPin, otherStep, `      - name: Print the pin\n${pin}        run: echo "$TRIVY_VERSION $TRIVY_SHA256"\n${otherStep}`,
    ),
    "a pin on the whole job": replaceOnce(withoutPin, "\n  container-smoke:\n", `\n  container-smoke:\n${pin}`),
    "a fixed version in the download": replaceOnce(text, "download/${TRIVY_VERSION}/", "download/v0.1.0/"),
    "a checksum nobody compares": replaceOnce(text, `"$TRIVY_SHA256"`, `"$(sha256sum "$archive" | cut -d' ' -f1)"`),
    "a checksum only printed": replaceOnce(text, `"$TRIVY_SHA256" "$archive" | sha256sum --check --strict`, `"$TRIVY_SHA256" "$archive"`),
    "a comparison in a comment": replaceOnce(text, `printf '%s  %s\\n' "$TRIVY_SHA256"`, `# printf '%s  %s\\n' "$TRIVY_SHA256"`),
    "a comparison in a heredoc": replaceOnce(text, `          printf '%s  %s\\n' "$TRIVY_SHA256" "$archive" | sha256sum --check --strict\n`,
      `          cat <<'NOTE'\n          printf '%s  %s\\n' "$TRIVY_SHA256" "$archive" | sha256sum --check --strict\n          NOTE\n`),
    "a comparison whose failure is ignored": replaceOnce(text, "sha256sum --check --strict", "sha256sum --check --strict || true"),
    "a step that may fail": replaceOnce(text, "      - name: Install the pinned Trivy scanner\n", "      - name: Install the pinned Trivy scanner\n        continue-on-error: true\n"),
    "a job whose shell runs no script": replaceOnce(text, "\n  container-smoke:\n", "\n  container-smoke:\n    defaults: { run: { shell: \"true {0}\" } }\n"),
    "a job that may fail": replaceOnce(text, "\n  container-smoke:\n", "\n  container-smoke:\n    continue-on-error: true\n"),
    "a second installer": replaceOnce(text, otherStep, `      - name: Install again\n${pin}        run: echo "$TRIVY_VERSION $TRIVY_SHA256"\n${otherStep}`),
    "a download in a comment": replaceOnce(text, `"https://github.com/aquasecurity/trivy/`, `# "https://github.com/aquasecurity/trivy/`),
    "another step that uses the version alone": replaceOnce(text, otherStep, `      - name: Print the version\n        run: echo "$TRIVY_VERSION"\n${otherStep}`),
  };
  for (const [name, planted] of Object.entries(elsewhere)) {
    assert.equal(trivyPinFindings({ [ciPath]: planted }).length, 1, name);
  }
  const oddStep = replaceOnce(text, otherStep, `      - run: { toString: 1 }\n${otherStep}`);
  assert.deepEqual(trivyPinFindings({ [ciPath]: oddStep }), []);
  assert.equal(trivyPinFindings({ [ciPath]: text, [releasePath]: block }).length, 1);
});

test("the policy check reads the Trivy lines of the workflows it validates", (t) => {
  const renovateFindings = (changes) => {
    const findings = [];
    validateRenovate(plantedRoot(t, changes), findings);
    return findings;
  };
  assert.deepEqual(renovateFindings({}), []);
  const findings = renovateFindings({ [ciPath]: (text) => replaceOnce(text, "TRIVY_VERSION: v", "TRIVY_VERSION: ") });
  assert.equal(findings.length, 1, findings.join("\n"));
  assert.match(findings[0], /Trivy must be pinned once/u);

  const root = plantedRoot(t, {});
  writeFileSync(path.join(root, ".github/workflows/other.yaml"), "env:\n  TRIVY_VERSION: v0.1.0\n");
  const elsewhere = [];
  validateRenovate(root, elsewhere);
  assert.equal(elsewhere.length, 1, elsewhere.join("\n"));
  assert.ok(elsewhere[0].startsWith(".github/workflows/other.yaml: Trivy must be pinned once"), elsewhere[0]);
});

test("the policy check refuses a shared Go cache in the Trivy job", (t) => {
  const setup = "- name: Use Go 1.27 for closed image contexts";
  const shareCache = (text) => {
    const start = text.indexOf(setup);
    assert.ok(start > 0, "the Trivy job sets up Go");
    return text.slice(0, start) + replaceOnce(text.slice(start), "cache: false", "cache-dependency-path: tooling/go.sum");
  };
  assert.deepEqual(findingsAfter(t, { [ciPath]: shareCache }), [
    `${ciPath}: job container-smoke must use Go from tooling/go.mod without a shared cache`,
  ]);
});

test("a directory named like a workflow gives a finding and stops no check", (t) => {
  const root = plantedRoot(t, {});
  mkdirSync(path.join(root, ".github/workflows/archive.yml"));
  const findings = [];
  validateRenovate(root, findings);
  assert.deepEqual(findings, []);
  assert.deepEqual(validateWorkflowTree(root, scientificLock), [
    ".github/workflows/archive.yml: workflow policy surface must be a regular file",
  ]);
});

test("renovate.json keeps every manager and rule that moves copies together", () => {
  const config = JSON.parse(source("renovate.json"));
  const { authority } = loadPinAuthority(repositoryRoot);
  const actionNames = renovateActionNames(authority.actionPins);
  const check = (changed) => validateRenovateConfigObject(changed, { actionNames });
  assert.deepEqual(check(config), []);
  assert.ok(["actions/checkout", "actions/cache", "actions/cache/restore"].every((name) => actionNames.has(name)));
  const withoutManager = (depName) => ({
    ...config,
    customManagers: config.customManagers.filter((manager) => manager.depNameTemplate !== depName),
  });
  const changeManager = (depName, change) => ({
    ...config,
    customManagers: config.customManagers.map((manager) => (manager.depNameTemplate === depName ? { ...manager, ...change } : manager)),
  });
  const ownBranch = config.packageRules.filter((rule) => rule.groupName === null);
  assert.equal(ownBranch.length, 2);
  const changeRule = (target, change) => ({
    ...config,
    packageRules: config.packageRules.map((rule) => (rule === target ? { ...rule, ...change } : rule)),
  });
  const refused = [
    [{ ...config, "github-actions": undefined }, /github-actions must be/u],
    [{ ...config, "github-actions": { managerFilePatterns: ["/other/"] } }, /github-actions must be/u],
    [{ ...config, "github-actions": { ...config["github-actions"], enabled: false } }, /github-actions must be/u],
    [{ ...config, enabledManagers: ["npm"] }, /enabledManagers would turn off/u],
    [withoutManager("aquasecurity/trivy"), /Trivy version and its archive checksum/u],
    [withoutManager("buildx"), /Buildx client of the PDF renderer lock/u],
    ...["customType", "managerFilePatterns", "matchStrings", "packageNameTemplate", "datasourceTemplate", "extractVersionTemplate", "currentValueTemplate"]
      .map((key) => [changeManager("buildx", { [key]: "other" }), /Buildx client of the PDF renderer lock/u]),
    ...["customType", "managerFilePatterns", "matchStrings", "autoReplaceStringTemplate", "datasourceTemplate", "currentValueTemplate"]
      .map((key) => [changeManager("aquasecurity/trivy", { [key]: "other" }), /Trivy version and its archive checksum/u]),
    ...ownBranch.flatMap((rule) => [
      [{ ...config, packageRules: config.packageRules.filter((candidate) => candidate !== rule) }, /a branch of its own/u],
      [changeRule(rule, { groupName: "tools" }), /a branch of its own/u],
      [changeRule(rule, { matchManagers: ["npm"] }), /a branch of its own/u],
      [changeRule(rule, { allowedVersions: "<0.1" }), /a branch of its own/u],
    ]),
    [changeRule(ownBranch[1], { matchUpdateTypes: ["major", "minor"] }), /Node and Python runtimes/u],
  ];
  for (const [index, [changed, expected]] of refused.entries()) {
    const findings = check(changed);
    assert.ok(findings.length > 0, `case ${index}`);
    assert.match(findings.join("\n"), expected, `case ${index}`);
  }
  for (const name of ["buildx", "docker/buildx", "aquasecurity/trivy", ...ownBranch[1].matchPackageNames, ...actionNames]) {
    const disabled = [
      ...["matchDepNames", "matchPackageNames"].map((key) => ({
        ...config, packageRules: [...config.packageRules, { [key]: ["other", name], enabled: false }],
      })),
      { ...config, ignoreDeps: ["other", name] },
    ];
    for (const changed of disabled) {
      const findings = check(changed);
      assert.equal(findings.length, 1, name);
      assert.ok(findings[0].endsWith(` disables the updates of ${name}`), name);
    }
  }
  const regrouped = check({
    ...config,
    packageRules: [...config.packageRules, { matchPackageNames: ["*"], groupName: "everything" }],
  });
  assert.equal(regrouped.filter((finding) => finding.includes("groups updates after the rule")).length, 2);
});
