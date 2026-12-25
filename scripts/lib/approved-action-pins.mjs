// Reads scripts/approved-action-pins.yml. Renovate skips a line it cannot
// match without a message, so every line must have the one shape it moves; any
// other YAML spelling is refused, not interpreted.

const sourcePath = "scripts/approved-action-pins.yml";
const listKey = "approved_actions:";
const pinLine = /^ {2}- uses: (?<identity>[\w.-]+(?:\/[\w.-]+)+)@(?<commit>[0-9a-f]{40}) # v\d+(?:\.\d+){0,2}$/u;

function addPin(pins, line) {
  const pin = pinLine.exec(line)?.groups;
  if (pin === undefined) {
    return `must be "  - uses: <owner>/<action>@<40 lowercase hex digits> # v<version>"`;
  }
  if (pins.has(pin.identity)) {
    return `names ${pin.identity} a second time`;
  }
  pins.set(pin.identity, pin.commit);
  return undefined;
}

/**
 * Reads the approved commit of every external action.
 *
 * @param {string} text - Text of the pins file.
 * @returns {{pins: Map<string, string>, findings: string[]}} Commit by action; no pins when there is any finding.
 */
export function parseApprovedActionPins(text) {
  const pins = new Map();
  const findings = [];
  const lines = text.split("\n")
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => line !== "" && !line.startsWith("#"));
  if (lines[0]?.line !== listKey) {
    findings.push(`${sourcePath}: must start with the key ${listKey}`);
  }
  for (const { line, number } of lines.slice(1)) {
    const problem = addPin(pins, line);
    if (problem !== undefined) {
      findings.push(`${sourcePath}: line ${number} ${problem}`);
    }
  }
  if (findings.length === 0 && pins.size === 0) {
    findings.push(`${sourcePath}: ${listKey} must list at least one action`);
  }
  return { pins: findings.length === 0 ? pins : new Map(), findings };
}
