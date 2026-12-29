import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { replaceFilePair } from "./lib/atomic-file-pair.mjs";
import { readStableOpenedFile } from "./lib/opened-file.mjs";
import { parseStrictJson } from "./lib/strict-json.mjs";

const schemaVersion = "1.0.0";
const maximumRecords = 100_000;
// Keep the combined capacity of the former stored, normalized, raw and moved batches.
const maximumPrivateOrigins = 4 * maximumRecords;
const maximumText = 1_048_576;
const maximumFileBytes = 128 * 1024 * 1024;
const maximumResponseBytes = 16 * 1024 * 1024;
const tiers = ["news", "paper", "release", "followed"];
const linkFields = ["urls", "dois", "arxiv_ids", "release_tags"];
const URL_CANDIDATE_REGEX = /https?:\/\/(?:\[[0-9a-f:.]+\])?(?:[A-Za-z0-9\-._~:/?#@!$&'()*+,;=%]|[^\p{ASCII}\s\p{C}])*/giu;
const recordFields = [
  "stable_key", "node_id", "title", "url", "state", "visibility", "labels",
  "milestone_title", "created_at", "updated_at", "closed_at", "author_type",
  "tier", "source_links", "content_hash", "fetched_at", "watermark",
];
// A renamed or transferred repository answers 301 with its numeric API address only.
const movedRepositoryPattern = /^https:\/\/api\.github\.com\/repositories\/[1-9][0-9]{0,19}$/u;
const redirectStatuses = [301, 302, 307, 308];
const redirectLocation = Symbol("redirectLocation");
const defaultRoot = fileURLToPath(new URL("../", import.meta.url));

function requireValue(condition, field) {
  if (!condition) throw new Error(`Invalid ${field}`);
}

function boundedArray(value, field, maximum = maximumRecords) {
  requireValue(Array.isArray(value) && value.length <= maximum, field);
}

function textValue(value, field) {
  requireValue(typeof value === "string" && value.length <= maximumText, field);
}

function compareText(left, right) {
  return left < right ? -1 : Number(left > right);
}

function sortedUnique(values) {
  return [...new Set(values)].sort(compareText);
}

export function loadOwners(text) {
  const value = parseStrictJson(text, { label: "owners.json" });
  requireValue(value?.schema_version === schemaVersion, "owners.schema_version");
  requireValue(Object.keys(value).length === 2, "owners fields");
  boundedArray(value.owners, "owners", 125);
  requireValue(value.owners.length > 0, "owners: empty list");
  const seen = new Set();
  return value.owners.map((owner) => {
    requireValue(["org", "user"].includes(owner?.kind), "owners.kind");
    requireValue(Object.keys(owner).length === 2, "owners entry fields");
    requireValue(typeof owner.login === "string" && /^[a-z0-9][a-z0-9-]{0,38}$/iu.test(owner.login), "owners.login");
    const key = owner.login.toLowerCase();
    requireValue(!seen.has(key), "owners: duplicate login");
    seen.add(key);
    return { kind: owner.kind, login: owner.login };
  });
}

export function buildSearchQueries(owners, watermark) {
  boundedArray(owners, "owners", 125);
  const queries = [];
  for (let index = 0; index < owners.length; index += 5) {
    const qualifiers = owners.slice(index, index + 5).map(({ kind, login }) => `${kind}:${login}`);
    queries.push(["is:issue label:research-watch", ...qualifiers, watermark && `updated:>=${watermark}`].filter(Boolean).join(" "));
  }
  return queries;
}

function normalizedUrl(raw) {
  const url = new URL(raw);
  const keys = [...url.searchParams.keys()];
  for (const key of keys) {
    if (/^utm_/iu.test(key) || key.toLowerCase() === "ref") url.searchParams.delete(key);
  }
  url.hash = "";
  url.searchParams.sort();
  return url.href;
}

/**
 * True when a value holds a backtick or ends in its encoded form `%60`, the shape of the 2026-11-10 delimiter leak;
 * the extractor drops such values and `catalogLinkFindings` refuses them, so the two cannot disagree.
 * Test: "link extraction drops malformed candidates instead of aborting"
 * Test: "committed catalog keeps only extractor-clean URLs and keys; planted leaks are named"
 *
 * @param {string} value
 * @returns {boolean}
 */
function leaksBacktick(value) {
  return /`|%60$/u.test(value);
}

/**
 * Remove trailing punctuation and unbalanced closing parentheses in one backward pass. Parentheses are counted once,
 * so the cost is linear in the input length; a `)` that closes an earlier `(` stays.
 *
 * @param {string} value
 * @param {RegExp} asciiPunctuation matches one trailing character to remove
 * @param {boolean} unicodePunctuation also remove trailing non-ASCII punctuation (`\p{P}`)
 * @returns {string}
 */
function trimTrailing(value, asciiPunctuation, unicodePunctuation) {
  const characters = [...value];
  let opens = 0;
  let closes = 0;
  for (const character of characters) {
    if (character === "(") opens += 1;
    if (character === ")") closes += 1;
  }
  let end = characters.length;
  for (let scanned = 0; scanned < characters.length; scanned += 1) {
    if (end === 0) break;
    const character = characters[end - 1];
    if (asciiPunctuation.test(character) || (unicodePunctuation && character.codePointAt(0) > 0x7f && /\p{P}/u.test(character))) end -= 1;
    else if (character === ")" && closes > opens) { closes -= 1; end -= 1; }
    else break;
  }
  return characters.slice(0, end).join("");
}

/**
 * Trim a URL candidate the way GitHub's GFM autolink does: sentence punctuation, Markdown emphasis and strike-through
 * delimiters, a closing apostrophe, non-ASCII punctuation and unbalanced closing parentheses.
 *
 * @param {string} value
 * @returns {string}
 */
function trimLink(value) {
  return trimTrailing(value, /^[.,;:!?*_~']$/u, true);
}

/**
 * True when the whole value is one extractor match. A match that equals the value starts at index 0, and the first
 * match there is the longest one: `[` can only open the IPv6 group, and the rest is a greedy star over
 * one-character alternatives with nothing after it. `matchAll` copies the regex, so the shared global regex keeps no
 * `lastIndex` state.
 *
 * @param {string} value
 * @returns {boolean}
 */
function matchesUrlGrammar(value) {
  const [first] = value.matchAll(URL_CANDIDATE_REGEX);
  return first?.[0] === value;
}

/**
 * Trim, parse and normalise a URL candidate until it is stable, at most 8 rounds, so every stored URL re-extracts to
 * itself. A candidate the URL parser rejects, or one that does not settle, is dropped rather than thrown. A URL ending
 * in an encoded backtick (`%60`) is also dropped because it cannot be told apart from the 2026-11-10 delimiter leak. A
 * normalised URL that leaves the candidate grammar (IDNA maps some host characters to `"`, `{`, `}`) is dropped, so
 * every kept URL re-extracts to itself. No test covers the round limit or a candidate that does not settle.
 * Test: "link extraction is a fixed point"
 * Test: "link extraction drops malformed candidates instead of aborting"
 *
 * @param {string} candidate
 * @returns {string | undefined}
 */
function normalizeUrlCandidate(candidate) {
  let value = candidate;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    value = trimLink(value);
    if (!URL.canParse(value)) return undefined;
    value = normalizedUrl(value);
    if (leaksBacktick(value) || !matchesUrlGrammar(value)) return undefined;
    if (trimLink(value) === value) return value;
  }
  return undefined;
}

/**
 * Extract normalised http(s) URLs from an issue body. ASCII characters follow RFC 3986 without `[` `]` (a bracketed
 * IPv6 host only right after `//`); any non-ASCII character is allowed except whitespace and `\p{C}` (controls and
 * format characters such as U+200B), as GitHub's GFM autolink does. Backticks, braces, pipes and quotes end a URL. The
 * grammar is shared with `matchesUrlGrammar`, the whole-value check in `normalizeUrlCandidate`.
 *
 * @param {string} body
 * @returns {string[]} sorted, unique
 */
function normalizedUrls(body) {
  const candidates = body.matchAll(URL_CANDIDATE_REGEX);
  return sortedUnique([...candidates].map((match) => normalizeUrlCandidate(match[0])).filter(Boolean));
}

/**
 * Extract lower-cased DOIs from an issue body. GitHub does not autolink DOIs and a DOI may end in `_`, so a trailing
 * `_` is stripped only when `_` also opens the DOI (emphasis); sentence punctuation is trimmed before and after.
 *
 * @param {string} body
 * @returns {string[]} sorted, unique
 */
function normalizedDois(body) {
  const candidates = body.matchAll(/(?<![A-Za-z0-9])10\.\d{4,9}\/[-._;()/:a-z0-9]+/giu);
  return sortedUnique([...candidates].map((match) => {
    let doi = trimTrailing(match[0], /^[.,;:]$/u, false);
    if (body[match.index - 1] === "_" && doi.endsWith("_")) doi = trimTrailing(doi.slice(0, -1), /^[.,;:]$/u, false);
    return doi.toLowerCase();
  }));
}

/**
 * Extract the source links of an issue body: URLs, DOIs, arXiv identifiers and GitHub release tags. A release tag
 * that decodes to a backtick or to a value ending in `%60` is skipped.
 *
 * @param {string} body
 * @returns {{urls: string[], dois: string[], arxiv_ids: string[], release_tags: string[]}} each sorted and unique
 */
export function extractLinks(body) {
  textValue(body, "body");
  const urls = normalizedUrls(body);
  const dois = normalizedDois(body);
  const arxiv = /(?:arxiv\s*:\s*|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5})(?:v\d+)?\b/giu;
  const arxivIds = [...body.matchAll(arxiv)].map((match) => match[1]);
  const releaseTags = urls.flatMap((url) => {
    const parsed = new URL(url);
    const match = /^\/([^/]+)\/([^/]+)\/releases\/tag\/(.+)$/u.exec(parsed.pathname);
    if (parsed.hostname !== "github.com" || !match) return [];
    let tag;
    try {
      tag = decodeURIComponent(match[3]);
    } catch {
      return [];
    }
    const key = `${match[1]}/${match[2]}@${tag}`;
    return leaksBacktick(key) ? [] : [key];
  });
  return { urls, dois, arxiv_ids: sortedUnique(arxivIds), release_tags: sortedUnique(releaseTags) };
}

/**
 * Barrier for the 2026-11-10 delimiter leak: a catalog may hold only URLs the current extractor produces, and each
 * canonical key must derive from its origins. Retained records are copied without re-extraction, so runCli refuses
 * to write either catalog with findings, and the committed catalog is tested too. The extractor drops URLs ending in
 * `%60`; this barrier uses the extractor's predicate so keys derived from stored links cannot accept a leaked key.
 * No test plants a clean key that its origins do not derive.
 * Test: "committed catalog keeps only extractor-clean URLs and keys; planted leaks are named"
 * Test: "CLI refuses to republish a retained record that fails the link rules"
 * Test: "CLI refuses a retained private record that fails the link rules without printing it"
 * Test: "link extraction drops malformed candidates instead of aborting"
 *
 * @param {{entries: object[]}} catalog public or private catalog; both have the same shape
 * @returns {string[]} one line per finding; empty when the catalog is clean
 */
export function catalogLinkFindings(catalog) {
  const findings = [];
  for (const entry of catalog.entries) {
    const keys = new Set();
    for (const origin of entry.origins) {
      validateRecord(origin);
      for (const url of origin.source_links.urls) {
        if (leaksBacktick(url)) findings.push(`${origin.stable_key}: backtick in ${url}`);
        else if (JSON.stringify(extractLinks(url).urls) !== JSON.stringify([url])) findings.push(`${origin.stable_key}: ${url} is not what extractLinks keeps`);
      }
      const derived = canonicalKeys(origin.source_links);
      (derived.length > 0 ? derived : [`issue:${origin.node_id}`]).forEach((key) => keys.add(key));
    }
    if (leaksBacktick(entry.canonical_key)) findings.push(`${entry.canonical_key}: backtick in canonical key`);
    else if (!keys.has(entry.canonical_key)) findings.push(`${entry.canonical_key}: not derived from its origins`);
  }
  return findings;
}

/**
 * Refuse findings in either catalog before any output is written. Public findings are safe to print after the
 * private-leak barrier, which runCli calls first; no test covers that order. Private findings name private
 * repositories and links, so print only their count.
 * Test: "CLI writes atomically, caches visibility, and check mode is non-mutating"
 * Test: "CLI refuses to republish a retained record that fails the link rules"
 * Test: "CLI refuses a retained private record that fails the link rules without printing it"
 *
 * @param {object} publicCatalog catalog intended for `leads.json`
 * @param {object} privateCatalog catalog intended for the local private file
 * @returns {void}
 */
function requireCleanLinks(publicCatalog, privateCatalog) {
  const publicFindings = catalogLinkFindings(publicCatalog);
  for (const finding of publicFindings.slice(0, 20)) console.error(`Research-watch refused link: ${JSON.stringify(finding)}`);
  if (publicFindings.length > 20) console.error(`Research-watch refused links not shown: ${publicFindings.length - 20}`);
  const privateCount = catalogLinkFindings(privateCatalog).length;
  if (privateCount > 0) console.error(`Research-watch refused private links: ${privateCount} (values withheld; see research/ingest/README.md)`);
  requireValue(publicFindings.length + privateCount === 0, "source_links");
}

export function assignTier(labels, links) {
  const selected = tiers.filter((tier) => labels.includes(`research-watch:${tier}`));
  if (selected.length === 1) return selected[0];
  if (selected.length > 1) return "untiered";
  if (links.dois.length > 0 || links.arxiv_ids.length > 0) return "paper";
  return links.release_tags.length > 0 ? "release" : "untiered";
}

export function contentHash(title, body) {
  textValue(title, "title");
  textValue(body, "body");
  const content = `${title}\n${body}`.replace(/\r\n/gu, "\n")
    .split("\n").map((line) => line.trimEnd()).join("\n").trimEnd();
  return createHash("sha256").update(content).digest("hex");
}

export function canonicalKeys(links) {
  return sortedUnique([
    ...links.dois.map((doi) => `doi:${doi.toLowerCase()}`),
    ...links.arxiv_ids.map((id) => `arxiv:${id.replace(/v\d+$/u, "")}`),
    ...links.release_tags,
    ...links.urls.map((url) => `url:${normalizedUrl(url)}`),
  ]);
}

function issueUrl(fullName, number, original) {
  const canonical = `https://github.com/${fullName}/issues/${number}`;
  return original?.toLowerCase() === canonical.toLowerCase() ? original : canonical;
}

export function normalizeIssue(apiIssue, repoMeta, fetchedAt, watermark) {
  requireValue(repoMeta.visibility !== undefined || typeof repoMeta.private === "boolean", "repository.visibility");
  const labels = sortedUnique(apiIssue.labels.map((label) => typeof label === "string" ? label : label.name));
  const links = extractLinks(apiIssue.body ?? "");
  const record = {
    stable_key: `${repoMeta.full_name}#${apiIssue.number}`,
    node_id: apiIssue.node_id,
    title: apiIssue.title,
    url: apiIssue.html_url,
    state: apiIssue.state,
    visibility: repoMeta.visibility ?? (repoMeta.private ? "private" : "public"),
    labels,
    milestone_title: apiIssue.milestone?.title ?? null,
    created_at: apiIssue.created_at,
    updated_at: apiIssue.updated_at,
    closed_at: apiIssue.closed_at,
    author_type: apiIssue.user?.type,
    tier: assignTier(labels, links),
    source_links: links,
    content_hash: contentHash(apiIssue.title, apiIssue.body ?? ""),
    fetched_at: fetchedAt,
    watermark: watermark ?? "",
  };
  validateRecord(record);
  record.url = issueUrl(repoMeta.full_name, apiIssue.number, record.url);
  return record;
}

function validateDate(value, field) {
  requireValue(typeof value === "string" && /^\d{4}-\d\d-\d\dT/u.test(value) && Number.isFinite(Date.parse(value)), field);
}

export function validateRecord(record) {
  requireValue(record !== null && typeof record === "object", "record");
  for (const field of recordFields) requireValue(Object.hasOwn(record, field), field);
  requireValue(Object.keys(record).length === recordFields.length, "record fields");
  for (const field of ["stable_key", "node_id", "title", "url", "content_hash", "watermark"]) textValue(record[field], field);
  requireValue(/^[^/\s]+\/[^#\s]+#[1-9][0-9]*$/u.test(record.stable_key), "stable_key");
  requireValue(record.node_id.length > 0, "node_id");
  requireValue(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9][0-9]*$/u.test(record.url), "url");
  requireValue(["open", "closed"].includes(record.state), "state");
  requireValue(["public", "private", "internal"].includes(record.visibility), "visibility");
  requireValue(["User", "Bot"].includes(record.author_type), "author_type");
  requireValue([...tiers, "untiered"].includes(record.tier), "tier");
  requireValue(/^[a-f0-9]{64}$/u.test(record.content_hash), "content_hash");
  boundedArray(record.labels, "labels", 1000);
  record.labels.forEach((label) => textValue(label, "labels"));
  for (const field of ["created_at", "updated_at", "fetched_at"]) validateDate(record[field], field);
  if (record.closed_at !== null) validateDate(record.closed_at, "closed_at");
  if (record.milestone_title !== null) textValue(record.milestone_title, "milestone_title");
  if (record.watermark !== "") validateDate(record.watermark, "watermark");
  validateLinks(record.source_links);
  return record;
}

function validateLinks(links) {
  requireValue(links !== null && typeof links === "object", "source_links");
  requireValue(Object.keys(links).length === linkFields.length, "source_links fields");
  for (const field of linkFields) {
    boundedArray(links[field], `source_links.${field}`, 10_000);
    links[field].forEach((value) => textValue(value, `source_links.${field}`));
  }
}

function latestById(records, { fresh = false } = {}) {
  boundedArray(records, "records");
  const byId = new Map();
  for (const record of records) {
    validateRecord(record);
    const previous = byId.get(record.node_id);
    if (fresh && previous) requireValue(previous.visibility === record.visibility, "fresh issue visibility");
    if (!previous || Date.parse(record.updated_at) >= Date.parse(previous.updated_at)) byId.set(record.node_id, record);
  }
  return byId;
}

function latestRecords(records) {
  return [...latestById(records).values()].sort((a, b) => compareText(a.stable_key, b.stable_key));
}

function recordKeys(record) {
  const keys = canonicalKeys(record.source_links);
  return keys.length > 0 ? keys : [`issue:${record.node_id}`];
}

function groupRecords(records) {
  const byKey = new Map();
  const groups = new Set();
  for (const record of records) {
    const keys = recordKeys(record);
    const matches = new Set(keys.map((key) => byKey.get(key)).filter(Boolean));
    const group = { keys: new Set(keys), origins: [record] };
    for (const match of matches) {
      match.keys.forEach((key) => group.keys.add(key));
      group.origins.push(...match.origins);
      groups.delete(match);
    }
    group.keys.forEach((key) => byKey.set(key, group));
    groups.add(group);
  }
  return [...groups];
}

function catalogEntry(origins, privateCount) {
  return {
    canonical_key: sortedUnique(origins.flatMap(recordKeys))[0],
    origins: [...origins].sort((a, b) => compareText(a.stable_key, b.stable_key)),
    private_origin_count: privateCount,
    content_duplicate_of: [],
  };
}

function finishCatalog(entries) {
  entries.sort((a, b) => compareText(a.canonical_key, b.canonical_key) || compareText(a.origins[0].stable_key, b.origins[0].stable_key));
  const hashes = new Map();
  for (const entry of entries) {
    for (const origin of entry.origins) {
      if (!hashes.has(origin.content_hash)) hashes.set(origin.content_hash, []);
      hashes.get(origin.content_hash).push(origin.stable_key);
    }
  }
  for (const entry of entries) {
    entry.content_duplicate_of = sortedUnique(entry.origins.flatMap((origin) => (
      hashes.get(origin.content_hash).filter((key) => key !== origin.stable_key)
    )));
  }
  return { schema_version: schemaVersion, entries };
}

export function buildLeads(records) {
  const publicEntries = [];
  const privateEntries = [];
  for (const group of groupRecords(latestRecords(records))) {
    const publicOrigins = group.origins.filter((record) => record.visibility === "public");
    const privateOrigins = group.origins.filter((record) => record.visibility !== "public");
    if (publicOrigins.length > 0) publicEntries.push(catalogEntry(publicOrigins, privateOrigins.length));
    if (privateOrigins.length > 0) privateEntries.push(catalogEntry(privateOrigins, privateOrigins.length));
  }
  return { publicCatalog: finishCatalog(publicEntries), privateCatalog: finishCatalog(privateEntries) };
}

// Unicode case conversion can turn a non-owner character into an ASCII letter.
const foldAscii = (text) => text.replace(/[A-Z]+/gu, (letters) => letters.toLowerCase());

const fullNamePattern = /^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/u;
const keyPattern = /^([A-Za-z0-9_-]+\/[A-Za-z0-9._-]+)#([1-9][0-9]*)$/u;
const urlPattern = /^https:\/\/github\.com\/([A-Za-z0-9_-]+\/[A-Za-z0-9._-]+)\/(?:issues|pull)\/([1-9][0-9]*)$/u;
class PrivateLeak extends Error {}

function readAddress(copy, field = "stable_key") {
  const match = typeof copy[field] === "string" && (field === "url" ? urlPattern : keyPattern).exec(copy[field]);
  requireValue(match, `private ${field}`);
  return match.slice(1);
}

function addReferences(copy, register, expected) {
  const distinct = new Set();
  for (const field of ["stable_key", "url"]) {
    const [name, number] = readAddress(copy, field).map(foldAscii);
    const aliases = new Set([name]);
    for (const id of register?.idsByName.get(name) ?? []) register.namesById.get(id).forEach((alias) => aliases.add(alias));
    if (!expected.has(number)) expected.set(number, new Map());
    const byLength = expected.get(number);
    for (const alias of aliases) {
      if (!byLength.has(alias.length)) byLength.set(alias.length, new Set());
      byLength.get(alias.length).add(alias);
      distinct.add(`${alias}#${number}`);
    }
  }
  return distinct.size;
}

function referenceHit(value, expected) {
  const text = foldAscii(value);
  for (const match of text.matchAll(/(#|\/issues\/|\/pull\/)([0-9]+)/gu)) {
    for (const [length, names] of expected.get(match[2]) ?? []) {
      const start = match.index - length;
      if (start < 0 || !names.has(text.slice(start, match.index))) continue;
      return { field: match[1] === "#" ? "stable_key" : "url", needle: JSON.stringify(value) };
    }
  }
}

function textHit(serialized, copies) {
  for (const copy of copies) for (const field of ["node_id", "title"]) {
    const value = copy[field];
    requireValue(typeof value === "string" && value.length > 0, `private ${field}`);
    const needle = [value, JSON.stringify(value).slice(1, -1)].find((part) => serialized.includes(part));
    if (needle) return { field, needle };
  }
}

export function assertNoPrivateLeak(publicCatalog, privateRecords) {
  boundedArray(privateRecords, "privateRecords");
  checkPrivateCopies(publicCatalog, privateRecords);
}

function matchingOrigin(publicCatalog, needle) {
  const entries = Array.isArray(publicCatalog.entries) ? publicCatalog.entries : [];
  const contains = (value) => JSON.stringify(value).includes(needle);
  return entries.flatMap((entry) => entry.origins ?? []).find(contains)
    ?? entries.find(contains)?.origins?.[0];
}

function publicLeadLabel(key, expected, copies) {
  const withheld = "a public lead address";
  if (typeof key !== "string" || !keyPattern.test(key)) return withheld;
  const label = `public lead ${key}`;
  return referenceHit(label, expected) || textHit(label, copies) ? withheld : label;
}

function checkPrivateCopies(publicCatalog, copies, register, limit = maximumPrivateOrigins) {
  integerOption(limit, maximumPrivateOrigins, "private origin limit");
  if (!copies.length) return;
  const expected = new Map();
  let total = 0;
  for (const copy of copies) {
    total += addReferences(copy, register, expected);
    requireValue(total <= limit, "private origin limit");
  }
  let hit;
  const serialized = JSON.stringify(publicCatalog, (_, value) => {
    if (typeof value === "string") hit ??= referenceHit(value, expected);
    return value;
  });
  hit ??= textHit(serialized, copies);
  if (!hit) return;
  const key = matchingOrigin(publicCatalog, hit.needle)?.stable_key;
  throw new PrivateLeak(`Private origin leak in public catalog: ${hit.field} in ${publicLeadLabel(key, expected, copies)}`);
}

function checkPrivateOrigins(publicCatalog, privateCatalog, previous, { records, rawIssues, metadata, freshById }, register, limit) {
  const privateIds = new Set(privateCatalog.entries.flatMap((entry) => entry.origins.map((record) => record.node_id)));
  const endsPrivate = (record) => privateIds.has(record.node_id);
  const copies = previous.filter(endsPrivate).concat(records.filter(endsPrivate));
  for (const issue of rawIssues) {
    const name = issueRepository(issue);
    // A fresh listing establishes visibility even when the old name was not loaded.
    const source = freshById.get(issue.node_id) ?? metadata.get(name);
    if (!endsPrivate(issue) && source?.visibility === "public") continue;
    copies.push({ stable_key: `${name}#${issue.number}`, node_id: issue.node_id, title: issue.title, url: issue.html_url });
  }
  checkPrivateCopies(publicCatalog, copies, register, limit);
}

function integerOption(value, maximum, field) {
  requireValue(Number.isSafeInteger(value) && value >= 1 && value <= maximum, field);
}

function requestOptions(options) {
  const result = { fetchImpl: fetch, maxRetries: 3, timeoutMs: 15_000, sleep: delay, ...options };
  requireValue(Number.isSafeInteger(result.maxRetries) && result.maxRetries >= 0 && result.maxRetries <= 3, "maxRetries");
  integerOption(result.timeoutMs, 15_000, "timeoutMs");
  return result;
}

function retryWait(response, attempt) {
  const reset = response.headers.get("x-ratelimit-reset");
  const backoff = 2000 * (2 ** attempt);
  if (!reset || ![403, 429].includes(response.status)) return backoff;
  const milliseconds = Math.max(0, Number(reset) * 1000 - Date.now());
  requireValue(Number.isFinite(milliseconds) && milliseconds <= 300_000, "x-ratelimit-reset: exceeds 300 seconds");
  return Math.max(backoff, milliseconds);
}

async function responseJson(response) {
  // Small injected fetch adapters may expose json() alone; native fetch streams are bounded below.
  if (!response.body?.getReader) {
    const value = await response.json();
    requireValue(Buffer.byteLength(JSON.stringify(value)) <= maximumResponseBytes, "GitHub response size");
    return value;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (let chunk = 0; chunk < 16_384; chunk += 1) {
      const { value, done } = await reader.read();
      if (done) return parseStrictJson(Buffer.concat(chunks), { label: "GitHub JSON response" });
      bytes += value.byteLength;
      requireValue(bytes <= maximumResponseBytes, "GitHub response size");
      chunks.push(Buffer.from(value));
    }
    throw new Error("GitHub response chunk bound exhausted");
  } finally {
    await reader.cancel();
  }
}

function requestHeaders(token) {
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function waitForRetry(response, attempt, options) {
  const retryable = [403, 429].includes(response.status) || (response.status >= 500 && response.status < 600);
  await response.body?.cancel();
  requireValue(retryable && attempt < options.maxRetries, `GitHub response HTTP ${response.status}; retries exhausted or not retryable`);
  await options.sleep(retryWait(response, attempt));
}

async function requestJson(url, options, searchBudget, redirect = "error") {
  for (let attempt = 0; attempt <= options.maxRetries; attempt += 1) {
    if (searchBudget) {
      requireValue(searchBudget.count < 25, "search request budget: maximum 25");
      searchBudget.count += 1;
    }
    try {
      const response = await options.fetchImpl(url.href, {
        method: "GET",
        headers: requestHeaders(options.token),
        redirect,
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      if (response.ok) {
        const data = await responseJson(response);
        registerRepositoryNames(data, options);
        return data;
      }
      if (redirect === "manual" && redirectStatuses.includes(response.status)) {
        await response.body?.cancel();
        return { [redirectLocation]: response.headers.get("location") ?? "" };
      }
      await waitForRetry(response, attempt, options);
    } catch (cause) {
      throw new Error("GitHub read failed", { cause });
    }
  }
  throw new Error("GitHub retry bound exhausted");
}

function keepIssue(issue) {
  if (issue?.pull_request) return false;
  requireValue(typeof issue?.node_id === "string" && issue.node_id.length > 0, "issue.node_id");
  return true;
}

export async function searchAll({ queries, maxPages = 10, perPage = 100, ...input }) {
  boundedArray(queries, "queries", 1000);
  integerOption(maxPages, 10, "maxPages");
  integerOption(perPage, 100, "perPage");
  const options = requestOptions(input);
  const budget = { count: 0 };
  const issues = [];
  let capped = false;
  for (const query of queries) {
    for (let page = 1; page <= maxPages; page += 1) {
      const url = new URL("https://api.github.com/search/issues");
      url.search = new URLSearchParams({ q: query, per_page: String(perPage), page: String(page) });
      const data = await requestJson(url, options, budget);
      boundedArray(data.items, "search.items", perPage);
      requireValue(Number.isSafeInteger(data.total_count) && data.total_count >= 0, "search.total_count");
      requireValue(!data.incomplete_results, "search.incomplete_results");
      issues.push(...data.items.filter(keepIssue));
      capped ||= data.total_count >= 1000 || data.total_count > maxPages * perPage;
      if (page * perPage >= Math.min(data.total_count, 1000) || data.items.length < perPage) break;
    }
  }
  return { issues, capped };
}

async function listPages(url, options, maxPages) {
  const items = [];
  for (let page = 1; page <= maxPages; page += 1) {
    url.searchParams.set("page", String(page));
    const data = await requestJson(url, options);
    boundedArray(data, "listing page", 100);
    items.push(...data);
    requireValue(items.length <= maximumRecords, "listing record limit");
    if (data.length < 100) return items;
  }
  throw new Error("Repository listing page bound exhausted; previous catalogs retained");
}

export async function listRepoIssues({ owner, repo, watermark, maxPages = 50, ...input }) {
  integerOption(maxPages, 50, "maxPages");
  requireValue(/^[a-z0-9-]+$/iu.test(owner) && /^[a-z0-9._-]+$/iu.test(repo), "repository name");
  const url = new URL(`https://api.github.com/repos/${owner}/${repo}/issues`);
  url.search = new URLSearchParams({ state: "all", labels: "research-watch", per_page: "100" });
  if (watermark) url.searchParams.set("since", watermark);
  const issues = await listPages(url, requestOptions(input), maxPages);
  return issues.filter(keepIssue);
}

function registerName({ idsByName, namesById }, id, fullName) {
  const name = foldAscii(fullName);
  if (!idsByName.has(name)) idsByName.set(name, new Set());
  if (!namesById.has(id)) namesById.set(id, new Set());
  idsByName.get(name).add(id);
  namesById.get(id).add(name);
}

function validRepositoryId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

// Each JSON value, including each container, starts at a distinct byte in the 16 MiB response.
function registerRepositoryNames(data, { register, responseValueLimit = maximumResponseBytes }) {
  if (!register) return;
  integerOption(responseValueLimit, maximumResponseBytes, "GitHub response value limit");
  const stack = [data];
  for (let visited = 0; stack.length > 0; visited += 1) {
    requireValue(visited < responseValueLimit, "GitHub response value limit");
    const value = stack.pop();
    if (value === null || typeof value !== "object") continue;
    if (validRepositoryId(value.id) && typeof value.full_name === "string" && fullNamePattern.test(value.full_name)) {
      registerName(register, value.id, value.full_name);
    }
    for (const child of Object.values(value)) stack.push(child);
  }
}

function validateRepository(repo) {
  requireValue(typeof repo.full_name === "string", "repository.full_name");
  requireValue(validRepositoryId(repo.id), "repository.id");
}

function registerVisibility(repo, register, { optional = false } = {}) {
  if (optional && !Object.hasOwn(repo, "visibility")) return;
  requireValue(["public", "private", "internal"].includes(repo.visibility), "repository.visibility");
  for (const key of [repo.id, repo.full_name.toLowerCase()]) {
    const previous = register.visibility.get(key);
    requireValue(previous === undefined || previous === repo.visibility, "repository visibility changed");
    register.visibility.set(key, repo.visibility);
  }
}

async function discoverRepositories(owners, options) {
  const repositories = new Map();
  // /user/repos supplies accessible private user repositories absent from /users/{login}/repos.
  const endpoints = ["/user/repos?affiliation=owner,collaborator,organization_member"];
  for (const owner of owners) endpoints.push(`/${owner.kind === "org" ? "orgs" : "users"}/${owner.login}/repos?type=all`);
  const logins = new Set(owners.map((owner) => owner.login.toLowerCase()));
  for (const endpoint of endpoints) {
    const url = new URL(`https://api.github.com${endpoint}&per_page=100`);
    const repos = await listPages(url, options, 50);
    for (const repo of repos) {
      validateRepository(repo);
      if (!logins.has(repo.full_name.split("/")[0].toLowerCase())) continue;
      registerVisibility(repo, options.register, { optional: true });
      repositories.set(repo.full_name, repo);
    }
  }
  requireValue(repositories.size <= 5000, "repository inventory limit");
  return [...repositories.keys()].sort(compareText);
}

function issueRepository(issue) {
  const match = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/u.exec(issue.repository_url);
  requireValue(match, "issue.repository_url");
  return match[1];
}

async function collectIssues(owners, watermark, options) {
  const search = await searchAll({ queries: buildSearchQueries(owners, watermark), ...options });
  if (!search.capped) return { issues: search.issues, rawIssues: search.issues.slice() };
  const issues = [];
  for (const fullName of await discoverRepositories(owners, options)) {
    const [owner, repo] = fullName.split("/");
    issues.push(...await listRepoIssues({ owner, repo, watermark, ...options }));
    requireValue(search.issues.length + issues.length <= maximumRecords, "issue inventory limit");
  }
  return { issues, rawIssues: search.issues.concat(issues) };
}

// Follow one moved-repository hop to the numeric API address; any other redirect fails closed.
async function repositoryMetadata(fullName, options) {
  const first = await requestJson(new URL(`https://api.github.com/repos/${fullName}`), options, undefined, "manual");
  if (!Object.hasOwn(first, redirectLocation)) return first;
  const location = first[redirectLocation];
  requireValue(movedRepositoryPattern.test(location), "repository redirect");
  return requestJson(new URL(location), options);
}

function normalizeRetained(record, metadata, fresh, hasNonPublicCopy) {
  const [oldName, oldNumber] = readAddress(record);
  const meta = metadata.get(oldName);
  // A fresh node establishes location and visibility even if retained content wins on updated_at.
  const [fullName, number] = fresh ? readAddress(fresh) : [meta.full_name, oldNumber];
  let visibility = fresh?.visibility ?? record.visibility;
  if (!fresh && visibility === "public") visibility = hasNonPublicCopy ? "private" : meta.visibility;
  return { ...record, stable_key: `${fullName}#${number}`, visibility, url: issueUrl(fullName, number, record.url) };
}

async function loadMetadata(names, metadata, options) {
  for (const fullName of sortedUnique(names)) {
    if (metadata.has(fullName)) continue;
    const meta = await repositoryMetadata(fullName, options);
    validateRepository(meta);
    registerName(options.register, meta.id, fullName);
    registerVisibility(meta, options.register);
    metadata.set(fullName, meta);
  }
}

async function listPublicIssues(meta, watermark, options) {
  const [owner, repo] = meta.full_name.split("/");
  // Only an anonymous read establishes that the text was public when GitHub returned it.
  const listed = await listRepoIssues({ owner, repo, watermark, ...options, token: undefined });
  for (const issue of listed) {
    requireValue(issueRepository(issue).toLowerCase() === meta.full_name.toLowerCase(), "issue.repository_url");
  }
  return listed;
}

async function normalizeFresh({ issues, rawIssues }, metadata, fetchedAt, watermark, options) {
  const fresh = [];
  const publicRepos = new Map();
  const publicIds = new Set();
  for (const issue of issues) {
    const meta = metadata.get(issueRepository(issue));
    if (meta.visibility === "public") {
      publicRepos.set(meta.full_name.toLowerCase(), meta);
      publicIds.add(issue.node_id);
    } else fresh.push(normalizeIssue(issue, meta, fetchedAt, watermark));
  }
  // A node missing from the listing can still have conflicting first reads.
  for (const record of fresh) requireValue(!publicIds.has(record.node_id), "fresh issue visibility");
  for (const meta of publicRepos.values()) {
    const listed = await listPublicIssues(meta, watermark, options);
    requireValue(rawIssues.length + listed.length <= maximumRecords, "issue inventory limit");
    rawIssues.push(...listed);
    for (const issue of listed) fresh.push(normalizeIssue(issue, meta, fetchedAt, watermark));
  }
  return { fresh, rawIssues };
}

async function normalizeAll(inventory, previous, fetchedAt, watermark, options) {
  const { issues } = inventory;
  boundedArray(issues, "issues");
  requireValue(previous.length + issues.length <= maximumRecords, "records");
  const metadata = new Map();
  const rawNames = inventory.rawIssues.map(issueRepository);
  const retainedNames = previous.map((record) => readAddress(record)[0]);
  requireValue(new Set([...rawNames, ...retainedNames]).size <= 5000, "repository metadata limit");
  await loadMetadata(issues.map(issueRepository), metadata, options);
  const { fresh, rawIssues } = await normalizeFresh(inventory, metadata, fetchedAt, watermark, options);
  requireValue(previous.length + fresh.length <= maximumRecords, "records");
  const freshById = latestById(fresh, { fresh: true });
  const rawOnly = rawIssues.filter((issue) => !freshById.has(issue.node_id)).map(issueRepository);
  await loadMetadata(rawOnly, metadata, options);
  const missing = retainedNames.filter((_, index) => !freshById.has(previous[index].node_id));
  await loadMetadata(missing, metadata, options);

  const storedNonPublicIds = new Set(previous.filter((record) => record.visibility !== "public").map((record) => record.node_id));
  const records = [];
  for (const record of previous) {
    const copy = freshById.get(record.node_id);
    const hasNonPublicCopy = storedNonPublicIds.has(record.node_id);
    // A non-public history makes every stored copy ineligible for promotion.
    if (copy?.visibility === "public" && hasNonPublicCopy) continue;
    records.push(normalizeRetained(record, metadata, copy, hasNonPublicCopy));
  }
  return { records: records.concat(fresh), rawIssues, metadata, freshById };
}

async function readOptional(file) {
  try {
    const data = await readStableOpenedFile(file, { label: "ingest artifact", maximumBytes: maximumFileBytes });
    requireValue(data.length <= maximumFileBytes, "catalog file size");
    return data.toString("utf8");
  } catch (cause) {
    if (cause.code === "ENOENT") return undefined;
    throw new Error("Cannot read ingest artifact", { cause });
  }
}

function catalogRecords(text) {
  if (text === undefined) return [];
  const catalog = parseStrictJson(text, { label: "leads catalog" });
  requireValue(catalog.schema_version === schemaVersion, "catalog.schema_version");
  boundedArray(catalog.entries, "catalog.entries");
  return catalog.entries.flatMap((entry) => {
    boundedArray(entry.origins, "catalog.origins");
    return entry.origins.map(validateRecord);
  });
}

function cliOptions(args, root) {
  boundedArray(args, "arguments", 7);
  const options = { out: "research/ingest/leads.json", privateOut: ".workingdir/ingest/private-leads.json", check: false };
  const flags = { "--out": "out", "--private-out": "privateOut", "--watermark": "watermark" };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--check") options.check = true;
    else {
      requireValue(Object.hasOwn(flags, flag) && typeof args[index + 1] === "string" && !args[index + 1].startsWith("--"), "CLI arguments");
      options[flags[flag]] = args[++index];
    }
  }
  if (options.watermark !== undefined) validateDate(options.watermark, "watermark");
  options.out = path.resolve(root, options.out);
  options.privateOut = path.resolve(root, options.privateOut);
  const privateRoot = path.join(root, ".workingdir");
  requireValue(options.privateOut.startsWith(`${privateRoot}${path.sep}`), "private-out must remain inside .workingdir");
  const reserved = ["owners.json", "runs.jsonl", ".watermark"].map((name) => path.join(root, "research/ingest", name));
  requireValue(!reserved.includes(options.out), "output must not replace ingest inputs or run log");
  requireValue(options.out !== options.privateOut, "distinct output paths");
  return options;
}

async function rejectSymlinkParents(file, root) {
  const relative = path.relative(root, file);
  requireValue(!relative.startsWith("..") && !path.isAbsolute(relative), "output inside repository");
  const segments = relative.split(path.sep);
  requireValue(segments.length <= 64, "output path depth");
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      requireValue(!(await lstat(current)).isSymbolicLink(), "output symlink");
    } catch (cause) {
      if (cause.code === "ENOENT") return;
      throw new Error("Unsafe ingest output path", { cause });
    }
  }
}

async function writeCatalogs(files) {
  const staged = files.map(({ destination }) => `${destination}.${randomUUID()}.tmp`);
  try {
    for (let index = 0; index < files.length; index += 1) {
      await mkdir(path.dirname(files[index].destination), { recursive: true, mode: 0o700 });
      await writeFile(staged[index], files[index].text, { flag: "wx", mode: 0o600 });
    }
    await replaceFilePair(files.map(({ destination }, index) => ({ destination, staged: staged[index] })));
  } catch (cause) {
    throw new Error("Cannot atomically replace ingest catalogs", { cause });
  } finally {
    await Promise.all(staged.map((file) => rm(file, { force: true })));
  }
}

async function readWatermark(root, override) {
  const watermark = override ?? (await readOptional(path.join(root, "research/ingest/.watermark")))?.trim() ?? "";
  if (watermark) validateDate(watermark, "watermark");
  return watermark;
}

async function advanceWatermark(root, fetchedAt) {
  const destination = path.join(root, "research/ingest/.watermark");
  await rejectSymlinkParents(destination, root);
  const staged = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, `${fetchedAt}\n`, { flag: "wx", mode: 0o600 });
    await rename(staged, destination);
  } finally {
    await rm(staged, { force: true });
  }
}

async function appendRunMetrics(root, metrics) {
  const destination = path.join(root, "research/ingest/runs.jsonl");
  await rejectSymlinkParents(destination, root);
  const previous = await readOptional(destination) ?? "";
  requireValue(previous === "" || previous.endsWith("\n"), "run log newline");
  const text = `${previous}${JSON.stringify(metrics)}\n`;
  requireValue(Buffer.byteLength(text) <= maximumFileBytes, "run log size");
  const staged = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, text, { flag: "wx", mode: 0o600 });
    await rename(staged, destination);
  } catch (cause) {
    throw new Error("Cannot append ingest run metrics", { cause });
  } finally {
    await rm(staged, { force: true });
  }
}

async function logRun(root, owners, rawIssues, records, fetchedAt, startedAt) {
  const unique = latestRecords(records);
  const leadsCount = groupRecords(unique).length;
  try {
    await appendRunMetrics(root, {
      timestamp: fetchedAt,
      duration_ms: Math.round(performance.now() - startedAt),
      owners_queried: owners,
      issues_inspected: new Set(rawIssues.map((issue) => issue.node_id)).size,
      leads_count: leadsCount,
      dedupe_count: unique.length - leadsCount,
      errors: [],
    });
    return "";
  } catch {
    // Catalog publication succeeded; a separate log failure must be visible.
    return " Run metrics could not be appended; previous log retained.";
  }
}

function cliEnvironment({ args = process.argv.slice(2), env = process.env, root = defaultRoot, fetchImpl = fetch, fetchedAt = new Date().toISOString(), sleep = delay }) {
  return { args, env, root, fetchImpl, fetchedAt, sleep };
}

/**
 * Run one ingestion: fetch issues updated since the watermark, merge them with retained records, refuse private leaks
 * and links that break the extractor rules, then write both catalogs, the watermark and run telemetry (or only compare
 * with `--check`). It prints up to 20 refused links before refusing; a refusing check throws before anything is written.
 * Test: "CLI prints public refused links and only a count of private ones"
 * Test: "CLI rejects private path escapes, symlinks, malformed records and leaks without replacing files"
 * Test: "CLI drops refused URLs from fetched issues and names only 20 retained findings"
 * Test: "CLI advances the watermark to run start and uses it in the next search"
 * Test: "successful CLI runs append metrics; check mode leaves the run log untouched"
 * Test: "CLI writes atomically, caches visibility, and check mode is non-mutating"
 * Test: "CLI missing token exits 2 before any fetch or file write"
 * Test: "CLI fails visibly after publication when the watermark cannot be advanced"
 * Test: "the private origin limit counts distinct names per copy across stored, normalized and raw issues"
 * Test: "the response walk counts the root and every nested value per response"
 * Test: "CLI refuses a retained private record that fails the link rules without printing it"
 *
 * @param {object} [input] cliEnvironment overrides and optional lower privateOriginLimit and responseValueLimit for fixtures
 * @returns {Promise<{exitCode: number, message: string}>} exit code 2 without a token, 1 for a stale `--check`
 *   catalog or an unadvanced watermark, otherwise 0
 */
export async function runCli(input = {}) {
  const startedAt = performance.now();
  const { args, env, root: requestedRoot, fetchImpl, fetchedAt, sleep } = cliEnvironment(input);
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!token) return { exitCode: 2, message: "Set GH_TOKEN or GITHUB_TOKEN for read-only research-watch ingestion." };
  const root = await realpath(requestedRoot);
  const cli = cliOptions(args, root);
  await rejectSymlinkParents(cli.out, root);
  await rejectSymlinkParents(cli.privateOut, root);
  const owners = loadOwners(await readStableOpenedFile(path.join(root, "research/ingest/owners.json"), { maximumBytes: 64 * 1024 }));
  const oldPublic = await readOptional(cli.out);
  const oldPrivate = await readOptional(cli.privateOut);
  const previous = [...catalogRecords(oldPublic), ...catalogRecords(oldPrivate)];
  const watermark = await readWatermark(root, cli.watermark);
  const register = { visibility: new Map(), idsByName: new Map(), namesById: new Map() };
  const options = requestOptions({ token, fetchImpl, sleep, register, responseValueLimit: input.responseValueLimit });
  const inventory = await collectIssues(owners, watermark, options);
  const normalized = await normalizeAll(inventory, previous, fetchedAt, watermark, options);
  const { records, rawIssues } = normalized;
  const { publicCatalog, privateCatalog } = buildLeads(records);
  checkPrivateOrigins(publicCatalog, privateCatalog, previous, normalized, register, input.privateOriginLimit);
  requireCleanLinks(publicCatalog, privateCatalog);
  const publicText = `${JSON.stringify(publicCatalog, null, 2)}\n`;
  const privateText = `${JSON.stringify(privateCatalog, null, 2)}\n`;
  requireValue(Buffer.byteLength(publicText) + Buffer.byteLength(privateText) <= maximumFileBytes, "catalog output size");
  if (cli.check) return { exitCode: Number(oldPublic !== publicText), message: oldPublic === publicText ? "Research-watch catalog is current." : "Research-watch catalog differs." };
  await writeCatalogs([{ destination: cli.privateOut, text: privateText }, { destination: cli.out, text: publicText }]);
  try {
    await advanceWatermark(root, fetchedAt);
  } catch {
    return { exitCode: 1, message: "Research-watch catalogs written, watermark not advanced. Check local ingest output permissions and paths." };
  }
  const logMessage = await logRun(root, owners, rawIssues, records, fetchedAt, startedAt);
  return { exitCode: 0, message: `Research-watch ingestion: ${publicCatalog.entries.length} public leads.${logMessage}` };
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (invokedPath === import.meta.url) {
  try {
    const result = await runCli();
    console.error(result.message);
    process.exitCode = result.exitCode;
  } catch (error) {
    // Only the local leak check may name a public lead. Remote errors can contain private text.
    const field = error instanceof PrivateLeak || /^Invalid [a-zA-Z .:_]+$/u.test(error.message) ? ` ${error.message}.` : "";
    console.error(`Research-watch ingestion failed; catalogs were not published.${field} Check inputs, visibility, request limits and credentials locally.`);
    process.exitCode = 1;
  }
}
