import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import test from "node:test";

import { commitBody, main, readGitIdentity, runCli, validateAdditions } from "./research-watch-publish.mjs";

const fixtureReadOrigin = async () => "https://github.com/fixture-owner/fixture-repo.git";
const instant = "2026-10-15T12:00:00Z";
const defaultToken = "fixture-secret-token-xyz123";
const fixtureIdentity = { name: "Fixture Maintainer", email: "maintainer@example.org" };
const fixtureSignoff = "Signed-off-by: Fixture Maintainer <maintainer@example.org>";
const inspectionDiagnostic = "GitHub GraphQL request failed; changes were not published. Cause: repository inspection, ";
const writeDiagnostic = "Research-watch publication failed in the GitHub write phase; check credentials, branch state and network. Cause: ";

function sampleLeads(entries = []) {
  return JSON.stringify({ schema_version: "1.0.0", entries }, null, 2) + "\n";
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function handleInspectRepository(options) {
  return jsonResponse({
    data: {
      repository: {
        id: "R_TEST_REPO",
        object: options.remoteLeadsText !== undefined
          ? { text: options.remoteLeadsText }
          : null,
        branchObject: options.branchLeadsText !== undefined
          ? { text: options.branchLeadsText }
          : null,
        mainRef: {
          id: "REF_MAIN",
          target: { oid: options.mainHeadOid ?? "main_head_oid_1111111111111111111111111111111111111111" },
        },
        branchRef: options.branchRef !== undefined
          ? options.branchRef
          : null,
        pullRequests: {
          nodes: options.openPRs ?? [],
        },
      },
    },
  });
}

function handleCreateRef() {
  return jsonResponse({
    data: {
      createRef: {
        ref: { id: "REF_CREATED", name: "refs/heads/research-watch/ingest" },
      },
    },
  });
}

function handleUpdateRef() {
  return jsonResponse({
    data: {
      updateRef: {
        ref: { id: "REF_UPDATED", name: "refs/heads/research-watch/ingest" },
      },
    },
  });
}

function handleCreateCommitOnBranch() {
  return jsonResponse({
    data: {
      createCommitOnBranch: {
        commit: { oid: "commit_oid_9999", url: "https://github.com/commit/9999" },
      },
    },
  });
}

function handleCreatePullRequest() {
  return jsonResponse({
    data: {
      createPullRequest: {
        pullRequest: { id: "PR_CREATED", number: 42, url: "https://github.com/pr/42" },
      },
    },
  });
}

const mockDispatchTable = {
  InspectRepository: handleInspectRepository,
  CreateRef: handleCreateRef,
  UpdateRef: handleUpdateRef,
  CreateCommitOnBranch: handleCreateCommitOnBranch,
  CreatePullRequest: handleCreatePullRequest,
};

function dispatchMockQuery(query, options) {
  for (const [kind, fn] of Object.entries(mockDispatchTable)) {
    if (query.includes(kind)) {
      if (kind === options.failQuery) return options.failure();
      return fn(options);
    }
  }
  assert.fail(`Unexpected GraphQL call: ${query.slice(0, 40)}`);
}

function assertMockRequest(input, init, expectedToken) {
  assert.equal(input, "https://api.github.com/graphql");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, `Bearer ${expectedToken}`);
  assert.ok(init.signal instanceof AbortSignal);
}

function mockGraphQLHandler(options = {}) {
  const calls = [];
  const expectedToken = options.expectedToken ?? defaultToken;

  const handler = async (input, init) => {
    assertMockRequest(input, init, expectedToken);
    const body = JSON.parse(init.body);
    calls.push(body);

    if (options.status && options.status !== 200) {
      return new Response(options.body ?? "error", {
        status: options.status,
        headers: options.headers ?? {},
      });
    }

    if (options.graphQLErrors) {
      return jsonResponse({
        errors: [{ message: "Confidential remote error details" }],
      });
    }

    return dispatchMockQuery(body.query, options);
  };

  return { handler, calls };
}

async function createFixture(t, options = {}) {
  const base = path.resolve(".workingdir/publish-tests");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, "pub-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const ingestDir = path.join(root, "research/ingest");
  await mkdir(ingestDir, { recursive: true });

  const leads = options.leadsText ?? sampleLeads([
    { canonical_key: "doi:10.1234/test", origins: [], private_origin_count: 0 },
  ]);
  const watermark = options.watermarkText ?? `${instant}\n`;
  const runs = options.runsText ?? '{"timestamp":"2026-10-15T12:00:00Z","duration_ms":100}\n';

  await writeFile(path.join(ingestDir, "leads.json"), leads);
  await writeFile(path.join(ingestDir, ".watermark"), watermark);
  await writeFile(path.join(ingestDir, "runs.jsonl"), runs);

  const tokenPath = path.join(root, "research-watch-token");
  await writeFile(tokenPath, options.tokenContent ?? `${defaultToken}\n`);
  await chmod(tokenPath, options.tokenMode ?? 0o600);

  const runIngest = options.runIngest ?? (async () => ({ exitCode: 0, message: "ingest ok" }));
  const readIdentity = options.readIdentity ?? (async () => fixtureIdentity);

  return {
    root,
    tokenPath,
    runIngest,
    readIdentity,
    leads,
    watermark,
    runs,
  };
}

// Positive tests
test("positive: no lead change exits 0 and performs zero mutations", async (t) => {
  const fix = await createFixture(t);
  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: fix.leads, // leads unchanged!
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.message, /no lead change/u);
  assert.equal(calls.length, 1); // Only the inspection query
  assert.ok(calls[0].query.includes("InspectRepository"));
});

test("positive: change + no branch -> createRef + commit + PR", async (t) => {
  const fix = await createFixture(t);
  const mainOid = "main_head_oid_1111111111111111111111111111111111111111";
  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: null, // remote leads absent/different
    mainHeadOid: mainOid,
    branchRef: null, // branch absent
    openPRs: [],
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.message, /Research-watch leads published/u);

  assert.equal(calls.length, 4);
  assert.ok(calls[0].query.includes("InspectRepository"));

  // 1. createRef
  assert.ok(calls[1].query.includes("CreateRef"));
  assert.equal(calls[1].variables.input.name, "refs/heads/research-watch/ingest");
  assert.equal(calls[1].variables.input.oid, mainOid);

  // 2. createCommitOnBranch
  assert.ok(calls[2].query.includes("CreateCommitOnBranch"));
  assert.equal(calls[2].variables.input.expectedHeadOid, mainOid);
  assert.equal(calls[2].variables.input.message.headline, "chore(research): refresh research-watch leads");
  assert.match(calls[2].variables.input.message.body, /Lead count: 1/u);
  assert.ok(calls[2].variables.input.message.body.endsWith(`\n\n${fixtureSignoff}\n`));

  // 3. createPullRequest
  assert.ok(calls[3].query.includes("CreatePullRequest"));
  assert.equal(calls[3].variables.input.headRefName, "research-watch/ingest");
  assert.equal(calls[3].variables.input.baseRefName, "main");
  assert.match(calls[3].variables.input.body, /Public leads count: 1/u);
});

test("positive: branch + open PR -> commit only onto branch in place", async (t) => {
  const fix = await createFixture(t);
  const branchOid = "branch_head_oid_2222222222222222222222222222222222222222";
  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: "old leads text",
    branchRef: { id: "REF_BRANCH", target: { oid: branchOid } },
    openPRs: [{ id: "PR_EXISTING", number: 77 }],
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.message, /Research-watch leads published/u);

  assert.equal(calls.length, 2);
  assert.ok(calls[0].query.includes("InspectRepository"));

  // Commit only
  assert.ok(calls[1].query.includes("CreateCommitOnBranch"));
  assert.equal(calls[1].variables.input.expectedHeadOid, branchOid);
});

test("positive: open PR already carrying the leads -> no mutation", async (t) => {
  const fix = await createFixture(t);
  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: "old leads text",
    branchLeadsText: fix.leads,
    branchRef: { id: "REF_BRANCH", target: { oid: "branch_head_oid" } },
    openPRs: [{ id: "PR_EXISTING", number: 77 }],
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.message, /already on the open pull request/u);
  assert.equal(calls.length, 1);
});

test("positive: branch no PR -> reset + commit + PR", async (t) => {
  const fix = await createFixture(t);
  const mainOid = "main_head_oid_3333333333333333333333333333333333333333";
  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: "old leads text",
    mainHeadOid: mainOid,
    branchRef: { id: "REF_BRANCH", target: { oid: "stale_branch_oid" } },
    openPRs: [], // no open PR
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.message, /Research-watch leads published/u);

  assert.equal(calls.length, 4);
  assert.ok(calls[0].query.includes("InspectRepository"));

  // 1. updateRef with force
  assert.ok(calls[1].query.includes("UpdateRef"));
  assert.equal(calls[1].variables.input.refId, "REF_BRANCH");
  assert.equal(calls[1].variables.input.oid, mainOid);
  assert.equal(calls[1].variables.input.force, true);

  // 2. createCommitOnBranch
  assert.ok(calls[2].query.includes("CreateCommitOnBranch"));
  assert.equal(calls[2].variables.input.expectedHeadOid, mainOid);

  // 3. createPullRequest
  assert.ok(calls[3].query.includes("CreatePullRequest"));
});

// Negative tests
test("negative: extra path rejected by additions allow-list validation", () => {
  assert.throws(() => {
    validateAdditions([
      { path: "research/ingest/leads.json" },
      { path: "research/ingest/.watermark" },
      { path: "research/ingest/runs.jsonl" },
      { path: "unauthorized/file.txt" },
    ]);
  }, /allow-list/u);

  assert.throws(() => {
    validateAdditions([
      { path: "research/ingest/leads.json" },
      { path: "research/ingest/.watermark" },
      { path: "research/ingest/other.jsonl" },
    ]);
  }, /Invalid addition path/u);
});

test("negative: ingest failure exits with same code and publishes nothing", async (t) => {
  const fix = await createFixture(t, {
    runIngest: async () => ({ exitCode: 2, message: "Ingest credential failure" }),
  });
  const { handler, calls } = mockGraphQLHandler();

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 2);
  assert.match(result.message, /Ingest credential failure/u);
  assert.equal(calls.length, 0); // No network calls made
});

test("negative: token missing or unreadable exits 2 with fixed message", async (t) => {
  const fix = await createFixture(t);
  const { handler, calls } = mockGraphQLHandler();

  // Missing token file argument and missing CREDENTIALS_DIRECTORY
  const result1 = await main({
    args: [],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });
  assert.equal(result1.exitCode, 2);
  assert.match(result1.message, /Research-watch token missing, unreadable, empty or insecure/u);

  // Insecure file mode (0644 when outside CREDENTIALS_DIRECTORY)
  await chmod(fix.tokenPath, 0o644);
  const result2 = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });
  assert.equal(result2.exitCode, 2);
  assert.match(result2.message, /Research-watch token missing, unreadable, empty or insecure/u);

  // Environment tokens are never a fallback for the credential file
  const result3 = await main({
    args: [],
    env: { GITHUB_TOKEN: "github_pat_env", GH_TOKEN: "github_pat_env" },
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });
  assert.equal(result3.exitCode, 2);
  assert.match(result3.message, /Research-watch token missing, unreadable, empty or insecure/u);

  assert.equal(calls.length, 0);
});

test("negative: token never appears in any output or thrown message", async (t) => {
  const secret = "SUPER_SECRET_TOKEN_DO_NOT_LEAK_98765";
  const fix = await createFixture(t, { tokenContent: secret });

  // 1. GraphQL error
  const { handler: handlerErrors } = mockGraphQLHandler({
    expectedToken: secret,
    graphQLErrors: true,
  });

  const result1 = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handlerErrors,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });
  assert.equal(result1.exitCode, 1);
  assert.ok(!result1.message.includes(secret));

  // 2. HTTP 500 error
  const { handler: handler500 } = mockGraphQLHandler({
    expectedToken: secret,
    status: 500,
    body: "Internal server error containing token: " + secret,
  });

  const result2 = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler500,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
    sleep: async () => {},
  });
  assert.equal(result2.exitCode, 1);
  assert.equal(result2.message, inspectionDiagnostic + "HTTP 500.");
  assert.ok(!result2.message.includes(secret));
});

test("negative: >1 open PR exits 1", async (t) => {
  const fix = await createFixture(t);
  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: "old text",
    openPRs: [{ id: "PR_1", number: 1 }, { id: "PR_2", number: 2 }],
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 1);
  assert.match(result.message, /More than one open pull request/u);
  assert.equal(calls.length, 1); // Only the inspection query
});

test("negative: GraphQL errors array exits 1 without echoing message", async (t) => {
  const fix = await createFixture(t);
  const { handler } = mockGraphQLHandler({
    graphQLErrors: true,
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.message, inspectionDiagnostic + "GraphQL unclassified error.");
  assert.ok(!result.message.includes("Confidential remote error details"));
});

// Boundary tests
test("boundary: file exactly at 1 MiB cap is accepted", async (t) => {
  const cap = 1_048_576; // 1 MiB
  const leadObj = { schema_version: "1.0.0", entries: [], pad: "" };
  const initial = JSON.stringify(leadObj, null, 2) + "\n";
  const diff = cap - Buffer.byteLength(initial, "utf8");
  leadObj.pad = "a".repeat(diff);
  const paddedLeads = JSON.stringify(leadObj, null, 2) + "\n";
  assert.equal(Buffer.byteLength(paddedLeads, "utf8"), cap);

  const fix = await createFixture(t, {
    leadsText: paddedLeads,
    watermarkText: "",
    runsText: "",
  });

  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: null,
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
  assert.ok(calls.length > 1);
});

test("boundary: cap+1 byte is rejected", async (t) => {
  const capPlusOne = 1_048_576 + 1;
  const leadObj = { schema_version: "1.0.0", entries: [], pad: "" };
  const initial = JSON.stringify(leadObj, null, 2) + "\n";
  const diff = capPlusOne - Buffer.byteLength(initial, "utf8");
  leadObj.pad = "a".repeat(diff);
  const oversizedLeads = JSON.stringify(leadObj, null, 2) + "\n";
  assert.equal(Buffer.byteLength(oversizedLeads, "utf8"), capPlusOne);

  const fix = await createFixture(t, {
    leadsText: oversizedLeads,
  });

  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: null,
  });

  await assert.rejects(main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  }), /payload size cap/u);

  assert.equal(calls.length, 0);
});

test("boundary: dry-run makes zero mutations and outputs plan", async (t) => {
  const fix = await createFixture(t);
  const { handler, calls } = mockGraphQLHandler({
    remoteLeadsText: "old text",
    branchRef: null,
    openPRs: [],
  });

  const result = await main({
    args: ["--token-file", fix.tokenPath, "--dry-run"],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.message, /\[dry-run\] create-branch, create-pr, paths: research\/ingest\/leads\.json, research\/ingest\/\.watermark, research\/ingest\/runs\.jsonl/u);
  assert.equal(calls.length, 1); // Only the inspection query, ZERO mutations
});

test("token under CREDENTIALS_DIRECTORY admits systemd managed mode", async (t) => {
  const fix = await createFixture(t, { tokenMode: 0o644 });
  const credDir = path.dirname(fix.tokenPath);

  const { handler } = mockGraphQLHandler({
    remoteLeadsText: fix.leads,
  });

  // Provide CREDENTIALS_DIRECTORY
  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: { CREDENTIALS_DIRECTORY: credDir },
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
});

test("retry recovers from transient 500 error", async (t) => {
  const fix = await createFixture(t);
  let attempt = 0;
  const retryHandler = async () => {
    attempt += 1;
    if (attempt === 1) {
      return new Response("Internal Server Error", { status: 500 });
    }
    return new Response(JSON.stringify({
      data: {
        repository: {
          id: "R_TEST",
          object: { text: fix.leads },
          mainRef: { id: "REF_MAIN", target: { oid: "1111111111111111111111111111111111111111" } },
          branchRef: null,
          pullRequests: { nodes: [] },
        },
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: retryHandler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
    sleep: async () => {},
  });

  assert.equal(result.exitCode, 0);
  assert.equal(attempt, 2);
});

test("custom additions parameter rejects extra paths during main call", async (t) => {
  const fix = await createFixture(t);
  const { handler } = mockGraphQLHandler({
    remoteLeadsText: "old text",
    branchRef: null,
    openPRs: [],
  });

  await assert.rejects(main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
    additions: [
      { path: "research/ingest/leads.json" },
      { path: "research/ingest/.watermark" },
      { path: "research/ingest/runs.jsonl" },
      { path: "extra/rogue.json" },
    ],
  }), /Invalid additions allow-list/u);
});


test("positive: every published commit carries one Signed-off-by trailer from the identity", async (t) => {
  const fix = await createFixture(t);
  const { handler, calls } = mockGraphQLHandler({ remoteLeadsText: null, branchRef: null, openPRs: [] });

  const result = await main({
    args: ["--token-file", fix.tokenPath],
    env: {},
    fetchImpl: handler,
    runIngest: fix.runIngest,
    readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity,
    root: fix.root,
  });

  assert.equal(result.exitCode, 0);
  const commits = calls.filter((call) => call.query.includes("CreateCommitOnBranch"));
  assert.equal(commits.length, 1);
  const trailers = commits[0].variables.input.message.body.split("\n").filter((line) => line.startsWith("Signed-off-by:"));
  assert.deepEqual(trailers, [fixtureSignoff]);
});

test("negative: missing or invalid sign-off identity exits 2 before ingest and mutation", async (t) => {
  const identities = [
    async () => { throw new Error("git config: user.name not set"); },
    async () => ({ name: "", email: "maintainer@example.org" }),
    async () => ({ name: "Fixture Maintainer", email: "" }),
    async () => ({ name: "Fixture\nSigned-off-by: Other <o@example.org>", email: "maintainer@example.org" }),
    async () => ({ name: "Fixture <x>", email: "maintainer@example.org" }),
    async () => ({ name: "Fixture Maintainer", email: "not-an-email" }),
  ];
  for (const readIdentity of identities) {
    const fix = await createFixture(t, { readIdentity });
    let ingestRuns = 0;
    const { handler, calls } = mockGraphQLHandler({ remoteLeadsText: null, branchRef: null, openPRs: [] });
    const result = await main({
      args: ["--token-file", fix.tokenPath],
      env: {},
      fetchImpl: handler,
      runIngest: async () => { ingestRuns += 1; return { exitCode: 0, message: "ingest ok" }; },
      readOrigin: fixtureReadOrigin,
      readIdentity: fix.readIdentity,
      root: fix.root,
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.message, "Research-watch sign-off identity missing or invalid in git config.");
    assert.equal(ingestRuns, 0);
    assert.equal(calls.length, 0);
  }
});

test("boundary: commit body refuses an identity without a usable sign-off", () => {
  const base = { publicLeadsCount: 0, fetchedAt: instant };
  assert.equal(
    commitBody({ ...base, signoff: { name: "A", email: "a@b" } }),
    `Lead count: 0\nFetched at: ${instant}\n\nSigned-off-by: A <a@b>\n`,
  );
  assert.throws(() => commitBody({ ...base, signoff: null }), /Invalid sign-off identity/u);
  assert.throws(() => commitBody({ ...base, signoff: { name: "A".repeat(129), email: "a@b" } }), /Invalid sign-off identity/u);
  assert.doesNotThrow(() => commitBody({ ...base, signoff: { name: "A".repeat(128), email: "a@b" } }));
});

function fixtureGit(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_CONFIG_NOSYSTEM = "1";
  return (...argv) => execFileSync("git", argv, { cwd: root, env, encoding: "utf8", timeout: 10_000 });
}

test("readGitIdentity reads user.name and user.email from the repository git config", async (t) => {
  const fix = await createFixture(t);
  const git = fixtureGit(fix.root);
  git("init", "-q");
  git("config", "user.name", "Fixture Maintainer");
  git("config", "user.email", "maintainer@example.org");
  assert.deepEqual(await readGitIdentity({ root: fix.root }), fixtureIdentity);
});

test("origin supplies GraphQL owner and name", async (t) => {
  const fix = await createFixture(t);
  const cases = [
    ["https://github.com/fork/project", "fork", "project"],
    ["git@github.com:another/research.git", "another", "research"],
    ["ssh://git@github.com/my-org/r.e_p.git\n", "my-org", "r.e_p"],
    ["https://github.com/o/r.git.git", "o", "r.git"],
  ];
  for (const [origin, owner, name] of cases) {
    const { handler, calls } = mockGraphQLHandler({ remoteLeadsText: fix.leads });
    const result = await main({
      args: ["--token-file", fix.tokenPath], env: {}, root: fix.root,
      readOrigin: async ({ root }) => {
        assert.equal(root, fix.root);
        return origin;
      },
      readIdentity: fix.readIdentity, runIngest: fix.runIngest, fetchImpl: handler,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(calls[0].variables.owner, owner);
    assert.equal(calls[0].variables.name, name);
  }
});

test("--repo skips the origin lookup", async (t) => {
  const fix = await createFixture(t);
  const readOrigin = t.mock.fn(fixtureReadOrigin);
  const { handler, calls } = mockGraphQLHandler({ remoteLeadsText: fix.leads });
  const result = await main({
    args: ["--repo", "override/target", "--token-file", fix.tokenPath], env: {}, root: fix.root,
    readOrigin, readIdentity: fix.readIdentity, runIngest: fix.runIngest, fetchImpl: handler,
  });
  assert.equal(readOrigin.mock.callCount(), 0);
  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].variables.owner, "override");
  assert.equal(calls[0].variables.name, "target");
});

async function captureCli(args, mainImpl) {
  const output = { stdout: [], stderr: [] };
  const exitCode = await runCli({
    args, mainImpl,
    stdout: (line) => output.stdout.push(line),
    stderr: (line) => output.stderr.push(line),
  });
  return { exitCode, ...output };
}

async function checkPublicationFailure(t, expected, options) {
  const fix = await createFixture(t);
  const { handler, calls } = mockGraphQLHandler({ failQuery: "InspectRepository", ...options });
  const waits = [];
  const mainImpl = ({ args }) => main({
    args, env: {}, root: fix.root, readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity, runIngest: fix.runIngest, fetchImpl: handler,
    sleep: async (ms) => {
      waits.push(ms);
      options.onSleep?.();
    },
  });
  assert.deepEqual(await captureCli(["--token-file", fix.tokenPath], mainImpl), {
    exitCode: 1, stdout: [], stderr: [expected],
  });
  assert.deepEqual(waits, options.waits ?? []);
  return calls;
}

for (const [failQuery, operation, type] of [
  ["CreateRef", "branch creation", "FORBIDDEN"],
  ["UpdateRef", "branch reset", "STALE_DATA"],
  ["CreateCommitOnBranch", "commit", "UNPROCESSABLE"],
  ["CreatePullRequest", "pull request creation", "INSUFFICIENT_SCOPES"],
]) {
  test(`GraphQL failure stops at ${operation}`, async (t) => {
    const calls = await checkPublicationFailure(t, writeDiagnostic + `${operation}, GraphQL ${type}.`, {
      failQuery,
      branchRef: failQuery === "UpdateRef" ? { id: "REF_BRANCH", target: { oid: "stale" } } : null,
      failure: () => jsonResponse({ errors: [{ type, message: defaultToken }] }),
    });
    assert.ok(calls.at(-1).query.includes(failQuery));
  });
}

for (const [name, errors, reason] of [
  ["missing repository", [{ type: "NOT_FOUND" }], "NOT_FOUND"],
  ["internal error", [{ type: "INTERNAL" }], "INTERNAL"],
  ["unknown type", [{ type: "PRIVATE_ERROR" }], "unclassified error"],
  ["hostile type", [{ type: `FORBIDDEN\n${defaultToken}` }], "unclassified error"],
  ["first listed type", [null, { type: "OTHER" }, { type: "RATE_LIMITED" }, { type: "INTERNAL" }], "RATE_LIMITED"],
  ["last scanned type", [...Array(31).fill(null), { type: "SERVICE_UNAVAILABLE" }], "SERVICE_UNAVAILABLE"],
  ["beyond scan limit", [...Array(32).fill(null), { type: "INTERNAL" }], "unclassified error"],
]) {
  test(`inspection GraphQL errors: ${name}`, async (t) => {
    const calls = await checkPublicationFailure(t, inspectionDiagnostic + `GraphQL ${reason}.`, {
      failure: () => jsonResponse({ data: { repository: null }, errors }),
    });
    assert.equal(calls.length, 1);
  });
}

for (const [status, reason] of [
  [100, "HTTP 100"], [599, "HTTP 599"], [99, "unknown HTTP status"], [600, "unknown HTTP status"],
  [401.5, "unknown HTTP status"], ["401", "unknown HTTP status"], [defaultToken, "unknown HTTP status"],
]) {
  const label = status === defaultToken ? "hostile text" : status;
  test(`HTTP status must be an integer in range: ${label} (${typeof status})`, async (t) => {
    await checkPublicationFailure(t, inspectionDiagnostic + reason + ".", {
      failure: () => ({ ok: false, status, headers: new Headers() }),
      waits: status === 599 ? [2000, 4000, 8000] : [],
    });
  });
}

for (const [name, fields, reason] of [
  ["nested code", { cause: { code: "ENOTFOUND" }, code: "ECONNRESET" }, "ENOTFOUND"],
  ["direct code", { code: "UND_ERR_SOCKET" }, "UND_ERR_SOCKET"],
  ["unknown nested code", { cause: { code: defaultToken }, code: "ETIMEDOUT" }, "ETIMEDOUT"],
  ["timeout name", { name: "TimeoutError" }, "TimeoutError"],
  ["other name", { name: "ENOTFOUND" }, "failure"],
  ["unlisted code", { code: "PRIVATE_CODE" }, "failure"],
  ["hostile fields", { code: `EAI_AGAIN\n${defaultToken}`, name: defaultToken }, "failure"],
]) {
  test(`network failure after retries: ${name}`, async (t) => {
    const calls = await checkPublicationFailure(t, inspectionDiagnostic + `network ${reason}.`, {
      failure: () => { throw Object.assign(new Error(`https://example.org/${defaultToken}`), fields); },
      waits: [2000, 4000, 8000],
    });
    assert.equal(calls.length, 4);
  });
}

test("failed body cancellation stops a retryable HTTP failure after one request", async (t) => {
  const cancel = t.mock.fn(() => { throw new Error(defaultToken); });
  const calls = await checkPublicationFailure(t, inspectionDiagnostic + "HTTP 403, response body not released.", {
    failure: () => ({ ok: false, status: 403, body: { cancel } }),
  });
  assert.equal(calls.length, 1);
  assert.equal(cancel.mock.callCount(), 1);
});

for (const ErrorType of [Error, SyntaxError]) {
  test(`a response body that breaks off with ${ErrorType.name} reports the network cause without a retry`, async (t) => {
    const calls = await checkPublicationFailure(t, inspectionDiagnostic + "network ECONNRESET.", {
      failure: () => new Response(new ReadableStream({
        start(controller) {
          controller.error(Object.assign(new ErrorType(defaultToken), { code: "ECONNRESET" }));
        },
      })),
    });
    assert.equal(calls.length, 1);
  });
}

for (const [name, reason, failure] of [
  ["lost connection", "network ECONNRESET", () => { throw Object.assign(new Error(defaultToken), { code: "ECONNRESET" }); }],
  ["server error", "HTTP 502", () => new Response(defaultToken, { status: 502 })],
]) {
  test(`a forced branch reset is sent once: ${name}`, async (t) => {
    const calls = await checkPublicationFailure(t, writeDiagnostic + `branch reset, ${reason}.`, {
      failQuery: "UpdateRef", failure,
      branchRef: { id: "REF_BRANCH", target: { oid: "stale" } },
    });
    assert.equal(calls.filter(({ query }) => query.includes("UpdateRef")).length, 1);
  });
}

test("invalid JSON with private text reports only the parsing failure", async (t) => {
  await checkPublicationFailure(t, inspectionDiagnostic + "invalid JSON response.", {
    failure: () => new Response(defaultToken),
  });
});

test("HTTP 429 keeps its cause when the rate limit resets after the run deadline", async (t) => {
  let now = Date.parse(instant);
  const deadline = now + 15 * 60 * 1000;
  t.mock.method(Date, "now", () => now);
  const calls = await checkPublicationFailure(t, inspectionDiagnostic + "HTTP 429.", {
    failure: () => {
      now = deadline - 5000;
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "10", "x-ratelimit-reset": String(now / 1000 + 10) },
      });
    },
  });
  assert.equal(calls.length, 1);
});

test("network failure keeps its cause when backoff would reach the run deadline", async (t) => {
  let now = Date.parse(instant);
  const deadline = now + 15 * 60 * 1000;
  t.mock.method(Date, "now", () => now);
  const calls = await checkPublicationFailure(t, inspectionDiagnostic + "network ECONNRESET.", {
    failure: () => {
      now = deadline - 2000;
      throw Object.assign(new Error(defaultToken), { code: "ECONNRESET" });
    },
  });
  assert.equal(calls.length, 1);
});

test("expired run deadline stops the next attempt", async (t) => {
  const expired = Date.now() + 16 * 60 * 1000;
  const calls = await checkPublicationFailure(t, inspectionDiagnostic + "run deadline exceeded.", {
    failure: () => new Response(defaultToken, { status: 429 }),
    onSleep: () => t.mock.method(Date, "now", () => expired),
    waits: [2000],
  });
  assert.equal(calls.length, 1);
});

test("unexpected errors during write backoff withhold the exception message", async (t) => {
  await checkPublicationFailure(t, writeDiagnostic + "branch creation, unexpected error.", {
    failQuery: "CreateRef",
    failure: () => new Response(defaultToken, { status: 503 }),
    onSleep: () => { throw new Error(defaultToken); },
    waits: [2000],
  });
});

const preWriteDiagnostic = "Research-watch publication stopped by an unexpected error before the GitHub write phase; changes were not published.";

for (const [name, args, field] of [
  ["missing --repo value", ["--repo"], " Invalid --repo argument."],
  ["missing --token-file value", ["--token-file"], " Invalid --token-file argument."],
  ["flag as --repo value", ["--repo", "--dry-run"], " Invalid --repo argument."],
  ["invalid repository name", ["--repo", "bad value!"], " Invalid repository name format."],
]) {
  test(name, async (t) => {
    const unused = t.mock.fn(assert.fail);
    const mainImpl = ({ args }) => main({
      args, env: {}, readOrigin: unused, readFile: unused, readIdentity: unused,
      runIngest: unused, fetchImpl: unused,
    });
    assert.deepEqual(await captureCli(args, mainImpl), {
      exitCode: 1, stdout: [], stderr: [preWriteDiagnostic + field],
    });
    assert.equal(unused.mock.callCount(), 0);
  });
}

test("option diagnostics outside the allow-list stay private", async () => {
  for (const message of ["Invalid --repo argument /secret", "Invalid --dry-run argument"]) {
    const result = await captureCli([], async () => { throw new Error(message); });
    assert.deepEqual(result, { exitCode: 1, stdout: [], stderr: [preWriteDiagnostic] });
  }
});

test("--print-repository writes only the target to stdout", async (t) => {
  const fix = await createFixture(t);
  const unused = t.mock.fn(assert.fail);
  const mainImpl = ({ args }) => main({
    args, env: {}, root: fix.root, readOrigin: fixtureReadOrigin,
    readFile: unused, readIdentity: unused, runIngest: unused, fetchImpl: unused,
  });
  const args = ["--print-repository", "--token-file", fix.tokenPath];
  assert.deepEqual(await captureCli(args, mainImpl), {
    exitCode: 0, stdout: ["fixture-owner/fixture-repo"], stderr: [],
  });
  assert.deepEqual(await captureCli([...args, "--repo", "other/target"], mainImpl), {
    exitCode: 0, stdout: ["other/target"], stderr: [],
  });
  assert.equal(unused.mock.callCount(), 0);
});

test("unresolved origin emits only the fixed diagnostic", async (t) => {
  const fix = await createFixture(t);
  const unused = t.mock.fn(assert.fail);
  const origins = [
    undefined, "https://example.com/o/r", "https://github.com/o/r/extra",
    "https://x:y@github.com/o/r", "https://github.com:443/o/r", "https://github.com/o/r?q",
    "https://github.com/o/r#fragment", "git@github.com:o/r/", "https://github.com/o/r\n\n",
  ];
  for (const origin of origins) {
    const readOrigin = async () => {
      if (origin === undefined) throw new Error("git config failed with private details");
      return origin;
    };
    const mainImpl = ({ args }) => main({
      args, env: {}, root: fix.root, readOrigin,
      readFile: unused, readIdentity: unused, runIngest: unused, fetchImpl: unused,
    });
    const expected = "Research-watch target repository unresolved: origin is not a GitHub repository URL; pass --repo owner/name.";
    for (const flags of [[], ["--print-repository"]]) {
      assert.deepEqual(await captureCli([...flags, "--token-file", fix.tokenPath], mainImpl), {
        exitCode: 2, stdout: [], stderr: [expected],
      });
    }
  }
  assert.equal(unused.mock.callCount(), 0);
});

test("write failure after branch creation stays in the write phase", async (t) => {
  const fix = await createFixture(t);
  const { handler, calls } = mockGraphQLHandler();
  const mainImpl = ({ args }) => main({
    args, env: {}, root: fix.root, readOrigin: fixtureReadOrigin,
    readIdentity: fix.readIdentity, runIngest: fix.runIngest,
    fetchImpl: async (input, init) => {
      const response = await handler(input, init);
      if (!calls.at(-1).query.includes("CreateCommitOnBranch")) return response;
      // Failure while discarding a rejected write response, after createRef succeeded.
      return {
        ok: false,
        status: 422,
        body: { async cancel() { throw new Error("Invalid additions allow-list: private details"); } },
      };
    },
  });
  assert.deepEqual(await captureCli(["--token-file", fix.tokenPath], mainImpl), {
    exitCode: 1, stdout: [],
    stderr: [writeDiagnostic + "commit, HTTP 422, response body not released."],
  });
  assert.equal(calls.length, 3);
  assert.match(calls[1].query, /mutation CreateRef/u);
  assert.match(calls[2].query, /mutation CreateCommitOnBranch/u);
});

test("unexpected errors report the pre-write phase", async () => {
  for (const [message, field] of [["remote private details", ""], ["Invalid source_links", " Invalid source_links."]]) {
    const result = await captureCli([], async () => { throw new Error(message); });
    assert.deepEqual(result, { exitCode: 1, stdout: [], stderr: [preWriteDiagnostic + field] });
  }
  assert.deepEqual(await captureCli(["private"], main), {
    exitCode: 1, stdout: [], stderr: [preWriteDiagnostic + " Invalid CLI argument."],
  });
});

test("default origin reader uses the supplied checkout", async (t) => {
  const fix = await createFixture(t);
  const git = fixtureGit(fix.root);
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:local-fork/local-project.git");
  const result = await main({ args: ["--print-repository"], root: fix.root, env: {} });
  assert.deepEqual(result, { exitCode: 0, message: "local-fork/local-project" });
});

test("git config reads ignore a repository exported by an enclosing git hook", async (t) => {
  const fix = await createFixture(t);
  const outer = await createFixture(t);
  const git = fixtureGit(fix.root);
  git("init", "-q");
  git("config", "user.name", "Fixture Maintainer");
  git("config", "user.email", "maintainer@example.org");
  git("remote", "add", "origin", "git@github.com:local-fork/local-project.git");
  const outerGit = fixtureGit(outer.root);
  outerGit("init", "-q");
  outerGit("config", "user.name", "Enclosing Maintainer");
  outerGit("config", "user.email", "enclosing@example.org");
  outerGit("remote", "add", "origin", "https://github.com/enclosing-owner/enclosing-repo.git");
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  try {
    process.env.GIT_DIR = path.join(outer.root, ".git");
    process.env.GIT_WORK_TREE = outer.root;
    assert.deepEqual(await readGitIdentity({ root: fix.root }), fixtureIdentity);
    const result = await main({ args: ["--print-repository"], root: fix.root, env: {} });
    assert.deepEqual(result, { exitCode: 0, message: "local-fork/local-project" });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

for (const [name, error, field] of [
  ...["stable_key", "url", "title", "node_id"].map((field) => [
    `reports only the leak field ${field}`,
    new Error(`Private origin leak in public catalog: ${field} in public lead public/repo#1\nforged private/repo#7`),
    ` Private origin leak in public catalog: ${field}.`,
  ]),
  ["rejects a forged field", new Error("Private origin leak in public catalog: title_extra in public lead public/repo#1"), ""],
  ["rejects an unknown field", new Error("Private origin leak in public catalog: body in public lead public/repo#1"), ""],
  ["keeps our own field diagnostic", new Error("Invalid repository redirect"), " Invalid repository redirect."],
  ["echoes no remote detail", new Error("GitHub read failed secret-org/hidden"), ""],
  ["echoes no text after a field", new Error("Invalid repository redirect: https://secret-org/hidden"), ""],
  ["accepts a thrown value without a message", undefined, ""],
]) {
  test(`an ingest exception names the ingest step and ${name}`, async (t) => {
    const fix = await createFixture(t, { runIngest: async () => { throw error; } });
    const { handler, calls } = mockGraphQLHandler({ remoteLeadsText: null, branchRef: null, openPRs: [] });
    const result = await main({
      args: ["--token-file", fix.tokenPath], env: {}, root: fix.root, fetchImpl: handler,
      runIngest: fix.runIngest, readIdentity: fix.readIdentity, readOrigin: fixtureReadOrigin,
    });
    assert.deepEqual(result, {
      exitCode: 1,
      message: `Research-watch ingest failed before publication; changes were not published.${field} Check inputs, visibility, request limits and credentials locally.`,
    });
    assert.equal(calls.length, 0);
  });
}
