import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmod,
  constants,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readStableOpenedFile } from "./opened-file.mjs";
import { discoverCandidate010SourceFiles } from "./source-bundle.mjs";

const executeFile = promisify(execFile);
const INVENTORY_READ_CONCURRENCY = 8;
// Match source-bundle.mjs. The inventory has a root, a files array, three
// summary fields and at most one three-field row per filesystem entry.
const MAXIMUM_CAPSULE_ENTRIES = 10_000;
const MAXIMUM_CANONICAL_VALUES = 5 + 4 * MAXIMUM_CAPSULE_ENTRIES;
const CAPSULE_PREFIX = "candidate-010-capsule-";

export const IMMUTABLE_CAPSULE_VERSION = "candidate-010-immutable-capsule-v1";
export const IMMUTABLE_CAPSULE_LIMITS = Object.freeze({
  execution_authority: "none",
  dependencies_included: false,
  malicious_host_immutability: false,
  source_execution_toctou_closed: false,
  statement: "This capsule freezes committed repository bytes only; it does not execute Candidate code or establish a malicious-host boundary.",
});

function refuse(reason, cause) {
  throw new Error(`Refusing immutable capsule: ${reason}`, cause ? { cause } : undefined);
}

function sha256(body) {
  return createHash("sha256").update(body).digest("hex");
}

function appendCanonical(value, stack, chunks) {
  if (value !== null && typeof value === "object") {
    const keys = Array.isArray(value) ? null : Object.keys(value).sort();
    chunks.push(keys ? "{" : "[");
    stack.push({ value, keys, index: 0, length: keys ? keys.length : value.length });
    return;
  }
  if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) {
    chunks.push(JSON.stringify(value));
    return;
  }
  refuse(`inventory contains a non-canonical ${typeof value} value`);
}

function canonical(value) {
  const chunks = [];
  const stack = [];
  appendCanonical(value, stack, chunks);
  for (let visited = 1; visited <= MAXIMUM_CANONICAL_VALUES; visited += 1) {
    while (stack.length > 0 && stack.at(-1).index === stack.at(-1).length) {
      chunks.push(stack.pop().keys ? "}" : "]");
    }
    if (stack.length === 0) return chunks.join("");
    if (visited === MAXIMUM_CANONICAL_VALUES) refuse(`inventory exceeds ${visited} canonical values`);
    const frame = stack.at(-1);
    const index = frame.index++;
    if (index > 0) chunks.push(",");
    if (frame.keys) {
      const key = frame.keys[index];
      chunks.push(JSON.stringify(key), ":");
      appendCanonical(frame.value[key], stack, chunks);
    } else if (index in frame.value) {
      // Array.map skips holes, but join still emits their separators.
      appendCanonical(frame.value[index], stack, chunks);
    }
  }
}

function structurallyEqual(left, right) {
  return canonical(left) === canonical(right);
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function normalizedRelativePath(value) {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.includes("\0")
    || value.includes(":")
    || path.isAbsolute(value)
  ) {
    refuse(`invalid repository-relative source path ${String(value)}`);
  }
  const normalized = value.replaceAll("\\", "/");
  if (
    normalized.startsWith("/")
    || normalized.startsWith("../")
    || normalized.includes("/../")
    || normalized === "."
    || normalized.endsWith("/")
  ) {
    refuse(`source path escapes or does not name a file: ${value}`);
  }
  return normalized;
}

function admitSourcePaths(values) {
  const normalized = [];
  const directories = new Set(["."]); // Reserve the capsule root before counting descendants.
  const checkSize = () => {
    if (normalized.length + directories.size > MAXIMUM_CAPSULE_ENTRIES) {
      refuse(`source selection exceeds ${MAXIMUM_CAPSULE_ENTRIES} filesystem entries including the capsule root`);
    }
  };
  for (const value of values) {
    const relative = normalizedRelativePath(value);
    normalized.push(relative);
    checkSize();
    // A known directory already accounts for all of its ancestors.
    let parent = path.posix.dirname(relative);
    while (!directories.has(parent)) {
      directories.add(parent);
      checkSize();
      parent = path.posix.dirname(parent);
    }
  }
  if (normalized.length === 0) refuse("a non-empty source path list is required");
  if (new Set(normalized).size !== normalized.length) refuse("source paths must be unique");
  return normalized.sort();
}

async function git(repositoryRoot, args, { buffer = false } = {}) {
  try {
    const { stdout } = await executeFile("git", ["-C", repositoryRoot, ...args], {
      encoding: buffer ? "buffer" : "utf8",
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch (error) {
    refuse(`git ${args[0]} failed: ${error.stderr?.toString().trim() || error.message}`);
  }
}

async function regularContainedDirectory(value, label) {
  const absolute = path.resolve(value);
  const information = await lstat(absolute).catch((error) => refuse(`${label} is unavailable: ${error.message}`));
  if (information.isSymbolicLink() || !information.isDirectory()) {
    refuse(`${label} must be a real directory, not a symbolic link or reparse point`);
  }
  return realpath(absolute);
}

async function assertRegularWorktreeSource(repositoryRoot, relative) {
  const absolute = path.resolve(repositoryRoot, ...relative.split("/"));
  if (!isInside(repositoryRoot, absolute)) refuse(`source path escapes repository: ${relative}`);
  let current = repositoryRoot;
  for (const component of path.relative(repositoryRoot, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const information = await lstat(current).catch((error) => (
      refuse(`source path is unavailable ${relative}: ${error.message}`)
    ));
    if (information.isSymbolicLink()) refuse(`source path traverses a symbolic link or reparse point: ${relative}`);
  }
  const [information, resolved] = await Promise.all([lstat(absolute), realpath(absolute)]);
  if (!information.isFile()) refuse(`source path is not a regular file: ${relative}`);
  if (!isInside(repositoryRoot, resolved)) refuse(`source path resolves outside repository: ${relative}`);
}

async function exactHead(repositoryRoot) {
  const head = (await git(repositoryRoot, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!/^[0-9a-f]{40,64}$/.test(head)) refuse("HEAD is not an exact commit object ID");
  return head;
}

async function exactSourceCommit(repositoryRoot, sourceCommit) {
  if (sourceCommit === null || sourceCommit === undefined) return exactHead(repositoryRoot);
  if (typeof sourceCommit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sourceCommit)) {
    refuse("sourceCommit must be a full exact Git commit object ID");
  }
  const resolved = (await git(repositoryRoot, [
    "rev-parse", "--verify", `${sourceCommit}^{commit}`,
  ])).trim();
  if (resolved !== sourceCommit) refuse("sourceCommit does not resolve to its exact commit object");
  const type = (await git(repositoryRoot, ["cat-file", "-t", sourceCommit])).trim();
  if (type !== "commit") refuse("sourceCommit is not a commit object");
  return sourceCommit;
}

async function assertCleanSourceScope(repositoryRoot, sourcePaths, candidateDirectory) {
  const status = await git(repositoryRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    ...sourcePaths,
  ], { buffer: true });
  if (status.length > 0) refuse("Candidate/control source has tracked, staged, or untracked changes");

  const untracked = await git(repositoryRoot, [
    "ls-files",
    "--others",
    "-z",
    "--",
    candidateDirectory,
  ], { buffer: true });
  const untrackedProduction = untracked.toString("utf8").split("\0").filter(Boolean)
    .filter((file) => file.endsWith(".mjs") || file.endsWith(".test.mjs"));
  if (untrackedProduction.length > 0) {
    refuse(`untracked Candidate production/test files exist: ${untrackedProduction.sort().join(",")}`);
  }
}

async function committedBlob(repositoryRoot, headCommit, relative) {
  const treeLine = await git(repositoryRoot, ["ls-tree", "-z", headCommit, "--", relative], { buffer: true });
  const entries = treeLine.toString("utf8").split("\0").filter(Boolean);
  if (entries.length !== 1) refuse(`source path is not exactly one committed HEAD entry: ${relative}`);
  const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(entries[0]);
  if (!match || match[2] !== "blob" || !new Set(["100644", "100755"]).has(match[1]) || match[4] !== relative) {
    refuse(`HEAD source is not a regular committed blob: ${relative}`);
  }
  const body = await git(repositoryRoot, ["cat-file", "blob", `${headCommit}:${relative}`], { buffer: true });
  return { body, git_object_id: match[3], git_mode: match[1] };
}

async function mapBounded(values, limit, callback) {
  const results = new Array(values.length);
  let next = 0;
  const worker = async () => {
    while (next < values.length) {
      const index = next;
      next += 1;
      results[index] = await callback(values[index]);
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(limit, values.length) },
    () => worker(),
  ));
  return results;
}

class CapsuleWalkLimitError extends Error {
  constructor(root) {
    super(`Refusing immutable capsule: capsule exceeds ${MAXIMUM_CAPSULE_ENTRIES} filesystem entries at ${root}`);
  }
}

function operationAndCloseError(absolute, primary, closeError) {
  return new AggregateError(
    [primary, closeError],
    `${primary.message}. Closing ${absolute} failed: ${closeError.message}`,
    { cause: primary },
  );
}

async function closeHandle(handle, absolute, primary) {
  try {
    await handle.close();
  } catch (closeError) {
    if (!primary) throw closeError;
    throw operationAndCloseError(absolute, primary, closeError);
  }
}

async function directoryFrame(directory, prefix, walk) {
  const entries = [];
  const listing = await opendir(directory, { bufferSize: 1 });
  try {
    while (entries.length <= walk.remaining) {
      const entry = await listing.read();
      if (entry === null) break;
      if (entries.length === walk.remaining) throw new CapsuleWalkLimitError(walk.root);
      entries.push(entry);
    }
  } catch (readError) {
    await closeHandle(listing, directory, readError);
    throw readError;
  }
  await listing.close();
  // Charge pending siblings too, before descending into any child.
  walk.remaining -= entries.length;
  // Preserve readdir's byte order for ties in the stable locale sort.
  if (walk.sorted) {
    entries.sort((left, right) => left.name.localeCompare(right.name)
      || Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
  }
  return { directory, prefix, entries, index: 0 };
}

// Resume the parent only after its child. Yield before descent so the caller
// can reject a link or check the resolved directory before we read it.
async function* capsuleEntries(root, sorted = false) {
  const walk = { root, sorted, remaining: MAXIMUM_CAPSULE_ENTRIES - 1 };
  const stack = [await directoryFrame(root, "", walk)];
  while (stack.length > 0) {
    const frame = stack.at(-1);
    if (frame.index === frame.entries.length) {
      stack.pop();
      continue;
    }
    const entry = frame.entries[frame.index++];
    const absolute = path.join(frame.directory, entry.name);
    const relative = frame.prefix ? `${frame.prefix}/${entry.name}` : entry.name;
    yield { entry, absolute, relative };
    if (entry.isDirectory()) stack.push(await directoryFrame(absolute, relative, walk));
  }
}

async function inventory(capsuleRoot) {
  const rootReal = await realpath(capsuleRoot);
  const files = [];
  for await (const { entry, absolute, relative } of capsuleEntries(rootReal, true)) {
    if (entry.isSymbolicLink()) refuse(`capsule contains a symbolic link or reparse point: ${relative}`);
    if (entry.isDirectory()) {
      const resolved = await realpath(absolute);
      if (!isInside(rootReal, resolved)) refuse(`capsule directory resolves outside root: ${relative}`);
    } else if (entry.isFile()) {
      files.push(Object.freeze({ absolute, relative }));
    } else {
      refuse(`capsule contains an unsupported filesystem entry: ${relative}`);
    }
  }
  files.sort((left, right) => left.relative.localeCompare(right.relative));
  const rows = await mapBounded(files, INVENTORY_READ_CONCURRENCY, async ({ absolute, relative }) => {
    const body = await readStableOpenedFile(absolute, {
      label: `immutable capsule file ${relative}`,
      containedBy: rootReal,
    });
    return Object.freeze({ path: relative, bytes: body.length, sha256: sha256(body) });
  });
  const aggregate = createHash("sha256");
  for (const row of rows) {
    aggregate.update(`${Buffer.byteLength(row.path)}:${row.path}:${row.bytes}:${row.sha256}\n`);
  }
  return Object.freeze({
    files: Object.freeze(rows),
    file_count: rows.length,
    total_bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    inventory_sha256: aggregate.digest("hex"),
  });
}

async function modeTarget(absolute, directory) {
  // Windows retains path-based chmod and the walk's reparse-point checks.
  if (process.platform === "win32") return { absolute };
  const named = await lstat(absolute, { bigint: true });
  if (directory ? !named.isDirectory() : !named.isFile()) {
    refuse(`entry type changed during capsule walk: ${absolute}`);
  }
  return { absolute, directory, dev: named.dev, ino: named.ino };
}

async function modeTargets(capsuleRoot, sealing) {
  const directories = [await modeTarget(capsuleRoot, true)];
  const files = [];
  for await (const { entry, absolute } of capsuleEntries(capsuleRoot)) {
    if (entry.isSymbolicLink()) {
      refuse(sealing ? "cannot seal a capsule containing symbolic links or reparse points"
        : "destroy refuses a capsule containing symbolic links or reparse points");
    }
    if (entry.isDirectory()) directories.push(await modeTarget(absolute, true));
    else if (entry.isFile()) files.push(await modeTarget(absolute, false));
    else refuse(sealing ? "cannot seal a capsule containing unsupported filesystem entries"
      : "destroy refuses unsupported capsule entries");
  }
  return { directories, files };
}

async function openModeTarget({ absolute, directory }) {
  // A file replaced by a FIFO must not block open before we can check its identity.
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW
    | (directory ? constants.O_DIRECTORY : constants.O_NONBLOCK);
  try {
    return await open(absolute, flags);
  } catch (error) {
    if (error.code === "ELOOP" || error.code === "ENOTDIR") {
      refuse(`entry identity changed before chmod: ${absolute}`, error);
    }
    throw error;
  }
}

async function verifyModeTarget(handle, target) {
  const opened = await handle.stat({ bigint: true });
  if (opened.dev !== target.dev || opened.ino !== target.ino
    || (target.directory ? !opened.isDirectory() : !opened.isFile())) {
    refuse(`entry identity changed before chmod: ${target.absolute}`);
  }
}

async function changeMode(target, mode, failures) {
  const { absolute } = target;
  const handle = process.platform === "win32" ? null : await openModeTarget(target);
  let primary;
  try {
    if (handle) await verifyModeTarget(handle, target);
    const request = handle ? handle.chmod(mode) : chmod(absolute, mode);
    await request.catch((error) => {
      if (!failures) throw error;
      primary = error;
      failures.push(`${absolute}:${error.code ?? error.message}`);
    });
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    if (handle) await closeHandle(handle, absolute, primary);
  }
}

async function makeReadOnly(capsuleRoot) {
  const failures = [];
  const { directories, files } = await modeTargets(capsuleRoot, true);
  for (const file of files) await changeMode(file, 0o444, failures);
  directories.sort((left, right) => right.absolute.length - left.absolute.length);
  for (const directory of directories) await changeMode(directory, 0o555, failures);
  return Object.freeze({
    requested: true,
    practical_only: true,
    all_requests_succeeded: failures.length === 0,
    failures: Object.freeze(failures),
  });
}

async function makeWritableForRemoval(capsuleRoot) {
  const { directories, files } = await modeTargets(capsuleRoot, false);
  for (const directory of directories) await changeMode(directory, 0o700);
  for (const file of files) await changeMode(file, 0o600);
}

function validateDescriptor(descriptor) {
  if (
    descriptor?.schema !== 1
    || descriptor.capsule_version !== IMMUTABLE_CAPSULE_VERSION
    || typeof descriptor.capsule_root !== "string"
    || typeof descriptor.capsule_parent !== "string"
    || !Array.isArray(descriptor.source_paths)
    || descriptor.limits?.execution_authority !== "none"
  ) refuse("invalid capsule descriptor");
}

async function prepareCapsule({ repositoryRoot, capsuleParent, sourcePaths, sourceCommit, candidateDirectory }) {
  const repository = await regularContainedDirectory(repositoryRoot, "repositoryRoot");
  const parent = await regularContainedDirectory(capsuleParent, "capsuleParent");
  if (isInside(repository, parent)) {
    refuse("capsuleParent must be isolated from the repository tree");
  }
  const normalizedCandidateDirectory = normalizedRelativePath(candidateDirectory).replace(/\/$/, "");
  const selected = sourcePaths === null
    ? (await discoverCandidate010SourceFiles({ root: repository })).source_files
    : sourcePaths;
  const normalized = admitSourcePaths(selected);
  for (const relative of normalized) await assertRegularWorktreeSource(repository, relative);
  const headCommit = await exactSourceCommit(repository, sourceCommit);
  await assertCleanSourceScope(repository, normalized, normalizedCandidateDirectory);

  const capsuleRoot = await mkdtemp(path.join(parent, CAPSULE_PREFIX));
  const capsuleReal = await realpath(capsuleRoot);
  if (
    !isInside(parent, capsuleReal)
    || path.dirname(capsuleReal) !== parent
    || isInside(repository, capsuleReal)
  ) {
    refuse("new capsule escaped its isolated parent");
  }
  return { repository, parent, normalized, headCommit, capsuleReal };
}

async function materializeSources(repository, headCommit, normalized, capsuleReal) {
  const gitObjects = [];
  for (const relative of normalized) {
    const committed = await committedBlob(repository, headCommit, relative);
    const destination = path.resolve(capsuleReal, ...relative.split("/"));
    if (!isInside(capsuleReal, destination)) refuse(`capsule destination escapes root: ${relative}`);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, committed.body, { flag: "wx", mode: 0o600 });
    gitObjects.push(Object.freeze({
      path: relative,
      git_mode: committed.git_mode,
      git_object_id: committed.git_object_id,
    }));
  }
  return gitObjects;
}

async function sealCapsule(capsuleReal, normalized) {
  const preSeal = await inventory(capsuleReal);
  if (!structurallyEqual(preSeal.files.map((row) => row.path), normalized)) {
    refuse("materialized capsule inventory differs from selected source paths");
  }
  const readOnly = await makeReadOnly(capsuleReal);
  const postSeal = await inventory(capsuleReal);
  if (preSeal.inventory_sha256 !== postSeal.inventory_sha256) {
    refuse("capsule bytes changed while applying the practical read-only seal");
  }
  return { preSeal, readOnly, postSeal };
}

function capsuleCleanupError(error, ...failures) {
  const reason = failures.length
    ? failures.map((failure) => failure.message).join(". ")
    : "recursive removal refused after walk limit";
  const errors = [error, ...failures];
  return new AggregateError(errors, `${error.message}. Cleanup failed: ${reason}`, { cause: error });
}

async function cleanupFailedCapsule(capsuleReal, error) {
  if (error instanceof CapsuleWalkLimitError
    || (error instanceof AggregateError && error.cause instanceof CapsuleWalkLimitError)) {
    throw capsuleCleanupError(error);
  }
  try {
    await makeWritableForRemoval(capsuleReal);
    await rm(capsuleReal, { recursive: true, force: true });
  } catch (failure) {
    // ENOENT means nothing is left only when the capsule root itself is gone.
    if (failure.code === "ENOENT") {
      try {
        await lstat(capsuleReal);
      } catch (rootError) {
        if (rootError.code === "ENOENT") return;
        throw capsuleCleanupError(error, failure, rootError);
      }
    }
    throw capsuleCleanupError(error, failure);
  }
}

export async function buildImmutableExecutionCapsule({
  repositoryRoot = process.cwd(),
  capsuleParent = os.tmpdir(),
  sourcePaths = null,
  sourceCommit = null,
  candidateDirectory = "experiments/workstation/candidate-010",
} = {}) {
  const { repository, parent, normalized, headCommit, capsuleReal } = await prepareCapsule({
    repositoryRoot, capsuleParent, sourcePaths, sourceCommit, candidateDirectory,
  });
  try {
    const gitObjects = await materializeSources(repository, headCommit, normalized, capsuleReal);
    const { preSeal, readOnly, postSeal } = await sealCapsule(capsuleReal, normalized);
    return Object.freeze({
      schema: 1,
      capsule_version: IMMUTABLE_CAPSULE_VERSION,
      head_commit: headCommit,
      repository_root: repository,
      capsule_parent: parent,
      capsule_root: capsuleReal,
      source_paths: Object.freeze(normalized),
      git_objects: Object.freeze(gitObjects),
      pre_seal_inventory: preSeal,
      post_seal_inventory: postSeal,
      inventory_sha256: postSeal.inventory_sha256,
      read_only: readOnly,
      limits: IMMUTABLE_CAPSULE_LIMITS,
    });
  } catch (error) {
    await cleanupFailedCapsule(capsuleReal, error);
    throw error;
  }
}

export async function verifyImmutableExecutionCapsule(descriptor) {
  validateDescriptor(descriptor);
  const parent = await regularContainedDirectory(descriptor.capsule_parent, "capsule_parent");
  const capsuleRoot = path.resolve(descriptor.capsule_root);
  if (
    path.dirname(capsuleRoot) !== parent
    || !path.basename(capsuleRoot).startsWith(CAPSULE_PREFIX)
    || !isInside(parent, capsuleRoot)
  ) refuse("capsule root is not a contained generated capsule");
  const information = await lstat(capsuleRoot).catch((error) => refuse(`capsule is unavailable: ${error.message}`));
  if (information.isSymbolicLink() || !information.isDirectory()) {
    refuse("capsule root is a symbolic link, reparse point, or non-directory");
  }
  const current = await inventory(capsuleRoot);
  if (
    current.inventory_sha256 !== descriptor.inventory_sha256
    || !structurallyEqual(current, descriptor.post_seal_inventory)
    || !structurallyEqual(current.files.map((row) => row.path), descriptor.source_paths)
  ) refuse("capsule inventory or bytes differ from the frozen descriptor");
  return current;
}

export async function destroyImmutableExecutionCapsule(descriptor) {
  validateDescriptor(descriptor);
  const parent = await regularContainedDirectory(descriptor.capsule_parent, "capsule_parent");
  const capsuleRoot = path.resolve(descriptor.capsule_root);
  if (
    path.dirname(capsuleRoot) !== parent
    || !path.basename(capsuleRoot).startsWith(CAPSULE_PREFIX)
    || !isInside(parent, capsuleRoot)
  ) refuse("destroy target is not a contained generated capsule");
  let information;
  try {
    information = await lstat(capsuleRoot);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (information.isSymbolicLink() || !information.isDirectory()) {
    refuse("destroy target is a symbolic link, reparse point, or non-directory");
  }
  await makeWritableForRemoval(capsuleRoot);
  await rm(capsuleRoot, { recursive: true, force: false });
  return true;
}
