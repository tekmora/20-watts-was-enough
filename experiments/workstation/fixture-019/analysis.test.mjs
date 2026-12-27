import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { cleanup, temporaryOutput } from "../lib/runner-test-helpers.mjs";
import { fileIdentity, readFileModeAndBytes, runFixture019Python, workerRequest } from "./test-helpers.mjs";

test("exact sign and PCG64DXSM bootstrap diagnostics are deterministic and persist their arrays", async () => {
  const fixture = await temporaryOutput("f019-analysis-");
  const temporary = fixture.parent;
  try {
    const request = {
      action: "analyze",
      contrasts: [0.1, 0.2, -0.05, 0.3, 0.15, 0.05, 0.4, -0.1],
      resamples: 1000,
      label: "hostile-test",
      persist_directory: temporary,
    };
    const first = workerRequest(request);
    const second = workerRequest(request);
    assert.deepEqual(first, second);
    assert.equal(first.sign_test_method, "exact-enumeration");
    assert.equal(first.sign_test_assignment_count, 256);
    assert.ok(first.sign_randomization_p > 0 && first.sign_randomization_p <= 1);
    assert.equal(first.plus_one_sign_p, null);
    assert.equal(first.confirmatory_exact_resample_count, false);
    assert.equal((await stat(path.join(temporary, "primary-sign-vectors.i8"))).size, 2048);
    assert.equal((await stat(path.join(temporary, "primary-bootstrap-indices.u32le"))).size, 32000);
    assert.notEqual(
      (await readFile(path.join(temporary, "primary-sign-vectors.i8"))).length,
      0,
    );
  } finally {
    await cleanup(fixture);
  }
});

test("small-cluster sign test enumerates every assignment in canonical order", async () => {
  const fixture = await temporaryOutput("f019-exact-sign-");
  const temporary = fixture.parent;
  try {
    const result = workerRequest({
      action: "analyze",
      contrasts: [1, 2, 3, 4, 5, 6, 7, 8],
      resamples: 100,
      label: "exact-reference",
      persist_directory: temporary,
    });
    const expected = Buffer.alloc(256 * 8);
    for (let assignment = 0; assignment < 256; assignment += 1) {
      for (let contrast = 0; contrast < 8; contrast += 1) {
        expected.writeInt8((assignment & (1 << contrast)) === 0 ? -1 : 1, assignment * 8 + contrast);
      }
    }
    assert.equal(result.sign_test_method, "exact-enumeration");
    assert.equal(result.sign_test_assignment_count, 256);
    assert.equal(result.sign_randomization_p, 1 / 256);
    assert.equal(result.plus_one_sign_p, null);
    assert.equal(result.sign_vectors_sha256, createHash("sha256").update(expected).digest("hex"));
    assert.deepEqual(await readFile(path.join(temporary, "primary-sign-vectors.i8")), expected);
  } finally {
    await cleanup(fixture);
  }
});

test("exact enumeration stops above the frozen n=20 boundary", () => {
  const exact = workerRequest({
    action: "analyze",
    contrasts: Array(20).fill(0.25),
    resamples: 100,
    label: "exact-boundary",
    persist_directory: null,
  });
  const monteCarlo = workerRequest({
    action: "analyze",
    contrasts: Array(21).fill(0.25),
    resamples: 100,
    label: "monte-carlo-boundary",
    persist_directory: null,
  });
  assert.equal(exact.sign_test_method, "exact-enumeration");
  assert.equal(exact.sign_test_assignment_count, 2 ** 20);
  assert.equal(exact.plus_one_sign_p, null);
  assert.equal(monteCarlo.sign_test_method, "monte-carlo-pcg64dxsm");
  assert.equal(monteCarlo.sign_test_assignment_count, 100);
  assert.ok(monteCarlo.plus_one_sign_p > 0 && monteCarlo.plus_one_sign_p <= 1);
});

test("zero-variance diagnostic produces a point interval without division by zero", () => {
  const result = workerRequest({
    action: "analyze",
    contrasts: [0.25, 0.25, 0.25, 0.25],
    resamples: 100,
    label: "zero-variance-test",
    persist_directory: null,
  });
  assert.deepEqual(result.percentile_t_interval_99, [0.25, 0.25]);
  assert.equal(result.standard_error, 0);
});

function assertSecondTempOpenFailurePreservesFinals(directory) {
  const source = String.raw`
import json, sys, tempfile
import analysis

target = sys.argv[1]
real_ntf = tempfile.NamedTemporaryFile
calls = 0
def fail_second(*args, **kwargs):
    global calls
    calls += 1
    if calls == 2:
        raise OSError("simulated second open failure")
    return real_ntf(*args, **kwargs)

tempfile.NamedTemporaryFile = fail_second
try:
    analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="second-open", persist_directory=target)
    print(json.dumps({"raised": False, "calls": calls}))
except OSError as err:
    print(json.dumps({"raised": True, "calls": calls, "error": str(err)}))
`;
  return JSON.parse(runFixture019Python(["-B", "-c", source, directory]));
}

test("resample persistence stages temporary siblings and preserves existing outputs on failure", async () => {
  const fixture = await temporaryOutput("f019-persist-atomic-");
  const temporary = fixture.parent;
  const signPath = path.join(temporary, "primary-sign-vectors.i8");
  const indexPath = path.join(temporary, "primary-bootstrap-indices.u32le");
  const contrasts = [1, 2, 3, 4, 5, 6, 7, 8];
  try {
    await writeFile(signPath, "sentinel-sign", "utf8");
    await mkdir(indexPath);
    assert.throws(
      () => workerRequest({
        action: "analyze",
        contrasts,
        resamples: 100,
        label: "atomic-fail",
        persist_directory: temporary,
      }),
      /directory/i,
    );
    assert.equal(await readFile(signPath, "utf8"), "sentinel-sign");
    assert.deepEqual((await readdir(temporary)).sort(), [
      "primary-bootstrap-indices.u32le",
      "primary-sign-vectors.i8",
    ]);

    await rm(indexPath, { recursive: true, force: true });
    await writeFile(indexPath, "sentinel-index", "utf8");
    const injected = assertSecondTempOpenFailurePreservesFinals(temporary);
    assert.equal(injected.raised, true);
    assert.equal(injected.calls, 2);
    assert.equal(await readFile(signPath, "utf8"), "sentinel-sign");
    assert.equal(await readFile(indexPath, "utf8"), "sentinel-index");
    assert.deepEqual((await readdir(temporary)).sort(), [
      "primary-bootstrap-indices.u32le",
      "primary-sign-vectors.i8",
    ]);

    workerRequest({
      action: "analyze",
      contrasts,
      resamples: 100,
      label: "atomic-ok",
      persist_directory: temporary,
    });
    assert.equal((await stat(signPath)).size, 2048);
    assert.equal((await stat(indexPath)).size, 3200);
    assert.deepEqual((await readdir(temporary)).sort(), [
      "primary-bootstrap-indices.u32le",
      "primary-sign-vectors.i8",
    ]);
  } finally {
    await cleanup(fixture);
  }
});

test("resample persistence falls back to shutil.copy2 when os.link raises EPERM and leaves no backup", async () => {
  const fixture = await temporaryOutput("f019-persist-copy2-");
  const temporary = fixture.parent;
  const signPath = path.join(temporary, "primary-sign-vectors.i8");
  const indexPath = path.join(temporary, "primary-bootstrap-indices.u32le");
  try {
    await writeFile(signPath, "sentinel-sign", "utf8");
    await writeFile(indexPath, "sentinel-index", "utf8");
    const source = String.raw`
import errno, json, os, sys
import analysis

target = sys.argv[1]
link_calls = 0
def forbid_hardlink(src, dst):
    global link_calls
    link_calls += 1
    raise PermissionError(errno.EPERM, "hard-link creation blocked", str(src), None, str(dst))

os.link = forbid_hardlink
result = analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="copy2-fallback", persist_directory=target)
print(json.dumps({"link_calls": link_calls, "persisted": result["sign_vectors_persisted"]}))
`;
    const outcome = JSON.parse(runFixture019Python(["-B", "-c", source, temporary]));
    assert.equal(outcome.link_calls, 2);
    assert.equal(outcome.persisted, true);
    assert.equal((await readFile(signPath)).byteLength, 2048);
    assert.equal((await readFile(indexPath)).byteLength, 3200);
    assert.deepEqual((await readdir(temporary)).sort(), [
      "primary-bootstrap-indices.u32le",
      "primary-sign-vectors.i8",
    ]);
  } finally {
    await cleanup(fixture);
  }
});

test("resample persistence retains backup and names its path when both second replace and restore fail", async () => {
  const fixture = await temporaryOutput("f019-persist-restore-fail-");
  const temporary = fixture.parent;
  const signPath = path.join(temporary, "primary-sign-vectors.i8");
  const indexPath = path.join(temporary, "primary-bootstrap-indices.u32le");
  try {
    await writeFile(signPath, "sentinel-sign-before-restore-fail", "utf8");
    await writeFile(indexPath, "sentinel-index-before-restore-fail", "utf8");
    const source = String.raw`
import json, os, sys
import analysis

target = sys.argv[1]
real_replace = os.replace
calls = 0
def fail_second_and_restore(src, dst):
    global calls
    calls += 1
    if calls == 1:
        return real_replace(src, dst)
    if calls == 2:
        raise OSError("simulated second replace failure")
    raise OSError("simulated restore replace failure")

os.replace = fail_second_and_restore
try:
    analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="restore-fail", persist_directory=target)
    print(json.dumps({"raised": False, "calls": calls}))
except BaseException as err:
    print(json.dumps({"raised": True, "calls": calls, "error": str(err)}))
`;
    const outcome = JSON.parse(runFixture019Python(["-B", "-c", source, temporary]));
    assert.equal(outcome.raised, true);
    assert.equal(outcome.calls, 3);
    const entries = await readdir(temporary);
    const backups = entries.filter((name) => name.endsWith(".bak"));
    assert.equal(backups.length, 1);
    const backupPath = path.join(temporary, backups[0]);
    assert.ok(outcome.error.includes(backupPath), `expected error to name ${backupPath}, got: ${outcome.error}`);
    assert.equal(await readFile(backupPath, "utf8"), "sentinel-sign-before-restore-fail");
  } finally {
    await cleanup(fixture);
  }
});

test("resample persistence flushes and fsyncs both temporary files and containing directory before backup removal", async () => {
  const fixture = await temporaryOutput("f019-persist-fsync-");
  const temporary = fixture.parent;
  const signPath = path.join(temporary, "primary-sign-vectors.i8");
  const indexPath = path.join(temporary, "primary-bootstrap-indices.u32le");
  try {
    await writeFile(signPath, "sentinel-sign", "utf8");
    await writeFile(indexPath, "sentinel-index", "utf8");
    const source = String.raw`
import json, os, stat, sys
import analysis

target = sys.argv[1]
dir_stat = os.stat(target)
events = []
def record_fsync(fd):
    info = os.fstat(fd)
    backups = sorted(name for name in os.listdir(target) if name.endswith(".bak"))
    events.append({
        "is_reg": stat.S_ISREG(info.st_mode),
        "is_dir": stat.S_ISDIR(info.st_mode),
        "same_dir": os.path.samestat(info, dir_stat),
        "size": info.st_size,
        "backups_present": len(backups),
    })

os.fsync = record_fsync
analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="fsync-order", persist_directory=target)
after_backups = [name for name in os.listdir(target) if name.endswith(".bak")]
print(json.dumps({"has_o_directory": hasattr(os, "O_DIRECTORY"), "events": events, "after_backups": after_backups}))
`;
    const outcome = JSON.parse(runFixture019Python(["-B", "-c", source, temporary]));
    const expectedCount = outcome.has_o_directory ? 3 : 2;
    assert.equal(outcome.events.length, expectedCount);
    assert.equal(outcome.events[0].is_reg, true);
    assert.equal(outcome.events[0].size, 2048);
    assert.equal(outcome.events[1].is_reg, true);
    assert.equal(outcome.events[1].size, 3200);
    if (outcome.has_o_directory) {
      assert.equal(outcome.events[2].is_dir, true);
      assert.equal(outcome.events[2].same_dir, true);
      assert.equal(outcome.events[2].backups_present, 2);
    }
    assert.deepEqual(outcome.after_backups, []);
  } finally {
    await cleanup(fixture);
  }
});

test("non-finite percentile-t interval raises ValueError and worker serializes failures inside try", () => {
  const requests = [
    JSON.stringify({
      action: "analyze",
      contrasts: [0, 1],
      resamples: 100,
      label: "non-finite-t",
      persist_directory: null,
    }),
    JSON.stringify({ action: "environment" }),
  ].join("\n") + "\n";
  const rawLines = runFixture019Python(["-B", "worker.py"], requests).trim().split("\n");
  assert.equal(rawLines.length, 2);
  const first = JSON.parse(rawLines[0]);
  const second = JSON.parse(rawLines[1]);
  assert.equal(first.ok, false);
  assert.equal(first.error_type, "ValueError");
  assert.equal(first.error, "percentile-t interval is not finite");
  assert.equal(second.ok, true);
  assert.equal(second.result.bit_generator, "PCG64DXSM");

  const serializeProbe = String.raw`
import io, sys
import worker

worker.handle = lambda _req: {"bad": float("inf")}
sys.stdin = io.StringIO('{"action":"environment"}\n')
out = io.StringIO()
real_stdout = sys.stdout
sys.stdout = out
try:
    code = worker.main()
finally:
    sys.stdout = real_stdout
assert code == 0
print(out.getvalue().strip())
`;
  const serialized = JSON.parse(runFixture019Python(["-B", "-c", serializeProbe]).trim());
  assert.equal(serialized.ok, false);
  assert.equal(serialized.error_type, "ValueError");
});

const posixPermissionTestOptions = {
  skip: process.platform === "win32"
    ? "POSIX file permission bits and os.fchmod are unavailable on win32"
    : false,
};

test(
  "resample persistence preserves existing 0o640 file permissions across re-analysis",
  posixPermissionTestOptions,
  async () => {
    const fixture = await temporaryOutput("f019-persist-mode-existing-");
    const temporary = fixture.parent;
    const signPath = path.join(temporary, "primary-sign-vectors.i8");
    const indexPath = path.join(temporary, "primary-bootstrap-indices.u32le");
    const request = {
      action: "analyze",
      contrasts: [1, 2, 3, 4, 5, 6, 7, 8],
      resamples: 100,
      label: "mode-preserve",
      persist_directory: temporary,
    };
    try {
      const first = workerRequest(request);
      const firstSignBytes = await readFile(signPath);
      const firstIndexBytes = await readFile(indexPath);
      await chmod(signPath, 0o640);
      await chmod(indexPath, 0o640);

      const second = workerRequest(request);
      const secondSign = await readFileModeAndBytes(signPath);
      const secondIndex = await readFileModeAndBytes(indexPath);
      assert.deepEqual(second, first);
      assert.deepEqual(secondSign.bytes, firstSignBytes);
      assert.deepEqual(secondIndex.bytes, firstIndexBytes);
      assert.equal(secondSign.mode, 0o640);
      assert.equal(secondIndex.mode, 0o640);
    } finally {
      await cleanup(fixture);
    }
  },
);

function runUmask022PublishProbe(directory) {
  const source = String.raw`
import json, os, pathlib, sys
import analysis

target = sys.argv[1]
has_proc_umask = False
try:
    has_proc_umask = any(
        line.startswith(b"Umask:")
        for line in pathlib.Path("/proc/self/status").read_bytes().splitlines()
    )
except OSError:
    has_proc_umask = False
real_umask = os.umask
previous = real_umask(0o022)
calls = 0
def count_umask(mask):
    global calls
    calls += 1
    return real_umask(mask)

os.umask = count_umask
try:
    result = analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="umask-022", persist_directory=target)
finally:
    os.umask = real_umask
    real_umask(previous)
print(json.dumps({"result": result, "has_proc_umask": has_proc_umask, "umask_calls": calls}))
`;
  return JSON.parse(runFixture019Python(["-B", "-c", source, directory]));
}

test(
  "resample persistence applies process umask 0o022 when publishing new files",
  posixPermissionTestOptions,
  async () => {
    const fixture = await temporaryOutput("f019-persist-mode-umask-");
    const temporary = fixture.parent;
    const signPath = path.join(temporary, "primary-sign-vectors.i8");
    const indexPath = path.join(temporary, "primary-bootstrap-indices.u32le");
    try {
      const outcome = runUmask022PublishProbe(temporary);
      const sign = await readFileModeAndBytes(signPath);
      const index = await readFileModeAndBytes(indexPath);
      assert.equal(sign.mode, 0o644);
      assert.equal(index.mode, 0o644);
      if (outcome.has_proc_umask) assert.equal(outcome.umask_calls, 0);
      assert.equal(
        createHash("sha256").update(sign.bytes).digest("hex"),
        outcome.result.sign_vectors_sha256,
      );
      assert.equal(
        createHash("sha256").update(index.bytes).digest("hex"),
        outcome.result.bootstrap_indices_sha256,
      );
    } finally {
      await cleanup(fixture);
    }
  },
);

function runUmaskFallbackAndNoFchmodProbes(fallbackDir, symlinkDir, noFchmodDir) {
  const source = String.raw`
import json, os, pathlib, sys
import analysis

fallback_dir, symlink_dir, no_fchmod_dir = sys.argv[1], sys.argv[2], sys.argv[3]
real_umask = os.umask
previous = real_umask(0o027)
calls = 0
def tracked_umask(mask):
    global calls
    calls += 1
    return real_umask(mask)

try:
    analysis._PROC_STATUS_PATH = pathlib.Path(fallback_dir) / "missing-proc-status"
    os.umask = tracked_umask
    analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="umask-fallback", persist_directory=fallback_dir)
    os.umask = real_umask
    after_fallback = real_umask(0o022)
    analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="symlink-replace", persist_directory=symlink_dir)
    delattr(os, "fchmod")
    analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="no-fchmod", persist_directory=no_fchmod_dir)
finally:
    os.umask = real_umask
    real_umask(previous)
print(json.dumps({"umask_calls": calls, "after_fallback": after_fallback}))
`;
  return JSON.parse(runFixture019Python(["-B", "-c", source, fallbackDir, symlinkDir, noFchmodDir]));
}

test(
  "resample persistence handles umask fallback, symlink replacement, and platforms without os.fchmod",
  posixPermissionTestOptions,
  async () => {
    const fixture = await temporaryOutput("f019-persist-mode-seams-");
    const root = fixture.parent;
    const fallbackDir = path.join(root, "fallback");
    const symlinkDir = path.join(root, "symlink");
    const noFchmodDir = path.join(root, "no-fchmod");
    const externalTarget = path.join(root, "external-target.bin");
    try {
      await mkdir(fallbackDir);
      await mkdir(symlinkDir);
      await mkdir(noFchmodDir);
      await writeFile(externalTarget, "external-sentinel", "utf8");
      await chmod(externalTarget, 0o600);
      await symlink(externalTarget, path.join(symlinkDir, "primary-sign-vectors.i8"), "file");

      const outcome = runUmaskFallbackAndNoFchmodProbes(fallbackDir, symlinkDir, noFchmodDir);
      assert.equal(outcome.umask_calls, 2);
      assert.equal(outcome.after_fallback, 0o027);
      assert.equal((await lstat(path.join(fallbackDir, "primary-sign-vectors.i8"))).mode & 0o7777, 0o640);
      assert.equal((await lstat(path.join(fallbackDir, "primary-bootstrap-indices.u32le"))).mode & 0o7777, 0o640);

      const replacedSignStat = await lstat(path.join(symlinkDir, "primary-sign-vectors.i8"));
      assert.equal(replacedSignStat.isSymbolicLink(), false);
      assert.equal(replacedSignStat.mode & 0o7777, 0o644);
      assert.equal(await readFile(externalTarget, "utf8"), "external-sentinel");
      assert.equal((await lstat(path.join(noFchmodDir, "primary-sign-vectors.i8"))).mode & 0o7777, 0o600);
    } finally {
      await cleanup(fixture);
    }
  },
);

test(
  "readFileModeAndBytes refuses symbolic links and directories",
  posixPermissionTestOptions,
  async () => {
    const fixture = await temporaryOutput("f019-read-nofollow-");
    const targetPath = path.join(fixture.parent, "target.bin");
    const linkPath = path.join(fixture.parent, "target.link");
    const directoryPath = path.join(fixture.parent, "subdir");
    try {
      await writeFile(targetPath, "payload", "utf8");
      await symlink(targetPath, linkPath, "file");
      await mkdir(directoryPath);
      await assert.rejects(() => readFileModeAndBytes(linkPath), { code: "ELOOP" });
      await assert.rejects(() => readFileModeAndBytes(directoryPath), /is not a regular file/);
    } finally {
      await cleanup(fixture);
    }
  },
);

function runDirectoryFsyncFailureProbe(directory) {
  const source = String.raw`
import errno, json, os, stat, sys
import analysis

target = sys.argv[1]
sign_path = os.path.join(target, "primary-sign-vectors.i8")
index_path = os.path.join(target, "primary-bootstrap-indices.u32le")
real_fsync = os.fsync
reg_fsyncs = 0
dir_fsyncs = 0
saw_sizes = []

def fail_dir_fsync(fd):
    global reg_fsyncs, dir_fsyncs
    info = os.fstat(fd)
    if stat.S_ISDIR(info.st_mode):
        dir_fsyncs += 1
        saw_sizes.extend([os.path.getsize(sign_path), os.path.getsize(index_path)])
        raise OSError(errno.EIO, "simulated directory fsync failure")
    reg_fsyncs += 1
    return real_fsync(fd)

os.fsync = fail_dir_fsync
try:
    analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="dir-fsync-fail", persist_directory=target)
    print(json.dumps({"raised": False}))
except OSError as err:
    print(json.dumps({
        "raised": True,
        "errno": err.errno,
        "error": str(err),
        "reg_fsyncs": reg_fsyncs,
        "dir_fsyncs": dir_fsyncs,
        "saw_sizes": saw_sizes,
    }))
`;
  return JSON.parse(runFixture019Python(["-B", "-c", source, directory]));
}

test(
  "resample persistence rolls back both final files and cleans backups when directory fsync fails after renames",
  posixPermissionTestOptions,
  async () => {
    const fixture = await temporaryOutput("f019-persist-dir-fsync-fail-");
    const existingDir = path.join(fixture.parent, "existing");
    const freshDir = path.join(fixture.parent, "fresh");
    const signPath = path.join(existingDir, "primary-sign-vectors.i8");
    const indexPath = path.join(existingDir, "primary-bootstrap-indices.u32le");
    const initialSign = Buffer.from("sentinel-sign-before-dir-fsync-fail\0\xff", "binary");
    const initialIndex = Buffer.from("sentinel-index-before-dir-fsync-fail\0\xfe", "binary");
    try {
      await mkdir(existingDir);
      await mkdir(freshDir);
      await writeFile(signPath, initialSign);
      await writeFile(indexPath, initialIndex);
      await chmod(signPath, 0o640);
      await chmod(indexPath, 0o600);

      const existingOutcome = runDirectoryFsyncFailureProbe(existingDir);
      assert.equal(existingOutcome.raised, true);
      assert.match(existingOutcome.error, /simulated directory fsync failure/);
      assert.equal(existingOutcome.reg_fsyncs, 2);
      assert.equal(existingOutcome.dir_fsyncs, 1);
      assert.deepEqual(existingOutcome.saw_sizes, [2048, 3200]);

      const afterSign = await readFileModeAndBytes(signPath);
      const afterIndex = await readFileModeAndBytes(indexPath);
      assert.deepEqual(afterSign.bytes, initialSign);
      assert.equal(afterSign.mode, 0o640);
      assert.deepEqual(afterIndex.bytes, initialIndex);
      assert.equal(afterIndex.mode, 0o600);
      assert.deepEqual((await readdir(existingDir)).sort(), [
        "primary-bootstrap-indices.u32le",
        "primary-sign-vectors.i8",
      ]);

      const freshOutcome = runDirectoryFsyncFailureProbe(freshDir);
      assert.equal(freshOutcome.raised, true);
      assert.deepEqual(freshOutcome.saw_sizes, [2048, 3200]);
      assert.deepEqual(await readdir(freshDir), []);

      await assertDualRestoreFailureRetainsBothBackups(fixture.parent);
    } finally {
      await cleanup(fixture);
    }
  },
);

function runDirFsyncAndRestoreFailureProbe(directory) {
  const source = String.raw`
import errno, json, os, stat, sys
import analysis

target = sys.argv[1]
real_fsync = os.fsync
real_replace = os.replace
replace_calls = 0

def fail_dir_fsync(fd):
    if stat.S_ISDIR(os.fstat(fd).st_mode):
        raise OSError(errno.EIO, "simulated directory fsync failure")
    return real_fsync(fd)

def fail_restore_replaces(src, dst):
    global replace_calls
    replace_calls += 1
    if replace_calls <= 2:
        return real_replace(src, dst)
    raise OSError(errno.EIO, f"simulated restore failure #{replace_calls}")

os.fsync = fail_dir_fsync
os.replace = fail_restore_replaces
try:
    analysis.analyze_contrasts([1, 2, 3, 4, 5, 6, 7, 8], resamples=100, label="dual-restore-fail", persist_directory=target)
    print(json.dumps({"raised": False}))
except RuntimeError as err:
    print(json.dumps({"raised": True, "replace_calls": replace_calls, "error": str(err)}))
`;
  return JSON.parse(runFixture019Python(["-B", "-c", source, directory]));
}

async function assertDualRestoreFailureRetainsBothBackups(rootDir) {
  const dualFailDir = path.join(rootDir, "dual-restore-fail");
  await mkdir(dualFailDir);
  await writeFile(path.join(dualFailDir, "primary-sign-vectors.i8"), "sign-keep", "utf8");
  await writeFile(path.join(dualFailDir, "primary-bootstrap-indices.u32le"), "index-keep", "utf8");
  const outcome = runDirFsyncAndRestoreFailureProbe(dualFailDir);
  assert.equal(outcome.raised, true);
  assert.equal(outcome.replace_calls, 4);
  const backups = (await readdir(dualFailDir)).filter((name) => name.endsWith(".bak")).sort();
  assert.equal(backups.length, 2);
  for (const backupName of backups) {
    const backupPath = path.join(dualFailDir, backupName);
    assert.ok(outcome.error.includes(backupPath), `expected error to name ${backupPath}, got: ${outcome.error}`);
  }
  const signBackupName = backups.find((name) => name.startsWith(".primary-sign-vectors.i8."));
  const indexBackupName = backups.find((name) => name.startsWith(".primary-bootstrap-indices.u32le."));
  assert.ok(signBackupName, `expected sign backup in ${backups.join(", ")}`);
  assert.ok(indexBackupName, `expected index backup in ${backups.join(", ")}`);
  const signBackup = await readFileModeAndBytes(path.join(dualFailDir, signBackupName));
  const indexBackup = await readFileModeAndBytes(path.join(dualFailDir, indexBackupName));
  assert.deepEqual(signBackup.bytes, Buffer.from("sign-keep", "utf8"));
  assert.deepEqual(indexBackup.bytes, Buffer.from("index-keep", "utf8"));
}

function runPostCommitBackupUnlinkFailureProbe(directory) {
  const source = String.raw`
import contextlib, errno, io, json, os, pathlib, sys
import analysis

target = sys.argv[1]
sign_path = os.path.join(target, "primary-sign-vectors.i8")
index_path = os.path.join(target, "primary-bootstrap-indices.u32le")
real_unlink = pathlib.Path.unlink
failed_backups = []
committed_sizes = []

def fail_backup_unlink(self, *args, **kwargs):
    if self.name.endswith(".bak"):
        failed_backups.append(str(self))
        committed_sizes.append([os.path.getsize(sign_path), os.path.getsize(index_path)])
        raise PermissionError(errno.EACCES, "simulated post-commit backup unlink failure", str(self))
    return real_unlink(self, *args, **kwargs)

stderr_capture = io.StringIO()
pathlib.Path.unlink = fail_backup_unlink
try:
    with contextlib.redirect_stderr(stderr_capture):
        result = analysis.analyze_contrasts(
            [1, 2, 3, 4, 5, 6, 7, 8],
            resamples=100,
            label="post-commit-unlink-fail",
            persist_directory=target,
        )
finally:
    pathlib.Path.unlink = real_unlink

print(json.dumps({
    "result": result,
    "failed_backups": failed_backups,
    "committed_sizes": committed_sizes,
    "stderr": stderr_capture.getvalue(),
}))
`;
  return JSON.parse(runFixture019Python(["-B", "-c", source, directory]));
}

test(
  "resample persistence keeps committed finals and warns on stderr when post-commit backup unlink fails",
  posixPermissionTestOptions,
  async () => {
    const fixture = await temporaryOutput("f019-persist-postcommit-unlink-fail-");
    const temporary = fixture.parent;
    const signPath = path.join(temporary, "primary-sign-vectors.i8");
    const indexPath = path.join(temporary, "primary-bootstrap-indices.u32le");
    const priorSign = Buffer.from("prior-sign-before-unlink-fail", "utf8");
    const priorIndex = Buffer.from("prior-index-before-unlink-fail", "utf8");
    try {
      await writeFile(signPath, priorSign);
      await writeFile(indexPath, priorIndex);
      await chmod(signPath, 0o640);
      await chmod(indexPath, 0o600);

      const outcome = runPostCommitBackupUnlinkFailureProbe(temporary);
      assert.equal(outcome.failed_backups.length, 2);
      assert.deepEqual(outcome.committed_sizes, [[2048, 3200], [2048, 3200]]);

      const finalSign = await readFileModeAndBytes(signPath);
      const finalIndex = await readFileModeAndBytes(indexPath);
      assert.equal(finalSign.mode, 0o640);
      assert.equal(finalIndex.mode, 0o600);
      assert.equal(finalSign.bytes.byteLength, 2048);
      assert.equal(finalIndex.bytes.byteLength, 3200);
      assert.equal(createHash("sha256").update(finalSign.bytes).digest("hex"), outcome.result.sign_vectors_sha256);
      assert.equal(createHash("sha256").update(finalIndex.bytes).digest("hex"), outcome.result.bootstrap_indices_sha256);

      const warningLines = outcome.stderr.trim().split("\n").filter(Boolean);
      assert.equal(warningLines.length, 2);
      for (const retainedPath of outcome.failed_backups) {
        const expectedFragment = `failed to remove unused backup ${retainedPath}`;
        assert.ok(outcome.stderr.includes(expectedFragment), `missing warning for ${retainedPath}: ${outcome.stderr}`);
        assert.ok(outcome.stderr.includes(`backup retained at ${retainedPath}`), `missing retention path: ${outcome.stderr}`);
      }
      const signBak = outcome.failed_backups.find((entry) => path.basename(entry).startsWith(".primary-sign-vectors.i8."));
      const indexBak = outcome.failed_backups.find((entry) => path.basename(entry).startsWith(".primary-bootstrap-indices.u32le."));
      assert.deepEqual((await readFileModeAndBytes(signBak)).bytes, priorSign);
      assert.deepEqual((await readFileModeAndBytes(indexBak)).bytes, priorIndex);
    } finally {
      await cleanup(fixture);
    }
  },
);

function writeSearchOnlyDirectorySkipReason() {
  if (process.platform === "win32") {
    return "POSIX directory mode 0o300 and directory-fd os.open are unavailable on win32";
  }
  if (typeof process.geteuid === "function" && process.geteuid() === 0) {
    return "root bypasses POSIX 0o300 directory read permission";
  }
  return false;
}

test(
  "resample persistence fails before modifying finals or leaving siblings when directory lacks read permission",
  { skip: writeSearchOnlyDirectorySkipReason() },
  async () => {
    const fixture = await temporaryOutput("f019-persist-dir-noread-");
    const targetDir = path.join(fixture.parent, "wx-only");
    const signPath = path.join(targetDir, "primary-sign-vectors.i8");
    const indexPath = path.join(targetDir, "primary-bootstrap-indices.u32le");
    const initialSign = Buffer.from("sentinel-sign-wx-only", "utf8");
    const initialIndex = Buffer.from("sentinel-index-wx-only", "utf8");
    try {
      await mkdir(targetDir);
      await writeFile(signPath, initialSign);
      await writeFile(indexPath, initialIndex);
      const beforeSignId = await fileIdentity(signPath);
      const beforeIndexId = await fileIdentity(indexPath);
      await chmod(targetDir, 0o300);

      assert.throws(
        () => workerRequest({
          action: "analyze",
          contrasts: [1, 2, 3, 4, 5, 6, 7, 8],
          resamples: 100,
          label: "wx-only-dir",
          persist_directory: targetDir,
        }),
        /Permission denied/i,
      );

      assert.deepEqual(await fileIdentity(signPath), beforeSignId);
      assert.deepEqual(await fileIdentity(indexPath), beforeIndexId);
      await chmod(targetDir, 0o700);
      assert.deepEqual(await readFile(signPath), initialSign);
      assert.deepEqual(await readFile(indexPath), initialIndex);
      assert.deepEqual((await readdir(targetDir)).sort(), [
        "primary-bootstrap-indices.u32le",
        "primary-sign-vectors.i8",
      ]);
    } finally {
      await chmod(targetDir, 0o700).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
      await cleanup(fixture);
    }
  },
);
