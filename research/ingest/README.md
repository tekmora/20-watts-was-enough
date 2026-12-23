# Research watch

Research watch tracks cross-fleet research leads and candidate literature
relevant to 20 Watts Was Enough.

## What it does

Fleet repositories use GitHub issues labelled `research-watch` to record candidate
papers, releases, and observations. Research watch ingests those issues and
publishes verified public leads into the repository.

1. **Ingestion** (`scripts/research-watch-ingest.mjs`, `npm run ingest:research-watch`):
   - Queries issues labelled `research-watch` across fleet owners declared in
     [`owners.json`](owners.json).
   - Normalises external links (DOIs, arXiv identifiers, release tags, canonical
     URLs) and merges duplicate reports into shared lead entries.
   - Drops malformed links rather than failing ingestion.
   - Isolates private or internal origin metadata in `.workingdir/ingest/private-leads.json`.
   - Validates that no private identifiers, titles, or URLs leak into the public
     catalog before writing `leads.json`.
   - Advances `.watermark` and appends run telemetry to `runs.jsonl`.

2. **Publication** (`scripts/research-watch-publish.mjs`, `npm run publish:research-watch`):
   - Publishes to the checkout's `origin` remote, so forks publish to themselves.
     Use `--repo owner/name` to override the target or `--print-repository` to print the resolved target.
   - Runs on a daily systemd timer to execute the ingester and check for updates.
   - Compares the generated `leads.json` against the current `main` branch
     version via the GitHub GraphQL API (`repository.object`). If `leads.json` is
     unchanged, the run exits 0 immediately without modifying remote state.
   - If public leads changed, builds a commit containing exactly the three
     allow-listed files (`leads.json`, `.watermark`, `runs.jsonl`).
   - Uses GitHub GraphQL `createCommitOnBranch` to create a web-flow signed commit
     directly on branch `research-watch/ingest` without requiring local Git push
     credentials. The commit message ends in a `Signed-off-by:` trailer for
     `user.name` and `user.email` from the checkout's Git configuration; a
     missing or malformed identity fails closed with exit code `2` before the
     ingester runs.
   - Creates a pull request against `main` if none exists, or updates the branch
     under an existing open pull request.

## Credentials

The publisher reads its GitHub authentication token strictly from a systemd
credential file:

```text
$CREDENTIALS_DIRECTORY/research-watch-token
```

For test environments and manual execution, the path is overridable via
`--token-file <path>`.

When not located under `$CREDENTIALS_DIRECTORY`, the token file must have POSIX
permissions of `0600` or narrower. Any missing file, unreadable file, empty token,
or wider permission mode fails closed with exit code `2`. The token is never read
from ambient environment variables (`GH_TOKEN`, `GITHUB_TOKEN`) and is never
printed in diagnostics or logs.

## Dry run

To verify planned actions without mutating remote branches or pull requests, run
the publisher with `--dry-run`:

```bash
node scripts/research-watch-publish.mjs --dry-run --token-file /path/to/token
```

Dry-run mode inspects repository state on GitHub and outputs the planned branch
action (`create-branch`, `reset-branch`, or `update-branch`), pull request action
(`create-pr` or `existing-pr`), and allow-listed file paths. No remote mutations
are dispatched.

## Invariants and safety bounds

- **Allow-list**: Only `research/ingest/leads.json`, `research/ingest/.watermark`,
  and `research/ingest/runs.jsonl` may be published. Any additional path in the
  payload fails closed.
- **Payload cap**: Combined payload size is capped at 1 MiB.
- **Bounds**: Every GraphQL request carries a 15-second timeout, with up to
  three exponential backoff retries for rate limits, server errors or lost
  connections, and an overall 15-minute run deadline. The publisher skips any
  retry that cannot start before the deadline. The forced branch reset is sent
  once, because a repeat could discard a newer commit.
- **Diagnostics**: The publisher names the failed GitHub operation and reports
  an allow-listed cause code when available. For GraphQL errors it checks the
  first 32 entries. It uses fixed wording for other causes and withholds remote
  text. The ingester names refused public links and reports only the count of
  refused private links.

## Checking a private origin warning

The ingester checks the public catalog against the private issue references,
titles and node IDs known to that run. A match stops ingestion before anything
is written. Issues first fetched during that run are only on GitHub.

When the ingester follows a private repository move, it checks both the old
and new issue addresses. The catalog keeps only the new address. On a
later run, a public issue that names the old address can pass the check unless
that run can link the old name to the same private issue again. Issue 631
tracks this limit.

The ingester reads fresh public text without a token, so that text was
already public when GitHub returned it.

The publisher reports only the field that matched. To check the lead, run
`node scripts/research-watch-ingest.mjs --check` locally with `GH_TOKEN`
or `GITHUB_TOKEN` set in the environment. Without either, the ingester exits
with code `2` before checking. The publisher's `--token-file` option does not
supply a token for this separate command.

If the ingester names a public lead, start with that issue. The name is a
hint: look for a private reference, title or node ID in its title and links.
If the address itself contains such a value, the ingester withholds it and
prints `a public lead address` instead. In that case, check the `origins` in
the committed `research/ingest/leads.json` and the public issues labelled
`research-watch` in repositories owned by the accounts in
`research/ingest/owners.json`.

If one of these repositories has moved, also check the public
`research-watch` issues at its new address. The ingester follows the move,
even to an owner missing from `owners.json`, and a new issue there may not be
in `leads.json` yet.

On this machine only, compare each candidate with the local private catalog
at `.workingdir/ingest/private-leads.json` and the private `research-watch`
issues your token can read. Never paste private issue details elsewhere.

The reported field identifies the match that stopped the run. A different
value may have caused the withheld address, so check for both kinds of match:

- Look for the same issue number and a public address that ends in the
  private address, ignoring ASCII case. For example, `collab/p#7` ends in
  `lab/p#7`.
- Check whether the full label `public lead owner/repo#number` contains a
  private issue title or node ID. This comparison is case-sensitive.

Read the text of the public issue before acting. A suffix match alone can
cause a false stop.

## Rolling back

Do not run an ingester that predates the anonymous read, either by hand or on
a timer. This check fetches public issue text without a token. Once GitHub
marks a repository public, an older ingester can copy stored private titles
and links into the public catalog. Restoring earlier catalogs does not prevent
this.

If this version fails, run
`systemctl --user disable --now research-watch.timer`. This stops the timer
if it is running and keeps it from starting again. Leave it disabled while
you fix the current version.

## Recovering from refused links

The ingester fails with `Invalid source_links` when a retained lead holds a
link the current extractor would not produce, such as a link written by an
older extractor. Nothing is written and the watermark stays unchanged. Before
failing, the ingester prints up to 20 public-catalog findings to stderr. For
private-catalog findings, it prints one count line only; values are withheld
because they name private repositories. A public refused URL line starts with
the stable key (`owner/repo#number`) of the issue that holds it; that issue's
last update bounds `--watermark`. A refused canonical-key line names the key,
whose catalog entry lists its origins. The extractor never produces a value the
check refuses, and a seeded fuzz test checks this, so a refusal names a retained
value, usually one in the committed `leads.json`.

To see private findings locally, run this from the repository root. Output
stays on this machine; never paste it into issues, pull requests or hosted
tools.

```bash
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { catalogLinkFindings } from "./scripts/research-watch-ingest.mjs";
const file = ".workingdir/ingest/private-leads.json";
const catalog = JSON.parse(readFileSync(file, "utf8"));
for (const line of catalogLinkFindings(catalog)) console.log(line);
'
```

If a refused value is missing from `leads.json`, check
`.workingdir/ingest/private-leads.json`. Re-fetch the affected
issue so its fresh record replaces the retained one. If re-fetching cannot
restore it, remove only that origin from the private file. A value missing from
both files came from a newly fetched issue; fix the extractor defect in
`scripts/research-watch-ingest.mjs` with a test. URLs ending in
an encoded backtick (`%60`), release tags that decode to a backtick or to a
value ending in `%60`, and URLs whose normalised form leaves the extractor's URL
grammar (for example when IDNA maps a host character to a quote or brace) are
skipped during extraction, so re-fetching never re-creates those refused
values. The publisher stops at the same check, so the daily run keeps failing
until the catalog that holds the refused value is repaired.

After confirming that a repository is public, the ingester reads the issue
text for the public catalog without a token. GitHub then returns only text
that anyone can read. GitHub limits anonymous requests to 60 per hour.
If the read fails, the run stops without writing any files.

A retained private record stays in the private file even after its repository
becomes public, because its stored text may predate a redaction. It is replaced
only when a run fetches the issue as public; the public catalog then holds the
fetched text alone. The re-fetch below does this for an issue that still carries
the label.

To repair it, run the ingester in a checkout of `main` with `GH_TOKEN` set and
a `--watermark` earlier than the affected issue's last update. The issue is
fetched again and the fresh record replaces the retained one:

```bash
node scripts/research-watch-ingest.mjs --watermark 2026-01-01T00:00:00Z
```

The re-fetch finds only issues that still carry `research-watch`, because both
the search and repository listing filter on it, while retained records are kept
whatever their labels. If the affected issue lost the label, add it back before
the re-fetch; it may be removed again once the regenerated catalog has landed.

If the issue was deleted or the label cannot be restored, remove only the
affected origin from `research/ingest/leads.json` in the same checkout. For a
refused URL line, use its stable key to find the origin in the entry's
`origins` array. For a refused canonical-key line, remove each origin whose
`source_links` contains the value from which that key derives. Delete the entry
only when it has no other origins. The ingester rebuilds its other fields from
the remaining origins on the next run. Apply the same rule to the private file.

Land the regenerated `research/ingest/leads.json` through a pull request; the
next scheduled run starts from it.
