import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertNoPrivateLeak, assignTier, buildLeads, buildSearchQueries, canonicalKeys, catalogLinkFindings,
  contentHash, extractLinks, listRepoIssues, loadOwners, normalizeIssue, runCli,
  searchAll, validateRecord,
} from "./research-watch-ingest.mjs";

const instant = "2026-10-15T12:00:00Z";
const watermark = "2026-10-14T00:00:00Z";
const ownersText = JSON.stringify({ schema_version: "1.0.0", owners: [{ kind: "org", login: "cordanaLLM" }] });
const emptyLinks = { urls: [], dois: [], arxiv_ids: [], release_tags: [] };

function mulberry32(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededFuzzBodies() {
  const random = mulberry32(0x20261110);
  const prefixes = ["", "see ", "`", "**", "(", "_"];
  const starts = [
    "https://example.org/", "http://x.test/", "https://github.com/a/r/releases/tag/", "https://[2001:db8::1]/",
    "https://doi.org/", "https://arxiv.org/abs/2501.01234", "https://", "",
  ];
  const pieces = [
    "a", "v1", "Z", "0", "/", ".", ",", ";", ":", "!", "?", "*", "_", "~", "'", "\"", "`", "(", ")", "[", "]", "{", "}", "|", "<", ">", "#", "&", "=", "+", "$", "@", "-", " ", "\n", "%", "%60", "%2560", "%25", "%5B", "%5D", "%7C", "%22", "%27", "%28", "%29", "%2F", "%zz", "%ff", "%E2%80%8B", "​", "é", "路", "€", "→", "”", "“", "」", "。", "–", "\\", "^", "10.1234/x", "utm_source=a", "ref=b",
    "\uFF02", "\uFF40", "\uFF5B", "\uFF5D", "\uFE37", "\uFE5C", "\uFF0E",
  ];
  const choose = (values) => values[Math.floor(random() * values.length)];
  const bodies = [];
  for (let iteration = 0; iteration < 3000; iteration += 1) {
    const start = choose(starts);
    let body = `${choose(prefixes)}${start}`;
    const count = 1 + Math.floor(random() * 8);
    for (let index = 0; index < count; index += 1) {
      const piece = choose(pieces);
      body += piece;
      if (random() < 0.3) body += ` ${choose(starts)}${choose(pieces)}`;
    }
    bodies.push(body);
  }
  return bodies;
}

function issue(overrides = {}) {
  return {
    number: 1, node_id: "I_PUBLIC_FIRST", title: "Paper lead", body: "https://arxiv.org/abs/2501.01234v2",
    html_url: "https://github.com/cordanaLLM/a/issues/1",
    repository_url: "https://api.github.com/repos/cordanaLLM/a",
    state: "open", labels: [{ name: "research-watch" }], milestone: null,
    created_at: watermark, updated_at: instant, closed_at: null, user: { type: "User" },
    ...overrides,
  };
}

function record(overrides = {}, meta = {}) {
  return normalizeIssue(issue(overrides), { full_name: "cordanaLLM/a", visibility: "public", ...meta }, instant, watermark);
}

function privateRecord(body = "Private standalone details") {
  return record({
    node_id: "I_PRIVATE_CONFIDENTIAL", title: "Confidential unpublished lead",
    html_url: "https://github.com/secret-org/hidden/issues/1", body,
  }, { full_name: "secret-org/hidden", visibility: "private" });
}

function response(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers });
}

function searchResponse(items = [], total = items.length) {
  return response({ items, total_count: total, incomplete_results: false });
}

function errorChain(error) {
  return `${error.message} ${error.cause?.message ?? ""}`;
}

function transport(overrides = {}) {
  const respond = offlineResponses(overrides);
  let fallback = false;
  return async (input, options) => {
    const url = new URL(input);
    assert.equal(options.method, "GET");
    // Only the repository metadata read may see a redirect; it follows one itself.
    const metadataRead = /^\/repos\/[^/]+\/[^/]+$/u.test(url.pathname);
    assert.equal(options.redirect, metadataRead ? "manual" : "error");
    // Capped discovery lists with the token before the first metadata read.
    if (url.pathname === "/user/repos") fallback = true;
    if (metadataRead) fallback = false;
    const publicListing = !fallback && /^\/repos\/[^/]+\/[^/]+\/issues$/u.test(url.pathname);
    assert.equal(new Headers(options.headers).get("Authorization"), publicListing ? null : "Bearer fixture-token");
    assert.ok(options.signal instanceof AbortSignal);
    return respond(url, options);
  };
}

function offlineResponses(overrides) {
  let candidates = [];
  return async (url, options) => {
    if (url.pathname === "/search/issues") {
      const result = await (overrides[url.pathname]?.(url, options) ?? searchResponse([issue()]));
      if (result.ok) candidates = (await result.clone().json()).items;
      return result;
    }
    if (overrides[url.pathname]) return overrides[url.pathname](url, options);
    if (url.pathname === "/repos/cordanaLLM/a") return response({ id: 1, full_name: "cordanaLLM/a", visibility: "public" });
    if (url.pathname.endsWith("/issues")) {
      const listed = candidates.filter((item) => `${item.repository_url}/issues` === url.origin + url.pathname);
      if (listed.length) return response(listed);
    }
    assert.fail(`Unexpected offline request: ${url.pathname}`);
  };
}

async function fixture(t) {
  const base = path.resolve(".workingdir/ingest-tests");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, "run-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "research/ingest"), { recursive: true });
  await writeFile(path.join(root, "research/ingest/owners.json"), ownersText);
  return { root, env: { GH_TOKEN: "fixture-token" }, fetchedAt: instant, fetchImpl: transport(), args: [] };
}

test("owner queries use repeated qualifiers, chunks of five and a watermark", async () => {
  const text = await readFile(new URL("../research/ingest/owners.json", import.meta.url), "utf8");
  const owners = loadOwners(text);
  assert.equal(owners.length, 9);
  assert.deepEqual(owners.map((owner) => owner.login), ["cordanaLLM", "goph-arr", "golusoris", "VMAFx", "jellysin", "plurano", "vidiko", "tekmora", "lusoris"]);
  const queries = buildSearchQueries(owners, watermark);
  assert.deepEqual(queries, [
    `is:issue label:research-watch org:cordanaLLM org:goph-arr org:golusoris org:VMAFx org:jellysin updated:>=${watermark}`,
    `is:issue label:research-watch org:plurano org:vidiko org:tekmora user:lusoris updated:>=${watermark}`,
  ]);
  assert.ok(queries.every((query) => !/[()]/u.test(query) && !query.includes(" OR ")));
  assert.deepEqual(buildSearchQueries(owners.slice(0, 5)), [queries[0].split(" updated:")[0]]);
});

test("owners refuse duplicate logins, JSON members, unknown kinds and empty inventories", () => {
  const encoded = (owners) => JSON.stringify({ schema_version: "1.0.0", owners });
  assert.throws(() => loadOwners(encoded([{ kind: "org", login: "X" }, { kind: "user", login: "x" }])), /duplicate/u);
  assert.throws(() => loadOwners(encoded([{ kind: "team", login: "x" }])), /kind/u);
  assert.throws(() => loadOwners(encoded([])), /empty/u);
  assert.throws(() => loadOwners('{"schema_version":"1.0.0","owners":[],"owners":[]}'), /repeats/u);
  assert.throws(() => loadOwners(encoded([{ kind: "org", login: "x org:other" }])), /login/u);
});

test("tier labels take precedence; conflicts remain untiered; link inference is explicit", () => {
  const paper = extractLinks("doi:10.1234/EXAMPLE");
  const release = extractLinks("https://github.com/upstream/tool/releases/tag/v1.0");
  for (const tier of ["news", "paper", "release", "followed"]) {
    assert.equal(assignTier([`research-watch:${tier}`], paper), tier);
  }
  assert.equal(assignTier(["research-watch:news", "research-watch:paper"], paper), "untiered");
  assert.equal(assignTier([], paper), "paper");
  assert.equal(assignTier([], release), "release");
  assert.equal(assignTier([], extractLinks("https://arxiv.org/pdf/2501.01234v3.pdf")), "paper");
  assert.equal(assignTier(["research-watch:imagined"], emptyLinks), "untiered");
  assert.equal(assignTier([], extractLinks("A promising scientific breakthrough https://example.org/news")), "untiered");
});

test("link extraction normalizes identifiers, release tags, tracking and fragments", () => {
  const links = extractLinks("[paper](https://doi.org/10.1234/EXAMPLE) arXiv:2501.01234v3 https://arxiv.org/pdf/2501.01234v2.pdf https://github.com/Upstream/tool/releases/tag/v1%2Frc https://example.org/a?utm_source=fleet&ref=hub&b=2&a=1#part");
  assert.deepEqual(links.dois, ["10.1234/example"]);
  assert.deepEqual(links.arxiv_ids, ["2501.01234"]);
  assert.deepEqual(links.release_tags, ["Upstream/tool@v1/rc"]);
  assert.ok(links.urls.includes("https://example.org/a?a=1&b=2"));
  const keys = canonicalKeys(links);
  assert.ok(keys.includes("doi:10.1234/example"));
  assert.ok(keys.includes("arxiv:2501.01234"));
  assert.ok(keys.includes("Upstream/tool@v1/rc"));
  assert.ok(keys.includes("url:https://example.org/a?a=1&b=2"));
  assert.deepEqual(extractLinks("No links here"), emptyLinks);
  assert.deepEqual(extractLinks("https://doi.org/10.1234/test(foo)" ).dois, ["10.1234/test(foo)"]);
});

test("link extraction stops at Markdown delimiters and non-URL characters", () => {
  assert.deepEqual(extractLinks("see `https://api-docs.overseerr.dev/` for the API").urls, ["https://api-docs.overseerr.dev/"]);
  assert.deepEqual(extractLinks("`https://plexapi.dev/Intro`").urls, ["https://plexapi.dev/Intro"]);
  assert.deepEqual(extractLinks("**https://example.org/bold**").urls, ["https://example.org/bold"]);
  assert.deepEqual(extractLinks("_https://example.org/em_ and ~https://example.org/strike~").urls, ["https://example.org/em", "https://example.org/strike"]);
  assert.deepEqual(extractLinks("'https://example.org/quoted'").urls, ["https://example.org/quoted"]);
  assert.deepEqual(extractLinks("https://example.org/a{b}").urls, ["https://example.org/a"]);
  assert.deepEqual(extractLinks("https://example.org/p|q").urls, ["https://example.org/p"]);
  assert.deepEqual(extractLinks("(see https://en.wikipedia.org/wiki/Foo_(bar)).").urls, ["https://en.wikipedia.org/wiki/Foo_(bar)"]);
  assert.deepEqual(extractLinks("https://example.org/end”").urls, ["https://example.org/end"]);
  assert.deepEqual(extractLinks("https://example.org/naïve/路径").urls, [new URL("https://example.org/naïve/路径").href]);
  assert.deepEqual(extractLinks("https://example.org/a_b~c*d").urls, ["https://example.org/a_b~c*d"]);
  const keys = canonicalKeys(extractLinks("`https://listenbrainz.readthedocs.io/`"));
  assert.deepEqual(keys, ["url:https://listenbrainz.readthedocs.io/"]);
  assert.equal(keys.some((key) => key.includes("%60")), false);
});

test("link extraction keeps GitHub's Unicode, IPv6 and trailing-punctuation rules", () => {
  assert.deepEqual(extractLinks("see https://en.wikipedia.org/wiki/Michaelis–Menten_kinetics now").urls, [new URL("https://en.wikipedia.org/wiki/Michaelis–Menten_kinetics").href]);
  assert.deepEqual(extractLinks("https://example.org/price/€5").urls, [new URL("https://example.org/price/€5").href]);
  assert.deepEqual(extractLinks("https://example.org/a→b").urls, [new URL("https://example.org/a→b").href]);
  assert.deepEqual(extractLinks("“https://example.org/a”").urls, ["https://example.org/a"]);
  assert.deepEqual(extractLinks("「https://example.org/a」。").urls, ["https://example.org/a"]);
  assert.deepEqual(extractLinks("https://example.org/a\u200Bnext").urls, ["https://example.org/a"]);
  assert.deepEqual(extractLinks("see https://[2001:db8::1]/ now").urls, ["https://[2001:db8::1]/"]);
  // GitHub's GFM autolink drops a trailing `_` too (micromark-extension-gfm-autolink-literal trail set).
  assert.deepEqual(extractLinks("see https://example.org/Foo_ now").urls, ["https://example.org/Foo"]);
});

test("link extraction drops malformed candidates instead of aborting", () => {
  for (const body of ["see https://. now", "(see https://)", "see https://%zz/ now", "https://"]) {
    assert.deepEqual(extractLinks(body).urls, []);
  }
  assert.deepEqual(extractLinks("https://%zz/ and https://example.org/valid").urls, ["https://example.org/valid"]);
  for (const body of ["https://example.org/a%60", "https://example.org/a%60.", "https://example.org/b?q=%60"]) {
    assert.deepEqual(extractLinks(body).urls, []);
  }
  assert.deepEqual(
    extractLinks("https://a\uFF02b.test/x https://a\uFF40b.test/x https://a\uFF5Bb.test/ https://x.test\uFF5D/y https://a\uFE37b.test/ https://a\uFE5Cb.test/ https://ok.test/").urls,
    ["https://ok.test/"],
  );
  assert.deepEqual(extractLinks("https://example.org/a%60b").urls, ["https://example.org/a%60b"]);

  const releaseLinks = extractLinks("https://github.com/a/b/releases/tag/%zz https://github.com/a/b/releases/tag/%ff https://github.com/a/b/releases/tag/v1.0");
  assert.deepEqual(releaseLinks.release_tags, ["a/b@v1.0"]);
  assert.deepEqual(releaseLinks.urls, [
    "https://github.com/a/b/releases/tag/%ff",
    "https://github.com/a/b/releases/tag/%zz",
    "https://github.com/a/b/releases/tag/v1.0",
  ]);
  const encodedBacktickTags = extractLinks("https://github.com/a/r/releases/tag/v1%60x https://github.com/a/r/releases/tag/%2560 https://github.com/a/r/releases/tag/v2");
  assert.deepEqual(encodedBacktickTags.release_tags, ["a/r@v2"]);
  assert.deepEqual(encodedBacktickTags.urls, [
    "https://github.com/a/r/releases/tag/%2560",
    "https://github.com/a/r/releases/tag/v1%60x",
    "https://github.com/a/r/releases/tag/v2",
  ]);
});

test("every URL the extractor keeps passes the catalog check", () => {
  const bodies = [
    "[paper](https://doi.org/10.1234/EXAMPLE) arXiv:2501.01234v3 https://arxiv.org/pdf/2501.01234v2.pdf https://github.com/Upstream/tool/releases/tag/v1%2Frc https://example.org/a?utm_source=fleet&ref=hub&b=2&a=1#part",
    "No links here",
    "https://doi.org/10.1234/test(foo)",
    "see `https://api-docs.overseerr.dev/` for the API",
    "`https://plexapi.dev/Intro`",
    "**https://example.org/bold**",
    "_https://example.org/em_ and ~https://example.org/strike~",
    "'https://example.org/quoted'",
    "https://example.org/a{b}",
    "https://example.org/p|q",
    "(see https://en.wikipedia.org/wiki/Foo_(bar)).",
    "https://example.org/end”",
    "https://example.org/naïve/路径",
    "https://example.org/a_b~c*d",
    "`https://listenbrainz.readthedocs.io/`",
    "see https://en.wikipedia.org/wiki/Michaelis–Menten_kinetics now",
    "https://example.org/price/€5",
    "https://example.org/a→b",
    "“https://example.org/a”",
    "「https://example.org/a」。",
    "https://example.org/a\u200Bnext",
    "see https://[2001:db8::1]/ now",
    "see https://example.org/Foo_ now",
    "https://example.org/a%60",
    "https://example.org/a%60.",
    "https://example.org/b?q=%60",
    "https://example.org/a%60b",
    "https://github.com/a/r/releases/tag/v1%60x",
    "https://github.com/a/r/releases/tag/%2560",
  ];
  for (const body of bodies) {
    const { publicCatalog } = buildLeads([record({ body })]);
    assert.deepEqual(catalogLinkFindings(publicCatalog), [], body);
  }
});

/**
 * Catalog-check findings for the catalog built from one issue body; a throw counts as one finding.
 *
 * @param {string} body
 * @returns {string[]}
 */
function catalogFindingsForBody(body) {
  try {
    return catalogLinkFindings(buildLeads([record({ body })]).publicCatalog);
  } catch (error) {
    return [String(error)];
  }
}

test("extractor output always passes the catalog check (seeded fuzz)", () => {
  const failures = seededFuzzBodies()
    .map((body) => ({ body, findings: catalogFindingsForBody(body) }))
    .filter(({ findings }) => findings.length > 0);
  assert.deepEqual(failures.slice(0, 3), []);
});

test("URL grammar check accepts exactly the values the extractor keeps", () => {
  const bodies = seededFuzzBodies();
  for (let bodyIndex = 0; bodyIndex < bodies.length; bodyIndex += 1) {
    const urls = extractLinks(bodies[bodyIndex]).urls;
    for (let urlIndex = 0; urlIndex < urls.length; urlIndex += 1) {
      assert.deepEqual(extractLinks(urls[urlIndex]).urls, [urls[urlIndex]]);
    }
  }
  assert.deepEqual(extractLinks("https://[::1]:8080/a").urls, ["https://[::1]:8080/a"]);
  assert.deepEqual(extractLinks("https://a.test/x{y").urls, ["https://a.test/x"]);
});

test("compatibility forms in a URL host pass the catalog check", () => {
  const failures = [];
  for (const [first, last] of [[0xFE30, 0xFE6F], [0xFF01, 0xFFEF]]) {
    for (let code = first; code <= last; code += 1) {
      const ch = String.fromCodePoint(code);
      for (const body of [`https://a${ch}b.test/x`, `https://x.test${ch}/y`]) {
        const findings = catalogFindingsForBody(body);
        if (findings.length > 0) failures.push({ code: code.toString(16), findings });
      }
    }
  }
  assert.deepEqual(failures.slice(0, 3), []);
});

test("link extraction is a fixed point", () => {
  assert.deepEqual(extractLinks("https://x.test/a.#b").urls, ["https://x.test/a"]);
  const bodies = [
    "https://example.org/plain",
    "**https://example.org/bold**",
    "see https://[2001:db8::1]/ now",
    "https://en.wikipedia.org/wiki/Michaelis–Menten_kinetics",
    "https://example.org/a?utm_source=one&b=2&a=1#part",
    "https://example.org/a.#b",
    "https://example.org/Foo_",
    "https://example.org/Foo_(bar)",
    "https://example.org/price/€5",
    "https://example.org/a→b",
  ];
  for (const body of bodies) {
    for (const url of extractLinks(body).urls) assert.deepEqual(extractLinks(url).urls, [url]);
  }
});

test("DOIs keep a trailing underscore unless emphasis wraps them", () => {
  assert.deepEqual(extractLinks("_10.1234/abc_").dois, ["10.1234/abc"]);
  assert.deepEqual(extractLinks("_10.1234/abc._").dois, ["10.1234/abc"]);
  assert.deepEqual(extractLinks("10.1234/abc_").dois, ["10.1234/abc_"]);
  assert.deepEqual(extractLinks("x10.1234/abc").dois, []);
  assert.deepEqual(extractLinks("(10.1234/test(foo)).").dois, ["10.1234/test(foo)"]);
});

test("link trimming is linear in input length", () => {
  const cases = [
    ["https://x.test/" + ")".repeat(100000), "https://x.test/"],
    ["https://x.test/a" + ".)".repeat(50000), "https://x.test/a"],
  ];
  for (const [body, expected] of cases) {
    const started = performance.now();
    const links = extractLinks(body).urls;
    assert.ok(performance.now() - started < 1000);
    assert.deepEqual(links, [expected]);
  }
});

test("committed catalog keeps only extractor-clean URLs and keys; planted leaks are named", async () => {
  const committed = JSON.parse(await readFile(new URL("../research/ingest/leads.json", import.meta.url), "utf8"));
  assert.deepEqual(catalogLinkFindings(committed), []);
  const leaked = record({ body: "no links" });
  leaked.source_links = { ...leaked.source_links, urls: ["https://api-docs.overseerr.dev/%60"] };
  assert.deepEqual(catalogLinkFindings(buildLeads([leaked]).publicCatalog), [
    "cordanaLLM/a#1: backtick in https://api-docs.overseerr.dev/%60",
    "url:https://api-docs.overseerr.dev/%60: backtick in canonical key",
  ]);
  const bold = record({ body: "no links" });
  bold.source_links = { ...bold.source_links, urls: ["https://example.org/bold**"] };
  assert.deepEqual(catalogLinkFindings(buildLeads([bold]).publicCatalog), [
    "cordanaLLM/a#1: https://example.org/bold** is not what extractLinks keeps",
  ]);
  const encodedPathBacktick = record({ body: "no links" });
  encodedPathBacktick.source_links = { ...encodedPathBacktick.source_links, urls: ["https://example.org/a%60b"] };
  assert.deepEqual(catalogLinkFindings(buildLeads([encodedPathBacktick]).publicCatalog), []);
  const trailingEncodedBacktick = record({ body: "no links" });
  trailingEncodedBacktick.source_links = { ...trailingEncodedBacktick.source_links, urls: ["https://example.org/a%60"] };
  assert.deepEqual(catalogLinkFindings(buildLeads([trailingEncodedBacktick]).publicCatalog), [
    "cordanaLLM/a#1: backtick in https://example.org/a%60",
    "url:https://example.org/a%60: backtick in canonical key",
  ]);
});

test("content hashes normalize CRLF and trailing whitespace with a fixed SHA-256 vector", () => {
  const expected = createHash("sha256").update("Title\nFirst\nSecond").digest("hex");
  assert.equal(contentHash("Title  ", "First \r\nSecond\t\r\n  "), expected);
  assert.equal(contentHash("Title", "First\nSecond"), expected);
  assert.notEqual(contentHash("Title", " First\nSecond"), expected);
});

test("records retain closed dates, sorted labels, milestone and author type", () => {
  const value = record({ state: "closed", closed_at: instant, user: { type: "Bot" }, milestone: { title: "Watch" }, labels: [{ name: "z" }, { name: "research-watch" }] });
  assert.equal(value.stable_key, "cordanaLLM/a#1");
  assert.deepEqual(value.labels, ["research-watch", "z"]);
  assert.equal(value.author_type, "Bot");
  assert.equal(value.milestone_title, "Watch");
  assert.equal(value.closed_at, instant);
  const { publicCatalog } = buildLeads([value]);
  assert.equal(publicCatalog.entries[0].origins[0].state, "closed");
  assert.equal(publicCatalog.entries[0].origins[0].closed_at, instant);
});

test("records reject every missing field, incorrect types and malformed stable keys", () => {
  const valid = record();
  for (const field of Object.keys(valid)) {
    const incomplete = { ...valid };
    delete incomplete[field];
    assert.throws(() => validateRecord(incomplete), new RegExp(field, "u"));
  }
  for (const key of ["repo#1", "org/repo#0", "org/repo#01", "org/repo name#1"]) {
    assert.throws(() => validateRecord({ ...valid, stable_key: key }), /stable_key/u);
  }
  assert.throws(() => validateRecord({ ...valid, labels: "research-watch" }), /labels/u);
  assert.throws(() => validateRecord({ ...valid, source_links: {} }), /source_links/u);
  assert.throws(() => validateRecord({ ...valid, author_type: "Organization" }), /author_type/u);
  assert.throws(() => validateRecord({ ...valid, fetched_at: "yesterday" }), /fetched_at/u);
});

test("cross-repository arXiv duplicates merge both origins into one entry", () => {
  const first = record();
  const second = record({ number: 2, node_id: "I_OTHER", title: "Another lead", html_url: "https://github.com/golusoris/b/issues/2", body: "arxiv:2501.01234" }, { full_name: "golusoris/b" });
  const { publicCatalog, privateCatalog } = buildLeads([second, first]);
  assert.equal(publicCatalog.schema_version, "1.0.0");
  assert.equal(publicCatalog.entries.length, 1);
  assert.equal(publicCatalog.entries[0].canonical_key, "arxiv:2501.01234");
  assert.deepEqual(publicCatalog.entries[0].origins.map((origin) => origin.stable_key), ["cordanaLLM/a#1", "golusoris/b#2"]);
  assert.equal(privateCatalog.entries.length, 0);
});

test("link bridges merge transitively, while plain prose stays untiered", () => {
  const a = record({ body: "https://example.org/a" });
  const b = record({ node_id: "I_B", number: 2, body: "https://example.org/b" });
  const bridge = record({ node_id: "I_BRIDGE", number: 3, body: "https://example.org/a https://example.org/b" });
  const prose = record({ node_id: "I_PROSE", number: 4, body: "Plain prose for human triage" });
  const { publicCatalog } = buildLeads([a, b, bridge, prose]);
  assert.equal(publicCatalog.entries.length, 2);
  assert.equal(publicCatalog.entries.find((entry) => entry.origins.length === 3).origins.length, 3);
  const proseEntry = publicCatalog.entries.find((entry) => entry.canonical_key === "issue:I_PROSE");
  assert.equal(proseEntry.origins[0].tier, "untiered");
});

test("node identity follows transfers and later updated_at wins", () => {
  const original = record({ updated_at: watermark });
  const renamed = record({ html_url: "https://github.com/golusoris/renamed/issues/1" }, { full_name: "golusoris/renamed" });
  const { publicCatalog } = buildLeads([renamed, original]);
  assert.equal(publicCatalog.entries[0].origins.length, 1);
  assert.equal(publicCatalog.entries[0].origins[0].stable_key, "golusoris/renamed#1");
});

test("private-only entries stay local; mixed public entries expose only a private count", () => {
  const hidden = privateRecord();
  const shared = privateRecord("https://arxiv.org/abs/2501.01234v1 https://private.invalid/hidden");
  shared.node_id = "I_SHARED_SECRET";
  shared.stable_key = "secret-org/hidden#2";
  shared.url = "https://github.com/secret-org/hidden/issues/2";
  shared.title = "Secret shared result";
  const { publicCatalog, privateCatalog } = buildLeads([record(), hidden, shared]);
  assert.equal(publicCatalog.entries.length, 1);
  assert.equal(publicCatalog.entries[0].private_origin_count, 1);
  assert.deepEqual(publicCatalog.entries[0].origins.map((origin) => origin.visibility), ["public"]);
  assert.equal(privateCatalog.entries.length, 2);
  assert.ok(privateCatalog.entries.every((entry) => entry.origins.every((origin) => origin.visibility === "private")));
  assertNoPrivateLeak(publicCatalog, [hidden, shared]);
  assert.ok(!JSON.stringify(publicCatalog).includes("private.invalid"));
});

test("PLANTED LEAK: private title, escaped title, identity and URL are refused anywhere", () => {
  const hidden = privateRecord();
  for (const field of ["title", "stable_key", "node_id", "url"]) {
    assert.throws(() => assertNoPrivateLeak({ entries: [{ arbitrary: hidden[field] }] }, [hidden]), new RegExp(field, "u"));
  }
  const escaped = { ...hidden, title: 'Secret "quoted"\nline' };
  assert.throws(() => assertNoPrivateLeak({ nested: { title: escaped.title } }, [escaped]), /title/u);
});

function leakMessage(field, key = "cordanaLLM/a#1") {
  const location = key ? `public lead ${key}` : "a public lead address";
  return `Private origin leak in public catalog: ${field} in ${location}`;
}

for (const owner of ["collab", "x-lab", "9lab"]) {
  test(`a public address ending in lab/p#7 is withheld for ${owner}`, () => {
    const hidden = privateSeven();
    const visible = record({ number: 7 }, { full_name: `${owner}/p` });
    const { publicCatalog } = buildLeads([visible, hidden]);
    assert.throws(() => assertNoPrivateLeak(publicCatalog, [hidden]), { message: leakMessage("stable_key", null) });
  });
}

for (const body of ["a/b#1lab/p#7", "9lab/p#7", "collab/p#7", "x-lab/p#7", "x--lab/p#7", "_lab/p#7"]) {
  test(`private key rejects in ${body} and names only its public origin`, () => {
    const visible = record({ number: 2, node_id: "I_OTHER", title: body });
    const { publicCatalog } = buildLeads([record(), visible]);
    assert.throws(() => assertNoPrivateLeak(publicCatalog, [privateSeven()]), { message: leakMessage("stable_key", "cordanaLLM/a#2") });
  });
}

for (const prefix of ["", "\n", "\t", "\u001f", "(", "/", "_", '"', "-", "x--", "K", "collab/p#7 then "]) {
  test(`a private stable key is protected after ${JSON.stringify(prefix)}`, () => {
    const hidden = { ...privateRecord(), stable_key: "lab/p#7" };
    assert.throws(() => assertNoPrivateLeak({ entries: [{ title: `${prefix}Lab/P#7` }] }, [hidden]), {
      message: leakMessage("stable_key", null),
    });
  });
}

function privateSeven(name = "lab/p") {
  return { ...privateRecord(), stable_key: `${name}#7`, url: `https://github.com/${name}/issues/7` };
}

for (const body of [
  "http://github.com/lab/p/issues/7", "https://github.com/lab/p/issues/7", "https://www.github.com/lab/p/issues/7",
  "github.com/lab/p/issues/7", "lab/p/pull/7", "api.github.com/repos/lab/p/issues/7", "LAB/P/ISSUES/7",
  "[link](http://github.com/lab/p/pull/7)", "lab/p/issues/7#issuecomment-1", "lab/p/issues/7?x=1",
  "lab/p/issues/7.", "lab/p/issues/7)", "github.com/collab/p/issues/7",
]) {
  test(`private issue path rejects in ${body}`, () => {
    assert.throws(() => assertNoPrivateLeak({ body }, [privateSeven()]), { message: leakMessage("url", null) });
  });
}

for (const body of [
  "lab/p#70", "lab/p#17", "https://github.com/lab/p/issues/70", "/issues/70", "lab/p2#7", "lab/p/issues", "lab/q#7",
]) {
  test(`unrelated reference passes in ${body}`, () => {
    assertNoPrivateLeak({ body }, [privateSeven()]);
  });
}

for (const name of ["x--lab/p", "a_b/p"]) {
  test(`private owner punctuation is part of the full name ${name}`, () => {
    const hidden = privateSeven(name);
    assertNoPrivateLeak({ body: "lab/p#7 b/p#7" }, [hidden]);
    assert.throws(() => assertNoPrivateLeak({ body: `${name}#7` }, [hidden]), { message: leakMessage("stable_key", null) });
  });
}

for (const field of ["stable_key", "url"]) {
  for (const extra of ["before ", " after"]) {
    test(`private ${field} refuses text ${extra.trim()} the reference`, () => {
      const hidden = privateSeven();
      hidden[field] = extra.startsWith("before") ? extra + hidden[field] : hidden[field] + extra;
      assert.throws(() => assertNoPrivateLeak({}, [hidden]), { message: `Invalid private ${field}` });
    });
  }
}

for (const field of ["title", "node_id"]) {
  test(`the public address is withheld if it contains a private ${field}`, () => {
    const hidden = { ...privateSeven(), [field]: "cordanaLLM" };
    const { publicCatalog } = buildLeads([record({ title: "lab/p#7" })]);
    assert.throws(() => assertNoPrivateLeak(publicCatalog, [hidden]), { message: leakMessage("stable_key", null) });
  });

  test(`the complete public lead label is withheld if it matches a private ${field}`, () => {
    const hidden = { ...privateSeven(), [field]: "public lead acme/r#3" };
    const { publicCatalog } = buildLeads([record({ number: 3, title: "lab/p#7" }, { full_name: "acme/r" })]);
    assert.throws(() => assertNoPrivateLeak(publicCatalog, [hidden]), { message: leakMessage("stable_key", null) });
  });
}

for (const body of ["arXiv:2501.01234 10.1234/alpha", "10.1234/alpha"]) {
  test(`the warning names the origin containing the private title despite earlier links in ${body}`, () => {
    const hidden = { ...privateSeven(), title: "doi:10.1234/alpha" };
    const other = record({ number: 2, node_id: "I_OTHER", title: hidden.title, body: "" });
    const { publicCatalog } = buildLeads([record({ body }), other]);
    assert.equal(publicCatalog.entries[0].canonical_key, body.startsWith("arXiv") ? "arxiv:2501.01234" : hidden.title);
    assert.throws(() => assertNoPrivateLeak(publicCatalog, [hidden]), { message: leakMessage("title", other.stable_key) });
  });
}

test("a private title found only in the emitted canonical key names the entry's first origin", () => {
  const hidden = { ...privateSeven(), title: "doi:10.1234/alpha" };
  const first = record({ body: "https://example.org/shared" });
  const second = record({ number: 2, node_id: "I_OTHER", body: "https://example.org/shared 10.1234/alpha" });
  const { publicCatalog } = buildLeads([first, second]);
  assert.equal(publicCatalog.entries[0].canonical_key, hidden.title);
  assert.throws(() => assertNoPrivateLeak(publicCatalog, [hidden]), { message: leakMessage("title", first.stable_key) });
});

test("a private pull URL protects its full name and number", () => {
  const hidden = { ...privateSeven(), url: "https://github.com/a_b/p/pull/9" };
  assert.throws(() => assertNoPrivateLeak({ body: "A_B/P#9" }, [hidden]), { message: leakMessage("stable_key", null) });
});

test("issue names preserve repository punctuation", () => {
  assert.throws(() => assertNoPrivateLeak({ body: "Lab/P.q-R_s/pull/7" }, [privateSeven("lab/p.q-r_s")]), /catalog: url/u);
});

test("issue paths fold only ASCII letters", () => {
  assertNoPrivateLeak({ body: "https://github.com/Kab/p/issues/7" }, [privateSeven("kab/p")]);
});

test("overlapping issue references protect both numbers", () => {
  const body = "a/b#7/c#8";
  for (const stable_key of ["a/b#7", "7/c#8"]) {
    assert.throws(() => assertNoPrivateLeak({ body }, [{ ...privateSeven(), stable_key }]), /catalog: stable_key/u);
  }
});

test("a private URL must identify an issue", () => {
  const hidden = { ...privateSeven(), url: "https://github.com/lab/p/issues" };
  assert.throws(() => assertNoPrivateLeak({}, [hidden]), { message: "Invalid private url" });
});

test("issue reference scanning handles four 1 MiB runs within two seconds", () => {
  const values = ["a", "-", "a/", "a-"].map((unit) => unit.repeat(1_048_576 / unit.length));
  const started = performance.now();
  assertNoPrivateLeak({ values }, [privateSeven()]);
  assert.ok(performance.now() - started < 2000);
});

test("many private names sharing one number scan within two seconds", () => {
  const copies = Array.from({ length: 2000 }, (_, index) => privateSeven(`owner${index}/p`));
  const body = "other/p#7 other/p#70 ".repeat(2000) + "9owner1999/p#7";
  const started = performance.now();
  assert.throws(() => assertNoPrivateLeak({ body }, copies), { message: leakMessage("stable_key", null) });
  assert.ok(performance.now() - started < 2000);
});

test("1 MiB of #7 markers scans against 4,999 private names within two seconds", () => {
  const copies = Array.from({ length: 4999 }, (_, index) => privateSeven(`owner${index}/p`));
  const body = "#7".repeat(1_048_576 / 2);
  const started = performance.now();
  assertNoPrivateLeak({ body }, copies);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `scan took ${elapsed} ms`);
});

test("identical content across unlinked issues is flagged and never dropped", () => {
  const a = record({ body: "Same plain prose" });
  const b = record({ node_id: "I_DUPLICATE", number: 2, body: "Same plain prose" });
  const { publicCatalog } = buildLeads([a, b]);
  assert.equal(publicCatalog.entries.length, 2);
  assert.deepEqual(publicCatalog.entries[0].content_duplicate_of, ["cordanaLLM/a#1"]);
  assert.deepEqual(publicCatalog.entries[1].content_duplicate_of, ["cordanaLLM/a#2"]);
});

test("fixed input produces byte-identical JSON and does not mutate records", () => {
  const records = [record(), privateRecord(), record({ node_id: "I_PROSE", number: 2, body: "An unlinked lead" })];
  const before = JSON.stringify(records);
  const first = JSON.stringify(buildLeads(records), null, 2);
  assert.equal(first, JSON.stringify(buildLeads(records), null, 2));
  assert.equal(first, JSON.stringify(buildLeads([...records].reverse()), null, 2));
  assert.equal(JSON.stringify(records), before);
});

test("retry stops after three retries, using 2/4/8 second injected sleeps", async () => {
  const sleeps = [];
  let calls = 0;
  await assert.rejects(searchAll({ queries: ["fixture"], token: "stub", fetchImpl: async () => { calls += 1; return response({}, 503); }, sleep: async (ms) => sleeps.push(ms) }), (error) => /HTTP 503/u.test(errorChain(error)));
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [2000, 4000, 8000]);
});

test("403 and 429 recover; rate-limit reset is honoured and bounded at 300 seconds", async () => {
  for (const status of [403, 429]) {
    const sleeps = [];
    let calls = 0;
    const result = await searchAll({ queries: ["fixture"], fetchImpl: async () => ++calls === 1 ? response({}, status, { "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60) }) : searchResponse(), sleep: async (ms) => sleeps.push(ms) });
    assert.equal(result.capped, false);
    assert.equal(calls, 2);
    assert.ok(sleeps[0] >= 58_000 && sleeps[0] <= 60_000);
  }
  let sleeps = 0;
  await assert.rejects(searchAll({ queries: ["fixture"], fetchImpl: async () => response({}, 429, { "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 301) }), sleep: async () => { sleeps += 1; } }), (error) => /300 seconds/u.test(errorChain(error)));
  assert.equal(sleeps, 0);
});

test("non-retryable HTTP errors and incomplete results fail closed", async () => {
  let calls = 0;
  await assert.rejects(searchAll({ queries: ["fixture"], fetchImpl: async () => { calls += 1; return response({}, 422); } }), (error) => /422/u.test(errorChain(error)));
  assert.equal(calls, 1);
  await assert.rejects(searchAll({ queries: ["fixture"], fetchImpl: async () => response({ items: [], total_count: 0, incomplete_results: true }) }), /incomplete_results/u);
});

test("search paginates, skips pull requests and reports the 1,000-result cap", async () => {
  const calls = [];
  const result = await searchAll({ queries: ["is:issue label:research-watch"], perPage: 1, maxPages: 2, fetchImpl: async (input, options) => {
    const url = new URL(input);
    calls.push(url);
    assert.equal(url.origin + url.pathname, "https://api.github.com/search/issues");
    assert.equal(url.searchParams.get("q"), "is:issue label:research-watch");
    assert.ok(options.signal instanceof AbortSignal);
    return searchResponse([calls.length === 1 ? issue() : issue({ pull_request: {}, node_id: null })], 1001);
  } });
  assert.equal(result.capped, true);
  assert.equal(result.issues.length, 1);
  assert.deepEqual(calls.map((url) => url.searchParams.get("page")), ["1", "2"]);
});

test("the 26th search request is refused, including retries in the budget", async () => {
  let calls = 0;
  await assert.rejects(searchAll({ queries: ["one", "two", "three"], perPage: 1, fetchImpl: async () => { calls += 1; return searchResponse([issue()], 1001); } }), /maximum 25/u);
  assert.equal(calls, 25);
  calls = 0;
  await assert.rejects(searchAll({ queries: Array(25).fill("fixture"), fetchImpl: async () => { calls += 1; return calls === 1 ? response({}, 503) : searchResponse(); }, sleep: async () => {} }), /maximum 25/u);
  assert.equal(calls, 25);
});

test("repository fallback lists all states with label/since filters and refuses truncation", async () => {
  const issues = await listRepoIssues({ owner: "cordanaLLM", repo: "a", watermark, fetchImpl: async (input) => {
    const url = new URL(input);
    assert.equal(url.pathname, "/repos/cordanaLLM/a/issues");
    assert.equal(url.searchParams.get("state"), "all");
    assert.equal(url.searchParams.get("labels"), "research-watch");
    assert.equal(url.searchParams.get("since"), watermark);
    assert.equal(url.searchParams.get("per_page"), "100");
    return response([issue({ state: "closed", closed_at: instant }), issue({ pull_request: {}, node_id: null })]);
  } });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].closed_at, instant);
  await assert.rejects(listRepoIssues({ owner: "x", repo: "a", maxPages: 1, fetchImpl: async () => response(Array(100).fill(issue())) }), /page bound/u);
});

test("CLI missing token exits 2 before any fetch or file write", async () => {
  const result = await runCli({ env: {}, root: "/does-not-exist", fetchImpl: () => assert.fail("network forbidden") });
  assert.equal(result.exitCode, 2);
  assert.match(result.message, /GH_TOKEN.*GITHUB_TOKEN/u);
});

test("CLI reports invalid argument field diagnostics with exit 1", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./research-watch-ingest.mjs", import.meta.url)), "--unknown"], {
    env: { ...process.env, GH_TOKEN: "fixture-token" }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid CLI arguments\./u);
  assert.doesNotMatch(result.stderr, /fixture-token/u);
});

test("CLI advances the watermark to run start and uses it in the next search", async (t) => {
  const options = await fixture(t);
  const queries = [];
  options.fetchImpl = transport({ "/search/issues": (url) => {
    queries.push(url.searchParams.get("q"));
    return searchResponse([issue()]);
  } });
  const watermarkPath = path.join(options.root, "research/ingest/.watermark");
  await writeFile(watermarkPath, `${watermark}\n`);
  assert.equal((await runCli(options)).exitCode, 0);
  assert.equal(await readFile(watermarkPath, "utf8"), `${options.fetchedAt}\n`);
  const secondStart = "2026-10-15T13:00:00Z";
  assert.equal((await runCli({ ...options, fetchedAt: secondStart })).exitCode, 0);
  assert.deepEqual(queries, [
    `is:issue label:research-watch org:cordanaLLM updated:>=${watermark}`,
    `is:issue label:research-watch org:cordanaLLM updated:>=${options.fetchedAt}`,
  ]);
  assert.equal(await readFile(watermarkPath, "utf8"), `${secondStart}\n`);
  const catalog = JSON.parse(await readFile(path.join(options.root, "research/ingest/leads.json"), "utf8"));
  assert.equal(catalog.entries[0].origins.length, 1);
});

test("CLI retains the previous watermark on catalog building failures", async (t) => {
  for (const failure of ["leak", "HTTP 500"]) {
    await t.test(failure, async (t) => {
      const options = await fixture(t);
      const watermarkPath = path.join(options.root, "research/ingest/.watermark");
      await writeFile(watermarkPath, `${watermark}\n`);
      let calls = 0;
      const secret = issue({ node_id: "I_PRIVATE", repository_url: "https://api.github.com/repos/secret/hidden", html_url: "https://github.com/secret/hidden/issues/1" });
      options.fetchImpl = transport({
        "/search/issues": () => {
          calls += 1;
          return failure === "leak" ? searchResponse([issue(), secret]) : response({}, 500);
        },
        "/repos/secret/hidden": () => response({ id: 3, full_name: "secret/hidden", visibility: "private" }),
      });
      await assert.rejects(runCli({ ...options, sleep: async () => {} }), failure === "leak" ? /Private origin leak/u : /GitHub read failed/u);
      assert.equal(calls, failure === "leak" ? 1 : 4);
      assert.equal(await readFile(watermarkPath, "utf8"), `${watermark}\n`);
      assert.deepEqual((await readdir(path.dirname(watermarkPath))).sort(), [".watermark", "owners.json"]);
    });
  }
});

test("CLI refuses to republish a retained record that fails the link rules", async (t) => {
  const options = await fixture(t);
  const watermarkPath = path.join(options.root, "research/ingest/.watermark");
  const publicPath = path.join(options.root, "research/ingest/leads.json");
  await writeFile(watermarkPath, `${watermark}\n`);
  const leaked = record({ body: "no links" });
  leaked.source_links = { ...leaked.source_links, urls: ["https://api-docs.overseerr.dev/%60"] };
  const leakedText = `${JSON.stringify(buildLeads([leaked]).publicCatalog, null, 2)}\n`;
  await writeFile(publicPath, leakedText);
  options.fetchImpl = transport({ "/search/issues": () => searchResponse() });
  const consoleError = t.mock.method(console, "error", () => {});
  await assert.rejects(runCli(options), (error) => /^Invalid source_links$/u.test(error.message));
  assert.equal(consoleError.mock.calls.length, 2);
  assert.equal(consoleError.mock.calls[0].arguments[0], 'Research-watch refused link: "cordanaLLM/a#1: backtick in https://api-docs.overseerr.dev/%60"');
  assert.equal(await readFile(publicPath, "utf8"), leakedText);
  assert.equal(await readFile(watermarkPath, "utf8"), `${watermark}\n`);
  assert.ok((await readdir(path.dirname(publicPath))).every((file) => !file.endsWith(".tmp")));

  options.fetchImpl = transport({ "/search/issues": () => searchResponse([issue({ body: "`https://api-docs.overseerr.dev/`" })]) });
  assert.equal((await runCli({ ...options, args: ["--watermark", "2026-10-01T00:00:00Z"] })).exitCode, 0);
  const catalog = JSON.parse(await readFile(publicPath, "utf8"));
  assert.deepEqual(catalog.entries[0].origins[0].source_links.urls, ["https://api-docs.overseerr.dev/"]);
  assert.deepEqual(catalogLinkFindings(catalog), []);
});

test("CLI refuses a retained private record that fails the link rules without printing it", async (t) => {
  const options = await fixture(t);
  const publicPath = path.join(options.root, "research/ingest/leads.json");
  const privatePath = path.join(options.root, ".workingdir/ingest/private-leads.json");
  const watermarkPath = path.join(options.root, "research/ingest/.watermark");
  const retained = record({ node_id: "I_PRIVATE_NOT_FOR_STDERR", title: "Private title not for stderr" }, { visibility: "private" });
  retained.source_links = { ...retained.source_links, urls: ["https://example.org/bold**"] };
  const publicText = `${JSON.stringify(buildLeads([]).publicCatalog, null, 2)}\n`;
  const privateText = `${JSON.stringify(buildLeads([retained]).privateCatalog, null, 2)}\n`;
  const watermarkText = `${watermark}\n`;
  await mkdir(path.dirname(privatePath), { recursive: true });
  await writeFile(publicPath, publicText);
  await writeFile(privatePath, privateText);
  await writeFile(watermarkPath, watermarkText);
  options.fetchImpl = transport({
    "/search/issues": () => searchResponse(),
    "/repos/cordanaLLM/a": () => response({ id: 1, full_name: "cordanaLLM/a", visibility: "private" }),
  });
  const consoleError = t.mock.method(console, "error", () => {});
  const assertUnchanged = async () => {
    assert.equal(await readFile(publicPath, "utf8"), publicText);
    assert.equal(await readFile(privatePath, "utf8"), privateText);
    assert.equal(await readFile(watermarkPath, "utf8"), watermarkText);
    for (const directory of [path.dirname(publicPath), path.dirname(privatePath)]) {
      assert.ok((await readdir(directory)).every((file) => !file.endsWith(".tmp")));
    }
  };
  const assertPrivateDiagnostic = (calls) => {
    assert.equal(calls.length, 1);
    assert.equal(calls[0].arguments[0], "Research-watch refused private links: 1 (values withheld; see research/ingest/README.md)");
    for (const call of calls) {
      const line = String(call.arguments[0]);
      for (const secret of ["example.org", "cordanaLLM/a", retained.title, retained.node_id]) assert.ok(!line.includes(secret));
    }
  };
  await assert.rejects(runCli(options), (error) => error.message === "Invalid source_links");
  assertPrivateDiagnostic(consoleError.mock.calls);
  await assertUnchanged();

  const callsBeforeCheck = consoleError.mock.calls.length;
  await assert.rejects(runCli({ ...options, args: ["--check"] }), (error) => error.message === "Invalid source_links");
  assertPrivateDiagnostic(consoleError.mock.calls.slice(callsBeforeCheck));
  await assertUnchanged();

  retained.source_links = { ...retained.source_links, urls: ["https://example.org/ok"] };
  const cleanText = `${JSON.stringify(buildLeads([retained]).privateCatalog, null, 2)}\n`;
  await writeFile(privatePath, cleanText);
  assert.equal((await runCli(options)).exitCode, 0);
  assert.deepEqual(catalogLinkFindings(JSON.parse(await readFile(privatePath, "utf8"))), []);
});

test("CLI prints public refused links and only a count of private ones", async (t) => {
  const options = await fixture(t);
  const publicPath = path.join(options.root, "research/ingest/leads.json");
  const privatePath = path.join(options.root, ".workingdir/ingest/private-leads.json");
  const watermarkPath = path.join(options.root, "research/ingest/.watermark");
  const publicRecord = record({ node_id: "I_PUBLIC_INVALID", body: "no links" });
  publicRecord.source_links = { ...publicRecord.source_links, urls: ["https://api-docs.overseerr.dev/%60"] };
  const retainedPrivate = privateRecord("no links");
  retainedPrivate.source_links = { ...retainedPrivate.source_links, urls: ["https://private.example/hidden**"] };
  const retained = buildLeads([publicRecord, retainedPrivate]);
  const publicText = `${JSON.stringify(retained.publicCatalog, null, 2)}\n`;
  const privateText = `${JSON.stringify(retained.privateCatalog, null, 2)}\n`;
  const watermarkText = `${watermark}\n`;
  await mkdir(path.dirname(privatePath), { recursive: true });
  await writeFile(publicPath, publicText);
  await writeFile(privatePath, privateText);
  await writeFile(watermarkPath, watermarkText);
  options.fetchImpl = transport({
    "/search/issues": () => searchResponse(),
    "/repos/cordanaLLM/a": () => response({ id: 1, full_name: "cordanaLLM/a", visibility: "public" }),
    "/repos/secret-org/hidden": () => response({ id: 4, full_name: "secret-org/hidden", visibility: "private" }),
  });
  const consoleError = t.mock.method(console, "error", () => {});
  await assert.rejects(runCli(options), (error) => error.message === "Invalid source_links");
  const calls = consoleError.mock.calls.map((call) => call.arguments[0]);
  assert.equal(calls[0], 'Research-watch refused link: "cordanaLLM/a#1: backtick in https://api-docs.overseerr.dev/%60"');
  assert.equal(calls.at(-1), "Research-watch refused private links: 1 (values withheld; see research/ingest/README.md)");
  for (const line of calls) {
    assert.ok(!String(line).includes("private.example"));
    assert.ok(!String(line).includes("secret-org/hidden"));
  }
  assert.equal(await readFile(publicPath, "utf8"), publicText);
  assert.equal(await readFile(privatePath, "utf8"), privateText);
  assert.equal(await readFile(watermarkPath, "utf8"), watermarkText);
});

test("CLI drops refused URLs from fetched issues and names only 20 retained findings", async (t) => {
  const options = await fixture(t);
  const publicPath = path.join(options.root, "research/ingest/leads.json");
  const watermarkPath = path.join(options.root, "research/ingest/.watermark");
  await writeFile(watermarkPath, `${watermark}\n`);
  options.fetchImpl = transport({
    "/search/issues": () => searchResponse([issue({ body: "see https://example.org/a%60 and https://example.org/ok" })]),
  });
  assert.equal((await runCli(options)).exitCode, 0);
  const cleanCatalog = JSON.parse(await readFile(publicPath, "utf8"));
  assert.deepEqual(cleanCatalog.entries[0].origins[0].source_links.urls, ["https://example.org/ok"]);
  assert.deepEqual(catalogLinkFindings(cleanCatalog), []);

  const leakedRecords = Array.from({ length: 11 }, (_, index) => {
    const leaked = record({
      body: "no links",
      number: index + 1,
      node_id: `I_LEAK_${index + 1}`,
      html_url: `https://github.com/cordanaLLM/a/issues/${index + 1}`,
    });
    leaked.source_links = { ...leaked.source_links, urls: [`https://example.org/leak-${index + 1}%60`] };
    return leaked;
  });
  const leakedCatalog = buildLeads(leakedRecords).publicCatalog;
  assert.equal(catalogLinkFindings(leakedCatalog).length, 22);
  const leakedText = `${JSON.stringify(leakedCatalog, null, 2)}\n`;
  await writeFile(publicPath, leakedText);
  await writeFile(watermarkPath, `${watermark}\n`);
  options.fetchImpl = transport({ "/search/issues": () => searchResponse() });
  const consoleError = t.mock.method(console, "error", () => {});
  await assert.rejects(runCli(options), (error) => /^Invalid source_links$/u.test(error.message));
  assert.equal(consoleError.mock.calls.length, 21);
  assert.equal(consoleError.mock.calls.at(-1).arguments[0], "Research-watch refused links not shown: 2");
  assert.equal(await readFile(publicPath, "utf8"), leakedText);
  assert.equal(await readFile(watermarkPath, "utf8"), `${watermark}\n`);
});

test("CLI fails visibly after publication when the watermark cannot be advanced", async (t) => {
  for (const failure of ["symlink", "rename"]) {
    await t.test(failure, async (t) => {
      const options = await fixture(t);
      const watermarkPath = path.join(options.root, "research/ingest/.watermark");
      const target = path.join(options.root, "retained-watermark");
      await writeFile(target, `${watermark}\n`);
      options.fetchImpl = transport({ "/search/issues": async () => {
        if (failure === "symlink") await symlink(target, watermarkPath, "file");
        else await mkdir(watermarkPath);
        return searchResponse([issue()]);
      } });
      const result = await runCli(options);
      assert.equal(result.exitCode, 1);
      assert.match(result.message, /catalogs written, watermark not advanced/u);
      const catalog = JSON.parse(await readFile(path.join(options.root, "research/ingest/leads.json"), "utf8"));
      assert.equal(catalog.entries[0].origins[0].node_id, "I_PUBLIC_FIRST");
      assert.equal(await readFile(target, "utf8"), `${watermark}\n`);
      assert.ok((await readdir(path.dirname(watermarkPath))).every((file) => !file.endsWith(".tmp")));
    });
  }
});

test("CLI writes atomically, caches visibility, and check mode is non-mutating", async (t) => {
  const options = await fixture(t);
  let metadataCalls = 0;
  options.fetchImpl = transport({
    "/search/issues": () => searchResponse([issue(), issue({ number: 2, node_id: "I_SECOND", body: "Plain prose" })]),
    "/repos/cordanaLLM/a": () => { metadataCalls += 1; return response({ id: 1, full_name: "cordanaLLM/a", visibility: "public" }); },
  });
  const publicPath = path.join(options.root, "research/ingest/leads.json");
  const privatePath = path.join(options.root, ".workingdir/ingest/private-leads.json");
  assert.equal((await runCli({ ...options, args: ["--check"] })).exitCode, 1);
  assert.deepEqual(await readdir(path.dirname(publicPath)), ["owners.json"]);
  assert.equal((await runCli(options)).exitCode, 0);
  assert.equal(metadataCalls, 2);
  const before = await readFile(publicPath, "utf8");
  const hiddenBefore = await readFile(privatePath, "utf8");
  const watermarkPath = path.join(options.root, "research/ingest/.watermark");
  const watermarkBefore = await readFile(watermarkPath, "utf8");
  options.fetchImpl = transport({ "/search/issues": () => searchResponse() });
  const checkOptions = { ...options, fetchedAt: "2026-10-15T14:00:00Z", args: ["--check"] };
  assert.equal((await runCli(checkOptions)).exitCode, 0);
  assert.equal(await readFile(publicPath, "utf8"), before);
  assert.equal(await readFile(privatePath, "utf8"), hiddenBefore);
  assert.equal(await readFile(watermarkPath, "utf8"), watermarkBefore);
  options.fetchImpl = transport({ "/search/issues": () => searchResponse([issue({ title: "Changed title", updated_at: "2026-10-15T13:00:00Z" })]) });
  assert.equal((await runCli({ ...checkOptions, fetchImpl: options.fetchImpl })).exitCode, 1);
  assert.equal(await readFile(publicPath, "utf8"), before);
  assert.equal(await readFile(watermarkPath, "utf8"), watermarkBefore);
});

test("incremental CLI preserves previous closed records and rechecks private visibility", async (t) => {
  const options = await fixture(t);
  options.fetchImpl = transport({ "/search/issues": () => searchResponse([issue({ state: "closed", closed_at: instant })]) });
  await runCli(options);
  options.fetchImpl = transport({ "/search/issues": () => searchResponse(), "/repos/cordanaLLM/a": () => response({ id: 1, full_name: "cordanaLLM/a", visibility: "private" }) });
  await runCli({ ...options, args: ["--watermark", instant] });
  const publicCatalog = JSON.parse(await readFile(path.join(options.root, "research/ingest/leads.json"), "utf8"));
  const privateCatalog = JSON.parse(await readFile(path.join(options.root, ".workingdir/ingest/private-leads.json"), "utf8"));
  assert.equal(publicCatalog.entries.length, 0);
  assert.equal(privateCatalog.entries[0].origins[0].closed_at, instant);
  assert.equal(privateCatalog.entries[0].origins[0].visibility, "private");
});

test("CLI cap fallback discovers repositories absent from search results", async (t) => {
  const options = await fixture(t);
  const absent = issue({ node_id: "I_ABSENT", repository_url: "https://api.github.com/repos/cordanaLLM/absent", html_url: "https://github.com/cordanaLLM/absent/issues/1" });
  options.fetchImpl = transport({
    "/search/issues": () => searchResponse([issue()], 1001),
    "/user/repos": () => response([{ id: 1, full_name: "cordanaLLM/a" }]),
    "/orgs/cordanaLLM/repos": () => response([{ id: 5, full_name: "cordanaLLM/absent" }]),
    "/repos/cordanaLLM/a/issues": () => response([issue()]),
    "/repos/cordanaLLM/absent/issues": () => response([absent]),
    "/repos/cordanaLLM/absent": () => response({ id: 5, full_name: "cordanaLLM/absent", visibility: "public" }),
  });
  assert.equal((await runCli(options)).exitCode, 0);
  const catalog = JSON.parse(await readFile(path.join(options.root, "research/ingest/leads.json"), "utf8"));
  assert.deepEqual(catalog.entries[0].origins.map((origin) => origin.node_id), ["I_PUBLIC_FIRST", "I_ABSENT"]);
});

test("CLI rejects private path escapes, symlinks, malformed records and leaks without replacing files", async (t) => {
  const options = await fixture(t);
  await runCli(options);
  const publicPath = path.join(options.root, "research/ingest/leads.json");
  const privatePath = path.join(options.root, ".workingdir/ingest/private-leads.json");
  const before = await readFile(publicPath, "utf8");
  const privateBefore = await readFile(privatePath, "utf8");
  await assert.rejects(runCli({ ...options, args: ["--private-out", "research/ingest/private.json"] }), /private-out/u);
  options.fetchImpl = transport({ "/search/issues": () => searchResponse([issue({ node_id: null })]) });
  await assert.rejects(runCli(options), /node_id/u);
  const secret = issue({ node_id: "I_PRIVATE_SAME_TITLE", repository_url: "https://api.github.com/repos/secret/hidden", html_url: "https://github.com/secret/hidden/issues/1" });
  options.fetchImpl = transport({ "/search/issues": () => searchResponse([issue(), secret]), "/repos/secret/hidden": () => response({ id: 3, full_name: "secret/hidden", visibility: "private" }) });
  await assert.rejects(runCli(options), /Private origin leak/u);
  assert.equal(await readFile(publicPath, "utf8"), before);
  assert.equal(await readFile(privatePath, "utf8"), privateBefore);
  await symlink(path.join(options.root, "research"), path.join(options.root, ".workingdir/escape"), "junction");
  await assert.rejects(runCli({ ...options, args: ["--private-out", ".workingdir/escape/secret.json"] }), /Unsafe ingest output/u);
});

test("content duplicates remain flagged even when external links merge the entry", () => {
  const a = record();
  const b = record({ node_id: "I_LINKED_DUPLICATE", number: 2 });
  const { publicCatalog } = buildLeads([a, b]);
  assert.equal(publicCatalog.entries.length, 1);
  assert.equal(publicCatalog.entries[0].origins.length, 2);
  assert.deepEqual(publicCatalog.entries[0].content_duplicate_of, ["cordanaLLM/a#1", "cordanaLLM/a#2"]);
});

test("a staging/replacement failure retains both previous catalogs and cleans temporary files", async (t) => {
  const options = await fixture(t);
  await runCli(options);
  const publicPath = path.join(options.root, "research/ingest/leads.json");
  const privatePath = path.join(options.root, ".workingdir/ingest/private-leads.json");
  const before = await readFile(publicPath, "utf8");
  const privateBefore = await readFile(privatePath, "utf8");
  await mkdir(path.join(options.root, "research/ingest/occupied"));
  await assert.rejects(runCli({ ...options, args: ["--out", "research/ingest/occupied"] }));
  assert.equal(await readFile(publicPath, "utf8"), before);
  assert.equal(await readFile(privatePath, "utf8"), privateBefore);
  assert.ok((await readdir(path.dirname(publicPath))).every((file) => !file.endsWith(".tmp")));
  assert.ok((await readdir(path.dirname(privatePath))).every((file) => !file.endsWith(".tmp")));
});

test("26 separate queries also stop before dispatching a 26th search request", async () => {
  let calls = 0;
  await assert.rejects(searchAll({ queries: Array(26).fill("fixture"), fetchImpl: async () => { calls += 1; return searchResponse(); } }), /maximum 25/u);
  assert.equal(calls, 25);
});

test("successful CLI runs append metrics; check mode leaves the run log untouched", async (t) => {
  const options = await fixture(t);
  await runCli(options);
  const logPath = path.join(options.root, "research/ingest/runs.jsonl");
  const before = await readFile(logPath, "utf8");
  const metrics = JSON.parse(before);
  assert.equal(metrics.timestamp, instant);
  assert.equal(metrics.issues_inspected, 1);
  assert.equal(metrics.leads_count, 1);
  assert.equal(metrics.dedupe_count, 0);
  assert.deepEqual(metrics.errors, []);
  await runCli({ ...options, args: ["--check"] });
  assert.equal(await readFile(logPath, "utf8"), before);
  await runCli(options);
  assert.equal((await readFile(logPath, "utf8")).trim().split("\n").length, 2);
  await assert.rejects(runCli({ ...options, args: ["--out", "research/ingest/owners.json"] }), /ingest inputs/u);
});

test("HTTP response size is bounded and invalid JSON retains its cause", async () => {
  await assert.rejects(searchAll({ queries: ["fixture"], fetchImpl: async () => new Response("x".repeat(16 * 1024 * 1024 + 1)) }), (error) => /response size/u.test(errorChain(error)));
  await assert.rejects(searchAll({ queries: ["fixture"], fetchImpl: async () => new Response('{"items":[],"items":[]}') }), (error) => /repeats name/u.test(errorChain(error)));
});

// A moved repository answers 301 with its numeric API address. Under redirect "error" real fetch throws.
function moved(location, status = 301) {
  return (url, options) => {
    if (options.redirect === "error") throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    return new Response("{}", { status, headers: location === null ? {} : { location } });
  };
}

function recorded(overrides) {
  const calls = [];
  const inner = transport(overrides);
  return {
    calls,
    fetchImpl: async (input, options) => {
      const url = new URL(input);
      assert.equal(url.protocol, "https:");
      calls.push(`${url.host}${url.pathname} ${options.redirect}`);
      return inner(input, options);
    },
  };
}

test("the request recorder refuses an HTTP follow-up to the numeric address", async () => {
  const { fetchImpl } = recorded({ "/repositories/123": () => response({}) });
  const options = {
    method: "GET", redirect: "error", headers: { Authorization: "Bearer fixture-token" }, signal: AbortSignal.timeout(1000),
  };
  await assert.rejects(fetchImpl("http://api.github.com/repositories/123", options), { actual: "http:", expected: "https:" });
});

function retainedRequests(visibility, overrides = {}) {
  return recorded({
    "/search/issues": () => searchResponse(),
    "/repos/cordanaLLM/hidden": () => response({ id: 2, full_name: "cordanaLLM/hidden", visibility }),
    ...overrides,
  });
}

async function retainedFixture(t, publicIssues = [issue({ html_url: "https://github.com/cordanallm/a/issues/1" })]) {
  const options = await fixture(t);
  const hidden = issue({
    number: 7, node_id: "I_HIDDEN", title: "Confidential retained lead", body: "https://private.example/stored",
    repository_url: "https://api.github.com/repos/cordanaLLM/hidden",
    html_url: "https://github.com/cordanaLLM/hidden/issues/7",
  });
  const seed = retainedRequests("private", {
    "/search/issues": () => searchResponse([...publicIssues, hidden]),
  });
  assert.equal((await runCli({ ...options, fetchImpl: seed.fetchImpl })).exitCode, 0);
  const ingest = path.join(options.root, "research/ingest");
  const publicPath = path.join(ingest, "leads.json");
  const privatePath = path.join(options.root, ".workingdir/ingest/private-leads.json");
  return {
    hidden,
    publicPath,
    privatePath,
    options: { ...options, fetchedAt: "2026-10-15T14:00:00Z" },
    read: async () => ({
      publicText: await readFile(publicPath, "utf8"),
      privateText: await readFile(privatePath, "utf8"),
      watermark: await readFile(path.join(ingest, ".watermark"), "utf8"),
    }),
  };
}

async function changeStoredOrigin(file, changes) {
  const catalog = JSON.parse(await readFile(file, "utf8"));
  Object.assign(catalog.entries[0].origins[0], changes);
  await writeFile(file, JSON.stringify(catalog));
}

for (const promotion of [false, true]) {
  test(`only redacted listing text reaches the catalogs (${promotion ? "stored private node" : "new node"})`, async (t) => {
    const { options, hidden, read } = await retainedFixture(t, []);
    const candidate = { ...(promotion ? hidden : issue()), title: "private wording", body: "https://private.example/before" };
    const redacted = { ...candidate, title: "Redacted lead", body: "https://public.example/after" };
    const repo = new URL(candidate.repository_url).pathname;
    const { calls, fetchImpl } = retainedRequests(promotion ? "public" : "private", {
      "/search/issues": () => searchResponse([candidate]),
      [`${repo}/issues`]: (url) => {
        assert.equal(url.searchParams.get("since"), instant);
        return response([redacted]);
      },
    });
    assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
    const { publicText, privateText } = await read();
    const origins = JSON.parse(publicText).entries.flatMap((entry) => entry.origins);
    assert.deepEqual(origins.map((origin) => origin.title), [redacted.title]);
    assert.deepEqual(origins[0].source_links.urls, [redacted.body]);
    assert.equal(origins[0].content_hash, contentHash(redacted.title, redacted.body));
    for (const value of [candidate.title, candidate.body]) assert.ok(!(publicText + privateText).includes(value));
    if (promotion) assert.deepEqual(JSON.parse(privateText).entries, []);
    assert.deepEqual(calls, [
      "api.github.com/search/issues error", `api.github.com${repo} manual`,
      `api.github.com${repo}/issues error`,
      ...(promotion ? [] : ["api.github.com/repos/cordanaLLM/hidden manual"]),
    ]);
  });
}

test("a repository private only during the public listing cannot supply private wording", async (t) => {
  const { options, read } = await retainedFixture(t, []);
  const before = await read();
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue()]),
    "/repos/cordanaLLM/a/issues": (_, request) => new Headers(request.headers).has("Authorization")
      ? response([issue({ title: "Private wording" })]) : response({}, 404),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), (error) => /HTTP 404/u.test(errorChain(error)));
  assert.deepEqual(await read(), before);
});

test("an anonymous reset beyond 300 seconds stops without a token retry", async (t) => {
  const { options, read } = await retainedFixture(t, []);
  const before = await read();
  const { calls, fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue()]),
    "/repos/cordanaLLM/a/issues": (_, request) => new Headers(request.headers).has("Authorization")
      ? response([issue()]) : response({}, 403, { "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 600) }),
  });
  const sleep = async () => assert.fail("unexpected retry");
  await assert.rejects(runCli({ ...options, fetchImpl, sleep }), (error) => /exceeds 300 seconds/u.test(errorChain(error)));
  assert.deepEqual(calls.filter((call) => call.includes("/a/issues")), ["api.github.com/repos/cordanaLLM/a/issues error"]);
  assert.deepEqual(await read(), before);
});

test("metadata without a visibility field cannot publish the first read", async (t) => {
  const { options, read } = await retainedFixture(t);
  const before = await read();
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue({ title: "private wording" })]),
    "/repos/cordanaLLM/a": () => response({ id: 1, full_name: "cordanaLLM/a", private: false }),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid repository.visibility" });
  assert.deepEqual(await read(), before);
});

test("a listing from another repository rejects before writing", async (t) => {
  const { options, hidden, read } = await retainedFixture(t);
  const before = await read();
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue()]),
    "/repos/cordanaLLM/a/issues": () => response([hidden]),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid issue.repository_url" });
  assert.deepEqual(await read(), before);
});

test("an empty public listing drops new candidates and leaves stored public text intact", async (t) => {
  const { options, read } = await retainedFixture(t);
  const before = await read();
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue({ title: "Changed" }), issue({ number: 2, node_id: "I_NEW" })]),
    "/repos/cordanaLLM/a/issues": () => response([]),
  });
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  assert.equal((await read()).publicText, before.publicText);
});

for (const visibility of ["private", "internal"]) {
  test(`a ${visibility} repository keeps the first read without listing`, async (t) => {
    const { options, hidden, read } = await retainedFixture(t, []);
    const fresh = { ...hidden, title: "First read", updated_at: options.fetchedAt };
    const { calls, fetchImpl } = retainedRequests(visibility, { "/search/issues": () => searchResponse([fresh]) });
    assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
    assert.deepEqual(calls, ["api.github.com/search/issues error", "api.github.com/repos/cordanaLLM/hidden manual"]);
    const { publicText, privateText } = await read();
    assert.deepEqual(JSON.parse(publicText).entries, []);
    const origin = JSON.parse(privateText).entries[0].origins[0];
    assert.equal(origin.title, fresh.title);
    assert.equal(origin.visibility, visibility);
  });
}

async function movedVisibilityFixture(t, freshVisibility, retainedVisibility, fullName = "new/r", oldName = "old/r") {
  const stored = issue({ number: 2, node_id: "I_OLD", title: "Stored lead" });
  const { options, publicPath, read } = await retainedFixture(t, [stored]);
  await changeStoredOrigin(publicPath, { stable_key: `${oldName}#2`, url: `https://github.com/${oldName}/issues/2` });
  const fresh = issue({ repository_url: "https://api.github.com/repos/new/r", html_url: "https://github.com/new/r/issues/1" });
  const { calls, fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([fresh]),
    "/repos/new/r": () => response({ id: 123, full_name: "new/r", visibility: freshVisibility }),
    "/repos/new/r/issues": () => response([fresh]),
    [`/repos/${oldName}`]: moved("https://api.github.com/repositories/123"),
    "/repositories/123": () => response({ id: 123, full_name: fullName, visibility: retainedVisibility }),
  });
  return { options: { ...options, fetchImpl }, calls, read };
}

test("a rename after the public listing cannot hide a visibility change for the same repository id", async (t) => {
  const { options, calls, read } = await movedVisibilityFixture(t, "public", "private", "new/moved", "NEW/R");
  const before = await read();
  await assert.rejects(runCli(options), { message: "Invalid repository visibility changed" });
  assert.deepEqual(calls.slice(2, 5), [
    "api.github.com/repos/new/r/issues error", "api.github.com/repos/NEW/R manual", "api.github.com/repositories/123 error",
  ]);
  assert.deepEqual(await read(), before);
});

test("a rename after the public listing keeps both issues when the same repository id stays public", async (t) => {
  const { options, read } = await movedVisibilityFixture(t, "public", "public", "new/moved", "NEW/R");
  assert.equal((await runCli(options)).exitCode, 0);
  const origins = JSON.parse((await read()).publicText).entries.flatMap((entry) => entry.origins);
  assert.deepEqual(origins.map((origin) => origin.stable_key), ["new/moved#2", "new/r#1"]);
});

for (const name of ["new/r", "New/R"]) {
  test(`retained metadata resolving to private ${name} after a public listing rejects before writing`, async (t) => {
    const { options, calls, read } = await movedVisibilityFixture(t, "public", "private", name);
    const before = await read();
    await assert.rejects(runCli(options), { message: "Invalid repository visibility changed" });
    assert.ok(calls.includes("api.github.com/repos/new/r/issues error"));
    assert.equal(calls.at(-1), "api.github.com/repositories/123 error");
    assert.deepEqual(await read(), before);
  });
}

for (const visibility of ["public", "private"]) {
  test(`fresh and retained aliases both resolving to ${visibility} keep both issues`, async (t) => {
    const { options, read } = await movedVisibilityFixture(t, visibility, visibility);
    assert.equal((await runCli(options)).exitCode, 0);
    const { publicText, privateText } = await read();
    const catalog = JSON.parse(visibility === "public" ? publicText : privateText);
    const origins = catalog.entries.flatMap((entry) => entry.origins).filter((origin) => origin.stable_key.startsWith("new/r#"));
    assert.deepEqual(origins.map((origin) => origin.stable_key), ["new/r#1", "new/r#2"]);
    if (visibility === "private") assert.deepEqual(JSON.parse(publicText).entries, []);
  });
}

test("fresh aliases cannot disagree between private and internal visibility", async (t) => {
  const { options, hidden, read } = await retainedFixture(t, []);
  const before = await read();
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue(), hidden]),
    "/repos/cordanaLLM/a": () => response({ id: 2, full_name: "cordanaLLM/hidden", visibility: "internal" }),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid repository visibility changed" });
  assert.deepEqual(await read(), before);
});

test("aliases share one public listing which can add issues missed by search", async (t) => {
  const { options, read } = await retainedFixture(t, []);
  const alias = issue({ repository_url: "https://api.github.com/repos/old/a" });
  const listed = issue({ node_id: "I_LISTED", repository_url: "https://api.github.com/repos/CordanaLLM/A" });
  const { calls, fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([alias, issue()]),
    "/repos/old/a": () => response({ id: 1, full_name: "cordanaLLM/a", visibility: "public" }),
    "/repos/cordanaLLM/a/issues": () => response([listed]),
  });
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  assert.equal(calls.filter((call) => call.endsWith("/issues error") && call.includes("/repos/")).length, 1);
  const origins = JSON.parse((await read()).publicText).entries.flatMap((entry) => entry.origins);
  assert.deepEqual(origins.map((origin) => origin.node_id), [listed.node_id]);
});

function inventoryRequests(lastPageSize, promotedId, capped = false) {
  const candidates = [];
  const repositories = [];
  const routes = {
    "/search/issues": () => searchResponse(candidates, capped ? 1001 : candidates.length),
    "/user/repos": () => response(repositories),
    "/orgs/cordanaLLM/repos": () => response([]),
  };
  // 20 * 4900 + 1900 copies before the final partial page.
  for (let index = 0; index < 21; index += 1) {
    const name = `cordanaLLM/r${index}`;
    const item = issue({
      node_id: index === 0 ? promotedId : `I_${index}`, body: "", repository_url: `https://api.github.com/repos/${name}`,
    });
    candidates.push(item);
    repositories.push({ id: index + 10, full_name: name });
    let metadataRead = false;
    routes[`/repos/${name}`] = () => {
      metadataRead = true;
      return response({ id: index + 10, full_name: name, visibility: "public" });
    };
    routes[`/repos/${name}/issues`] = (url) => {
      if (capped && metadataRead) return response(index === 0 ? [item] : []);
      const offset = (Number(url.searchParams.get("page")) - 1) * 100;
      const remaining = (index === 20 ? 1900 + lastPageSize : 4900) - offset;
      return { ok: true, json: async () => Array(Math.min(100, remaining)).fill(item) };
    };
  }
  return retainedRequests("private", routes);
}

test("the issue inventory limit counts candidates and public listings together", async (t) => {
  const { options, hidden, read } = await retainedFixture(t, []);
  const before = await read();
  const { fetchImpl } = inventoryRequests(80, hidden.node_id); // 21 candidates + 99,980 listed.
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid issue inventory limit" });
  assert.deepEqual(await read(), before);
});

for (const lastPageSize of [80, 79]) {
  test(`capped search copies count towards the inventory limit during ${lastPageSize === 80 ? "fallback" : "public listing"}`, async (t) => {
    const { options, hidden, read } = await retainedFixture(t, []);
    const before = await read();
    // 21 search copies + 99,980 or 99,979 fallback copies + one public copy.
    const { calls, fetchImpl } = inventoryRequests(lastPageSize, hidden.node_id, true);
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid issue inventory limit" });
    assert.equal(calls.some((call) => call.endsWith(" manual")), lastPageSize === 79);
    assert.deepEqual(await read(), before);
  });
}

test("the record limit counts retained records and replacement listings before promotion", async (t) => {
  const stored = Array.from({ length: 21 }, (_, index) => issue({ number: index + 1, node_id: `I_STORED_${index}` }));
  const { options, hidden, read } = await retainedFixture(t, stored);
  const before = await read();
  const { fetchImpl } = inventoryRequests(79, hidden.node_id); // 22 stored + 99,979 listed, with 100,000 raw copies.
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid records" });
  assert.deepEqual(await read(), before);
});

function cappedRequests({ discovery = {}, orgRepos = [], metadata = {}, search = [issue()], routes = {} } = {}) {
  const repo = { id: 1, full_name: "cordanaLLM/a" };
  return retainedRequests("private", {
    "/search/issues": () => searchResponse(search, 1001),
    "/user/repos": () => response([{ ...repo, ...discovery }]),
    "/orgs/cordanaLLM/repos": () => response(orgRepos),
    "/repos/cordanaLLM/a/issues": () => response([issue()]),
    "/repos/cordanaLLM/a": () => response({ ...repo, visibility: "public", ...metadata }),
    ...routes,
  });
}

for (const [source, input, lastRequest] of [
  ["discovery and metadata", { discovery: { visibility: "private" } }],
  ["case-folded name with a different id", {
    discovery: { visibility: "private" }, metadata: { id: 9, full_name: "CordanaLLM/A" },
    routes: { "/repos/CordanaLLM/A/issues": () => response([issue()]) },
  }],
  ["discovery and retained metadata after a rename", {
    orgRepos: [{ id: 2, full_name: "cordanaLLM/old", visibility: "public" }],
    routes: { "/repos/cordanaLLM/old/issues": () => response([]) },
  }],
  ["duplicate discovery before deduplication", {
    discovery: { visibility: "private" }, orgRepos: [{ id: 1, full_name: "cordanaLLM/a", visibility: "public" }],
  }, "api.github.com/orgs/cordanaLLM/repos error"],
]) {
  test(`conflicting visibility in ${source} rejects before writing`, async (t) => {
    const { options, read } = await retainedFixture(t, []);
    const before = await read();
    const { calls, fetchImpl } = cappedRequests(input);
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid repository visibility changed" });
    if (lastRequest) assert.equal(calls.at(-1), lastRequest);
    assert.deepEqual(await read(), before);
  });
}

for (const visibility of [undefined, "private"]) {
  test(`discovery with ${visibility ?? "no"} visibility accepts compatible metadata`, async (t) => {
    const { options, read } = await retainedFixture(t, []);
    const { fetchImpl } = cappedRequests({
      discovery: { visibility }, metadata: { visibility: visibility ?? "public" },
      orgRepos: [{ id: 1, full_name: "outside/a", visibility: "internal" }],
    });
    assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
    const { publicText, privateText } = await read();
    const catalog = JSON.parse(visibility === "private" ? privateText : publicText);
    assert.ok(catalog.entries.some((entry) => entry.origins.some((origin) => origin.node_id === issue().node_id)));
    if (visibility === "private") assert.deepEqual(JSON.parse(publicText).entries, []);
  });
}

for (const source of ["discovery", "metadata"]) {
  for (const id of [null, 0, "1", Number.MAX_SAFE_INTEGER + 1]) {
    test(`${source} rejects repository id ${JSON.stringify(id)}`, async (t) => {
      const { options, read } = await retainedFixture(t, []);
      const before = await read();
      const { fetchImpl } = cappedRequests({ [source]: { id } });
      await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid repository.id" });
      assert.deepEqual(await read(), before);
    });
  }
}

test("discovery rejects an explicit null visibility", async (t) => {
  const { options, read } = await retainedFixture(t, []);
  const before = await read();
  const { fetchImpl } = cappedRequests({ discovery: { visibility: null } });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid repository.visibility" });
  assert.deepEqual(await read(), before);
});

function searchOnlyRequests(visibility, title, nodeId = "I_SEARCH_ONLY") {
  const repo = { id: 8, full_name: "cordanaLLM/p" };
  const copy = issue({
    node_id: nodeId, title, body: "https://example.org/discarded",
    repository_url: "https://api.github.com/repos/cordanaLLM/p", html_url: "https://github.com/cordanaLLM/p/issues/1",
  });
  return cappedRequests({
    search: [copy], orgRepos: [repo],
    routes: {
      "/repos/cordanaLLM/p/issues": () => response([]),
      "/repos/cordanaLLM/p": () => response({ ...repo, visibility }),
    },
  });
}

for (const visibility of ["private", "internal"]) {
  test(`search-only titles stay protected when fallback omits the node (visibility ${visibility})`, async (t) => {
    const { options, read } = await retainedFixture(t, []);
    const before = await read();
    const { calls, fetchImpl } = searchOnlyRequests(visibility, issue().title);
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("title") });
    assert.ok(calls.includes("api.github.com/repos/cordanaLLM/p manual"));
    assert.deepEqual(await read(), before);
  });
}

for (const [visibility, title, nodeId] of [
  ["public", issue().title, "I_SEARCH_ONLY"],
  ["private", "Discarded private wording", "I_SEARCH_ONLY"],
  ["private", "Before promotion", issue().node_id],
]) {
  test(`a search-only ${visibility} copy of ${nodeId} stays out of the catalogs`, async (t) => {
    const { options, read } = await retainedFixture(t, []);
    const { fetchImpl } = searchOnlyRequests(visibility, title, nodeId);
    assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
    const after = await read();
    const origins = JSON.parse(after.publicText).entries.flatMap((entry) => entry.origins);
    assert.deepEqual(origins.map((origin) => origin.title), [issue().title]);
    const log = await readFile(path.join(options.root, "research/ingest/runs.jsonl"), "utf8");
    const written = after.publicText + after.privateText + after.watermark + log;
    for (const value of ["I_SEARCH_ONLY", "https://example.org/discarded", "cordanaLLM/p#1"]) assert.ok(!written.includes(value));
    if (visibility === "private") assert.ok(!written.includes(title));
  });
}

function oldSearchCopy() {
  return issue({
    node_id: "I_MOVED", number: 7, title: "Before transfer", body: "",
    repository_url: "https://api.github.com/repos/old/r", html_url: "https://github.com/old/r/issues/7",
  });
}

for (const [field, overrides] of [
  ["url", { body: "https://github.com/new/r/issues/7" }],
  ["stable_key", { title: "See new/r#7" }],
]) {
  test(`a search-only private copy protects its redirected ${field} before writing`, async (t) => {
    const { options, read } = await retainedFixture(t, []);
    const before = await read();
    const { fetchImpl } = cappedRequests({
      search: [oldSearchCopy()],
      routes: {
        "/repos/cordanaLLM/a/issues": () => response([issue(overrides)]),
        "/repos/old/r": moved("https://api.github.com/repositories/123"),
        "/repositories/123": () => response({ id: 123, full_name: "new/r", visibility: "private" }),
      },
    });
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage(field) });
    assert.deepEqual(await read(), before);
  });
}

async function assertUnwritten({ options, read }, message) {
  const log = path.join(options.root, "research/ingest/runs.jsonl");
  const previousLog = await readFile(log, "utf8");
  const before = await read();
  await assert.rejects(runCli(options), { message });
  assert.deepEqual(await read(), before);
  assert.equal(await readFile(log, "utf8"), previousLog);
}

for (const [field, value] of [
  ["stable_key", "!lab/p#7"],
  ["url", "https://github.com/!lab/p/issues/7"],
]) {
  test(`a malformed stored private ${field} stops before any write`, async (t) => {
    const { options, privatePath, read } = await retainedFixture(t);
    await changeStoredOrigin(privatePath, { [field]: value });
    const { fetchImpl } = retainedRequests("private", {
      "/repos/!lab/p": () => response({ id: 2, full_name: "lab/p", visibility: "private" }),
    });
    await assertUnwritten({ options: { ...options, fetchImpl }, read }, `Invalid private ${field}`);
  });
}

test("--check identifies the public lead containing a private node id without writing", async (t) => {
  const { options, hidden, read } = await retainedFixture(t, []);
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue({ title: `See ${hidden.node_id}` })]),
  });
  await assertUnwritten({ options: { ...options, args: ["--check"], fetchImpl }, read }, leakMessage("node_id"));
});

async function privateAliasFixture(t, source, overrides, retainedName = "OLD/R", retainedId = 123) {
  const { options, privatePath, read } = await retainedFixture(t, []);
  await changeStoredOrigin(privatePath, { stable_key: `${retainedName}#8`, url: `https://github.com/${retainedName}/issues/8` });
  const routes = {
    "/repos/old/r": () => response({ id: 123, full_name: "old/r", visibility: "private" }),
    [`/repos/${retainedName}`]: () => response({ id: retainedId, full_name: "new/r", visibility: "private" }),
    "/repos/cordanaLLM/a/issues": () => response([issue(overrides)]),
  };
  const { calls, fetchImpl } = source === "search"
    ? cappedRequests({ search: [oldSearchCopy()], routes })
    : retainedRequests("private", { ...routes, "/search/issues": () => searchResponse([issue(), oldSearchCopy()]) });
  return { options: { ...options, fetchImpl }, calls, read };
}

for (const source of ["search", "fresh"]) {
  for (const [field, overrides] of [
    ["url", { body: "https://github.com/new/r/issues/7" }],
    ["stable_key", { title: "See New/R#7" }],
  ]) {
    test(`a private ${source} copy protects its ${field} under a later metadata name`, async (t) => {
      const run = await privateAliasFixture(t, source, overrides);
      await assertUnwritten(run, leakMessage(field));
      assert.deepEqual(run.calls.filter((call) => /\/old\/r manual$/iu.test(call)), [
        "api.github.com/repos/old/r manual", "api.github.com/repos/OLD/R manual",
      ]);
    });
  }
}

test("the name requested for a different issue is also a private repository alias", async (t) => {
  const run = await privateAliasFixture(t, "search", { title: "See prior/r#7" }, "prior/r");
  await assertUnwritten(run, leakMessage("stable_key"));
});

async function nestedAliasFixture(t, { listed = {}, ...input }) {
  const { options, privatePath, read } = await retainedFixture(t, []);
  await changeStoredOrigin(privatePath, { stable_key: "lab/a#7", url: "https://github.com/lab/a/issues/7" });
  const { calls, fetchImpl } = cappedRequests({
    ...input,
    routes: {
      "/repos/lab/a": () => response({ id: 123, full_name: "lab/a", visibility: "private" }),
      "/repos/cordanaLLM/a/issues": () => response([issue({ title: "lab/moved#7", ...listed })]),
    },
  });
  return { options: { ...options, fetchImpl }, calls, read };
}

const nestedAlias = { id: 123, full_name: "lab/moved" };
for (const [source, input] of [
  ["metadata", { metadata: { parent: nestedAlias } }],
  ["issue search", { search: [issue({ repository: nestedAlias })] }],
  ["repository listing", { discovery: { template_repository: nestedAlias } }],
  ["issue listing", { listed: { repository: nestedAlias } }],
]) {
  test(`a name nested only in ${source} protects retained private lab/a#7`, async (t) => {
    await assertUnwritten(await nestedAliasFixture(t, input), leakMessage("stable_key"));
  });
}

test("a nested repository with a different id adds no visibility constraint or issue listing", async (t) => {
  const { options, calls, read } = await nestedAliasFixture(t, {
    discovery: {
      parent: { ...nestedAlias, id: 1, visibility: "private" },
      source: { id: 1, full_name: "cordanaLLM/other", visibility: "private" },
    },
  });
  assert.equal((await runCli(options)).exitCode, 0);
  assert.ok(calls.every((call) => !/\/repos\/(lab\/moved|cordanaLLM\/other)/u.test(call)));
  assert.match((await read()).publicText, /lab\/moved#7/u);
});

test("malformed nested repository identities supply no aliases", async (t) => {
  const invalid = [0, -1, 1.5, "123", Number.MAX_SAFE_INTEGER + 1].flatMap((id) => [
    { id, full_name: "lab/a" }, { id, full_name: "lab/moved" },
  ]);
  invalid.push({ id: 123, full_name: ["lab/moved"] }, { id: 123, full_name: "lab/moved/extra" });
  const { options, read } = await nestedAliasFixture(t, { metadata: { related: invalid } });
  // Only lab/a counts for each of the stored and normalised copies.
  assert.equal((await runCli({ ...options, privateOriginLimit: 2 })).exitCode, 0);
  assert.match((await read()).publicText, /lab\/moved#7/u);
});

test("repository JSON in an issue body supplies no names", async (t) => {
  const { options, read } = await nestedAliasFixture(t, { listed: { body: JSON.stringify(nestedAlias) } });
  assert.equal((await runCli(options)).exitCode, 0);
  assert.match((await read()).publicText, /lab\/moved#7/u);
});

test("the response walk counts the root and every nested value per response", async (t) => {
  const { options, read } = await retainedFixture(t, []);
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => response({ items: [], total_count: 0, incomplete_results: false, extra: [null] }),
  });
  const before = await read();
  await assert.rejects(runCli({ ...options, fetchImpl, responseValueLimit: 5 }),
    (error) => errorChain(error) === "GitHub read failed Invalid GitHub response value limit");
  assert.deepEqual(await read(), before);
  assert.equal((await runCli({ ...options, fetchImpl, responseValueLimit: 6 })).exitCode, 0);
});

async function outsideAliasFixture(t, title, outside = {}) {
  const { options, read } = await retainedFixture(t, []);
  const { calls, fetchImpl } = cappedRequests({
    discovery: { id: 123, full_name: "outside/r", ...outside },
    orgRepos: [{ id: 1, full_name: "cordanaLLM/a" }],
    routes: {
      "/repos/cordanaLLM/hidden": () => response({ id: 123, full_name: "new/r", visibility: "private" }),
      "/repos/cordanaLLM/a/issues": () => response([issue({ title })]),
    },
  });
  return { options: { ...options, fetchImpl }, calls, read };
}

test("an out-of-scope listing name protects retained private #7 after a rename", async (t) => {
  const run = await outsideAliasFixture(t, "outside/r#7");
  await assertUnwritten(run, leakMessage("stable_key"));
  assert.ok(run.calls.includes("api.github.com/repos/cordanaLLM/hidden manual"));
});

for (const visibility of [undefined, "public"]) {
  test(`out-of-scope discovery with ${visibility ?? "no"} visibility adds no issue listing or visibility constraint`, async (t) => {
    const { options, calls, read } = await outsideAliasFixture(t, "outside/r#70", { visibility });
    assert.equal((await runCli(options)).exitCode, 0);
    assert.ok(calls.every((call) => !call.includes("/repos/outside/r")));
    assert.match((await read()).publicText, /outside\/r#70/u);
  });
}

test("out-of-scope discovery rejects an invalid repository id before writing", async (t) => {
  await assertUnwritten(await outsideAliasFixture(t, "Public lead", { id: 0 }), "Invalid repository.id");
});

test("only the stored copy retains #7 under a name seen solely in discovery without visibility", async (t) => {
  const { options, hidden, read } = await retainedFixture(t, []);
  const replacement = { ...hidden, number: 9, html_url: "https://github.com/cordanaLLM/hidden/issues/9" };
  const { fetchImpl } = cappedRequests({
    orgRepos: [{ id: 2, full_name: "cordanaLLM/hidden" }, { id: 2, full_name: "cordanaLLM/prior" }],
    routes: {
      "/repos/cordanaLLM/prior/issues": () => response([]),
      "/repos/cordanaLLM/hidden/issues": () => response([replacement]),
      "/repos/cordanaLLM/a/issues": () => response([issue({ body: "https://github.com/cordanaLLM/prior/issues/7" })]),
    },
  });
  await assertUnwritten({ options: { ...options, fetchImpl }, read }, leakMessage("url"));
});

test("different private repository ids do not exchange names", async (t) => {
  const { options, read } = await privateAliasFixture(t, "search", { title: "See new/r#7 and old/r#8" }, "other/r", 456);
  assert.equal((await runCli(options)).exitCode, 0);
  assert.match((await read()).publicText, /See new\/r#7 and old\/r#8/u);
});

test("the private origin limit counts distinct names per copy across stored, normalized and raw issues", async (t) => {
  const run = await privateAliasFixture(t, "search", {});
  // Two case-folded names for each of stored #8, normalized #8 and search-only #7.
  await assertUnwritten({ ...run, options: { ...run.options, privateOriginLimit: 5 } }, "Invalid private origin limit");
  assert.equal((await runCli({ ...run.options, privateOriginLimit: 6 })).exitCode, 0);
});

async function cappedTransferFixture(t, visibility, publicIssue = issue()) {
  const { options, read } = await retainedFixture(t, []);
  const owners = JSON.parse(ownersText);
  owners.owners.push({ kind: "org", login: "new" });
  await writeFile(path.join(options.root, "research/ingest/owners.json"), JSON.stringify(owners));
  const repo = { id: 123, full_name: "new/r", visibility };
  const fresh = {
    ...oldSearchCopy(), number: 9, title: "After transfer",
    repository_url: "https://api.github.com/repos/new/r", html_url: "https://github.com/new/r/issues/9",
  };
  const { calls, fetchImpl } = cappedRequests({
    search: [oldSearchCopy()],
    routes: {
      "/orgs/new/repos": () => response([repo]),
      "/repos/cordanaLLM/a/issues": () => response([publicIssue]),
      "/repos/new/r/issues": () => response([fresh]),
      "/repos/new/r": () => response(repo),
      "/repos/old/r": () => response({}, 404),
    },
  });
  return { options: { ...options, fetchImpl }, calls, read };
}

for (const visibility of ["public", "private"]) {
  test(`a ${visibility} transfer in fallback skips the old 404 name and publishes the node once`, async (t) => {
    const { options, calls, read } = await cappedTransferFixture(t, visibility);
    assert.equal((await runCli(options)).exitCode, 0);
    assert.ok(calls.every((call) => !call.includes("/repos/old/r")));
    assert.equal(calls.filter((call) => call.includes("/repos/new/r/issues")).length, visibility === "public" ? 2 : 1);
    const { publicText, privateText } = await read();
    const keys = (text) => JSON.parse(text).entries.flatMap((entry) => entry.origins)
      .filter((origin) => origin.node_id === "I_MOVED").map((origin) => origin.stable_key);
    assert.deepEqual(keys(publicText), visibility === "public" ? ["new/r#9"] : []);
    assert.deepEqual(keys(privateText), visibility === "private" ? ["new/r#9"] : []);
  });
}

test("a private fallback transfer still protects the old search URL without a metadata read", async (t) => {
  const { options, calls, read } = await cappedTransferFixture(t, "private", issue({ body: oldSearchCopy().html_url }));
  const before = await read();
  await assert.rejects(runCli(options), { message: leakMessage("url") });
  assert.ok(calls.every((call) => !call.includes("/repos/old/r")));
  assert.deepEqual(await read(), before);
});

test("a search-only node with a 404 repository stops before writing", async (t) => {
  const { options, read } = await retainedFixture(t, []);
  const before = await read();
  const log = path.join(options.root, "research/ingest/runs.jsonl");
  const previousLog = await readFile(log, "utf8");
  const { calls, fetchImpl } = cappedRequests({
    search: [oldSearchCopy()], routes: { "/repos/old/r": () => response({}, 404) },
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), (error) => /HTTP 404/u.test(errorChain(error)));
  assert.equal(calls.at(-1), "api.github.com/repos/old/r manual");
  assert.deepEqual(await read(), before);
  assert.equal(await readFile(log, "utf8"), previousLog);
});

function cappedTitleRequests(hidden, nodeId) {
  const title = "Private wording before fallback";
  let listings = 0;
  return retainedRequests("private", {
    "/search/issues": () => searchResponse([{ ...hidden, node_id: nodeId, title }], 1001),
    "/user/repos": () => response([{ id: 1, full_name: "cordanaLLM/a" }, { id: 2, full_name: "cordanaLLM/hidden" }]),
    "/orgs/cordanaLLM/repos": () => response([]),
    "/repos/cordanaLLM/hidden/issues": () => response([{ ...hidden, title: "Changed wording" }]),
    "/repos/cordanaLLM/a/issues": () => response([++listings === 1 ? issue() : issue({ title: `See ${title}` })]),
  });
}

test("a private title seen only in capped search cannot appear in the public listing", async (t) => {
  const { options, hidden, read } = await retainedFixture(t, []);
  const before = await read();
  const { fetchImpl } = cappedTitleRequests(hidden, hidden.node_id);
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("title") });
  assert.deepEqual(await read(), before);
});

for (const nodeId of [null, undefined, "", 42]) {
  test(`capped search rejects node_id ${JSON.stringify(nodeId)} before fallback can discard private wording`, async (t) => {
    const { options, hidden, read } = await retainedFixture(t, []);
    const before = await read();
    const { fetchImpl } = cappedTitleRequests(hidden, nodeId);
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid issue.node_id" });
    assert.deepEqual(await read(), before);
  });
}

for (const source of ["fallback", "public listing"]) {
  test(`a null node_id in the ${source} rejects before writing`, async (t) => {
    const { options, read } = await retainedFixture(t, []);
    const before = await read();
    const { fetchImpl } = retainedRequests("private", {
      "/search/issues": () => searchResponse([issue()], 1001),
      "/user/repos": () => response([{ id: 1, full_name: "cordanaLLM/a" }]),
      "/orgs/cordanaLLM/repos": () => response([]),
      "/repos/cordanaLLM/a/issues": (_, request) => {
        const listing = new Headers(request.headers).has("Authorization") ? "fallback" : "public listing";
        return response([listing === source ? issue({ node_id: null }) : issue()]);
      },
    });
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid issue.node_id" });
    assert.deepEqual(await read(), before);
  });
}

test("issues_inspected counts distinct nodes across capped search, fallback and public listing", async (t) => {
  const options = await fixture(t);
  let listings = 0;
  const fetchImpl = transport({
    "/search/issues": () => searchResponse([issue(), issue({ node_id: "I_SEARCH_ONLY", number: 2 })], 1001),
    "/user/repos": () => response([{ id: 1, full_name: "cordanaLLM/a" }]),
    "/orgs/cordanaLLM/repos": () => response([]),
    "/repos/cordanaLLM/a/issues": () => response([issue(), ++listings === 1
      ? issue({ node_id: "I_FALLBACK_ONLY", number: 3 }) : issue({ node_id: "I_LISTED_ONLY", number: 4 })]),
  });
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  const metrics = JSON.parse(await readFile(path.join(options.root, "research/ingest/runs.jsonl"), "utf8"));
  assert.equal(metrics.issues_inspected, 4);
});

test("a discarded search title still guards a node that remains private", async (t) => {
  const { options, hidden, read } = await retainedFixture(t);
  const before = await read();
  const candidate = { ...hidden, title: "Unlisted wording" };
  const { fetchImpl } = retainedRequests("public", {
    "/search/issues": () => searchResponse([issue(), candidate]),
    "/repos/cordanaLLM/a/issues": () => response([issue({ title: `See ${candidate.title}` })]),
    "/repos/cordanaLLM/hidden/issues": () => response([]),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("title") });
  assert.deepEqual(await read(), before);
});

test("public repository metadata alone keeps a retained private issue private without an issue read", async (t) => {
  const { options, hidden, read } = await retainedFixture(t);
  const { calls, fetchImpl } = retainedRequests("public", {
    "/repos/cordanaLLM/hidden/issues/7": () => response({ node_id: hidden.node_id }),
  });
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  const { publicText, privateText } = await read();
  for (const value of [hidden.title, hidden.html_url, hidden.node_id]) assert.ok(!publicText.includes(value));
  const retained = JSON.parse(privateText).entries[0].origins[0];
  assert.equal(retained.node_id, hidden.node_id);
  assert.equal(retained.visibility, "private");
  assert.ok(calls.every((call) => !call.includes("/issues/")));
});

for (const source of ["search only", "listing only"]) {
  test(`mixed visibility rejects when the public copy appears in ${source}`, async (t) => {
    const { options, hidden, read } = await retainedFixture(t, []);
    const before = await read();
    const publicCopy = issue({ node_id: hidden.node_id });
    const { fetchImpl } = retainedRequests("private", {
      "/search/issues": () => searchResponse([source === "search only" ? publicCopy : issue(), hidden]),
      "/repos/cordanaLLM/a/issues": () => response(source === "listing only" ? [publicCopy] : []),
    });
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid fresh issue visibility" });
    assert.deepEqual(await read(), before);
  });
}

for (const order of ["public first", "private first"]) {
  test(`conflicting fresh visibility rejects before writing (${order})`, async (t) => {
    const { options, hidden, read } = await retainedFixture(t);
    const before = await read();
    const publicCopy = issue({ node_id: hidden.node_id, number: 2, html_url: "https://github.com/cordanaLLM/a/issues/2" });
    const copies = order === "public first" ? [publicCopy, hidden] : [hidden, publicCopy];
    const { fetchImpl } = retainedRequests("private", { "/search/issues": () => searchResponse(copies) });
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid fresh issue visibility" });
    assert.deepEqual(await read(), before);
  });
}

async function transferredSeven(t, overrides = {}) {
  const seven = issue({ number: 7, html_url: "https://github.com/cordanaLLM/a/issues/7" });
  const seventy = issue({
    number: 70, node_id: "I_SEVENTY", title: "Public lead", html_url: "https://github.com/cordanaLLM/a/issues/70",
  });
  const { options, hidden, read } = await retainedFixture(t, [seven, seventy]);
  const transferred = {
    ...seven, number: 8, repository_url: hidden.repository_url, html_url: "https://github.com/cordanaLLM/hidden/issues/8",
    updated_at: options.fetchedAt,
  };
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([transferred, { ...seventy, ...overrides, updated_at: options.fetchedAt }]),
  });
  return { options: { ...options, fetchImpl }, read };
}

test("public issue #70 stays public when #7 transfers to a private repository", async (t) => {
  const { options, read } = await transferredSeven(t);
  assert.equal((await runCli(options)).exitCode, 0);
  const { publicText, privateText } = await read();
  const origins = JSON.parse(publicText).entries.flatMap((entry) => entry.origins);
  assert.deepEqual(origins.map((origin) => origin.stable_key), ["cordanaLLM/a#70"]);
  assert.equal(origins[0].url, "https://github.com/cordanaLLM/a/issues/70");
  const privateOrigins = JSON.parse(privateText).entries.flatMap((entry) => entry.origins);
  assert.equal(privateOrigins.find((origin) => origin.node_id === issue().node_id)?.stable_key, "cordanaLLM/hidden#8");
});

for (const [field, overrides] of [
  ["stable_key", { title: "See cordanaLLM/a#70 and cordanaLLM/a#7." }],
  ["url", { body: "https://github.com/cordanaLLM/a/issues/70 https://github.com/cordanaLLM/a/issues/7" }],
]) {
  test(`public issue #70 naming transferred #7 by ${field} rejects before writing`, async (t) => {
    const { options, read } = await transferredSeven(t, overrides);
    const before = await read();
    await assert.rejects(runCli(options), { message: leakMessage(field, "cordanaLLM/a#70") });
    assert.deepEqual(await read(), before);
  });
}

async function middleFixture(t, overrides) {
  const { options, privatePath, read } = await retainedFixture(t);
  await changeStoredOrigin(privatePath, { stable_key: "middle/r#7", url: "https://github.com/old/r/issues/7" });
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue(overrides)]),
    "/repos/middle/r": moved("https://api.github.com/repositories/123"),
    "/repositories/123": () => response({ id: 123, full_name: "new/r", visibility: "private" }),
  });
  return { options, fetchImpl, read };
}

test("a link to the stored private key's URL rejects despite a stale URL and a repository move", async (t) => {
  const { options, fetchImpl, read } = await middleFixture(t, { body: "https://github.com/middle/r/issues/7" });
  const before = await read();
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("url") });
  assert.deepEqual(await read(), before);
});

for (const name of ["old/r", "new/r"]) {
  test(`the stored middle/r issue protects ${name}#7 before writing`, async (t) => {
    const { options, fetchImpl, read } = await middleFixture(t, { title: `See ${name}#7` });
    await assertUnwritten({ options: { ...options, fetchImpl }, read }, leakMessage("stable_key"));
  });
}

test("the stale URL adds one distinct reference to the private origin limit", async (t) => {
  const { options, fetchImpl, read } = await middleFixture(t, {});
  await assertUnwritten({ options: { ...options, fetchImpl, privateOriginLimit: 4 }, read }, "Invalid private origin limit");
  assert.equal((await runCli({ ...options, fetchImpl, privateOriginLimit: 5 })).exitCode, 0);
});

test("the stale URL's own issue number is protected under its repository's registered name", async (t) => {
  const { options, privatePath, read } = await retainedFixture(t);
  await changeStoredOrigin(privatePath, { url: "https://github.com/old/r/issues/9" });
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue({ title: "See new/r#9" }), oldSearchCopy()]),
    "/repos/old/r": () => response({ id: 123, full_name: "new/r", visibility: "private" }),
  });
  await assertUnwritten({ options: { ...options, fetchImpl }, read }, leakMessage("stable_key"));
});

for (const owner of ["cordanaLLM", "newowner"]) {
  test(`a public link to a moved private issue under ${owner} rejects before writing`, async (t) => {
    const { options, read } = await retainedFixture(t);
    const before = await read();
    const linked = issue({ body: `https://github.com/${owner}/hidden/issues/7` });
    const { fetchImpl } = recorded({
      "/search/issues": () => searchResponse([linked]),
      "/repos/cordanaLLM/hidden": moved("https://api.github.com/repositories/123"),
      "/repositories/123": () => response({ id: 123, full_name: "newowner/hidden", visibility: "private" }),
    });
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("url") });
    assert.deepEqual(await read(), before);
  });
}

for (const [field, reference] of [
  ["url", "https://github.com/old/hidden/issues/7"],
  ["stable_key", "old/hidden#7"],
  ["url", "https://github.com/newowner/hidden/issues/7"],
  ["stable_key", "newowner/hidden#7"],
]) {
  test(`a public reference to a newly fetched private issue at ${reference} rejects before writing`, async (t) => {
    const { options, read } = await retainedFixture(t);
    const before = await read();
    const unseen = issue({
      node_id: "I_UNSEEN", title: "Private moved lead", number: 7,
      repository_url: "https://api.github.com/repos/old/hidden", html_url: "https://github.com/old/hidden/issues/7",
    });
    const linked = issue(field === "url" ? { body: reference } : { title: `See ${reference}` });
    const { fetchImpl } = retainedRequests("private", {
      "/search/issues": () => searchResponse([linked, unseen]),
      "/repos/old/hidden": moved("https://api.github.com/repositories/123"),
      "/repositories/123": () => response({ id: 123, full_name: "NewOwner/Hidden", visibility: "private" }),
    });
    await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage(field) });
    assert.deepEqual(await read(), before);
  });
}

test("a public link to the older of two fresh private copies rejects before writing", async (t) => {
  const { options, read } = await retainedFixture(t);
  const before = await read();
  const older = issue({
    node_id: "I_TRANSFER", title: "Private transfer", number: 7,
    repository_url: "https://api.github.com/repos/old/a", html_url: "https://github.com/old/a/issues/7",
  });
  const newer = {
    ...older, number: 9, updated_at: options.fetchedAt,
    repository_url: "https://api.github.com/repos/new/b", html_url: "https://github.com/new/b/issues/9",
  };
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue({ body: older.html_url }), older, newer]),
    "/repos/old/a": () => response({ id: 6, full_name: "old/a", visibility: "private" }),
    "/repos/new/b": () => response({ id: 7, full_name: "new/b", visibility: "private" }),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("url") });
  assert.deepEqual(await read(), before);
});

test("a public title containing a replaced private title at the same address rejects before writing", async (t) => {
  const { options, hidden, read } = await retainedFixture(t);
  const before = await read();
  const redacted = { ...hidden, title: "Redacted", updated_at: options.fetchedAt };
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue({ title: `See ${hidden.title}` }), redacted]),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("title") });
  assert.deepEqual(await read(), before);
});

test("unchanged stable keys still repair stale public and private issue URLs", async (t) => {
  const { options, publicPath, privatePath, hidden, read } = await retainedFixture(t);
  await changeStoredOrigin(publicPath, { url: "https://github.com/oldowner/a/issues/1" });
  await changeStoredOrigin(privatePath, { url: "https://github.com/oldowner/hidden/issues/7" });
  const { fetchImpl } = retainedRequests("private");
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  const { publicText, privateText } = await read();
  assert.equal(JSON.parse(publicText).entries[0].origins[0].url, issue().html_url);
  assert.equal(JSON.parse(privateText).entries[0].origins[0].url, hidden.html_url);
});

test("a public link to the repaired private URL rejects before writing", async (t) => {
  const { options, privatePath, hidden, read } = await retainedFixture(t);
  await changeStoredOrigin(privatePath, { url: "https://github.com/oldowner/hidden/issues/7" });
  const before = await read();
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue({ body: hidden.html_url })]),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("url") });
  assert.deepEqual(await read(), before);
});

test("the stored private URL remains protected when a fresh copy changes only its case", async (t) => {
  const { options, hidden, read } = await retainedFixture(t);
  const before = await read();
  const fresh = { ...hidden, html_url: "https://github.com/cordanallm/hidden/issues/7", updated_at: options.fetchedAt };
  const { fetchImpl } = retainedRequests("private", {
    "/search/issues": () => searchResponse([issue({ body: hidden.html_url }), fresh]),
  });
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: leakMessage("url") });
  assert.deepEqual(await read(), before);
});

test("fresh issue URLs follow repository moves and issue numbers but preserve case-only differences", async (t) => {
  const options = await fixture(t);
  const mixedCase = "https://github.com/NewOwner/A/issues/2";
  const issues = [
    issue(),
    issue({ node_id: "I_CASE", number: 2, html_url: mixedCase }),
    issue({ node_id: "I_NUMBER", number: 3, html_url: "https://github.com/newowner/a/issues/4" }),
  ];
  const { calls, fetchImpl } = recorded({
    "/search/issues": () => searchResponse(issues),
    "/repos/cordanaLLM/a": moved("https://api.github.com/repositories/123"),
    "/repositories/123": () => response({ id: 123, full_name: "newowner/a", visibility: "public" }),
    "/repos/newowner/a/issues": () => response(issues.map((item) => ({ ...item, repository_url: "https://api.github.com/repos/newowner/a" }))),
  });
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  const catalog = JSON.parse(await readFile(path.join(options.root, "research/ingest/leads.json"), "utf8"));
  assert.deepEqual(catalog.entries[0].origins.map(({ stable_key, url }) => [stable_key, url]), [
    ["newowner/a#1", "https://github.com/newowner/a/issues/1"],
    ["newowner/a#2", mixedCase],
    ["newowner/a#3", "https://github.com/newowner/a/issues/3"],
  ]);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.slice(-2), ["api.github.com/repositories/123 error", "api.github.com/repos/newowner/a/issues error"]);
});

test("retained public and non-public origins need no issue read without promotion", async (t) => {
  for (const visibility of ["private", "internal"]) {
    await t.test(visibility, async (t) => {
      const { options, read } = await retainedFixture(t);
      const before = await read();
      const { calls, fetchImpl } = retainedRequests(visibility);
      assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
      assert.deepEqual(calls, [
        "api.github.com/search/issues error", "api.github.com/repos/cordanaLLM/a manual", "api.github.com/repos/cordanaLLM/hidden manual",
      ]);
      const after = await read();
      assert.equal(after.publicText, before.publicText);
      assert.equal(after.privateText, before.privateText);
      assert.equal(after.watermark, `${options.fetchedAt}\n`);
    });
  }
});

test("an older fresh public copy replaces newer private content without publishing stored links", async (t) => {
  const { options, hidden, read } = await retainedFixture(t);
  const { calls, fetchImpl } = retainedRequests("public", {
    "/search/issues": () => searchResponse([{ ...hidden, title: "New public title", body: "", updated_at: watermark }]),
  });
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  assert.ok(calls.every((call) => !call.includes("/issues/")));
  const { publicText, privateText } = await read();
  const origins = JSON.parse(publicText).entries.flatMap((entry) => entry.origins);
  const copies = origins.filter((origin) => origin.node_id === hidden.node_id);
  assert.deepEqual(copies.map((origin) => origin.title), ["New public title"]);
  assert.deepEqual(copies[0].source_links, emptyLinks);
  for (const value of [hidden.title, hidden.body]) assert.ok(!publicText.includes(value));
  assert.deepEqual(JSON.parse(privateText).entries, []);
});

test("a newer stored public copy stays private without a fresh copy of the node", async (t) => {
  const { options, publicPath, hidden, read } = await retainedFixture(t);
  await changeStoredOrigin(publicPath, { node_id: hidden.node_id, updated_at: "2026-10-15T13:00:00Z" });
  const { fetchImpl } = retainedRequests("public");
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  const { publicText, privateText } = await read();
  assert.ok(!publicText.includes(hidden.node_id));
  const retained = JSON.parse(privateText).entries[0].origins[0];
  assert.equal(retained.node_id, hidden.node_id);
  assert.equal(retained.visibility, "private");
  assert.equal(retained.title, issue().title);
});

test("a fresh public copy replaces both newer public and private stored copies of one node", async (t) => {
  const { options, publicPath, hidden, read } = await retainedFixture(t);
  await changeStoredOrigin(publicPath, { node_id: hidden.node_id, updated_at: "2026-10-15T13:00:00Z" });
  const fresh = { ...hidden, title: "Fresh public title", body: "", updated_at: watermark };
  const { fetchImpl } = retainedRequests("public", { "/search/issues": () => searchResponse([fresh]) });
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  const { publicText, privateText } = await read();
  const origins = JSON.parse(publicText).entries.flatMap((entry) => entry.origins);
  assert.deepEqual(origins.map((origin) => origin.title), [fresh.title]);
  assert.deepEqual(JSON.parse(privateText).entries, []);
});

test("a fresh transfer skips the old 404 repository and keeps newer private content", async (t) => {
  const { options, hidden, read } = await retainedFixture(t);
  const transferred = {
    ...hidden, title: "Older title", updated_at: watermark, number: 9,
    repository_url: "https://api.github.com/repos/newowner/hidden",
    html_url: "https://github.com/NewOwner/hidden/issues/9",
  };
  const { calls, fetchImpl } = recorded({
    "/search/issues": () => searchResponse([transferred, issue({ node_id: "I_EXTRA", number: 2 })]),
    "/repos/cordanaLLM/hidden": () => response({}, 404),
    "/repos/newowner/hidden": () => response({ id: 123, full_name: "newowner/hidden", visibility: "internal" }),
  });
  assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
  assert.deepEqual(calls, [
    "api.github.com/search/issues error", "api.github.com/repos/cordanaLLM/a manual", "api.github.com/repos/newowner/hidden manual",
    "api.github.com/repos/cordanaLLM/a/issues error",
  ]);
  const { publicText, privateText } = await read();
  assert.ok(!publicText.includes(hidden.node_id));
  const retained = JSON.parse(privateText).entries[0].origins[0];
  assert.equal(retained.title, hidden.title);
  assert.equal(retained.visibility, "internal");
  assert.equal(retained.stable_key, "newowner/hidden#9");
  assert.equal(retained.url, "https://github.com/newowner/hidden/issues/9");
});

async function retainedNamesFixture(t, count) {
  const { options, publicPath, read } = await retainedFixture(t);
  const template = record();
  const origins = Array.from({ length: count }, (_, index) => ({
    ...template, node_id: `I_STORED_${index}`, stable_key: `org/r${index}#1`, url: `https://github.com/org/r${index}/issues/1`,
  }));
  const catalog = { schema_version: "1.0.0", entries: [{ origins }] };
  await writeFile(publicPath, JSON.stringify(catalog));
  return { options, read };
}

test("the 5000-name metadata limit includes a repository seen only in capped search", async (t) => {
  const { options, read } = await retainedNamesFixture(t, 4998);
  const before = await read();
  const { calls, fetchImpl } = searchOnlyRequests("private", "Unlisted");
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid repository metadata limit" });
  assert.ok(calls.every((call) => !call.endsWith(" manual")));
  assert.deepEqual(await read(), before);
});

test("fresh and retained repository names share the 5000-name metadata limit", async (t) => {
  const { options, read } = await retainedNamesFixture(t, 4999);
  const before = await read();
  const { calls, fetchImpl } = recorded({});
  await assert.rejects(runCli({ ...options, fetchImpl }), { message: "Invalid repository metadata limit" });
  assert.deepEqual(calls, ["api.github.com/search/issues error"]);
  assert.deepEqual(await read(), before);
});

test("a retained lead follows its moved repository through one numeric redirect", async (t) => {
  for (const status of [301, 302, 307, 308]) {
    await t.test(String(status), async (t) => {
      const { options, read } = await retainedFixture(t);
      const { calls, fetchImpl } = retainedRequests("private", {
        "/repos/cordanaLLM/a": moved("https://api.github.com/repositories/123", status),
        "/repositories/123": () => response({ id: 123, full_name: "newowner/a", visibility: "public" }),
      });
      assert.equal((await runCli({ ...options, fetchImpl })).exitCode, 0);
      const catalog = JSON.parse((await read()).publicText);
      const origins = catalog.entries.flatMap((entry) => entry.origins);
      assert.deepEqual(origins.map((origin) => origin.stable_key), ["newowner/a#1"]);
      assert.equal(origins[0].url, "https://github.com/newowner/a/issues/1");
      assert.deepEqual(calls.slice(1, 3), ["api.github.com/repos/cordanaLLM/a manual", "api.github.com/repositories/123 error"]);
    });
  }
});

test("a repository redirect outside the numeric API address is refused before any follow-up request", async (t) => {
  const refused = [
    "https://evil.example/repositories/123", "http://api.github.com/repositories/123", "https://api.github.com/repos/x/y",
    "https://api.github.com/repositories/123/", "https://api.github.com/repositories/123?a=1", "https://api.github.com/repositories/123#f",
    "https://api.github.com:8443/repositories/123", "https://user@api.github.com/repositories/123", "https://api.github.com/repositories/0123",
    "https://api.github.com/repositories/123456789012345678901", "/repositories/123", "", null,
  ];
  for (const location of refused) {
    await t.test(String(location), async (t) => {
      const { options, read } = await retainedFixture(t);
      const before = await read();
      const { calls, fetchImpl } = recorded({ "/search/issues": () => searchResponse(), "/repos/cordanaLLM/a": moved(location) });
      await assert.rejects(runCli({ ...options, fetchImpl, args: ["--watermark", instant] }), (error) => error.message === "Invalid repository redirect");
      assert.equal(calls.at(-1), "api.github.com/repos/cordanaLLM/a manual");
      assert.deepEqual(await read(), before);
    });
  }
});

test("a second redirect from the numeric address fails closed", async (t) => {
  const { options, read } = await retainedFixture(t);
  const before = await read();
  const { calls, fetchImpl } = recorded({
    "/search/issues": () => searchResponse(),
    "/repos/cordanaLLM/a": moved("https://api.github.com/repositories/123"),
    "/repositories/123": moved("https://api.github.com/repositories/456"),
  });
  await assert.rejects(runCli({ ...options, fetchImpl, args: ["--watermark", instant] }), (error) => /GitHub read failed/u.test(error.message) && /unexpected redirect/u.test(error.cause?.cause?.message ?? ""));
  assert.deepEqual(calls.slice(-2), ["api.github.com/repos/cordanaLLM/a manual", "api.github.com/repositories/123 error"]);
  assert.deepEqual(await read(), before);
});
