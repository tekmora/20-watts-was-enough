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
import { validateWorkflowTree } from "./validate-engineering-policy.mjs";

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
  for (const relativePath of [ACTION_PINS_PATH, RENDERER_LOCK_PATH, ".github/rulesets/main.json"]) {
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
  const broken = { [RENDERER_LOCK_PATH]: () => "{}", [ciPath]: unset, [releasePath]: unset };
  for (const findings of [findingsAfter(t, moved), findingsAfter(t, broken)]) {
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

test("the pins file accepts only one line shape", () => {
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
