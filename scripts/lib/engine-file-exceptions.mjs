// Dated exceptions for files that the Praetor engine writes and its audit locks
// byte for byte, under this repository's own lint and type check. An entry
// names one path and the exact rules or diagnostics it covers. From the day
// after `expires` it covers nothing, so the gate fails as if the entry were
// absent. Decision 0095, point 10.
//
// The end days, these and the skips of generated hook jobs, live in
// scripts/dated-exceptions.json with one `expires` key per entry. The fleet
// deadline scan reads JSON rows of that form but no JavaScript, so it warns
// before a day passes (decision 0136).

import { readSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { withStableOpenedFileSync } from "./opened-file.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const FIGURE_BUILD_REASON = "figure build script that the Praetor engine writes and its audit locks byte for byte";
const MARKDOWN_GATE_REASON = "Markdown gate script that the Praetor engine writes and its audit locks byte for byte. "
  + "Risk: on Windows its self-test fixtures link files without a type, so Node guesses it. "
  + "Remove when the engine passes a type at all four calls, issue 669 (MEL category A, shared end day)";
const VENDOR_REASON = "interfig source that the Praetor engine vendors byte for byte from upstream";
const CALENDAR_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const PATTERN_CHARACTERS = /[*?[\]{}()|!\\]|\/$|^\.{0,2}\//u;
const HOOK_NAME_PATTERN = /^[a-z][a-z0-9-]*$/u;

export const DATED_EXCEPTIONS_PATH = "scripts/dated-exceptions.json";

// The file holds a few hundred bytes; a larger one is refused before it is parsed.
// tooling/internal/docscheck/dated_exceptions_test.go declares its own limit.
// Test: scripts/engineering-policy.test.mjs
// "the dated-exception reader refuses a file above its byte limit"
export const DATED_EXCEPTIONS_MAXIMUM_BYTES = 64 * 1024;
const DATED_EXCEPTIONS_FILE = fileURLToPath(new URL("../dated-exceptions.json", import.meta.url));

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  return isPlainObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
}

function hookSkipFindings(entry, index, seen) {
  const label = `${DATED_EXCEPTIONS_PATH}: hookJobSkips ${index}`;
  if (!hasExactKeys(entry, ["expires", "hook", "job"])) return [`${label} must hold exactly expires, hook and job`];
  const findings = [];
  let namesValid = true;
  for (const key of ["hook", "job"]) {
    if (typeof entry[key] !== "string" || !HOOK_NAME_PATTERN.test(entry[key])) {
      findings.push(`${label} must name its ${key} in lower-case kebab form`);
      namesValid = false;
    }
  }
  if (!isCalendarDay(entry.expires)) findings.push(`${label} has no calendar end day`);
  // A name the strict reader parsed as an object has no string form: build the pair only from two valid names.
  if (!namesValid) return findings;
  const pair = `${entry.hook} ${entry.job}`;
  if (seen.has(pair)) findings.push(`${label} repeats ${pair}`);
  seen.add(pair);
  return findings;
}

function singleDayFindings(value, key) {
  if (hasExactKeys(value[key], ["expires"]) && isCalendarDay(value[key].expires)) return [];
  return [`${DATED_EXCEPTIONS_PATH}: ${key} must hold exactly one calendar end day, expires`];
}

// Returns the findings of a malformed dated-exception document; an empty
// array means well formed. Only the listed keys are accepted.
export function datedExceptionFindings(value) {
  if (!hasExactKeys(value, ["engineFiles", "hookJobSkips"])) {
    return [`${DATED_EXCEPTIONS_PATH} must hold exactly engineFiles and hookJobSkips`];
  }
  const findings = singleDayFindings(value, "engineFiles");
  if (!Array.isArray(value.hookJobSkips)) {
    return [...findings, `${DATED_EXCEPTIONS_PATH}: hookJobSkips must be an array`];
  }
  const seen = new Set();
  return [...findings, ...value.hookJobSkips.flatMap((entry, index) => hookSkipFindings(entry, index, seen))];
}

// Parses the document strictly (duplicate keys refused) and throws on any
// finding. This module loads the file on import.
// Test: scripts/engineering-policy.test.mjs
// "the dated-exception reader rejects malformed entries and duplicate hook jobs"
// Test: scripts/engineering-policy.test.mjs
// "dated exceptions load from one strict JSON file whose end days the deadline scan can read"
export function loadDatedExceptions(bytes) {
  const value = parseStrictJson(bytes, { label: DATED_EXCEPTIONS_PATH, maximumDepth: 4 });
  const findings = datedExceptionFindings(value);
  if (findings.length > 0) throw new Error(findings.join("\n"));
  return Object.freeze({
    engineFiles: Object.freeze({ ...value.engineFiles }),
    hookJobSkips: Object.freeze(value.hookJobSkips.map((entry) => Object.freeze({ ...entry }))),
  });
}

// withStableOpenedFileSync checks the size once before the read. A file that grows
// after that check, or one that reports size 0 such as a /proc file, would still be
// read to its end by readStableOpenedFileSync, so this consumer reads at most
// maximumBytes + 1 bytes and refuses the file when that last byte arrives.
// The test proves the refusal by bytes read for a size-0 file.
// Test: scripts/engineering-policy.test.mjs
// "the dated-exception reader bounds the read itself, not only the size check"
function readAtMostSync(descriptor, maximumBytes) {
  const buffer = Buffer.allocUnsafe(maximumBytes + 1);
  let total = 0;
  while (total <= maximumBytes) {
    const count = readSync(descriptor, buffer, total, maximumBytes + 1 - total, null);
    if (count === 0) break;
    total += count;
  }
  if (total > maximumBytes) {
    throw new Error(`Refusing ${DATED_EXCEPTIONS_PATH}: file exceeds the ${maximumBytes}-byte limit`);
  }
  return buffer.subarray(0, total);
}

// Reads the dated-exception document as one stable regular file and refuses it
// above maximumBytes. withStableOpenedFileSync compares the size and
// readAtMostSync counts the bytes.
// Test: scripts/engineering-policy.test.mjs
// "the dated-exception reader refuses a file above its byte limit"
// Test: scripts/engineering-policy.test.mjs
// "the dated-exception reader bounds the read itself, not only the size check"
export function readDatedExceptions(file = DATED_EXCEPTIONS_FILE, maximumBytes = DATED_EXCEPTIONS_MAXIMUM_BYTES) {
  return withStableOpenedFileSync(
    file,
    { label: DATED_EXCEPTIONS_PATH, maximumBytes },
    (descriptor) => readAtMostSync(descriptor, maximumBytes),
  );
}

const DATED_EXCEPTIONS = loadDatedExceptions(readDatedExceptions());

export const ENGINE_FILE_LAST_DAY = DATED_EXCEPTIONS.engineFiles.expires;
// The skips of generated lefthook jobs that lefthook-local.yml may declare
// (decisions 0095 and 0129); scripts/validate-engineering-policy.mjs reads them.
export const GENERATED_HOOK_JOB_SKIPS = DATED_EXCEPTIONS.hookJobSkips;

export const LINT_EXCEPTIONS = Object.freeze([
  Object.freeze({
    expires: ENGINE_FILE_LAST_DAY,
    path: "tools/figures/build.mjs",
    reason: FIGURE_BUILD_REASON,
    rules: Object.freeze(["fs-safety/check-then-use"]),
  }),
  Object.freeze({
    expires: ENGINE_FILE_LAST_DAY,
    path: "tools/markdownlint/verify.mjs",
    reason: MARKDOWN_GATE_REASON,
    rules: Object.freeze(["fs-safety/explicit-symlink-type"]),
  }),
]);

// svg.ts imports its siblings with a `.ts` suffix, which this repository's
// compiler options refuse (TS5097).
// Test: scripts/engineering-policy.test.mjs
// "the type-check exception names exactly what the compiler reports for its file"
export const TYPE_CHECK_EXCEPTIONS = Object.freeze([
  Object.freeze({
    diagnostics: Object.freeze(["TS5097"]),
    expires: ENGINE_FILE_LAST_DAY,
    path: "tools/figures/third_party/interfig/upstream/src/svg.ts",
    reason: VENDOR_REASON,
  }),
]);

export function isCalendarDay(value) {
  if (typeof value !== "string" || !CALENDAR_DAY_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function currentCalendarDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function isSortedUniqueStrings(values) {
  return Array.isArray(values)
    && values.length > 0
    && values.every((value) => typeof value === "string" && value.length > 0)
    && values.every((value, index) => index === 0 || values[index - 1] < value);
}

function entryFindings(entry, index, listKey) {
  const label = `engine-file exception ${index}`;
  if (!isPlainObject(entry)) {
    return [`${label} must be an object`];
  }
  const findings = [];
  if (Object.keys(entry).sort().join() !== ["expires", "path", "reason", listKey].sort().join()) {
    findings.push(`${label} must hold exactly expires, path, reason and ${listKey}`);
  }
  if (typeof entry.path !== "string" || entry.path.length === 0 || PATTERN_CHARACTERS.test(entry.path)) {
    findings.push(`${label} must name one file by its literal repository path`);
  }
  if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
    findings.push(`${label} has no reason`);
  }
  if (!isCalendarDay(entry.expires)) {
    findings.push(`${label} has no calendar end day`);
  }
  if (!isSortedUniqueStrings(entry[listKey])) {
    findings.push(`${label} must list its ${listKey} as sorted, unique names`);
  }
  return findings;
}

// Returns the findings of a malformed list; an empty array means well formed.
export function engineFileExceptionFindings(exceptions, listKey) {
  if (!Array.isArray(exceptions)) return ["engine-file exceptions must be an array"];
  const findings = exceptions.flatMap((entry, index) => entryFindings(entry, index, listKey));
  const paths = exceptions.map((entry) => entry?.path);
  for (const [index, filePath] of paths.entries()) {
    if (paths.indexOf(filePath) !== index) {
      findings.push(`engine-file exception ${index} repeats the path ${filePath}`);
    }
  }
  return findings;
}

function assertWellFormed(exceptions, listKey, today) {
  const findings = engineFileExceptionFindings(exceptions, listKey);
  if (!isCalendarDay(today)) findings.push(`the comparison day must be a calendar day; got ${today}`);
  if (findings.length > 0) throw new Error(findings.join("\n"));
}

export function activeExceptions(exceptions, today) {
  return exceptions.filter((entry) => today <= entry.expires);
}

// ESLint flat-config objects that switch off the declared rules for the
// declared paths, for unexpired entries only.
export function lintExceptionOverrides(exceptions = LINT_EXCEPTIONS, today = currentCalendarDay()) {
  assertWellFormed(exceptions, "rules", today);
  return activeExceptions(exceptions, today).map((entry) => ({
    files: [entry.path],
    rules: Object.fromEntries(entry.rules.map((rule) => [rule, "off"])),
  }));
}
