import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../lib/checkpoint-ledger.mjs";
import { runFixture019Python, workerRequest } from "./test-helpers.mjs";

const fixtureRoot = path.dirname(fileURLToPath(import.meta.url));

function expectedT01Seed(replicate) {
  const digest = createHash("sha256")
    .update(`FM-v1|FM-T01|dev|base|${replicate}`)
    .digest();
  return digest.readBigUInt64BE(digest.length - 8).toString();
}

test("FM-T01 seed derivation matches canonical SHA-256 low64 big-endian vectors and reveal pack", async () => {
  const revealPath = path.join(fixtureRoot, "seeds", "fm-t01-development.reveal.json");
  const reveal = JSON.parse(await readFile(revealPath, "utf8"));
  assert.equal(reveal.seeds.length, 64);
  assert.equal(reveal.seeds[0], "5347053886154556311");
  assert.equal(reveal.commitment, sha256Hex(JSON.stringify(reveal.seeds)));

  const source = String.raw`
import json
from t01_generator import protocol_seed
print(json.dumps([str(protocol_seed("dev", "base", r)) for r in range(64)]))
`;
  const pythonSeeds = JSON.parse(runFixture019Python(["-B", "-c", source]));
  const nodeSeeds = Array.from({ length: 64 }, (_, index) => expectedT01Seed(index));
  assert.deepEqual(pythonSeeds, nodeSeeds);
  assert.deepEqual(reveal.seeds, nodeSeeds);
});

test("FM-T01 world generation is deterministic and hashes little-endian f8 arrays in fixed order", () => {
  const source = String.raw`
import hashlib, json
import numpy as np
from t01_generator import generate_world, protocol_seed

s0 = str(protocol_seed("dev", "base", 0))
s1 = str(protocol_seed("dev", "base", 1))
w0_a = generate_world(s0)
w0_b = generate_world(s0)
w1 = generate_world(s1)

hasher = hashlib.sha256()
for arr in (
    np.asarray(w0_a["channel_loadings"], dtype="<f8"),
    np.asarray(w0_a["portfolios"]["equal"], dtype="<f8"),
    np.asarray(w0_a["portfolios"]["concentrated"], dtype="<f8"),
    w0_a["fitting_losses"],
    w0_a["evaluation_losses"],
):
    hasher.update(np.ascontiguousarray(arr, dtype="<f8").tobytes(order="C"))

print(json.dumps({
    "same_world_sha": w0_a["world_sha256"] == w0_b["world_sha256"],
    "same_array_sha": w0_a["generated_arrays_sha256"] == w0_b["generated_arrays_sha256"],
    "recomputed_sha_matches": w0_a["generated_arrays_sha256"] == hasher.hexdigest(),
    "fit_exact_equal": bool(np.array_equal(w0_a["fitting_losses"], w0_b["fitting_losses"])),
    "eval_exact_equal": bool(np.array_equal(w0_a["evaluation_losses"], w0_b["evaluation_losses"])),
    "fit_shape": list(w0_a["fitting_losses"].shape),
    "eval_shape": list(w0_a["evaluation_losses"].shape),
    "fit_differs_from_eval_prefix": not bool(np.array_equal(w0_a["fitting_losses"], w0_a["evaluation_losses"][:30000])),
    "distinct_seed_world_sha": w0_a["world_sha256"] != w1["world_sha256"],
    "loadings_first_eight": w0_a["channel_loadings"][:8],
    "bit_generator": w0_a["bit_generator"],
}))
`;
  const result = JSON.parse(runFixture019Python(["-B", "-c", source]));
  assert.equal(result.same_world_sha, true);
  assert.equal(result.same_array_sha, true);
  assert.equal(result.recomputed_sha_matches, true);
  assert.equal(result.fit_exact_equal, true);
  assert.equal(result.eval_exact_equal, true);
  assert.deepEqual(result.fit_shape, [30000, 32]);
  assert.deepEqual(result.eval_shape, [100000, 32]);
  assert.equal(result.fit_differs_from_eval_prefix, true);
  assert.equal(result.distinct_seed_world_sha, true);
  assert.deepEqual(result.loadings_first_eight, [1.5, 2.0, 2.5, 1.0, 1.5, 2.0, 2.5, 1.0]);
  assert.equal(result.bit_generator, "PCG64DXSM");
});

test("FM-T01 generator and worker refuse confirmation and transfer splits naming the split", () => {
  const source = String.raw`
import json
from t01_generator import generate_world, protocol_seed

seed0 = str(protocol_seed("dev", "base", 0))
splits = ["confirmation", "transfer-a", "transfer-b", "held-out"]
seed_errors = {}
world_errors = {}
for sp in splits:
    try:
        protocol_seed(sp, "base", 0)
    except ValueError as err:
        seed_errors[sp] = str(err)
    try:
        generate_world(seed0, split=sp)
    except ValueError as err:
        world_errors[sp] = str(err)

print(json.dumps({"seed_errors": seed_errors, "world_errors": world_errors}))
`;
  const result = JSON.parse(runFixture019Python(["-B", "-c", source]));
  for (const split of ["confirmation", "transfer-a", "transfer-b", "held-out"]) {
    assert.ok(result.seed_errors[split]?.includes(split), `protocol_seed did not name ${split}`);
    assert.ok(result.world_errors[split]?.includes(split), `generate_world did not name ${split}`);
    assert.throws(
      () => workerRequest({
        action: "simulate-fm-t01",
        seed: "5347053886154556311",
        split,
        regime: "base",
        replicate: 0,
      }),
      new RegExp(split),
    );
  }
});

test("FM-T01 portfolio weights gate enforces nonnegativity, finiteness, length 32, and unit sum within 1e-12", () => {
  const source = String.raw`
import json, math
import numpy as np
from t01_generator import check_portfolio_weights, default_portfolio_weights, validate_portfolio_weights

defaults = default_portfolio_weights()
within_tol = defaults["equal"].copy()
within_tol[0] += 5e-13

neg = defaults["concentrated"].copy()
neg[4] = -1e-9
neg[0] += 1e-9

sum_high = defaults["equal"].copy()
sum_high[0] += 2e-12

sum_low = defaults["equal"].copy()
sum_low[0] -= 2e-12

non_finite = defaults["equal"].copy()
non_finite[0] = math.nan

invalid_cases = {
    "negative": neg,
    "sum_high": sum_high,
    "sum_low": sum_low,
    "nan": non_finite,
    "short": np.full(31, 1.0 / 31.0),
    "long": np.full(33, 1.0 / 33.0),
}
rejected = {}
for name, vec in invalid_cases.items():
    flag = check_portfolio_weights(vec)
    threw = False
    try:
        validate_portfolio_weights(vec)
    except ValueError:
        threw = True
    rejected[name] = (not flag) and threw

print(json.dumps({
    "equal_ok": check_portfolio_weights(defaults["equal"]),
    "concentrated_ok": check_portfolio_weights(defaults["concentrated"]),
    "within_tol_ok": check_portfolio_weights(within_tol),
    "rejected": rejected,
}))
`;
  const result = JSON.parse(runFixture019Python(["-B", "-c", source]));
  assert.equal(result.equal_ok, true);
  assert.equal(result.concentrated_ok, true);
  assert.equal(result.within_tol_ok, true);
  for (const [name, closed] of Object.entries(result.rejected)) {
    assert.equal(closed, true, `weights gate failed to reject ${name}`);
  }
});
