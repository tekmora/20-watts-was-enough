import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { canonicalJson } from "../lib/canonical-json.mjs";
import {
  IMMUTABLE_CAPSULE_LIMITS,
  buildImmutableExecutionCapsule,
  destroyImmutableExecutionCapsule,
  verifyImmutableExecutionCapsule,
} from "./immutable-capsule.mjs";

const executeFile = promisify(execFile);
const sourcePaths = Object.freeze([
  "candidate/entry.mjs",
  "candidate/entry.test.mjs",
  "scripts/control.mjs",
]);

async function git(repositoryRoot, ...args) {
  return executeFile("git", ["-C", repositoryRoot, ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
}

async function gitBuffer(repositoryRoot, ...args) {
  return executeFile("git", ["-C", repositoryRoot, ...args], {
    encoding: "buffer",
    windowsHide: true,
  });
}

async function fixture() {
  const repositoryRoot = await mkdtemp(path.join(os.tmpdir(), "20w-capsule-repository-"));
  const capsuleParent = await mkdtemp(path.join(os.tmpdir(), "20w-capsule-parent-"));
  await mkdir(path.join(repositoryRoot, "candidate"));
  await mkdir(path.join(repositoryRoot, "scripts"));
  await writeFile(
    path.join(repositoryRoot, "candidate", "entry.mjs"),
    "export const committedValue = 'exact-head';\n",
  );
  await writeFile(
    path.join(repositoryRoot, "candidate", "entry.test.mjs"),
    "import './entry.mjs';\n",
  );
  await writeFile(
    path.join(repositoryRoot, "scripts", "control.mjs"),
    "export const controlVersion = 1;\n",
  );
  await git(repositoryRoot, "init", "--quiet");
  await git(repositoryRoot, "config", "user.name", "Capsule Test");
  await git(repositoryRoot, "config", "user.email", "capsule@example.invalid");
  await git(repositoryRoot, "config", "commit.gpgsign", "false");
  await git(repositoryRoot, "config", "core.autocrlf", "false");
  await git(repositoryRoot, "add", "--", ...sourcePaths);
  await git(repositoryRoot, "commit", "--quiet", "-m", "fixture");
  return { repositoryRoot, capsuleParent };
}

async function cleanupFixture(value) {
  await rm(value.repositoryRoot, { recursive: true, force: true });
  await rm(value.capsuleParent, { recursive: true, force: true });
}

// Lower only the private constant in a separate module instance. Production
// imports and the public build options cannot change the walk limit.
async function smallCapsuleModule() {
  const target = new URL("./immutable-capsule.mjs?small", import.meta.url).href;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== target) return loaded;
      const source = Buffer.from(loaded.source).toString();
      const declaration = "const MAXIMUM_CAPSULE_ENTRIES = 10_000;";
      assert.ok(source.includes(declaration));
      return { ...loaded, source: source.replace(declaration, "const MAXIMUM_CAPSULE_ENTRIES = 6;") };
    },
  });
  try {
    return await import(target);
  } finally {
    hooks.deregister();
  }
}

test("explicit selection at the limit counts shared directories once and includes the root", async () => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  let descriptor;
  try {
    // Three files, candidate/, scripts/ and the capsule root.
    descriptor = await capsule.buildImmutableExecutionCapsule({ ...value, sourcePaths });
    const inventory = await capsule.verifyImmutableExecutionCapsule(descriptor);
    assert.deepEqual(inventory.files.map((file) => file.path), sourcePaths);
  } finally {
    if (descriptor) await capsule.destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("admission refuses a full file budget plus the root before reading any sources", async () => {
  const value = await fixture();
  try {
    const files = Array.from({ length: 10_000 }, (_, i) => `file-${i}`);
    await assert.rejects(
      buildImmutableExecutionCapsule({ ...value, sourcePaths: files }),
      /source selection exceeds 10000 filesystem entries/,
    );
    assert.deepEqual(await fs.readdir(value.capsuleParent), []);
  } finally {
    await cleanupFixture(value);
  }
});

test("one extra source directory refuses admission before creating the capsule", async (t) => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  let unexpected;
  try {
    const nested = "scripts/nested/control.mjs";
    await mkdir(path.join(value.repositoryRoot, "scripts", "nested"));
    await writeFile(path.join(value.repositoryRoot, nested), "export const nested = true;\n");
    await git(value.repositoryRoot, "add", "--", nested);
    await git(value.repositoryRoot, "commit", "--quiet", "-m", "nested source");
    const before = await fs.readdir(value.capsuleParent);
    const create = t.mock.method(fs, "mkdtemp");
    syncBuiltinESMExports();
    await assert.rejects(async () => {
      unexpected = await capsule.buildImmutableExecutionCapsule({
        ...value, sourcePaths: [sourcePaths[0], sourcePaths[1], nested],
      });
      assert.fail(`unexpected capsule created at ${unexpected.capsule_root}`);
    }, /source selection exceeds 6 filesystem entries/);
    assert.equal(create.mock.callCount(), 0);
    assert.deepEqual(await fs.readdir(value.capsuleParent), before);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (unexpected) await capsule.destroyImmutableExecutionCapsule(unexpected);
    await cleanupFixture(value);
  }
});

async function exceedSmallWalkLimit(root) {
  await writeFile(path.join(root, "extra-1"), "");
  await writeFile(path.join(root, "extra-2"), "");
}

test("the walk admits six entries including the root and refuses the seventh", async () => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await capsule.buildImmutableExecutionCapsule({ ...value, sourcePaths });
    const inventory = await capsule.verifyImmutableExecutionCapsule(descriptor);
    assert.deepEqual(inventory, descriptor.post_seal_inventory);
    await chmod(descriptor.capsule_root, 0o700);
    await writeFile(path.join(descriptor.capsule_root, "extra"), "");
    await assert.rejects(
      capsule.verifyImmutableExecutionCapsule(descriptor),
      /capsule exceeds 6 filesystem entries/,
    );
  } finally {
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

function directoryListing(entries) {
  const iterator = entries.values();
  return {
    read: async () => iterator.next().value ?? null,
    close: async () => {},
  };
}

test("inventory preserves readdir order for locale-equal siblings returned in reverse", async (t) => {
  const value = await fixture();
  let descriptor;
  try {
    // A zero-width space gives distinct names even on normalizing filesystems.
    const names = ["a.mjs", "a\u200b.mjs"];
    assert.equal(names[0].localeCompare(names[1]), 0);
    for (const name of names) await writeFile(path.join(value.repositoryRoot, name), name);
    await git(value.repositoryRoot, "add", "--", ...names);
    await git(value.repositoryRoot, "commit", "--quiet", "-m", "locale ties");
    const expected = (await fs.readdir(value.repositoryRoot))
      .filter((name) => names.includes(name)).sort((left, right) => left.localeCompare(right));
    t.mock.method(fs, "opendir", async (directory) => {
      const entries = await fs.readdir(directory, { withFileTypes: true });
      return directoryListing(entries.reverse());
    });
    syncBuiltinESMExports();
    descriptor = await buildImmutableExecutionCapsule({ ...value, sourcePaths: names });
    assert.deepEqual(descriptor.pre_seal_inventory.files.map((file) => file.path), expected);
    assert.deepEqual(descriptor.post_seal_inventory, descriptor.pre_seal_inventory);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("a wide directory closes at the first excess entry without reading the rest", async (t) => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await capsule.buildImmutableExecutionCapsule({ ...value, sourcePaths });
    const listing = directoryListing(Array.from({ length: 8 }, (_, i) => ({ name: String(i) })));
    const read = t.mock.method(listing, "read");
    const close = t.mock.method(listing, "close");
    t.mock.method(fs, "opendir", async (directory, options) => {
      assert.equal(directory, descriptor.capsule_root);
      assert.equal(options.bufferSize, 1);
      return listing;
    });
    syncBuiltinESMExports();
    await assert.rejects(
      capsule.verifyImmutableExecutionCapsule(descriptor),
      /capsule exceeds 6 filesystem entries/,
    );
    assert.equal(read.mock.callCount(), 6);
    assert.equal(close.mock.callCount(), 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

function mockModeChange(t, implementation) {
  const change = t.mock.fn(implementation);
  t.mock.method(fs, "chmod", change);
  if (process.platform !== "win32") {
    const open = fs.open;
    t.mock.method(fs, "open", async (name, ...args) => {
      const handle = await open(name, ...args);
      handle.chmod = (mode) => change(name, mode);
      return handle;
    });
  }
  return change;
}

test("seal preserves every mode when a later subtree exceeds the walk limit", async (t) => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  const parent = await fs.realpath(value.capsuleParent);
  const extra = "scripts/extra";
  const modes = (root) => Promise.all(["", "candidate", "scripts", ...sourcePaths, extra].map(
    async (name) => (await fs.stat(path.join(root, name))).mode,
  ));
  let root;
  let before;
  try {
    const changeMode = mockModeChange(t, async () => assert.fail("unexpected chmod"));
    t.mock.method(fs, "opendir", async (directory) => {
      if (directory === root && !before) {
        // The pre-seal inventory fit. Visit candidate/ before the oversized scripts/.
        await writeFile(path.join(root, extra), "");
        before = await modes(root);
      }
      if (path.dirname(directory) === parent) root = directory;
      return directoryListing(await fs.readdir(directory, { withFileTypes: true }));
    });
    syncBuiltinESMExports();
    await assertInventoryFailure(capsule, value, /capsule exceeds 6 filesystem entries/);
    assert.deepEqual(await modes(root), before);
    assert.equal(changeMode.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanupFixture(value);
  }
});

test("destroy preserves every sealed mode when the walk exceeds its limit", async () => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await capsule.buildImmutableExecutionCapsule({ ...value, sourcePaths });
    const root = descriptor.capsule_root;
    await chmod(root, 0o700);
    await exceedSmallWalkLimit(root);
    await chmod(path.join(root, "extra-1"), 0o444);
    await chmod(path.join(root, "extra-2"), 0o444);
    await chmod(root, 0o555);
    const directories = ["", "candidate", "scripts"];
    const files = [...sourcePaths, "extra-1", "extra-2"];
    const modes = () => Promise.all([...directories, ...files].map(async (name) => (
      (await fs.stat(path.join(root, name))).mode & 0o777
    )));
    const before = await modes();
    if (process.platform !== "win32") {
      assert.deepEqual(before, [...directories.map(() => 0o555), ...files.map(() => 0o444)]);
    }
    await assert.rejects(capsule.destroyImmutableExecutionCapsule(descriptor), /capsule exceeds 6/);
    assert.deepEqual(await modes(), before);
  } finally {
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

// Intercept the first mode operation on the file, after the directory walk.
// The path hook also exercises the original implementation and regressions to it.
function swapOnModeChange(t, swap, afterStat) {
  const { open, chmod: changeMode } = fs;
  const isTarget = (name) => name.endsWith(path.sep + sourcePaths[0]);
  t.mock.method(fs, "chmod", async (name, mode) => {
    if (isTarget(name)) await swap(name);
    return changeMode(name, mode);
  });
  t.mock.method(fs, "open", async (name, flags, ...args) => {
    if (!isTarget(name) || typeof flags !== "number") return open(name, flags, ...args);
    if (!afterStat) await swap(name);
    const handle = await open(name, flags, ...args);
    if (afterStat) {
      const stat = handle.stat.bind(handle);
      handle.stat = async (options) => {
        const identity = await stat(options);
        await swap(name);
        return identity;
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
}

function assertModeRefusal(result, target, parent) {
  assert.ok(result instanceof Error);
  const refusal = result instanceof AggregateError ? result.cause : result;
  assert.match(refusal.message, /identity changed/);
  assert.ok(refusal.message.includes(target));
  if (!parent) assert.equal(refusal.cause.code, "ELOOP");
}

async function assertOpenedMode(result, displaced, operation) {
  const mode = (await fs.stat(displaced)).mode & 0o777;
  if (operation === "destroy") {
    assert.equal(result, true);
    assert.equal(mode, 0o600);
  } else {
    // The post-seal inventory sees the replacement after the original was sealed.
    assert.ok(result.cause.message.endsWith(`symbolic link or reparse point: ${sourcePaths[0]}`));
    assert.equal(mode, 0o444);
  }
}

async function checkModeSwap(t, operation, parent, afterStat = false) {
  const value = await fixture();
  const outside = path.join(value.capsuleParent, "outside", path.basename(sourcePaths[0]));
  const displaced = path.join(value.capsuleParent, "displaced");
  const build = () => buildImmutableExecutionCapsule({ ...value, sourcePaths: [sourcePaths[0]] });
  let target;
  try {
    const descriptor = operation === "destroy" ? await build() : null;
    await mkdir(path.dirname(outside));
    await writeFile(outside, "outside");
    await chmod(outside, 0o700);
    const before = (await fs.stat(outside)).mode;
    swapOnModeChange(t, async (name) => {
      if (target) return;
      target = name;
      const entry = parent ? path.dirname(name) : name;
      await fs.rename(entry, displaced);
      await symlink(parent ? path.dirname(outside) : outside, entry);
    }, afterStat);
    const result = await (descriptor ? destroyImmutableExecutionCapsule(descriptor) : build())
      .catch((error) => error);
    assert.ok(target, "the swap must run");
    assert.equal((await fs.stat(outside)).mode, before, "outside file mode changed");
    if (afterStat) await assertOpenedMode(result, displaced, operation);
    else assertModeRefusal(result, target, parent);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (target && operation === "seal") {
      // Even a regressed seal can leave read-only directories behind.
      await chmod(path.dirname(path.dirname(target)), 0o700);
      await chmod(parent ? path.dirname(outside) : path.dirname(target), 0o700);
    }
    await cleanupFixture(value);
  }
}

for (const operation of ["seal", "destroy"]) {
  for (const entry of ["file", "parent"]) {
    test(`${operation} refuses a ${entry} symlink swap before open`, { skip: process.platform === "win32" },
      (t) => checkModeSwap(t, operation, entry === "parent"));
  }
  test(`${operation} chmod stays on the opened file after a symlink swap following stat`,
    { skip: process.platform === "win32" }, (t) => checkModeSwap(t, operation, false, true));
}

test("seal records ordinary chmod failures in file then directory order", async (t) => {
  const value = await fixture();
  let descriptor;
  try {
    mockModeChange(t, async () => { throw Object.assign(new Error("chmod failed"), { code: "EIO" }); });
    syncBuiltinESMExports();
    descriptor = await buildImmutableExecutionCapsule({ ...value, sourcePaths: [sourcePaths[0]] });
    assert.equal(descriptor.read_only.all_requests_succeeded, false);
    assert.deepEqual(descriptor.read_only.failures, [sourcePaths[0], "candidate", ""].map(
      (name) => `${path.join(descriptor.capsule_root, name)}:EIO`,
    ));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("failed build leaves the capsule on disk after a cleanup I/O error", async (t) => {
  const value = await fixture();
  const primary = new Error("write failed");
  const failure = Object.assign(new Error("chmod failed"), { code: "EIO" });
  try {
    t.mock.method(fs, "writeFile", async () => { throw primary; });
    mockModeChange(t, async () => { throw failure; });
    const remove = t.mock.method(fs, "rm");
    syncBuiltinESMExports();
    await assert.rejects(buildImmutableExecutionCapsule({ ...value, sourcePaths }), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, primary);
      assert.deepEqual(error.errors, [primary, failure]);
      assert.equal(remove.mock.callCount(), 0);
      assert.match(error.message, /Cleanup failed: chmod failed/);
      return true;
    });
    assert.equal((await fs.readdir(value.capsuleParent)).length, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanupFixture(value);
  }
});

test("destroy names the oversized capsule and refuses recursive removal", async () => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await capsule.buildImmutableExecutionCapsule({ ...value, sourcePaths });
    const root = descriptor.capsule_root;
    await chmod(root, 0o700);
    await exceedSmallWalkLimit(root);
    await assert.rejects(capsule.destroyImmutableExecutionCapsule(descriptor), (error) => {
      assert.match(error.message, /capsule exceeds 6 filesystem entries/);
      assert.ok(error.message.includes(root));
      return true;
    });
    await access(root);
  } finally {
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

// A regression that bypasses the inventory fault can leave a sealed tree.
async function assertInventoryFailure(capsule, value, check) {
  let unexpected;
  try {
    await assert.rejects(async () => {
      unexpected = await capsule.buildImmutableExecutionCapsule({ ...value, sourcePaths });
    }, check);
  } finally {
    if (unexpected) await destroyImmutableExecutionCapsule(unexpected);
  }
}

test("failed build reports an oversized cleanup root and preserves the build error", async (t) => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  const primary = new Error("inventory failed");
  const opendir = fs.opendir;
  let root;
  try {
    const parent = await fs.realpath(value.capsuleParent);
    t.mock.method(fs, "opendir", async (directory, options) => {
      if (root || path.dirname(directory) !== parent) return opendir(directory, options);
      root = directory;
      await exceedSmallWalkLimit(root);
      throw primary;
    });
    syncBuiltinESMExports();
    await assertInventoryFailure(capsule, value, (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, primary);
      assert.equal(error.errors[0], primary);
      assert.match(error.message, /capsule exceeds 6 filesystem entries/);
      assert.ok(error.message.includes(root));
      assert.ok(error.errors[1].message.includes(root));
      return true;
    });
    await access(root);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanupFixture(value);
  }
});

test("an inventory limit refusal prevents removal even if a second walk would fit", async (t) => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  try {
    const listing = directoryListing(Array.from({ length: 6 }, (_, i) => ({ name: String(i) })));
    t.mock.method(fs, "opendir", async () => listing, { times: 1 });
    const remove = t.mock.method(fs, "rm");
    syncBuiltinESMExports();
    await assertInventoryFailure(capsule, value, (error) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.cause.message, /capsule exceeds 6 filesystem entries/);
      assert.equal(error.errors[0], error.cause);
      assert.match(error.message, /Cleanup failed/);
      return true;
    });
    assert.equal(remove.mock.callCount(), 0);
    assert.equal((await fs.readdir(value.capsuleParent)).length, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanupFixture(value);
  }
});

test("a directory close failure preserves the walk limit and prevents cleanup removal", async (t) => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  const closeError = new Error("close failed");
  try {
    const listing = directoryListing(Array.from({ length: 6 }, (_, i) => ({ name: String(i) })));
    listing.close = async () => { throw closeError; };
    const opendir = fs.opendir;
    let injected = false;
    const open = t.mock.method(fs, "opendir", async (directory, options) => {
      if (injected) return opendir(directory, options);
      injected = true;
      return listing;
    });
    const remove = t.mock.method(fs, "rm");
    syncBuiltinESMExports();
    await assertInventoryFailure(capsule, value, (error) => {
      assert.ok(error instanceof AggregateError);
      const combined = error.cause;
      assert.ok(combined instanceof AggregateError);
      assert.equal(combined.cause.constructor.name, "CapsuleWalkLimitError");
      assert.match(combined.cause.message, /capsule exceeds 6 filesystem entries/);
      assert.deepEqual(combined.errors, [combined.cause, closeError]);
      return true;
    });
    assert.equal(open.mock.callCount(), 1);
    assert.equal(remove.mock.callCount(), 0);
    assert.equal((await fs.readdir(value.capsuleParent)).length, 1);
    // The exhausted listing now reads successfully. Only close should fail.
    injected = false;
    await assertInventoryFailure(capsule, value, (error) => error === closeError);
    assert.equal(remove.mock.callCount(), 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanupFixture(value);
  }
});

test("capsule materializes exact clean HEAD blobs and verifies a deterministic sealed inventory", async () => {
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await buildImmutableExecutionCapsule({
      ...value,
      sourcePaths,
      candidateDirectory: "candidate",
    });
    assert.match(descriptor.head_commit, /^[0-9a-f]{40,64}$/);
    assert.equal(descriptor.inventory_sha256, descriptor.pre_seal_inventory.inventory_sha256);
    assert.equal(descriptor.inventory_sha256, descriptor.post_seal_inventory.inventory_sha256);
    assert.deepEqual(descriptor.source_paths, [...sourcePaths].sort());
    assert.equal(descriptor.limits.execution_authority, "none");
    assert.equal(descriptor.limits.dependencies_included, false);
    assert.equal(descriptor.limits.malicious_host_immutability, false);
    assert.deepEqual(descriptor.limits, IMMUTABLE_CAPSULE_LIMITS);

    for (const relative of sourcePaths) {
      const { stdout: committed } = await gitBuffer(
        value.repositoryRoot,
        "show",
        `${descriptor.head_commit}:${relative}`,
      );
      assert.deepEqual(
        await readFile(path.join(descriptor.capsule_root, ...relative.split("/"))),
        committed,
      );
    }
    const verified = await verifyImmutableExecutionCapsule(descriptor);
    assert.equal(verified.inventory_sha256, descriptor.inventory_sha256);
  } finally {
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("verification accepts canonical JSON key sorting but preserves exact inventory structure and order", async () => {
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await buildImmutableExecutionCapsule({
      ...value,
      sourcePaths,
      candidateDirectory: "candidate",
    });
    const sortedDescriptor = JSON.parse(canonicalJson(descriptor));
    const verified = await verifyImmutableExecutionCapsule(sortedDescriptor);
    assert.equal(verified.inventory_sha256, descriptor.inventory_sha256);

    const reorderedFiles = structuredClone(sortedDescriptor);
    reorderedFiles.post_seal_inventory.files.reverse();
    await assert.rejects(
      verifyImmutableExecutionCapsule(reorderedFiles),
      /inventory or bytes differ/,
    );

    const unknownInventoryField = structuredClone(sortedDescriptor);
    unknownInventoryField.post_seal_inventory.unbound = true;
    await assert.rejects(
      verifyImmutableExecutionCapsule(unknownInventoryField),
      /inventory or bytes differ/,
    );

    const missingCount = structuredClone(sortedDescriptor);
    delete missingCount.post_seal_inventory.file_count;
    await assert.rejects(
      verifyImmutableExecutionCapsule(missingCount),
      /inventory or bytes differ/,
    );

    const mutatedHash = structuredClone(sortedDescriptor);
    mutatedHash.post_seal_inventory.files[0].sha256 = "0".repeat(64);
    await assert.rejects(
      verifyImmutableExecutionCapsule(mutatedHash),
      /inventory or bytes differ/,
    );
  } finally {
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("canonical inventory counts every value and refuses the first unsupported leaf in key order", async () => {
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await buildImmutableExecutionCapsule({ ...value, sourcePaths, candidateDirectory: "candidate" });
    const verify = (extra) => verifyImmutableExecutionCapsule({
      ...descriptor,
      post_seal_inventory: { ...descriptor.post_seal_inventory, extra },
    });
    await assert.rejects(verify({ z: undefined, a: [Infinity, 1n] }), {
      message: "Refusing immutable capsule: inventory contains a non-canonical number value",
    });
    // Five inventory values, four per row and one extra array.
    const items = Array(40_005 - 5 - 4 * sourcePaths.length - 1).fill(null);
    await assert.rejects(verify(items), /inventory or bytes differ/);
    items.push(null);
    await assert.rejects(verify(items), /inventory exceeds 40005 canonical values/);
  } finally {
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("inventory visits sorted subtrees before siblings and counts entries across directories", async (t) => {
  const capsule = await smallCapsuleModule();
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await buildImmutableExecutionCapsule({ ...value, sourcePaths, candidateDirectory: "candidate" });
    const directory = { name: "candidate", isSymbolicLink: () => false, isDirectory: () => true };
    const file = { name: "file", isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true };
    const link = { name: "link", isSymbolicLink: () => true };
    const children = [file, file, link];
    t.mock.method(fs, "opendir", async (root) => directoryListing(
      root === descriptor.capsule_root ? [link, directory] : children,
    ));
    syncBuiltinESMExports();
    await assert.rejects(capsule.verifyImmutableExecutionCapsule(descriptor), /reparse point: candidate\/link$/);
    children.unshift(file);
    await assert.rejects(capsule.verifyImmutableExecutionCapsule(descriptor), /capsule exceeds 6 filesystem entries/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("failed cleanup closes the directory and preserves the read error without removing the capsule", async (t) => {
  const value = await fixture();
  const primary = new Error("write failed");
  const failure = Object.assign(new Error("directory read failed"), { code: "EIO" });
  try {
    t.mock.method(fs, "writeFile", async () => { throw primary; });
    const close = t.mock.fn();
    t.mock.method(fs, "opendir", async () => ({ read: async () => { throw failure; }, close }));
    const remove = t.mock.method(fs, "rm");
    syncBuiltinESMExports();
    await assert.rejects(buildImmutableExecutionCapsule({ ...value, sourcePaths }), (error) => {
      assert.equal(error.cause, primary);
      assert.deepEqual(error.errors, [primary, failure]);
      assert.match(error.message, /Cleanup failed: directory read failed/);
      return true;
    });
    assert.equal(close.mock.callCount(), 1);
    assert.equal(remove.mock.callCount(), 0);
    assert.equal((await fs.readdir(value.capsuleParent)).length, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanupFixture(value);
  }
});

test("cleanup ENOENT reports failure when root lstat returns EACCES", async (t) => {
  const value = await fixture();
  const primary = new Error("write failed");
  const removal = Object.assign(new Error("entry missing"), { code: "ENOENT" });
  const denied = Object.assign(new Error("root inaccessible"), { code: "EACCES" });
  const lstat = fs.lstat;
  let root;
  try {
    t.mock.method(fs, "writeFile", async () => { throw primary; });
    t.mock.method(fs, "rm", async (target) => {
      root = target;
      throw removal;
    });
    t.mock.method(fs, "lstat", async (target, options) => {
      if (target === root) throw denied;
      return lstat(target, options);
    });
    syncBuiltinESMExports();
    await assert.rejects(buildImmutableExecutionCapsule({ ...value, sourcePaths }), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, primary);
      assert.deepEqual(error.errors, [primary, removal, denied]);
      return true;
    });
    await access(root);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanupFixture(value);
  }
});

test("capsule construction reports removal failure and ignores ENOENT only once the root is gone", async (t) => {
  const value = await fixture();
  const primary = new Error("write failed");
  const removal = new Error("removal failed");
  const realRm = fs.rm;
  const cleanupFailed = (error) => {
    assert.match(error.message, /Cleanup failed: removal failed/);
    assert.equal(error.cause, primary);
    assert.deepEqual(error.errors, [primary, removal]);
    return true;
  };
  try {
    t.mock.method(fs, "writeFile", async () => { throw primary; });
    const remove = t.mock.method(fs, "rm", async () => { throw removal; });
    syncBuiltinESMExports();
    const build = () => buildImmutableExecutionCapsule({ ...value, sourcePaths, candidateDirectory: "candidate" });
    await assert.rejects(build(), cleanupFailed);
    removal.code = "ENOENT";
    // A missing entry while the capsule root remains still leaves a capsule behind.
    await assert.rejects(build(), cleanupFailed);
    remove.mock.mockImplementation(async (target, options) => {
      await realRm(target, options);
      throw removal;
    });
    await assert.rejects(build(), (error) => error === primary);
    mockModeChange(t, async () => { throw removal; });
    syncBuiltinESMExports();
    await assert.rejects(build(), cleanupFailed);
    assert.equal(remove.mock.callCount(), 3);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await cleanupFixture(value);
  }
});

test("explicit full source commit materializes that commit after HEAD advances", async () => {
  const value = await fixture();
  const descriptors = [];
  try {
    const commitA = (await git(value.repositoryRoot, "rev-parse", "HEAD")).stdout.trim();
    const committedA = await readFile(
      path.join(value.repositoryRoot, "candidate", "entry.mjs"),
      "utf8",
    );
    await writeFile(path.join(value.repositoryRoot, "README.md"), "metadata only\n");
    await git(value.repositoryRoot, "add", "README.md");
    await git(value.repositoryRoot, "commit", "--quiet", "-m", "metadata B");

    const afterMetadata = await buildImmutableExecutionCapsule({
      ...value,
      sourcePaths,
      sourceCommit: commitA,
      candidateDirectory: "candidate",
    });
    descriptors.push(afterMetadata);
    assert.equal(afterMetadata.head_commit, commitA);
    assert.equal(
      await readFile(path.join(afterMetadata.capsule_root, "candidate", "entry.mjs"), "utf8"),
      committedA,
    );

    await writeFile(
      path.join(value.repositoryRoot, "candidate", "entry.mjs"),
      "export const committedValue = 'changed-at-B';\n",
    );
    await git(value.repositoryRoot, "add", "candidate/entry.mjs");
    await git(value.repositoryRoot, "commit", "--quiet", "-m", "selected source B");
    const afterCodeChange = await buildImmutableExecutionCapsule({
      ...value,
      sourcePaths,
      sourceCommit: commitA,
      candidateDirectory: "candidate",
    });
    descriptors.push(afterCodeChange);
    assert.equal(afterCodeChange.head_commit, commitA);
    assert.equal(
      await readFile(path.join(afterCodeChange.capsule_root, "candidate", "entry.mjs"), "utf8"),
      committedA,
      "later selected code must not silently substitute for the requested commit",
    );

    await assert.rejects(
      buildImmutableExecutionCapsule({
        ...value,
        sourcePaths,
        sourceCommit: commitA.slice(0, 12),
        candidateDirectory: "candidate",
      }),
      /full exact Git commit object ID/,
    );
    await assert.rejects(
      buildImmutableExecutionCapsule({
        ...value,
        sourcePaths,
        sourceCommit: "f".repeat(40),
        candidateDirectory: "candidate",
      }),
      /git rev-parse failed/,
    );
    const blob = (await git(
      value.repositoryRoot,
      "rev-parse",
      "HEAD:candidate/entry.mjs",
    )).stdout.trim();
    await assert.rejects(
      buildImmutableExecutionCapsule({
        ...value,
        sourcePaths,
        sourceCommit: blob,
        candidateDirectory: "candidate",
      }),
      /git rev-parse failed|not a commit object/,
    );

    await writeFile(
      path.join(value.repositoryRoot, "candidate", "entry.mjs"),
      "export const committedValue = 'dirty';\n",
    );
    await assert.rejects(
      buildImmutableExecutionCapsule({
        ...value,
        sourcePaths,
        sourceCommit: commitA,
        candidateDirectory: "candidate",
      }),
      /tracked, staged, or untracked changes/,
    );
  } finally {
    for (const descriptor of descriptors) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("dirty tracked, staged, and untracked Candidate source all refuse capsule construction", async () => {
  const value = await fixture();
  const entry = path.join(value.repositoryRoot, "candidate", "entry.mjs");
  const control = path.join(value.repositoryRoot, "scripts", "control.mjs");
  const entryBody = await readFile(entry, "utf8");
  const controlBody = await readFile(control, "utf8");
  const build = () => buildImmutableExecutionCapsule({
    ...value,
    sourcePaths,
    candidateDirectory: "candidate",
  });
  try {
    await writeFile(entry, `${entryBody}// dirty\n`);
    await assert.rejects(build(), /tracked, staged, or untracked changes/);
    await writeFile(entry, entryBody);

    await writeFile(control, `${controlBody}// staged\n`);
    await git(value.repositoryRoot, "add", "--", "scripts/control.mjs");
    await assert.rejects(build(), /tracked, staged, or untracked changes/);
    await writeFile(control, controlBody);
    await git(value.repositoryRoot, "add", "--", "scripts/control.mjs");

    const untracked = path.join(value.repositoryRoot, "candidate", "untracked.mjs");
    await writeFile(untracked, "export const bypass = true;\n");
    await assert.rejects(build(), /untracked Candidate production\/test files/);
    await rm(untracked);
  } finally {
    await cleanupFixture(value);
  }
});

test("capsule verification refuses byte mutation and destroy remains contained and idempotent", async () => {
  const value = await fixture();
  let descriptor;
  try {
    descriptor = await buildImmutableExecutionCapsule({
      ...value,
      sourcePaths,
      candidateDirectory: "candidate",
    });
    const target = path.join(descriptor.capsule_root, "candidate", "entry.mjs");
    await chmod(target, 0o600);
    await writeFile(target, "export const committedValue = 'mutated';\n");
    await assert.rejects(
      verifyImmutableExecutionCapsule(descriptor),
      /inventory or bytes differ/,
    );

    await assert.rejects(
      destroyImmutableExecutionCapsule({
        ...descriptor,
        capsule_root: path.join(descriptor.capsule_parent, "not-a-generated-capsule"),
      }),
      /not a contained generated capsule/,
    );
    assert.equal(await destroyImmutableExecutionCapsule(descriptor), true);
    assert.equal(await destroyImmutableExecutionCapsule(descriptor), false);
    await assert.rejects(access(descriptor.capsule_root), (error) => error.code === "ENOENT");
    descriptor = null;
  } finally {
    if (descriptor) await destroyImmutableExecutionCapsule(descriptor);
    await cleanupFixture(value);
  }
});

test("source escapes, in-repository parents, and reparse-point parents refuse before materialization", async () => {
  const value = await fixture();
  const realParent = await mkdtemp(path.join(os.tmpdir(), "20w-capsule-real-parent-"));
  const linkedParent = `${realParent}-junction`;
  try {
    await assert.rejects(
      buildImmutableExecutionCapsule({
        ...value,
        sourcePaths: ["../outside.mjs"],
        candidateDirectory: "candidate",
      }),
      /escapes|invalid repository-relative/,
    );
    await assert.rejects(
      buildImmutableExecutionCapsule({
        repositoryRoot: value.repositoryRoot,
        capsuleParent: path.join(value.repositoryRoot, "candidate"),
        sourcePaths,
        candidateDirectory: "candidate",
      }),
      /isolated from the repository tree/,
    );
    await symlink(realParent, linkedParent, "junction");
    await assert.rejects(
      buildImmutableExecutionCapsule({
        repositoryRoot: value.repositoryRoot,
        capsuleParent: linkedParent,
        sourcePaths,
        candidateDirectory: "candidate",
      }),
      /symbolic link or reparse point/,
    );
  } finally {
    await unlink(linkedParent).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rm(realParent, { recursive: true, force: true });
    await cleanupFixture(value);
  }
});
