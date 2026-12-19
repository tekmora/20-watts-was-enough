import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { replaceFileAtomically } from "./atomic-file.mjs";

test("replaceFileAtomically replaces existing file content and leaves no temp file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "20w-atomic-file-"));
  try {
    const target = path.join(root, "report.json");
    await writeFile(target, "old content", "utf8");

    await replaceFileAtomically(target, "new content");

    assert.equal(await readFile(target, "utf8"), "new content");
    const entries = await readdir(root);
    assert.equal(entries.length, 1, `expected only the target, found: ${entries.join(", ")}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("replaceFileAtomically rejects when target is a directory and leaves no temp file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "20w-atomic-file-"));
  try {
    const target = path.join(root, "outdir");
    await mkdir(target);

    await assert.rejects(
      replaceFileAtomically(target, "content"),
      /Cannot replace/u,
    );

    const entries = await readdir(root);
    assert.equal(entries.length, 1, `expected only the directory, found: ${entries.join(", ")}`);
    assert.deepEqual(entries, ["outdir"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("replaceFileAtomically writes an empty file for empty string content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "20w-atomic-file-"));
  try {
    const target = path.join(root, "empty.txt");

    await replaceFileAtomically(target, "");

    assert.equal(await readFile(target, "utf8"), "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the test-coverage generator replaces its reports atomically", async () => {
  const source = await readFile(new URL("../audit-test-coverage.mjs", import.meta.url), "utf8");
  assert.match(source, /await replaceFileAtomically\(outputPath, expected\);/u);
  assert.doesNotMatch(source, /\bwriteFile\(/u);
});
