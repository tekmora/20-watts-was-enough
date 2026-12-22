import { execFile } from "node:child_process";
import { stat, readFile as fsReadFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runCli as defaultRunIngest } from "./research-watch-ingest.mjs";
import { gitEnvironment } from "./lib/repository-inventory.mjs";
import { parseStrictJson } from "./lib/strict-json.mjs";

const defaultBranch = "research-watch/ingest";
const baseBranch = "main";
const repositoryPattern = /^[a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+$/u;
const optionValueDiagnostics = new Set(["--repo", "--token-file"].map((flag) => `Invalid ${flag} argument`));
const githubOriginPrefixes = ["https://github.com/", "git@github.com:", "ssh://git@github.com/"];
const maximumPayloadBytes = 1_048_576; // 1 MiB
const maximumTimeoutMs = 15_000; // 15 seconds
const maxRetries = 3;
const totalDeadlineMs = 15 * 60 * 1000; // 15 minutes
const maxGraphQLErrors = 32;
const graphQLErrorTypes = new Set([
  "FORBIDDEN", "NOT_FOUND", "UNPROCESSABLE", "STALE_DATA",
  "INSUFFICIENT_SCOPES", "RATE_LIMITED", "SERVICE_UNAVAILABLE", "INTERNAL",
]);
const networkErrorCodes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET", "TimeoutError", "CERT_HAS_EXPIRED",
]);
const gitConfigTimeoutMs = 5_000;
const gitConfigMaxBytes = 4_096;
const signoffNamePattern = /^[^\s<>][^\n\r<>]{0,126}[^\s<>]$|^[^\s<>]$/u;
const signoffEmailPattern = /^[^\s<>@]{1,64}@[^\s<>@]{1,190}$/u;
const allowListedPaths = [
  "research/ingest/leads.json",
  "research/ingest/.watermark",
  "research/ingest/runs.jsonl",
];
const defaultRoot = fileURLToPath(new URL("../", import.meta.url));

const inspectQuery = `query InspectRepository($owner: String!, $name: String!, $expression: String!, $branchExpression: String!, $branchRef: String!, $mainRef: String!, $headRefName: String!) {
  repository(owner: $owner, name: $name) {
    id
    object(expression: $expression) {
      ... on Blob {
        text
      }
    }
    branchObject: object(expression: $branchExpression) {
      ... on Blob {
        text
      }
    }
    mainRef: ref(qualifiedName: $mainRef) {
      id
      target {
        oid
      }
    }
    branchRef: ref(qualifiedName: $branchRef) {
      id
      target {
        oid
      }
    }
    pullRequests(headRefName: $headRefName, states: OPEN, first: 10) {
      nodes {
        id
        number
      }
    }
  }
}`;

const createRefMutation = `mutation CreateRef($input: CreateRefInput!) {
  createRef(input: $input) {
    ref {
      id
      name
    }
  }
}`;

const updateRefMutation = `mutation UpdateRef($input: UpdateRefInput!) {
  updateRef(input: $input) {
    ref {
      id
      name
    }
  }
}`;

const createCommitOnBranchMutation = `mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit {
      oid
      url
    }
  }
}`;

const createPullRequestMutation = `mutation CreatePullRequest($input: CreatePullRequestInput!) {
  createPullRequest(input: $input) {
    pullRequest {
      id
      number
      url
    }
  }
}`;

function retryWait(response, attempt) {
  const reset = response?.headers?.get("x-ratelimit-reset");
  const backoff = 2000 * (2 ** attempt);
  if (!reset || ![403, 429].includes(response.status)) return backoff;
  const milliseconds = Math.max(0, Number(reset) * 1000 - Date.now());
  if (!Number.isFinite(milliseconds) || milliseconds > 300_000) {
    return backoff;
  }
  return Math.max(backoff, milliseconds);
}

async function resolveToken({ tokenFileArg, env, readFileImpl }) {
  let tokenPath = tokenFileArg;
  const credDir = env.CREDENTIALS_DIRECTORY ? path.resolve(env.CREDENTIALS_DIRECTORY) : null;
  if (!tokenPath) {
    if (credDir) {
      tokenPath = path.join(credDir, "research-watch-token");
    } else {
      return { ok: false, error: "Token credential missing or unspecified" };
    }
  }

  const resolvedPath = path.resolve(tokenPath);
  let fileStat;
  try {
    fileStat = await stat(resolvedPath);
  } catch {
    return { ok: false, error: "Token file missing or unreadable" };
  }

  if (!fileStat.isFile()) {
    return { ok: false, error: "Token path is not a file" };
  }

  const isUnderCredDir = credDir !== null && (resolvedPath === credDir || resolvedPath.startsWith(`${credDir}${path.sep}`));
  if (!isUnderCredDir) {
    const mode = fileStat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      return { ok: false, error: "Token file has insecure permissions" };
    }
  }

  let content;
  try {
    content = (await readFileImpl(resolvedPath, "utf8")).trim();
  } catch {
    return { ok: false, error: "Token file could not be read" };
  }

  if (!content) {
    return { ok: false, error: "Token is empty" };
  }

  return { ok: true, token: content };
}

function argumentValue(args, index) {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Invalid ${args[index]} argument`);
  }
  return value;
}

function parseArgs(args) {
  const options = { dryRun: false, printRepository: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--print-repository") {
      options.printRepository = true;
    } else if (arg === "--token-file") {
      options.tokenFile = argumentValue(args, i++);
    } else if (arg === "--repo") {
      const repoVal = argumentValue(args, i++);
      if (!repositoryPattern.test(repoVal)) {
        throw new Error("Invalid repository name format");
      }
      options.repo = repoVal;
    } else {
      throw new Error("Invalid CLI argument");
    }
  }

  return options;
}

export function validateAdditions(additions) {
  const allowed = new Set(allowListedPaths);
  if (!Array.isArray(additions) || additions.length !== allowListedPaths.length) {
    throw new Error("Invalid additions allow-list: must match exact allow-list set");
  }
  const paths = new Set();
  for (const item of additions) {
    if (!item || typeof item.path !== "string" || !allowed.has(item.path)) {
      throw new Error(`Invalid addition path: ${item?.path}`);
    }
    if (paths.has(item.path)) {
      throw new Error(`Duplicate addition path: ${item.path}`);
    }
    paths.add(item.path);
  }
  if (paths.size !== allowed.size || ![...allowed].every((p) => paths.has(p))) {
    throw new Error("Invalid additions allow-list: set equality assertion failed");
  }
}

async function loadAllowListedFiles(root, readFileImpl) {
  const contents = {};
  let totalBytes = 0;

  for (const relPath of allowListedPaths) {
    const fullPath = path.join(root, relPath);
    let text;
    try {
      text = await readFileImpl(fullPath, "utf8");
    } catch (cause) {
      throw new Error(`Cannot read required ingest artifact: ${relPath}`, { cause });
    }
    const byteLength = Buffer.byteLength(text, "utf8");
    if (byteLength > maximumPayloadBytes) {
      throw new Error(`File exceeds payload size cap: ${relPath}`);
    }
    totalBytes += byteLength;
    contents[relPath] = text;
  }

  if (totalBytes > maximumPayloadBytes) {
    throw new Error("Combined payload size exceeds 1 MiB cap for allow-listed files");
  }

  return { contents, totalBytes };
}

class RequestFailure extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function publicationFailure(operation, error) {
  const prefix = operation === "repository inspection"
    ? "GitHub GraphQL request failed; changes were not published."
    : "Research-watch publication failed in the GitHub write phase; check credentials, branch state and network.";
  const reason = error instanceof RequestFailure ? error.reason : "unexpected error";
  return { exitCode: 1, message: `${prefix} Cause: ${operation}, ${reason}.` };
}

function graphQLReason(errors) {
  const limit = Math.min(errors.length, maxGraphQLErrors);
  for (let index = 0; index < limit; index += 1) {
    const type = errors[index]?.type;
    if (graphQLErrorTypes.has(type)) return `GraphQL ${type}`;
  }
  return "GraphQL unclassified error";
}

function networkReason(error) {
  const timeout = error?.name === "TimeoutError" ? "TimeoutError" : undefined;
  for (const code of [error?.cause?.code, error?.code, timeout]) {
    if (networkErrorCodes.has(code)) return `network ${code}`;
  }
  return "network failure";
}

async function discardHttpFailure(response) {
  const { status } = response;
  let released = true;
  try {
    await response.body?.cancel();
  } catch {
    released = false;
  }
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new RequestFailure("unknown HTTP status");
  }
  // A retry would resend the request while the earlier response is still open.
  if (!released) throw new RequestFailure(`HTTP ${status}, response body not released`);
  return { status, reason: `HTTP ${status}` };
}

async function parseGraphQLResponse(response) {
  let text;
  try {
    text = await response.text();
  } catch (error) {
    throw new RequestFailure(networkReason(error));
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RequestFailure("invalid JSON response");
  }
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    throw new RequestFailure(graphQLReason(body.errors));
  }
  return body.data;
}

function waitForRetry({ response, attempt, retries, reason, deadline, sleep }) {
  if (attempt === retries) throw new RequestFailure(reason);
  const waitMs = retryWait(response, attempt);
  if (waitMs >= deadline - Date.now()) throw new RequestFailure(reason);
  return sleep(waitMs);
}

async function requestGraphQL({ query, variables, token, fetchImpl, sleep, deadline, retries = maxRetries }) {
  const endpoint = "https://api.github.com/graphql";

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining < 0) throw new RequestFailure("run deadline exceeded");
    const currentTimeout = Math.min(maximumTimeoutMs, remaining);

    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Accept": "application/vnd.github+json",
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2026-03-10",
        },
        body: JSON.stringify({ query, variables }),
        redirect: "error",
        signal: AbortSignal.timeout(currentTimeout),
      });
    } catch (error) {
      await waitForRetry({ attempt, retries, reason: networkReason(error), deadline, sleep });
      continue;
    }

    if (response.ok) {
      return await parseGraphQLResponse(response);
    }

    const { status, reason } = await discardHttpFailure(response);
    const retryable = [403, 429].includes(status) || status >= 500;
    if (!retryable) throw new RequestFailure(reason);
    await waitForRetry({ response, attempt, retries, reason, deadline, sleep });
  }
}

async function obtainToken({ cliOptions, env, readFile }) {
  const tokenResult = await resolveToken({
    tokenFileArg: cliOptions.tokenFile,
    env,
    readFileImpl: readFile,
  });
  if (!tokenResult.ok) {
    return { ok: false, result: { exitCode: 2, message: "Research-watch token missing, unreadable, empty or insecure." } };
  }
  return { ok: true, token: tokenResult.token };
}

async function executeIngestPhase({ runIngest, token, root, fetchImpl }) {
  let ingestResult;
  try {
    ingestResult = await runIngest({
      args: [],
      env: { GH_TOKEN: token },
      root,
      fetchImpl,
    });
  } catch (error) {
    // Remote errors can carry private titles or URLs: name the step and at most our own field diagnostic.
    const field = diagnosticField(error?.message);
    return { ok: false, exitCode: 1, message: `Research-watch ingest failed before publication; changes were not published.${field} Check inputs, visibility, request limits and credentials locally.` };
  }

  if (ingestResult.exitCode !== 0) {
    return { ok: false, exitCode: ingestResult.exitCode, message: ingestResult.message };
  }
  return { ok: true };
}

async function loadAndValidateFiles(root, readFile) {
  const { contents } = await loadAllowListedFiles(root, readFile);
  const leadsParsed = parseStrictJson(contents["research/ingest/leads.json"], { label: "leads.json" });
  const publicLeadsCount = Array.isArray(leadsParsed?.entries) ? leadsParsed.entries.length : 0;
  const fetchedAt = contents["research/ingest/.watermark"].trim();
  return { fileContents: contents, publicLeadsCount, fetchedAt };
}

async function inspectRemoteRepository({ owner, repo, token, fetchImpl, sleep, deadline }) {
  let inspectData;
  try {
    inspectData = await requestGraphQL({
      query: inspectQuery,
      variables: {
        owner,
        name: repo,
        expression: "main:research/ingest/leads.json",
        branchExpression: `${defaultBranch}:research/ingest/leads.json`,
        branchRef: `refs/heads/${defaultBranch}`,
        mainRef: `refs/heads/${baseBranch}`,
        headRefName: defaultBranch,
      },
      token,
      fetchImpl,
      sleep,
      deadline,
    });
  } catch (error) {
    return { ok: false, error: publicationFailure("repository inspection", error) };
  }

  const repoData = inspectData?.repository;
  if (!repoData) {
    return { ok: false, error: { exitCode: 1, message: "Repository not found on GitHub." } };
  }

  return { ok: true, repoData };
}

function determineBranchAction(branchRef, openPRsCount, mainHeadOid) {
  if (branchRef && openPRsCount === 1) {
    return { branchAction: "update-branch", expectedHeadOid: branchRef.target.oid };
  }
  if (branchRef && openPRsCount === 0) {
    return { branchAction: "reset-branch", expectedHeadOid: mainHeadOid };
  }
  return { branchAction: "create-branch", expectedHeadOid: mainHeadOid };
}

function planBranchAndPullRequestAction(repoData, localLeadsText) {
  const remoteLeadsText = repoData.object?.text;
  if (remoteLeadsText !== undefined && remoteLeadsText === localLeadsText) {
    return { done: true, result: { exitCode: 0, message: "Research-watch leads unchanged; no lead change." } };
  }

  const mainHeadOid = repoData.mainRef?.target?.oid;
  if (!mainHeadOid) {
    return { done: true, result: { exitCode: 1, message: "Could not find main branch HEAD oid." } };
  }

  const openPRs = repoData.pullRequests?.nodes ?? [];
  if (openPRs.length > 1) {
    return { done: true, result: { exitCode: 1, message: "More than one open pull request found for research-watch/ingest." } };
  }

  const { branchAction, expectedHeadOid } = determineBranchAction(repoData.branchRef, openPRs.length, mainHeadOid);
  if (branchAction === "update-branch" && repoData.branchObject?.text === localLeadsText) {
    return { done: true, result: { exitCode: 0, message: "Research-watch leads already on the open pull request; no lead change." } };
  }

  const prAction = openPRs.length === 0 ? "create-pr" : "existing-pr";
  return {
    done: false,
    plan: { branchAction, expectedHeadOid, prAction, mainHeadOid, branchRef: repoData.branchRef },
  };
}

function formatDryRunResult(branchAction, prAction) {
  return {
    exitCode: 0,
    message: `[dry-run] ${branchAction}, ${prAction}, paths: ${allowListedPaths.join(", ")}`,
  };
}

function prepareAdditions(fileContents, customAdditions) {
  const additions = allowListedPaths.map((relPath) => ({
    path: relPath,
    contents: Buffer.from(fileContents[relPath], "utf8").toString("base64"),
  }));
  const effective = customAdditions || additions;
  validateAdditions(effective);
  return effective;
}

export function commitBody({ publicLeadsCount, fetchedAt, signoff }) {
  if (!signoffIsValid(signoff)) throw new Error("Invalid sign-off identity");
  return `Lead count: ${publicLeadsCount}\nFetched at: ${fetchedAt}\n\nSigned-off-by: ${signoff.name} <${signoff.email}>\n`;
}

function signoffIsValid(signoff) {
  return signoffNamePattern.test(signoff?.name ?? "") && signoffEmailPattern.test(signoff?.email ?? "");
}

const runGitConfig = promisify(execFile);

async function readGitConfig(root, key) {
  const { stdout } = await runGitConfig("git", ["config", "--get", key], {
    cwd: root,
    env: gitEnvironment(root),
    timeout: gitConfigTimeoutMs,
    maxBuffer: gitConfigMaxBytes,
    encoding: "utf8",
  });
  return stdout;
}

export async function readGitIdentity({ root }) {
  const read = async (key) => (await readGitConfig(root, key)).replace(/\r?\n$/u, "");
  return { name: await read("user.name"), email: await read("user.email") };
}

async function resolveRepository(override, readOrigin, root) {
  if (override !== undefined) return override;
  try {
    const origin = await readOrigin({ root });
    const prefix = githubOriginPrefixes.find((value) => origin.startsWith(value));
    if (!prefix) return null;
    const repository = origin.slice(prefix.length).replace(/\r?\n$/u, "").replace(/\.git$/u, "");
    return repositoryPattern.test(repository) ? repository : null;
  } catch {
    return null;
  }
}

async function obtainSignoff({ readIdentity, root }) {
  let signoff;
  try {
    signoff = await readIdentity({ root });
  } catch {
    signoff = null;
  }
  if (!signoffIsValid(signoff)) {
    return { ok: false, result: { exitCode: 2, message: "Research-watch sign-off identity missing or invalid in git config." } };
  }
  return { ok: true, signoff };
}

async function applyCommitMutation({ owner, repo, expectedHeadOid, publicLeadsCount, fetchedAt, signoff, additions, context }) {
  await requestGraphQL({
    query: createCommitOnBranchMutation,
    variables: {
      input: {
        branch: {
          repositoryNameWithOwner: `${owner}/${repo}`,
          branchName: defaultBranch,
        },
        expectedHeadOid,
        message: {
          headline: "chore(research): refresh research-watch leads",
          body: commitBody({ publicLeadsCount, fetchedAt, signoff }),
        },
        fileChanges: {
          additions,
        },
      },
    },
    ...context,
  });
}

async function applyPullRequestMutation({ repoId, publicLeadsCount, context }) {
  await requestGraphQL({
    query: createPullRequestMutation,
    variables: {
      input: {
        repositoryId: repoId,
        baseRefName: baseBranch,
        headRefName: defaultBranch,
        title: "chore(research): refresh research-watch leads",
        body: `Public leads count: ${publicLeadsCount}\n`,
      },
    },
    ...context,
  });
}

async function executeMutations({
  owner,
  repo,
  repoData,
  plan,
  publicLeadsCount,
  fetchedAt,
  signoff,
  additions,
  context,
}) {
  let operation;
  try {
    if (plan.branchAction === "create-branch") {
      operation = "branch creation";
      await requestGraphQL({
        query: createRefMutation,
        variables: { input: { repositoryId: repoData.id, name: `refs/heads/${defaultBranch}`, oid: plan.mainHeadOid } },
        ...context,
      });
    } else if (plan.branchAction === "reset-branch") {
      operation = "branch reset";
      // A forced reset names no expected commit, so a repeat could discard a newer one.
      await requestGraphQL({
        retries: 0,
        query: updateRefMutation,
        variables: { input: { refId: plan.branchRef.id, oid: plan.mainHeadOid, force: true } },
        ...context,
      });
    }

    operation = "commit";
    await applyCommitMutation({
      owner, repo, expectedHeadOid: plan.expectedHeadOid,
      publicLeadsCount, fetchedAt, signoff, additions, context,
    });

    if (plan.prAction === "create-pr") {
      operation = "pull request creation";
      await applyPullRequestMutation({ repoId: repoData.id, publicLeadsCount, context });
    }
  } catch (error) {
    return publicationFailure(operation, error);
  }

  return { exitCode: 0, message: `Research-watch leads published: ${publicLeadsCount} public leads.` };
}

export async function main({
  args = process.argv.slice(2),
  env = process.env,
  fetchImpl = fetch,
  runIngest = defaultRunIngest,
  root = defaultRoot,
  readFile = fsReadFile,
  sleep = delay,
  readIdentity = readGitIdentity,
  readOrigin = ({ root }) => readGitConfig(root, "remote.origin.url"),
  additions: customAdditions = null,
} = {}) {
  const deadline = Date.now() + totalDeadlineMs;
  const cliOptions = parseArgs(args);
  const repository = await resolveRepository(cliOptions.repo, readOrigin, root);
  if (!repository) {
    return { exitCode: 2, message: "Research-watch target repository unresolved: origin is not a GitHub repository URL; pass --repo owner/name." };
  }
  if (cliOptions.printRepository) return { exitCode: 0, message: repository };

  const tokenState = await obtainToken({ cliOptions, env, readFile });
  if (!tokenState.ok) return tokenState.result;
  const token = tokenState.token;

  const signoffState = await obtainSignoff({ readIdentity, root });
  if (!signoffState.ok) return signoffState.result;

  const ingestPhase = await executeIngestPhase({ runIngest, token, root, fetchImpl });
  if (!ingestPhase.ok) return { exitCode: ingestPhase.exitCode, message: ingestPhase.message };

  const { fileContents, publicLeadsCount, fetchedAt } = await loadAndValidateFiles(root, readFile);
  const [owner, repo] = repository.split("/");

  const inspectResult = await inspectRemoteRepository({ owner, repo, token, fetchImpl, sleep, deadline });
  if (!inspectResult.ok) return inspectResult.error;

  const actionPlan = planBranchAndPullRequestAction(inspectResult.repoData, fileContents["research/ingest/leads.json"]);
  if (actionPlan.done) return actionPlan.result;

  if (cliOptions.dryRun) {
    return formatDryRunResult(actionPlan.plan.branchAction, actionPlan.plan.prAction);
  }

  const additions = prepareAdditions(fileContents, customAdditions);
  const context = { token, fetchImpl, sleep, deadline };

  return executeMutations({
    owner, repo, repoData: inspectResult.repoData, plan: actionPlan.plan,
    publicLeadsCount, fetchedAt, signoff: signoffState.signoff, additions, context,
  });
}

function diagnosticField(message) {
  const leak = /^Private origin leak in public catalog: (?:stable_key|url|title|node_id)(?= |$)/u.exec(message);
  if (leak) return ` ${leak[0]}.`;
  return optionValueDiagnostics.has(message) || /^Invalid [a-zA-Z .:_]+$/u.test(message) ? ` ${message}.` : "";
}

export async function runCli({ args = process.argv.slice(2), mainImpl = main, stdout = console.log, stderr = console.error } = {}) {
  let result;
  try {
    result = await mainImpl({ args });
  } catch (error) {
    const field = diagnosticField(error?.message);
    stderr(`Research-watch publication stopped by an unexpected error before the GitHub write phase; changes were not published.${field}`);
    return 1;
  }
  const print = result.exitCode === 0 && args.includes("--print-repository") ? stdout : stderr;
  if (result.message) print(result.message);
  return result.exitCode;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (invokedPath === import.meta.url) process.exitCode = await runCli();
