import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { runFixture019Python, workerRequest } from "./test-helpers.mjs";

const root = process.cwd();

test("exact sign and PCG64DXSM bootstrap diagnostics are deterministic and persist their arrays", async () => {
  const temporary = await mkdtemp(path.join(root, "tmp-f019-analysis-"));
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
    await rm(temporary, { recursive: true, force: true });
  }
});

test("small-cluster sign test enumerates every assignment in canonical order", async () => {
  const temporary = await mkdtemp(path.join(root, "tmp-f019-exact-sign-"));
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
    await rm(temporary, { recursive: true, force: true });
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
  const temporary = await mkdtemp(path.join(root, "tmp-f019-persist-atomic-"));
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
    await rm(temporary, { recursive: true, force: true });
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
