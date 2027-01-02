import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { parseDocument } from "yaml";

import { assertBookManifestContract } from "./lib/book-manifest-contract.mjs";
import { assertBookPdfBytesIntegrity } from "./lib/book-pdf-integrity.mjs";
import {
  bookRendererLockPath,
  bookRendererLockSHA256,
} from "./lib/book-renderer-identity.mjs";
import { readStableOpenedFile } from "./lib/opened-file.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDirectory, "..");
const tagPattern = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.(0|[1-9][0-9]*))?$/u;
const releaseDatePattern = /^\d{4}-\d{2}-\d{2}$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const checksumLinePattern = /^([0-9a-f]{64}) {2}([^/\\]+)$/u;
const additionalAssetNamePattern = /^[a-z0-9][a-z0-9._-]{0,199}$/u;
const bookPdfRelativePath = "public/downloads/20-watts-was-enough-full-concept-book.pdf";
const bookManifestRelativePath = "public/downloads/book-manifest.json";
const maximumReleaseAssetBytes = 256 * 1024 * 1024;
const maximumAdditionalAssetCount = 64;
const maximumAdditionalAssetBytes = 512 * 1024 * 1024;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function invariant(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function directorySnapshot(root, label) {
  const before = await lstat(root, { bigint: true });
  invariant(before.isDirectory() && !before.isSymbolicLink(), `${label} must be a real directory`);
  const entries = (await readdir(root, { withFileTypes: true }))
    .map((entry) => ({
      name: entry.name,
      regular: entry.isFile() && !entry.isSymbolicLink(),
    }))
    .sort((left, right) => compareText(left.name, right.name));
  const after = await lstat(root, { bigint: true });
  invariant(
    before.dev === after.dev && before.ino === after.ino,
    `${label} changed identity while its inventory was read`,
  );
  return { information: after, entries };
}

function sameDirectorySnapshot(left, right) {
  return left.information.dev === right.information.dev
    && left.information.ino === right.information.ino
    && left.information.mtimeNs === right.information.mtimeNs
    && left.information.ctimeNs === right.information.ctimeNs
    && JSON.stringify(left.entries) === JSON.stringify(right.entries);
}

function parseJson(bytes, relativePath) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${relativePath} is not valid JSON: ${error.message}`, { cause: error });
  }
}

function parseYaml(bytes, relativePath) {
  const document = parseDocument(bytes.toString("utf8"), {
    prettyErrors: true,
    strict: true,
    uniqueKeys: true,
  });
  if (document.errors.length > 0) {
    throw new Error(`${relativePath} is not valid YAML: ${document.errors[0].message}`);
  }
  return document.toJS();
}

async function readRegularFile(root, relativePath, maximumBytes = maximumReleaseAssetBytes) {
  const absolutePath = path.join(root, relativePath);
  try {
    return await readStableOpenedFile(absolutePath, {
      label: `release input ${relativePath}`,
      containedBy: root,
      maximumBytes,
    });
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`Release input ${relativePath} is missing`, { cause: error });
    }
    throw error;
  }
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function loadAdditionalAssetRecords({ repositoryRoot, additionalAssetsRoot, outputRoot }) {
  if (additionalAssetsRoot === undefined || additionalAssetsRoot === null) return [];
  invariant(
    typeof additionalAssetsRoot === "string" && additionalAssetsRoot.trim().length > 0,
    "Additional asset root must be a non-empty path",
  );
  const assetsRoot = path.resolve(repositoryRoot, additionalAssetsRoot);
  const resolvedOutputRoot = path.resolve(outputRoot);
  invariant(
    !isInside(assetsRoot, resolvedOutputRoot) && !isInside(resolvedOutputRoot, assetsRoot),
    "Additional asset root and release output root must be disjoint",
  );

  const initialSnapshot = await directorySnapshot(assetsRoot, "Additional asset directory");
  invariant(initialSnapshot.entries.length > 0, "Additional asset directory must not be empty");
  invariant(
    initialSnapshot.entries.length <= maximumAdditionalAssetCount,
    `Additional asset directory exceeds the ${maximumAdditionalAssetCount}-file limit`,
  );
  invariant(
    initialSnapshot.entries.every((entry) => entry.regular),
    "Additional asset directory may contain only top-level regular files",
  );

  let totalBytes = 0;
  const records = [];
  for (const entry of initialSnapshot.entries) {
    invariant(
      additionalAssetNamePattern.test(entry.name),
      `Additional asset name is not a safe release basename: ${entry.name}`,
    );
    const bytes = await readStableOpenedFile(path.join(assetsRoot, entry.name), {
      label: `additional release asset ${entry.name}`,
      containedBy: assetsRoot,
      maximumBytes: maximumReleaseAssetBytes,
    });
    totalBytes += bytes.byteLength;
    invariant(
      totalBytes <= maximumAdditionalAssetBytes,
      `Additional assets exceed the ${maximumAdditionalAssetBytes}-byte aggregate limit`,
    );
    records.push({ name: entry.name, bytes });
  }

  const finalSnapshot = await directorySnapshot(assetsRoot, "Additional asset directory");
  invariant(
    sameDirectorySnapshot(initialSnapshot, finalSnapshot),
    "Additional asset inventory changed while release inputs were read",
  );
  return records;
}

export function parseReleaseTag(tag) {
  invariant(typeof tag === "string" && tagPattern.exec(tag)?.[0] === tag, "Release tag must have the exact form vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-rc.N");
  return tag.slice(1).split("-", 1)[0];
}

function escapedRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function assertCalendarDate(value, label) {
  invariant(
    typeof value === "string" && releaseDatePattern.test(value),
    `${label} must use the exact YYYY-MM-DD form`,
  );
  invariant(
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value,
    `${label} is not a real calendar date`,
  );
  return value;
}

export function validateResearchDisclosure(disclosure, version, relativePath = `research/disclosures/v${version}.md`) {
  invariant(typeof disclosure === "string", `${relativePath} must be text`);
  invariant(parseReleaseTag(`v${version}`) === version, `${relativePath} version must use MAJOR.MINOR.PATCH`);
  invariant(!disclosure.includes("\0"), `${relativePath} must not contain NUL bytes`);
  invariant(disclosure.endsWith("\n"), `${relativePath} must end with a newline`);

  const lines = disclosure.replaceAll("\r\n", "\n").split("\n");
  const expectedTitle = `# Research-output disclosure — v${version}`;
  invariant(lines[0] === expectedTitle, `${relativePath} must begin with ${expectedTitle}`);

  const outputLines = lines.filter((line) => line.startsWith("- **Output:**"));
  invariant(outputLines.length === 1, `${relativePath} must contain exactly one Output identity`);
  const outputTags = [...outputLines[0].matchAll(/`v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)`/gu)]
    .map(([outputTag]) => outputTag);
  invariant(
    outputTags.length === 1 && outputTags[0] === `\`v${version}\``,
    `${relativePath} Output identity must name only v${version}`,
  );

  const recordDateLines = lines.filter((line) => line.startsWith("- **Record date:**"));
  invariant(recordDateLines.length === 1, `${relativePath} must contain exactly one Record date`);
  assertCalendarDate(recordDateLines[0].slice("- **Record date:**".length).trim(), `${relativePath} Record date`);
  invariant(
    lines.filter((line) => line.startsWith("- **Authority:**")).length === 1,
    `${relativePath} must contain exactly one Authority boundary`,
  );

  const requiredHeadings = [
    ["## Contributors and responsibility"],
    ["## Funding and material support"],
    ["## Competing interests"],
    ["## Material AI, automation and external services", "## Material AI, automation, and external services"],
    ["## Pre-release evidence and publication conditions"],
  ];
  let precedingIndex = 0;
  const headingIndexes = [];
  for (const alternatives of requiredHeadings) {
    const matches = lines
      .map((line, index) => ({ index, line }))
      .filter(({ line }) => alternatives.includes(line));
    invariant(matches.length === 1, `${relativePath} must contain exactly one ${alternatives[0]}`);
    invariant(matches[0].index > precedingIndex, `${relativePath} disclosure sections are out of order`);
    headingIndexes.push(matches[0].index);
    precedingIndex = matches[0].index;
  }
  for (const [index, headingIndex] of headingIndexes.entries()) {
    const followingIndex = headingIndexes[index + 1] ?? lines.length;
    invariant(
      lines.slice(headingIndex + 1, followingIndex).some((line) => (
        line.trim().length > 0 && !/^#{1,6}\s/u.test(line)
      )),
      `${relativePath} ${requiredHeadings[index][0]} section must contain content`,
    );
  }
  return disclosure;
}

const releaseStatusHeading = "## What this release shows";
const releaseStatusParts = ["### Evidence", "### Plan", "### Missing"];
const disclosureParser = unified().use(remarkParse).use(remarkGfm);
const referenceNodeTypes = new Set([
  "definition", "footnoteDefinition", "footnoteReference", "imageReference", "linkReference",
]);

function holdsReferenceNode(nodes) {
  const pending = [...nodes];
  for (let index = 0; index < pending.length; index += 1) {
    if (referenceNodeTypes.has(pending[index].type)) return true;
    pending.push(...(pending[index].children ?? []));
  }
  return false;
}

// The status section opens the release notes, so a reader learns what is shown,
// planned and missing before the change list. Its links are relative in the
// repository and point at the tagged file in the notes.
export function extractReleaseStatus(disclosure, tag, relativePath) {
  invariant(
    !/<[!?]|^\s*(?:```|~~~|<(?!https:\/\/))/mu.test(disclosure),
    `${relativePath} may hold no HTML block or code fence, because either can hide the status section`,
  );
  // A lone CR ends a line for the parser too, so both must count lines alike.
  const normalized = disclosure.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  // The whole record is parsed, so a reference defined after the section still counts as one.
  const blocks = disclosureParser.parse(normalized).children;
  const starts = blocks.flatMap((node, index) => (
    node.type === "heading" && lines[node.position.start.line - 1] === releaseStatusHeading ? [index] : []
  ));
  invariant(starts.length === 1, `${relativePath} must contain exactly one ${releaseStatusHeading}`);
  const next = blocks.findIndex((node, index) => index > starts[0] && node.type === "heading" && node.depth <= 2);
  const end = next === -1 ? blocks.length : next;
  invariant(
    !holdsReferenceNode(blocks.slice(starts[0], end)),
    `${relativePath} ${releaseStatusHeading} may hold only inline links to https:// or ../../ targets`,
  );
  const section = lines.slice(
    blocks[starts[0]].position.start.line - 1,
    next === -1 ? lines.length : blocks[next].position.start.line - 1,
  );

  const headings = section.filter((line) => line.startsWith("### "));
  invariant(
    headings.join("\n") === releaseStatusParts.join("\n"),
    `${relativePath} ${releaseStatusHeading} must hold ${releaseStatusParts.join(", ")} in that order`,
  );
  for (const heading of releaseStatusParts) {
    const start = section.indexOf(heading) + 1;
    const end = section.findIndex((line, index) => index >= start && line.startsWith("### "));
    invariant(
      section.slice(start, end === -1 ? section.length : end).some((line) => /\p{L}/u.test(line)),
      `${relativePath} ${heading} must contain text`,
    );
  }
  const status = section.join("\n").trimEnd()
    .replaceAll("](../../", `](https://github.com/cordanaLLM/20-watts-was-enough/blob/${tag}/`);
  invariant(
    !/\]\((?!https:\/\/)|\]\[|\]:|\.\.\/|[<&]/u.test(status),
    `${relativePath} ${releaseStatusHeading} may hold only inline links to https:// or ../../ targets`,
  );
  return status;
}

export function extractChangelogSection(changelog, version) {
  invariant(typeof changelog === "string", "CHANGELOG.md must be text");
  const normalized = changelog.replaceAll("\r\n", "\n");
  const releaseHeading = new RegExp(
    `^## \\[${escapedRegex(version)}\\] - \\d{4}-\\d{2}-\\d{2}\\s*$`,
    "gmu",
  );
  const matches = [...normalized.matchAll(releaseHeading)];
  invariant(matches.length === 1, `CHANGELOG.md must contain exactly one dated [${version}] release section`);

  const start = matches[0].index;
  const followingHeading = /^## \[/gmu;
  followingHeading.lastIndex = start + matches[0][0].length;
  const next = followingHeading.exec(normalized);
  const section = normalized.slice(start, next?.index ?? normalized.length).trimEnd();
  invariant(/^### /mu.test(section), `CHANGELOG.md [${version}] release section has no content heading`);
  return `${section}\n`;
}

const blockStartPattern = /^(?:#{1,6}\s|\s*(?:[-*+]|\d+[.)])\s|\s*>|\s*\||\s*<!--|\s*(?:-{3,}|\*{3,}|_{3,})\s*$)/u;
const closedLinePattern = /^(?:#{1,6}\s|\s*\||\s*>)|(?: {2}|\\)$/u;
const fencePattern = /^\s*(`{3,}|~{3,})/u;

// Forge release bodies render every newline as a line break, so CHANGELOG
// paragraphs and list items wrapped at 80 columns arrive broken mid-sentence.
// Joins each paragraph and list item onto one line; headings, fenced code,
// tables, block quotes and hard line breaks keep their lines. `continuations`
// holds the 1-based input line numbers that were joined onto the line above.
function scanMarkdownProse(markdown) {
  invariant(typeof markdown === "string", "Markdown release notes must be text");
  const lines = [];
  const continuations = [];
  let fence = null;
  let joinable = false;
  for (const [index, line] of markdown.replaceAll("\r\n", "\n").split("\n").entries()) {
    const fenceMatch = fencePattern.exec(line);
    if (fence !== null || fenceMatch) {
      if (fence === null) fence = fenceMatch[1];
      else if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
      lines.push(line);
      joinable = false;
      continue;
    }
    const blank = line.trim() === "";
    if (!blank && joinable && !blockStartPattern.test(line)) {
      lines[lines.length - 1] = `${lines.at(-1).trimEnd()} ${line.trim()}`;
      continuations.push(index + 1);
    } else {
      lines.push(line);
    }
    joinable = !blank && !closedLinePattern.test(lines.at(-1));
  }
  return { text: lines.join("\n"), continuations };
}

export function unwrapMarkdownProse(markdown) {
  return scanMarkdownProse(markdown).text;
}

export function assertMarkdownProseUnwrapped(markdown, label) {
  const { continuations } = scanMarkdownProse(markdown);
  invariant(
    continuations.length === 0,
    `${label} is hard-wrapped: ${continuations.length} line(s) continue the paragraph or list item above (first at line ${continuations[0]})`,
  );
}

function changelogReleaseDate(changelog, version) {
  const normalized = changelog.replaceAll("\r\n", "\n");
  const releaseHeading = new RegExp(
    `^## \\[${escapedRegex(version)}\\] - (\\d{4}-\\d{2}-\\d{2})\\s*$`,
    "gmu",
  );
  const matches = [...normalized.matchAll(releaseHeading)];
  invariant(matches.length === 1, `CHANGELOG.md must contain exactly one dated [${version}] release section`);
  return assertCalendarDate(matches[0][1], `CHANGELOG.md [${version}] release date`);
}

export function validateVersionAgreement({ tag, packageManifest, packageLock, citation, changelog }) {
  const version = parseReleaseTag(tag);
  const releaseDate = changelogReleaseDate(changelog, version);
  const observed = [
    ["package.json", packageManifest?.version],
    ["package-lock.json", packageLock?.version],
    ["package-lock.json packages['']", packageLock?.packages?.[""]?.version],
    ["CITATION.cff", citation?.version],
  ];
  const disagreements = observed
    .filter(([, candidate]) => String(candidate ?? "") !== version)
    .map(([source, candidate]) => `${source}=${JSON.stringify(candidate)}`);
  invariant(
    disagreements.length === 0,
    `Release version ${version} disagrees with ${disagreements.join(", ")}`,
  );
  invariant(
    packageManifest?.name === packageLock?.name && packageManifest?.name === packageLock?.packages?.[""]?.name,
    "package.json and package-lock.json package names disagree",
  );
  const citationReleaseDate = assertCalendarDate(
    citation?.["date-released"],
    "CITATION.cff date-released",
  );
  invariant(
    citationReleaseDate === releaseDate,
    `CITATION.cff date-released ${citationReleaseDate} disagrees with CHANGELOG.md [${version}] date ${releaseDate}`,
  );
  return Object.freeze({
    version,
    releaseDate,
    releaseNotes: unwrapMarkdownProse(extractChangelogSection(changelog, version)),
  });
}

function packageNameFromLockPath(lockPath, rootName) {
  if (lockPath === "") return rootName;
  const marker = "node_modules/";
  const position = lockPath.lastIndexOf(marker);
  invariant(position >= 0, `Unsupported package-lock path: ${lockPath}`);
  const remainder = lockPath.slice(position + marker.length);
  const components = remainder.split("/");
  return components[0].startsWith("@") ? components.slice(0, 2).join("/") : components[0];
}

function parentLockPath(lockPath) {
  if (lockPath === "") return null;
  const match = /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/u.exec(lockPath);
  invariant(match, `Unsupported package-lock path: ${lockPath}`);
  return lockPath.slice(0, match.index);
}

function resolveLockedDependency(packages, ownerPath, dependencyName) {
  let cursor = ownerPath;
  while (cursor !== null) {
    const candidate = cursor === ""
      ? `node_modules/${dependencyName}`
      : `${cursor}/node_modules/${dependencyName}`;
    if (packages[candidate]) return candidate;
    cursor = parentLockPath(cursor);
  }
  return null;
}

function integrityChecksum(integrity) {
  if (typeof integrity !== "string") return undefined;
  const token = integrity.split(/\s+/u).find((entry) => entry.startsWith("sha512-"));
  if (!token) return undefined;
  const bytes = Buffer.from(token.slice("sha512-".length), "base64");
  return bytes.length === 64 ? [{ algorithm: "SHA512", checksumValue: bytes.toString("hex") }] : undefined;
}

function spdxTimestamp(releaseDate) {
  invariant(releaseDatePattern.test(releaseDate), "releaseDate must use YYYY-MM-DD");
  const timestamp = `${releaseDate}T00:00:00Z`;
  invariant(new Date(timestamp).toISOString() === `${releaseDate}T00:00:00.000Z`, "releaseDate is not a real calendar date");
  return timestamp;
}

function spdxPackageRecords(entries, identifiers, rootName) {
  return entries.map(([lockPath, metadata]) => {
    const record = {
      name: packageNameFromLockPath(lockPath, rootName),
      SPDXID: identifiers.get(lockPath),
      versionInfo: metadata.version,
      downloadLocation: metadata.resolved ?? "NOASSERTION",
      filesAnalyzed: false,
      licenseConcluded: "NOASSERTION",
      licenseDeclared: "NOASSERTION",
      copyrightText: "NOASSERTION",
    };
    const checksums = integrityChecksum(metadata.integrity);
    if (checksums) record.checksums = checksums;
    return record;
  });
}

function spdxRelationships(entries, identifiers, lockedPackages) {
  const relationships = [{
    spdxElementId: "SPDXRef-DOCUMENT",
    relationshipType: "DESCRIBES",
    relatedSpdxElement: identifiers.get(""),
  }];
  for (const [lockPath, metadata] of entries) {
    const dependencyNames = new Set([
      ...Object.keys(metadata.dependencies ?? {}),
      ...Object.keys(metadata.devDependencies ?? {}),
      ...Object.keys(metadata.optionalDependencies ?? {}),
    ]);
    for (const dependencyName of [...dependencyNames].sort(compareText)) {
      const dependencyPath = resolveLockedDependency(lockedPackages, lockPath, dependencyName);
      if (!dependencyPath || !identifiers.has(dependencyPath)) continue;
      relationships.push({
        spdxElementId: identifiers.get(lockPath),
        relationshipType: "DEPENDS_ON",
        relatedSpdxElement: identifiers.get(dependencyPath),
      });
    }
  }
  return relationships.sort((left, right) => compareText(
    `${left.spdxElementId}\0${left.relationshipType}\0${left.relatedSpdxElement}`,
    `${right.spdxElementId}\0${right.relationshipType}\0${right.relatedSpdxElement}`,
  ));
}

export function buildSpdxDocument({ tag, version, packageLock, packageLockSha256, releaseDate }) {
  invariant(packageLock?.lockfileVersion === 3, "package-lock.json must use lockfileVersion 3");
  invariant(packageLock?.packages && typeof packageLock.packages === "object", "package-lock.json has no locked package graph");
  invariant(sha256Pattern.test(packageLockSha256), "packageLockSha256 must be a lowercase SHA-256 digest");
  const entries = Object.entries(packageLock.packages)
    .filter(([, metadata]) => metadata && typeof metadata === "object" && typeof metadata.version === "string")
    .sort(([left], [right]) => compareText(left, right));
  invariant(entries.some(([lockPath]) => lockPath === ""), "package-lock.json has no root package entry");

  const identifiers = new Map(entries.map(([lockPath], index) => [
    lockPath,
    lockPath === "" ? "SPDXRef-Package-root" : `SPDXRef-Package-${String(index).padStart(5, "0")}`,
  ]));
  const packages = spdxPackageRecords(entries, identifiers, packageLock.name);
  const relationships = spdxRelationships(entries, identifiers, packageLock.packages);

  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `${packageLock.name}-${version}`,
    documentNamespace: `https://github.com/cordanaLLM/20-watts-was-enough/releases/download/${tag}/sbom.${packageLockSha256}.spdx.json`,
    creationInfo: {
      created: spdxTimestamp(releaseDate),
      creators: [
        "Tool: 20-watts-was-enough/prepare-release-assets",
        "Organization: lusoris contributors",
      ],
    },
    packages,
    relationships,
  };
}

function checksumManifest(records) {
  return `${records
    .map(({ name, bytes }) => ({ name, digest: sha256(bytes) }))
    .sort((left, right) => compareText(left.name, right.name))
    .map(({ name, digest }) => `${digest}  ${name}`)
    .join("\n")}\n`;
}

export async function verifyReleaseChecksums(assetsRoot) {
  const initialSnapshot = await directorySnapshot(assetsRoot, "Release asset directory");
  invariant(initialSnapshot.entries.every((entry) => entry.regular), "Release asset directory may contain only regular files");
  const assetNames = initialSnapshot.entries.map((entry) => entry.name)
    .filter((name) => name !== "SHA256SUMS").sort(compareText);
  const checksumBytes = await readStableOpenedFile(path.join(assetsRoot, "SHA256SUMS"), {
    label: "release checksum manifest",
    containedBy: assetsRoot,
    maximumBytes: 1_000_000,
  });
  const lines = checksumBytes.toString("utf8").trimEnd().split("\n");
  const records = lines.map((line) => {
    const match = checksumLinePattern.exec(line);
    invariant(match, `Malformed SHA256SUMS line: ${line}`);
    return { digest: match[1], name: match[2] };
  });
  const names = records.map(({ name }) => name);
  invariant(JSON.stringify(names) === JSON.stringify([...names].sort(compareText)), "SHA256SUMS entries are not sorted");
  invariant(new Set(names).size === names.length, "SHA256SUMS contains duplicate asset names");
  invariant(JSON.stringify(names) === JSON.stringify(assetNames), "SHA256SUMS does not cover the exact release asset set");
  for (const { digest, name } of records) {
    const bytes = await readStableOpenedFile(path.join(assetsRoot, name), {
      label: `release asset ${name}`,
      containedBy: assetsRoot,
      maximumBytes: maximumReleaseAssetBytes,
    });
    invariant(sha256(bytes) === digest, `Release asset checksum mismatch: ${name}`);
  }
  const finalChecksumBytes = await readStableOpenedFile(path.join(assetsRoot, "SHA256SUMS"), {
    label: "release checksum manifest final verification",
    containedBy: assetsRoot,
    maximumBytes: 1_000_000,
  });
  invariant(finalChecksumBytes.equals(checksumBytes), "SHA256SUMS changed during checksum verification");
  for (const { digest, name } of records) {
    const finalBytes = await readStableOpenedFile(path.join(assetsRoot, name), {
      label: `release asset final verification ${name}`,
      containedBy: assetsRoot,
      maximumBytes: maximumReleaseAssetBytes,
    });
    invariant(sha256(finalBytes) === digest, `Release asset changed during checksum verification: ${name}`);
  }
  const finalSnapshot = await directorySnapshot(assetsRoot, "Release asset directory");
  invariant(
    sameDirectorySnapshot(initialSnapshot, finalSnapshot),
    "Release asset inventory changed during checksum verification",
  );
  return records;
}

// LICENSES/ holds the texts REUSE.toml names; third_party/licenses/ holds the
// byte-exact notices of packages the project redistributes. Release assets
// are flat, so the texts of both folders ship under their unique file names.
const licenseTextDirectories = ["LICENSES", "third_party/licenses"];
const maximumLicenseTextCount = 64;
const maximumLicenseTextBytes = 4 * 1024 * 1024;

// The byte limit covers both folders: each file may use only what is left of it.
// Test: "release preparation bounds the licence texts by count and by their total size"
async function readLicenseTexts(root, directory, bytesByPath, usedBytes) {
  const licensesRoot = path.join(root, ...directory.split("/"));
  const initialSnapshot = await directorySnapshot(licensesRoot, directory);
  invariant(initialSnapshot.entries.length > 0, `${directory} must contain at least one licence text`);
  invariant(
    initialSnapshot.entries.length <= maximumLicenseTextCount,
    `${directory} exceeds the ${maximumLicenseTextCount}-file limit`,
  );
  invariant(
    initialSnapshot.entries.every((entry) => entry.regular),
    `${directory} may contain only regular files for release packaging`,
  );
  let totalBytes = usedBytes;
  for (const entry of initialSnapshot.entries) {
    const relativePath = `${directory}/${entry.name}`;
    const bytes = await readRegularFile(root, relativePath, maximumLicenseTextBytes - totalBytes);
    totalBytes += bytes.byteLength;
    bytesByPath.set(relativePath, bytes);
  }
  const finalSnapshot = await directorySnapshot(licensesRoot, directory);
  invariant(
    sameDirectorySnapshot(initialSnapshot, finalSnapshot),
    `${directory} inventory changed while release inputs were read`,
  );
  return totalBytes;
}

async function loadReleaseInputs(root, version) {
  const paths = [
    "package.json",
    "package-lock.json",
    "CITATION.cff",
    "CHANGELOG.md",
    bookPdfRelativePath,
    bookManifestRelativePath,
    bookRendererLockPath,
    "LICENSE",
    "LICENSING.md",
    "THIRD_PARTY_NOTICES.txt",
    `research/disclosures/v${version}.md`,
  ];
  const bytesByPath = new Map(await Promise.all(paths.map(async (relativePath) => [
    relativePath,
    await readRegularFile(root, relativePath),
  ])));
  let licenseBytes = 0;
  for (const directory of licenseTextDirectories) {
    licenseBytes = await readLicenseTexts(root, directory, bytesByPath, licenseBytes);
  }
  return bytesByPath;
}

// Release notes are forge text: one line per paragraph and list item.
function releaseNotesWithDisclosureLink(releaseNotes, releaseStatus, tag, disclosureAssetName) {
  const notes = [
    unwrapMarkdownProse(releaseStatus).trimEnd(),
    "",
    releaseNotes.trimEnd(),
    "",
    "## Research-output disclosure",
    "",
    `[Research-output disclosure for ${tag}](https://github.com/cordanaLLM/20-watts-was-enough/releases/download/${tag}/${disclosureAssetName})`,
    "",
  ].join("\n");
  assertMarkdownProseUnwrapped(notes, "Release notes");
  return notes;
}

function assertUniqueAssetNames(names) {
  invariant(new Set(names).size === names.length, "Release asset basenames must be unique");
  invariant(
    new Set(names.map((name) => name.toLowerCase())).size === names.length,
    "Release asset basenames must be unique without case distinctions",
  );
  invariant(!names.includes("SHA256SUMS") && !names.includes("sbom.spdx.json"), "Canonical files collide with generated release assets");
}

// Writes into a sibling staging folder and renames it over outputRoot only
// after the checksums verify, so a failed run leaves no partial release.
async function writeReleaseOutput({ outputRoot, assetRecords, checksums, releaseNotes }) {
  const outputParent = path.dirname(outputRoot);
  await mkdir(outputParent, { recursive: true });
  const stagingRoot = await mkdtemp(path.join(outputParent, ".release-stage-"));
  try {
    const assetsRoot = path.join(stagingRoot, "assets");
    await mkdir(assetsRoot);
    for (const { name, bytes } of assetRecords) {
      await writeFile(path.join(assetsRoot, name), bytes, { flag: "wx" });
    }
    await writeFile(path.join(assetsRoot, "SHA256SUMS"), checksums, { flag: "wx" });
    await writeFile(path.join(stagingRoot, "release-notes.md"), releaseNotes, { flag: "wx" });
    await verifyReleaseChecksums(assetsRoot);
    await rm(outputRoot, { recursive: true, force: true });
    await rename(stagingRoot, outputRoot);
  } catch (error) {
    await rm(stagingRoot, { recursive: true, force: true });
    throw error;
  }
}

async function collectAssetRecords({ bytesByPath, disclosureAssetName, disclosureBytes, root, additionalAssetsRoot, outputRoot }) {
  return [
    { name: path.basename(bookPdfRelativePath), bytes: bytesByPath.get(bookPdfRelativePath) },
    { name: "book-manifest.json", bytes: bytesByPath.get(bookManifestRelativePath) },
    { name: "CITATION.cff", bytes: bytesByPath.get("CITATION.cff") },
    { name: "LICENSE", bytes: bytesByPath.get("LICENSE") },
    { name: "LICENSING.md", bytes: bytesByPath.get("LICENSING.md") },
    { name: "THIRD_PARTY_NOTICES.txt", bytes: bytesByPath.get("THIRD_PARTY_NOTICES.txt") },
    { name: disclosureAssetName, bytes: disclosureBytes },
    ...[...bytesByPath.entries()]
      .filter(([relativePath]) => licenseTextDirectories.some((directory) => relativePath.startsWith(`${directory}/`)))
      .map(([relativePath, bytes]) => ({ name: path.basename(relativePath), bytes })),
    ...await loadAdditionalAssetRecords({
      repositoryRoot: root,
      additionalAssetsRoot,
      outputRoot,
    }),
  ];
}

export async function prepareReleaseAssets({
  root = defaultRoot,
  outputRoot = path.join(root, "build", "release"),
  additionalAssetsRoot,
  tag,
} = {}) {
  const requestedVersion = parseReleaseTag(tag);
  const disclosureRelativePath = `research/disclosures/v${requestedVersion}.md`;
  const disclosureAssetName = `research-output-disclosure-${tag}.md`;
  const bytesByPath = await loadReleaseInputs(root, requestedVersion);
  const packageManifest = parseJson(bytesByPath.get("package.json"), "package.json");
  const packageLock = parseJson(bytesByPath.get("package-lock.json"), "package-lock.json");
  const citation = parseYaml(bytesByPath.get("CITATION.cff"), "CITATION.cff");
  const changelog = bytesByPath.get("CHANGELOG.md").toString("utf8");
  const { version, releaseDate, releaseNotes } = validateVersionAgreement({
    tag,
    packageManifest,
    packageLock,
    citation,
    changelog,
  });
  const disclosureBytes = bytesByPath.get(disclosureRelativePath);
  const disclosure = validateResearchDisclosure(disclosureBytes.toString("utf8"), version, disclosureRelativePath);
  const releaseStatus = extractReleaseStatus(disclosure, tag, disclosureRelativePath);
  const releaseNotesWithDisclosure = releaseNotesWithDisclosureLink(releaseNotes, releaseStatus, tag, disclosureAssetName);
  const bookManifest = parseJson(bytesByPath.get(bookManifestRelativePath), bookManifestRelativePath);
  assertBookManifestContract({
    manifest: bookManifest,
    expectedVersion: version,
    expectedPdf: bookPdfRelativePath,
    expectedSourceRef: tag,
    expectedRendererLockSHA256: bookRendererLockSHA256(bytesByPath.get(bookRendererLockPath)),
  });
  assertBookPdfBytesIntegrity(bytesByPath.get(bookPdfRelativePath), bookManifest);

  const assetRecords = await collectAssetRecords({
    bytesByPath,
    disclosureAssetName,
    disclosureBytes,
    root,
    additionalAssetsRoot,
    outputRoot,
  });
  assertUniqueAssetNames(assetRecords.map(({ name }) => name));

  const sbom = buildSpdxDocument({
    tag,
    version,
    packageLock,
    packageLockSha256: sha256(bytesByPath.get("package-lock.json")),
    releaseDate,
  });
  assetRecords.push({ name: "sbom.spdx.json", bytes: Buffer.from(`${JSON.stringify(sbom, null, 2)}\n`) });
  assetRecords.sort((left, right) => compareText(left.name, right.name));
  const checksums = Buffer.from(checksumManifest(assetRecords));

  await writeReleaseOutput({ outputRoot, assetRecords, checksums, releaseNotes: releaseNotesWithDisclosure });

  return Object.freeze({
    tag,
    version,
    outputRoot,
    assetNames: Object.freeze([...assetRecords.map(({ name }) => name), "SHA256SUMS"].sort(compareText)),
  });
}

export function parseReleaseArguments(argv) {
  const values = {};
  const allowedArguments = new Set(["--additional-assets-root", "--tag"]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    invariant(allowedArguments.has(argument), `Unknown argument: ${argument}`);
    invariant(index + 1 < argv.length, `${argument} requires a value`);
    const key = argument.slice(2).replaceAll("-", "_");
    invariant(values[key] === undefined, `${argument} may be specified only once`);
    values[key] = argv[index + 1];
    index += 1;
  }
  invariant(values.tag, "--tag is required");
  return values;
}

async function main() {
  const arguments_ = parseReleaseArguments(process.argv.slice(2));
  const result = await prepareReleaseAssets({
    additionalAssetsRoot: arguments_.additional_assets_root,
    tag: arguments_.tag,
  });
  console.log(`Prepared ${result.assetNames.length} release assets for ${result.tag} under ${path.relative(defaultRoot, result.outputRoot)}.`);
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
