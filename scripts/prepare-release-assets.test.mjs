import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertMarkdownProseUnwrapped,
  buildSpdxDocument,
  extractChangelogSection,
  parseReleaseArguments,
  parseReleaseTag,
  extractReleaseStatus,
  prepareReleaseAssets,
  unwrapMarkdownProse,
  validateVersionAgreement,
  verifyReleaseChecksums,
} from "./prepare-release-assets.mjs";

const version = "0.1.0";
const tag = `v${version}`;
const pdfRelativePath = "public/downloads/20-watts-was-enough-full-concept-book.pdf";
const disclosureRelativePath = `research/disclosures/${tag}.md`;
const disclosureAssetName = `research-output-disclosure-${tag}.md`;
const rendererLock = Buffer.from("fixture renderer lock\n");
const rendererLockSHA256 = digest(rendererLock);

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function fixtureDisclosure(outputVersion = version) {
  return [
    `# Research-output disclosure — v${outputVersion}`,
    "",
    `- **Output:** repository snapshot \`v${outputVersion}\``,
    "- **Record date:** 2026-08-05",
    "- **Authority:** fixture release boundary; no scientific result",
    "",
    "## What this release shows",
    "",
    "### Evidence",
    "",
    "- One sourced claim in the",
    "  [ledger](../../research/claims.md).",
    "",
    "### Plan",
    "",
    "- One written protocol.",
    "",
    "### Missing",
    "",
    "- No result.",
    "",
    "## Contributors and responsibility",
    "",
    "The fixture maintainer is the accountable approver.",
    "",
    "## Funding and material support",
    "",
    "No funding is declared for this fixture.",
    "",
    "## Competing interests",
    "",
    "No separate declaration is supplied for this fixture.",
    "",
    "## Material AI, automation and external services",
    "",
    "The release generator is the only material automated tool in this fixture.",
    "",
    "## Pre-release evidence and publication conditions",
    "",
    "The release-boundary tests were completed.",
    "",
  ].join("\n");
}

// Release output holds two directory levels; the bound fails a runaway tree.
const snapshotDirectoryLimit = 64;

async function directorySnapshot(root) {
  const pending = [""];
  const snapshot = [];
  for (let visited = 0; pending.length > 0; visited += 1) {
    assert.ok(visited < snapshotDirectoryLimit, `directory snapshot exceeds ${snapshotDirectoryLimit} directories`);
    const relative = pending.pop();
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const entryRelative = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) pending.push(entryRelative);
      else snapshot.push([entryRelative, (await readFile(path.join(root, entryRelative))).toString("base64")]);
    }
  }
  return snapshot.sort(([left], [right]) => (left < right ? -1 : Number(left > right)));
}

// The 0.1.0 entry wraps the way the real CHANGELOG does.
const fixtureChangelog = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "### Changed",
  "",
  "- Later work.",
  "",
  "## [0.1.0] - 2026-08-05",
  "",
  "### Added",
  "",
  "- Initial research",
  "  concept, wrapped as the CHANGELOG wraps it.",
  "",
  "## [0.0.9] - 2026-08-01",
  "",
  "### Added",
  "",
  "- Earlier work.",
  "",
].join("\n");

function fixturePackageAndBook() {
  const packageManifest = {
    name: "20-watts-was-enough",
    version,
  };
  const dependencyIntegrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
  const packageLock = {
    name: packageManifest.name,
    version,
    lockfileVersion: 3,
    packages: {
      "": {
        name: packageManifest.name,
        version,
        dependencies: { example: "1.2.3" },
      },
      "node_modules/example": {
        version: "1.2.3",
        resolved: "https://registry.npmjs.org/example/-/example-1.2.3.tgz",
        integrity: dependencyIntegrity,
      },
    },
  };
  const packageLockBytes = Buffer.from(`${JSON.stringify(packageLock, null, 2)}\n`);
  const pdf = Buffer.alloc(100_128, 0x20);
  pdf.write("%PDF-1.7\n", 0, "ascii");
  const manifest = {
    schema_version: 3,
    version,
    source_ref: tag,
    source_revision: "c".repeat(40),
    pdf: pdfRelativePath,
    size_bytes: pdf.length,
    pdf_sha256: digest(pdf),
    renderer: {
      lock: "tooling/pdf-renderer/lock.json",
      lock_sha256: rendererLockSHA256,
      image_id: `sha256:${"a".repeat(64)}`,
      platform: "linux/amd64",
    },
  };
  return { packageManifest, packageLock, packageLockBytes, pdf, manifest };
}

async function createFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "release-assets-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "public", "downloads"), { recursive: true });
  await mkdir(path.join(root, "LICENSES"));
  await mkdir(path.join(root, "third_party", "licenses"), { recursive: true });
  await mkdir(path.join(root, "research", "disclosures"), { recursive: true });
  await mkdir(path.join(root, "tooling", "pdf-renderer"), { recursive: true });

  const { packageManifest, packageLock, packageLockBytes, pdf, manifest } = fixturePackageAndBook();
  const changelog = fixtureChangelog;

  await Promise.all([
    writeFile(path.join(root, "package.json"), `${JSON.stringify(packageManifest, null, 2)}\n`),
    writeFile(path.join(root, "package-lock.json"), packageLockBytes),
    writeFile(path.join(root, "CITATION.cff"), `cff-version: 1.2.0\ntitle: Test\nversion: ${version}\ndate-released: 2026-08-05\n`),
    writeFile(path.join(root, "CHANGELOG.md"), changelog),
    writeFile(path.join(root, pdfRelativePath), pdf),
    writeFile(path.join(root, "public", "downloads", "book-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`),
    writeFile(path.join(root, "LICENSE"), "EUPL fixture\n"),
    writeFile(path.join(root, "LICENSING.md"), "# Licensing fixture\n"),
    writeFile(path.join(root, "THIRD_PARTY_NOTICES.txt"), "Notices fixture\n"),
    writeFile(path.join(root, "LICENSES", "CC-BY-SA-4.0.txt"), "CC fixture\n"),
    writeFile(path.join(root, "LICENSES", "OFL-1.1.txt"), "OFL fixture\n"),
    writeFile(path.join(root, "third_party", "licenses", "package-MIT.txt"), "MIT fixture\n"),
    writeFile(path.join(root, disclosureRelativePath), fixtureDisclosure()),
    writeFile(path.join(root, "tooling", "pdf-renderer", "lock.json"), rendererLock),
  ]);

  return {
    root,
    packageManifest,
    packageLock,
    packageLockSha256: digest(packageLockBytes),
    changelog,
  };
}

test("release preparation binds versions, the locked graph, licence material, notes, and sorted checksums", async (t) => {
  const fixture = await createFixture(t);
  const outputRoot = path.join(fixture.root, "build", "release");
  const result = await prepareReleaseAssets({
    root: fixture.root,
    outputRoot,
    tag,
  });

  assert.equal(result.version, version);
  assert.deepEqual(result.assetNames, [...result.assetNames].sort());
  const notes = await readFile(path.join(outputRoot, "release-notes.md"), "utf8");
  assert.ok(notes.startsWith("## What this release shows\n\n### Evidence\n"));
  assert.ok(notes.includes(
    `- One sourced claim in the [ledger](https://github.com/cordanaLLM/20-watts-was-enough/blob/${tag}/research/claims.md).\n`,
  ));
  const missingIndex = notes.indexOf("\n### Missing\n\n- No result.\n");
  assert.notEqual(missingIndex, -1);
  assert.ok(missingIndex < notes.indexOf("## [0.1.0] - 2026-08-05"));
  assert.match(notes, /^## \[0\.1\.0\] - 2026-08-05/mu);
  assert.doesNotMatch(await readFile(path.join(outputRoot, "release-notes.md"), "utf8"), /0\.0\.9/u);
  assert.match(
    await readFile(path.join(outputRoot, "release-notes.md"), "utf8"),
    /^- Initial research concept, wrapped as the CHANGELOG wraps it\.$/mu,
  );
  assert.match(
    await readFile(path.join(outputRoot, "release-notes.md"), "utf8"),
    new RegExp(`https://github\\.com/cordanaLLM/20-watts-was-enough/releases/download/${tag}/${disclosureAssetName}`, "u"),
  );

  const assetsRoot = path.join(outputRoot, "assets");
  const checksums = await verifyReleaseChecksums(assetsRoot);
  assert.deepEqual(checksums.map(({ name }) => name), [...checksums.map(({ name }) => name)].sort());
  for (const expected of [
    "20-watts-was-enough-full-concept-book.pdf",
    "book-manifest.json",
    "CITATION.cff",
    "LICENSE",
    "LICENSING.md",
    "CC-BY-SA-4.0.txt",
    "OFL-1.1.txt",
    "package-MIT.txt",
    disclosureAssetName,
    "THIRD_PARTY_NOTICES.txt",
    "sbom.spdx.json",
  ]) {
    assert(checksums.some(({ name }) => name === expected), `${expected} is not checksummed`);
  }
  assert.equal(
    await readFile(path.join(assetsRoot, disclosureAssetName), "utf8"),
    fixtureDisclosure(),
  );
  assert.equal(await readFile(path.join(assetsRoot, "CC-BY-SA-4.0.txt"), "utf8"), "CC fixture\n");
  assert.equal(await readFile(path.join(assetsRoot, "package-MIT.txt"), "utf8"), "MIT fixture\n");

  const sbom = JSON.parse(await readFile(path.join(assetsRoot, "sbom.spdx.json"), "utf8"));
  assert.equal(sbom.spdxVersion, "SPDX-2.3");
  assert.equal(sbom.creationInfo.created, "2026-08-05T00:00:00Z");
  assert.match(sbom.documentNamespace, new RegExp(fixture.packageLockSha256, "u"));
  assert.deepEqual(sbom.packages.map(({ name }) => name), ["20-watts-was-enough", "example"]);
  assert(sbom.relationships.some(({ relationshipType }) => relationshipType === "DEPENDS_ON"));

  const secondOutputRoot = path.join(fixture.root, "build", "release-again");
  await prepareReleaseAssets({ root: fixture.root, outputRoot: secondOutputRoot, tag });
  assert.deepEqual(
    await directorySnapshot(outputRoot),
    await directorySnapshot(secondOutputRoot),
    "fixed release inputs must produce byte-identical workspaces",
  );
});

test("release preparation rejects a missing, empty, or non-flat licence folder", async (t) => {
  for (const directory of ["LICENSES", "third_party/licenses"]) {
    const { root } = await createFixture(t);
    const licensesRoot = path.join(root, ...directory.split("/"));
    await mkdir(path.join(licensesRoot, "nested"));
    await assert.rejects(prepareReleaseAssets({ root, tag }), new RegExp(`${directory} may contain only regular files`, "u"));
    await rm(licensesRoot, { recursive: true });
    await assert.rejects(prepareReleaseAssets({ root, tag }), { code: "ENOENT" });
    await mkdir(licensesRoot);
    await assert.rejects(prepareReleaseAssets({ root, tag }), new RegExp(`${directory} must contain at least one`, "u"));
  }
});

test("release preparation rejects licence texts whose file names collide", async (t) => {
  const { root } = await createFixture(t);
  await writeFile(path.join(root, "third_party", "licenses", "ofl-1.1.txt"), "other text\n");
  await assert.rejects(prepareReleaseAssets({ root, tag }), /unique without case distinctions/u);
});

test("release preparation bounds the licence texts by count and by their total size", async (t) => {
  const { root } = await createFixture(t);
  const licensesRoot = path.join(root, "third_party", "licenses");
  const outputRoot = path.join(root, "build", "release");
  const filler = path.join(licensesRoot, "filler.txt");
  const fixtureBytes = "CC fixture\nOFL fixture\nMIT fixture\n".length;
  await writeFile(filler, "x");
  await truncate(filler, 4 * 1024 * 1024 - fixtureBytes);
  await writeFile(path.join(licensesRoot, "zero.txt"), "");
  await prepareReleaseAssets({ root, outputRoot, tag });
  await truncate(filler, 4 * 1024 * 1024 - fixtureBytes + 1);
  await assert.rejects(prepareReleaseAssets({ root, tag }), /exceeds the \d+-byte limit/u);
  await rm(path.join(licensesRoot, "zero.txt"));

  await rm(filler);
  const extra = (index) => path.join(licensesRoot, `extra-${index}.txt`);
  await Promise.all(Array.from({ length: 63 }, (_, index) => writeFile(extra(index), "x")));
  await prepareReleaseAssets({ root, outputRoot: path.join(root, "build", "full"), tag });
  await writeFile(extra(63), "x");
  await assert.rejects(prepareReleaseAssets({ root, tag }), /third_party\/licenses exceeds the 64-file limit/u);
});

test("release preparation ingests additional binary assets into deterministic checksums", async (t) => {
  const fixture = await createFixture(t);
  const additionalAssetsRoot = path.join(fixture.root, "build", "go-assets");
  await mkdir(additionalAssetsRoot, { recursive: true });
  const additionalAssets = new Map([
    ["20w-linux-amd64.tar.gz", Buffer.from("linux binary archive\n")],
    ["20w-extra-test-artifact.bin", Buffer.from("secondary binary artifact\n")],
  ]);
  await Promise.all([...additionalAssets].map(([name, bytes]) => (
    writeFile(path.join(additionalAssetsRoot, name), bytes)
  )));

  const outputRoot = path.join(fixture.root, "build", "release-with-binaries");
  const result = await prepareReleaseAssets({
    root: fixture.root,
    outputRoot,
    additionalAssetsRoot: path.relative(fixture.root, additionalAssetsRoot),
    tag,
  });
  const checksumRecords = await verifyReleaseChecksums(path.join(outputRoot, "assets"));
  const checksums = new Map(checksumRecords.map(({ name, digest: checksum }) => [name, checksum]));
  for (const [name, bytes] of additionalAssets) {
    assert(result.assetNames.includes(name), `${name} is absent from the release inventory`);
    assert.deepEqual(await readFile(path.join(outputRoot, "assets", name)), bytes);
    assert.equal(checksums.get(name), digest(bytes));
  }

  const repeatedOutputRoot = path.join(fixture.root, "build", "release-with-binaries-again");
  await prepareReleaseAssets({
    root: fixture.root,
    outputRoot: repeatedOutputRoot,
    additionalAssetsRoot,
    tag,
  });
  assert.deepEqual(
    await directorySnapshot(outputRoot),
    await directorySnapshot(repeatedOutputRoot),
    "fixed additional assets must produce byte-identical release workspaces",
  );
});

test("release preparation rejects an empty or non-flat additional asset directory", async (t) => {
  const fixture = await createFixture(t);
  const additionalAssetsRoot = path.join(fixture.root, "build", "go-assets");
  await mkdir(additionalAssetsRoot, { recursive: true });
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, additionalAssetsRoot, tag }),
    /must not be empty/u,
  );

  await writeFile(path.join(additionalAssetsRoot, "20w-linux-amd64"), "binary\n");
  await mkdir(path.join(additionalAssetsRoot, "nested"));
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, additionalAssetsRoot, tag }),
    /only top-level regular files/u,
  );
});

test("release preparation rejects unsafe, colliding, and excessive additional assets", async (t) => {
  const fixture = await createFixture(t);
  const additionalAssetsRoot = path.join(fixture.root, "build", "go-assets");
  await mkdir(additionalAssetsRoot, { recursive: true });
  await writeFile(path.join(additionalAssetsRoot, "unsafe name"), "binary\n");
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, additionalAssetsRoot, tag }),
    /not a safe release basename/u,
  );

  await rm(additionalAssetsRoot, { recursive: true });
  await mkdir(additionalAssetsRoot);
  await writeFile(path.join(additionalAssetsRoot, "license"), "collision\n");
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, additionalAssetsRoot, tag }),
    /unique without case distinctions/u,
  );

  await rm(additionalAssetsRoot, { recursive: true });
  await mkdir(additionalAssetsRoot);
  await Promise.all(Array.from({ length: 65 }, (_, index) => (
    writeFile(path.join(additionalAssetsRoot, `asset-${String(index).padStart(2, "0")}`), "x")
  )));
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, additionalAssetsRoot, tag }),
    /64-file limit/u,
  );
});

test("release preparation rejects an oversized additional asset before reading it", async (t) => {
  const fixture = await createFixture(t);
  const additionalAssetsRoot = path.join(fixture.root, "build", "go-assets");
  const oversized = path.join(additionalAssetsRoot, "20w-linux-amd64.tar.gz");
  await mkdir(additionalAssetsRoot, { recursive: true });
  await writeFile(oversized, "x");
  await truncate(oversized, 256 * 1024 * 1024 + 1);

  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, additionalAssetsRoot, tag }),
    /file exceeds the 268435456-byte limit/u,
  );
});

test("version validation rejects disagreement and extracts only the exact release section", async (t) => {
  const fixture = await createFixture(t);
  assert.equal(parseReleaseTag(tag), version);
  assert.throws(() => parseReleaseTag("v0.1"), /vMAJOR\.MINOR\.PATCH/u);
  const agreement = validateVersionAgreement({
    tag,
    packageManifest: fixture.packageManifest,
    packageLock: fixture.packageLock,
    citation: { version, "date-released": "2026-08-05" },
    changelog: fixture.changelog,
  });
  assert.equal(agreement.releaseNotes, unwrapMarkdownProse(extractChangelogSection(fixture.changelog, version)));
  assert.throws(() => validateVersionAgreement({
    tag,
    packageManifest: fixture.packageManifest,
    packageLock: { ...fixture.packageLock, version: "0.1.1" },
    citation: { version, "date-released": "2026-08-05" },
    changelog: fixture.changelog,
  }), /package-lock\.json="0\.1\.1"/u);
  assert.throws(() => validateVersionAgreement({
    tag,
    packageManifest: fixture.packageManifest,
    packageLock: fixture.packageLock,
    citation: { version, "date-released": "2026-08-06" },
    changelog: fixture.changelog,
  }), /date-released 2026-08-06 disagrees with CHANGELOG\.md \[0\.1\.0\] date 2026-08-05/u);
  assert.throws(() => validateVersionAgreement({
    tag,
    packageManifest: fixture.packageManifest,
    packageLock: fixture.packageLock,
    citation: { version, "date-released": "2026-02-30" },
    changelog: fixture.changelog,
  }), /date-released is not a real calendar date/u);
  assert.throws(() => extractChangelogSection(fixture.changelog, "9.9.9"), /exactly one dated/u);
});

test("release preparation rejects a missing, wrong-version, or malformed disclosure before output", async (t) => {
  const fixture = await createFixture(t);
  const disclosurePath = path.join(fixture.root, disclosureRelativePath);
  const outputRoot = path.join(fixture.root, "build", "release");

  await rm(disclosurePath);
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, outputRoot, tag }),
    /Release input research\/disclosures\/v0\.1\.0\.md is missing/u,
  );

  await writeFile(disclosurePath, fixtureDisclosure("0.1.1"));
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, outputRoot, tag }),
    /must begin with # Research-output disclosure — v0\.1\.0/u,
  );

  await writeFile(
    disclosurePath,
    fixtureDisclosure().replace("repository snapshot `v0.1.0`", "repository snapshot `v0.1.1`"),
  );
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, outputRoot, tag }),
    /Output identity must name only v0\.1\.0/u,
  );

  await writeFile(
    disclosurePath,
    fixtureDisclosure().replace("## Pre-release evidence and publication conditions\n\nThe release-boundary tests were completed.\n", ""),
  );
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, outputRoot, tag }),
    /must contain exactly one ## Pre-release evidence and publication conditions/u,
  );
  await assert.rejects(readFile(path.join(outputRoot, "release-notes.md")), /ENOENT/u);
});

test("release arguments accept one optional additional asset root", () => {
  assert.deepEqual(
    parseReleaseArguments(["--additional-assets-root", "build/go-assets", "--tag", tag]),
    { additional_assets_root: "build/go-assets", tag },
  );
  assert.throws(
    () => parseReleaseArguments(["--tag", tag, "--tag", tag]),
    /--tag may be specified only once/u,
  );
  assert.throws(
    () => parseReleaseArguments(["--additional-assets-root", "build/go-assets"]),
    /--tag is required/u,
  );
});

test("release preparation rejects a PDF generated from main", async (t) => {
  const fixture = await createFixture(t);
  const manifestPath = path.join(fixture.root, "public", "downloads", "book-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, source_ref: "main" }, null, 2)}\n`);

  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, tag }),
    /does not match expected ref "v0\.1\.0"/u,
  );
});

test("release preparation rejects a manifest that drops the tag commit", async (t) => {
  const fixture = await createFixture(t);
  const manifestPath = path.join(fixture.root, "public", "downloads", "book-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.source_revision;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, tag }),
    /must carry its source revision/u,
  );
});

test("release preparation rejects renderer-lock drift", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(
    path.join(fixture.root, "tooling", "pdf-renderer", "lock.json"),
    "changed renderer lock\n",
  );
  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, tag }),
    /renderer lock SHA-256 does not match/u,
  );
});

test("release preparation rejects a same-size PDF substitution before writing output", async (t) => {
  const fixture = await createFixture(t);
  const pdfPath = path.join(fixture.root, pdfRelativePath);
  const pdf = await readFile(pdfPath);
  pdf[pdf.length - 1] ^= 0xff;
  await writeFile(pdfPath, pdf);
  const outputRoot = path.join(fixture.root, "build", "release");

  await assert.rejects(
    prepareReleaseAssets({ root: fixture.root, outputRoot, tag }),
    /PDF SHA-256 does not match/u,
  );
  await assert.rejects(readFile(path.join(outputRoot, "release-notes.md")), /ENOENT/u);
});

test("checksum verification detects post-packaging asset tampering", async (t) => {
  const fixture = await createFixture(t);
  const outputRoot = path.join(fixture.root, "build", "release");
  await prepareReleaseAssets({ root: fixture.root, outputRoot, tag });
  const assetsRoot = path.join(outputRoot, "assets");
  await appendFile(path.join(assetsRoot, disclosureAssetName), "tampered\n");
  await assert.rejects(
    verifyReleaseChecksums(assetsRoot),
    /checksum mismatch: research-output-disclosure-v0\.1\.0\.md/u,
  );
  await appendFile(path.join(assetsRoot, "package-MIT.txt"), "tampered\n");
  await assert.rejects(verifyReleaseChecksums(assetsRoot), /checksum mismatch: package-MIT\.txt/u);
});

test("SPDX generation rejects an unlocked graph or invalid timestamp", () => {
  assert.throws(() => buildSpdxDocument({
    tag,
    version,
    packageLock: { lockfileVersion: 2, packages: {} },
    packageLockSha256: "0".repeat(64),
    releaseDate: "2026-08-05",
  }), /lockfileVersion 3/u);
  assert.throws(() => buildSpdxDocument({
    tag,
    version,
    packageLock: {
      name: "fixture",
      lockfileVersion: 3,
      packages: { "": { name: "fixture", version } },
    },
    packageLockSha256: "0".repeat(64),
    releaseDate: "not-a-date",
  }), /releaseDate/u);
});

test("release notes join wrapped paragraphs and list items and keep every other line", () => {
  const wrapped = [
    "## [0.1.0] - 2026-08-05",
    "",
    "### Added",
    "",
    "- A list item wrapped",
    "  over two lines.",
    "  1. A nested item",
    "     that wraps.",
    "",
    "A paragraph",
    "that wraps.",
    "",
    "```text",
    "code line one",
    "code line two",
    "```",
    "",
    "| a | b |",
    "| - | - |",
    "> quoted",
    "Hard break  ",
    "after it",
    "",
  ].join("\n");
  assert.throws(
    () => assertMarkdownProseUnwrapped(wrapped, "Planted notes"),
    /Planted notes is hard-wrapped: 3 line\(s\) continue the paragraph or list item above \(first at line 6\)/u,
  );
  const unwrapped = unwrapMarkdownProse(wrapped);
  assert.equal(unwrapped, [
    "## [0.1.0] - 2026-08-05",
    "",
    "### Added",
    "",
    "- A list item wrapped over two lines.",
    "  1. A nested item that wraps.",
    "",
    "A paragraph that wraps.",
    "",
    "```text",
    "code line one",
    "code line two",
    "```",
    "",
    "| a | b |",
    "| - | - |",
    "> quoted",
    "Hard break  ",
    "after it",
    "",
  ].join("\n"));
  assert.doesNotThrow(() => assertMarkdownProseUnwrapped(unwrapped, "Unwrapped notes"));
  assert.equal(unwrapMarkdownProse(unwrapped), unwrapped);
  assert.equal(unwrapMarkdownProse(""), "");
  assert.throws(() => unwrapMarkdownProse(undefined), /must be text/u);
});

test("rc tags bind to the version before the first hyphen", () => {
  for (const tag of ["v0.0.0", "v0.5.0", "v12.34.56", "v0.0.0-rc.0", "v0.5.0-rc.1", "v0.5.0-rc.10", "v999999999999999999999.0.0-rc.999999999999999999999"]) {
    assert.equal(parseReleaseTag(tag), tag.slice(1).split("-", 1)[0]);
  }
  for (const tag of ["", "0.5.0", "v0.5.0-rc", "v0.5.0-rc.01", "v0.5.0-rc.1.2", "v0.5.0-beta.1", "v0.5.0-RC.1", "v05.0.0", "v0.05.0", "v0.5.00", "v0.5.0+meta", "v0.5.0-rc.1-x", "v0.5.0-rc.-1", "v0.5.0-rc.", "v0.5.0\n", " v0.5.0", "v0.5.0 "]) {
    assert.throws(() => parseReleaseTag(tag), /exact form/u);
  }
});

test("release preparation refuses notes that do not separate evidence, plan and gaps", async (t) => {
  const fixture = await createFixture(t);
  const disclosurePath = path.join(fixture.root, disclosureRelativePath);
  const complete = fixtureDisclosure();
  for (const [from, to, message] of [
    ["## What this release shows\n", "", /exactly one ## What this release shows/u],
    ["### Missing\n\n- No result.\n\n", "", /must hold ### Evidence, ### Plan, ### Missing in that order/u],
    ["- No result.\n", "", /### Missing must contain text/u],
    ["- No result.\n", "-\n", /### Missing must contain text/u],
    ["- No result.\n", "<!-- none -->\n", /no HTML block or code fence/u],
    ["## What this release shows\n", "```\n## What this release shows\n", /no HTML block or code fence/u],
    ["- No result.\n", "- No <a href=\"../claims.md\">result</a>.\n", /only inline links to https/u],
    ["- No result.\n", "- No [result][outside].\n", /only inline links to https/u],
    ["- No result.\n", "&nbsp;\n", /only inline links to https/u],
    ["- No result.\n", "- No [result].\n\n> [result]: ../claims.md\n", /only inline links to https/u],
    ["- No result.\n", "- No [result](../../../issues).\n", /only inline links to https/u],
    ["## What this release shows\n", "<![CDATA[\n## What this release shows\n", /no HTML block or code fence/u],
    ["## What this release shows\n", "<details>\n## What this release shows\n", /no HTML block or code fence/u],
    ["### Plan", "### Evidence", /in that order/u],
    [
      "## Contributors and responsibility",
      "## What this release shows\n\n## Contributors and responsibility",
      /exactly one ## What this release shows/u,
    ],
    ["](../../research/claims.md)", "](../claims.md)", /only inline links to https/u],
    ["](../../research/claims.md)", "](#plan)", /only inline links to https/u],
    ["- No result.\n", "- No [result][r].\n\n[r]: ../claims.md\n", /only inline links to https/u],
    ["### Plan\n", "# Appendix\n\n### Plan\n", /must hold ### Evidence, ### Plan, ### Missing in that order/u],
    ["### Plan\n", "Appendix\n===\n\n### Plan\n", /must hold ### Evidence, ### Plan, ### Missing in that order/u],
    [
      "- No result.\n\n## Contributors and responsibility\n",
      "- No [result].\n\n## Contributors and responsibility\n\n[result]: https://example.org/claims\n",
      /only inline links to https/u,
    ],
  ]) {
    await writeFile(disclosurePath, complete.replace(from, to));
    await assert.rejects(prepareReleaseAssets({
      root: fixture.root,
      outputRoot: path.join(fixture.root, "build", "release"),
      tag,
    }), message);
  }
});

test("release status reads a disclosure with Windows line ends", () => {
  const disclosure = fixtureDisclosure();
  assert.equal(
    extractReleaseStatus(disclosure.replaceAll("\n", "\r\n"), tag, disclosureRelativePath),
    extractReleaseStatus(disclosure, tag, disclosureRelativePath),
  );
  const loneReturn = extractReleaseStatus(
    disclosure.replace("- No result.\n", "- No result.\r- No figure.\n"), tag, disclosureRelativePath,
  );
  assert.ok(loneReturn.endsWith("- No result.\n- No figure."));
});

test("rc version agreement requires the base manifests and dated changelog", async (t) => {
  const fixture = await createFixture(t);
  const inputs = {
    tag: `v${version}-rc.0`,
    packageManifest: fixture.packageManifest,
    packageLock: fixture.packageLock,
    citation: { version, "date-released": "2026-08-05" },
    changelog: fixture.changelog,
  };
  assert.equal(validateVersionAgreement(inputs).version, version);
  assert.throws(() => validateVersionAgreement({
    ...inputs, packageManifest: { ...fixture.packageManifest, version: `${version}-rc.0` },
  }), /disagrees with package.json/u);
});

test("rc asset preparation preserves the tag and requires the exact book ref", async (t) => {
  const fixture = await createFixture(t);
  const rcTag = `${tag}-rc.1`;
  const manifestPath = path.join(fixture.root, "public", "downloads", "book-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const outputRoot = path.join(fixture.root, "build", "rc-release");
  await assert.rejects(prepareReleaseAssets({ root: fixture.root, outputRoot, tag: rcTag }), /does not match expected ref/u);
  manifest.source_ref = rcTag;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const result = await prepareReleaseAssets({ root: fixture.root, outputRoot, tag: rcTag });
  assert.equal(result.version, version);
  assert.ok(result.assetNames.includes(`research-output-disclosure-${rcTag}.md`));
  const notes = await readFile(path.join(outputRoot, "release-notes.md"), "utf8");
  assert.ok(notes.includes(`/releases/download/${rcTag}/`));
});
