// The two sources a workflow pin is checked against. Each value has one home,
// so a proposed update moves that home and the workflows, and a copy that lags
// fails the policy check instead of a literal in the validator. The workflows
// that the Praetor engine writes are not compared with the action list.

import fs from "node:fs";
import path from "node:path";

import { parseApprovedActionPins } from "./approved-action-pins.mjs";
import { parseStrictJson } from "./strict-json.mjs";

export const ACTION_PINS_PATH = "scripts/approved-action-pins.yml";
export const RENDERER_LOCK_PATH = "tooling/pdf-renderer/lock.json";

const versionPattern = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u;
const imagePattern = /^moby\/buildkit:v(?<version>[0-9.]+)@sha256:[0-9a-f]{64}$/u;
// NaN equals no workflow value, not an absent one, not null and not NaN itself.
const noBuildx = Object.freeze({ version: Number.NaN, buildkit: Number.NaN });

/**
 * Derives the Buildx inputs of a workflow from the PDF renderer lock.
 *
 * @param {string} text - Text of the renderer lock.
 * @returns {{buildx: {version: string | number, buildkit: string | number}, findings: string[]}} Expected inputs, NaN after a finding.
 */
export function lockedBuildx(text) {
  let builder;
  try {
    builder = parseStrictJson(text)?.builder;
  } catch (error) {
    return { buildx: noBuildx, findings: [`${RENDERER_LOCK_PATH}: invalid JSON: ${error.message}`] };
  }
  const image = typeof builder?.buildkit_image === "string" ? imagePattern.exec(builder.buildkit_image) : null;
  const versions = [builder?.buildx_version, builder?.buildkit_version];
  if (!versions.every((version) => typeof version === "string" && versionPattern.test(version)) || image?.groups?.version !== builder.buildkit_version) {
    return {
      buildx: noBuildx,
      findings: [`${RENDERER_LOCK_PATH}: builder must name a Buildx version and a BuildKit image whose tag matches its version`],
    };
  }
  return {
    buildx: Object.freeze({
      version: `v${builder.buildx_version}`,
      buildkit: `image=${builder.buildkit_image}`,
    }),
    findings: [],
  };
}

function readSource(root, relativePath, parse, fallback) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, relativePath), "utf8");
  } catch (error) {
    return { ...fallback, findings: [`${relativePath}: cannot be read: ${error.code ?? error.message}`] };
  }
  return parse(text);
}

/**
 * Reads the approved action commits and the locked Buildx client of one root.
 * A source that is missing or malformed approves nothing.
 *
 * @param {string} root - Repository root.
 * @returns {{authority: {actionPins: Map<string, string>, buildx: object}, findings: string[]}} The pins and what is wrong with their sources.
 */
export function loadPinAuthority(root) {
  const actions = readSource(root, ACTION_PINS_PATH, parseApprovedActionPins, { pins: new Map() });
  const locked = readSource(root, RENDERER_LOCK_PATH, lockedBuildx, { buildx: noBuildx });
  return {
    authority: Object.freeze({ actionPins: actions.pins, buildx: locked.buildx }),
    findings: [...actions.findings, ...locked.findings],
  };
}

export function pinnedAction(authority, identity) {
  return `${identity}@${authority.actionPins.get(identity) ?? "unapproved"}`;
}

/**
 * Names every Buildx step whose client or BuildKit image is not the locked one.
 *
 * @param {object} workflow - Parsed workflow.
 * @param {string} relativePath - Path named in the findings.
 * @param {object} authority - The pins from loadPinAuthority.
 * @returns {string[]} One finding per step that lags or leads the lock.
 */
export function buildxStepFindings(workflow, relativePath, authority) {
  return Object.entries(workflow?.jobs ?? {}).flatMap(([job, definition]) => {
    const steps = Array.isArray(definition?.steps) ? definition.steps : [];
    return steps.flatMap((step, index) => {
      const lags = String(step?.uses).startsWith("docker/setup-buildx-action@")
        && (step.with?.version !== authority.buildx.version || step.with?.["driver-opts"] !== authority.buildx.buildkit);
      return lags
        ? [`${relativePath}: job ${job} step ${index} must use the Buildx ${authority.buildx.version} and ${authority.buildx.buildkit} of ${RENDERER_LOCK_PATH}`]
        : [];
    });
  });
}
