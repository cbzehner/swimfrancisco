# Pool Schedule Extraction

> Publishers marked `live = true` in `schedules/publishers.toml` are read by agents.
> See [`schedules/README.md`](../schedules/README.md). This page covers the older
> pipeline, which handles the rest and will be removed.

The schedule extractor is a local `uv`-managed Python CLI under
`schedule-tools/`. It fetches direct sources once, asks OpenAI to extract SF
Rec & Park schedule PDFs, and writes review reports without changing
`content/spots/*.md`.

Dated evidence and past decisions live in
[`schedules-decision-log.md`](schedules-decision-log.md). This file is the
runbook.

## Current state (2026-09-12)

`content/spots/*.md` remains the only canonical schedule data. Accepted
snapshots, source bytes, hashes, provider/direct artifacts, and attestation
chains under `data/<slug>/...` are retained evidence and regeneration inputs.
They do not become a second authority. Local extraction and review write
artifacts first; `schedules review` or the documented `publish-pending` gates
are the paths that can project accepted data into Markdown.

The normal recovery loop is: run the direct lane, inspect
`tmp/extraction-report-direct.md`, run the provider lane only when needed,
inspect the relevant source and provider artifact, review or publish through
the gates, run `just check`, and retain the exact source/evidence diff. After
discovery, use `just schedules discover-blocking` for current discovery holds;
use `just schedules pending-reviews` for captures still awaiting human review.
For an incorrect publication, disable future automation, preserve the source
and receipt, make a scoped reviewed correction, and verify the exact
deployment; do not reset `main` or hand-edit published schedules to hide the
failure.

Static schedule pages are date-independent. The Worker runs only the hourly
conditions refresh, and no daily rebuild hook or build-age check is required.
The current production owner is still Workers Builds; the separately dated
release design in [`deploy.md`](deploy.md) is pending staging and cutover and
has changed no production setting.

## Setup

Use `uv` for package management in the extractor project:

```sh
just sync
```

Store the provider key with the host's SecretSpec Keychain provider, then
explicitly grant it to the project sandbox. See [Task credentials](secrets.md).

```sh
secretspec set OPENAI_API_KEY --provider keyring --profile extraction
just sandbox-grant swimfrancisco extraction
```

OpenAI is the only extraction provider. CI keeps `OPENAI_API_KEY` as an
Actions secret. Free direct-source runs and tests need no provider key.
Ordinary devenv shells no longer load `.env`.

## Usage

Run all provider-independent direct sources once:

```sh
just schedules-extract --direct
```

Run the PDF sources through the provider:

```sh
just schedules-extract --provider openai
```

Use `--only slug1,slug2` with either mode. A slug outside the selected source
group is rejected rather than silently skipped. `--force` re-fetches sources
and bypasses the unchanged shortcut.

Useful flags on `extract`:

- exactly one of `--direct` or `--provider openai`
- `--only slug1,slug2`
- `--force`
- `--no-discover` to reuse the last discovery decisions instead of rediscovering
- `--url` to fetch one PDF URL for a single `--only` slug without rewriting the
  registry

`extract` never projects `content/spots/*.md`, but it may carry an existing
attestation into a new capture when the extracted payload is unchanged.
Human review and gated `publish-pending` publication can write approvals and
project accepted content. The pipeline produces direct or provider artifacts
under `data/<slug>/<date>-<sha12>/` and writes one fixed report per pass:
`tmp/extraction-report-direct.md` or `tmp/extraction-report-openai.md`. Each
report labels the run `success` or `partial success`, includes the failure
count, and retains failed pool identities and complete errors. The operator
approves changes by hand when a gate does not establish publication.

**Exit codes:** the `extract` command exits non-zero when any pool failed
(hard-blocked or errored). Partial failure never exits 0; shell automation
can trust the exit code.

## Review Flow

The source of truth for a pool's schedule is `content/spots/<slug>.md`. The
extractor and reviewed-snapshot machinery are regeneration aids — they
help produce and verify that file, but they are not parallel authorities.

Localized spot pages are intentionally separate from the schedule source of
truth. When adding a new canonical `content/spots/<slug>.md`, also add sibling
localized pages for every configured language (`<slug>.es.md`,
`<slug>.zh-Hant.md`, `<slug>.fil.md`, `<slug>.vi.md`) with
`extra.localized_from = "<slug>"`. The templates call `get_page(..., lang=...)`
for each configured language so missing localized siblings should fail the
build instead of silently publishing an English fallback.

Everything for a given (slug, PDF) lives in one directory:

```
data/<slug>/<fetch-date>-<pdf-sha12>/
  source.pdf                   # original bytes; committed
  source.sha256                # hash of the snapshot
  openai-<model>.json          # self-describing provider output; dots in the
                               # model ID become dashes in the filename
  reviewed.json                # present ⇔ attested (`human`, `ci`, or omitted)
```

Source bodies (`source.pdf`, `source.html`, `source.xlsx`, `source.csv`) are
committed with the extraction artifacts. They are the backtest corpus: a
fresh clone can re-run extraction and compare against the original bytes.
New captures record the original-byte SHA-256 in `source.sha256`.
Historical HTML/workbook captures may retain normalized hashes; those identities
are not rewritten. Canonical normalization now identifies unchanged captures for
reuse without replacing their original source bytes or hashes.

Koret is workbook-backed: `source.xlsx` is the canonical hashed source and
`source.pdf` is the full-workbook visual export used by the reviewer. The XLSX
preserves visible sheet names, merged ranges, and cell values; every visible
sheet must be classified by the extractor or extraction fails. Closure-only
workbooks remain held for review; hidden hours and tentative reopening dates
cannot restore swimming availability. Koret's old hours are withdrawn from
October 22, 2026, based on the first retained closure observation, not a known
closure start. A reopening requires a newly reviewed window with a new start.
Do not run `schedules project koret-center` or save a stale review: projecting the
old unbounded snapshot would overwrite the withdrawal. See the
[dated correction](schedules-decision-log.md#koret-availability-withdrawal-november-7-2026).

Sava's winter schedule starts December 22, 2026. Its earlier recommendations
stop after November 2 because two fall grids disagree. Keep both originals
as evidence. Do not reproject the old review over the disputed dates.
The [winter decisions](schedules-decision-log.md#winter-holiday-schedules-december-23-2026)
record the citywide closures and the exceptions for each source.

After a fresh fetch, extraction reports an unchanged `projected-grid` when
discovery selects one unblocked, unpaired city PDF and its agent transcription
already matches the active page. The URL, full source hash on every session,
printed window, session details, exclusions and closures must agree. This
check only applies to current schedules without a provider artifact. It
writes no approval and creates no publication candidate. A changed document,
a withdrawn schedule, a URL override or `--force` takes the normal path.
Provider-backed reviews still require independent artifact verification.

When a new capture extracts a payload identical to the pool's most recent
attested one, the pipeline carries the attestation forward: it writes
`reviewed.json` into the new capture dir with the original `reviewed_at`
and a `carried_from` field pointing at the prior snapshot. A prior attestor
already signed this exact payload; only the source bytes churned.
Direct extractors stamp `payload.effective_start` with the fetch date, so
that one clock-derived field is ignored in the comparison; for PDF pools
the whole payload must match. A new Rec & Park unique-grid SHA, and a
date-disjoint sequential sitting, is attested by `schedules publish-pending`
(`attested_by: ci`) when the auto-publish gates pass. FLAG URL choice
(Garfield band-only), sequential grounding repair, and a re-queued bad
auto-publish still use `just schedules-review`.

1. Run `just schedules-extract --direct` and, when needed, the PDF provider mode.
2. Read the report for the selected pass under `tmp/extraction-report-<mode>.md`.
3. Review `git diff content/spots/`.
4. For any pool with `review_note[...]` lines, inspect the provider
   output under `data/<slug>/<fetch-date>-<sha12>/`.
5. Run `just schedules-review` to open the local review site. Select each
   pending pool, compare its source with the structured rows, then choose
   **Save & next pool**. The site validates the result, projects it into
   `content/spots/<slug>.md`, and leaves `reviewed.json` on disk.
6. Spot-check flagged pools against the source PDF before accepting a
   content diff.
7. Run `just release`. If published pool schedules in `content/spots/` changed,
   the visible bulletin number bumps automatically.
8. Commit `content/spots/`, `data/bulletin.json`, the registry change if
   the PDF URL moved, and the per-review directory (`source.pdf` /
   `source.html` / `source.xlsx` / `source.csv`, `source.sha256`, provider
   JSON, `reviewed.json`) once the diff looks trustworthy.

A new unique Rec & Park session-grid PDF auto-publishes when
`publish-pending` gates pass. Date-disjoint sequential windows
(Sava, MLK, Balboa) ingest in the same CI sitting. Identical payloads
still carry the prior attestation. FLAG URL choice (unsupported splits,
band-only grids) stays operator work. Do not `--adopt` one sequential
window; that is the 10-day trap.

Each `openai-<model>.json` is self-describing: it carries `prompt_sha256`,
`schema_sha256`, `source_pdf_url`, `pdf_sha256`, and `extracted_at`.
Extraction skips when the cached file's hashes match the current prompt and
schema; an edit to either re-triggers the model.

`reviewed.json` payloads pass through the same validation and grounding
that provider output does. Grounding and schema are filters, not proof a
cell was read correctly.

## What stops a publication

Before committing, `schedules automate` runs the data checks on every changed pool.
If they fail, it sets all pool changes aside and puts them back one at a time. A pool
that breaks a check keeps its published version and is reported as
`data_check_failed`. The others publish.

CI runs `just check-data` when a push changes only files automation may publish.
Any other change, and every pull request, runs the full `just check`.

When publication fails, coverage drops, or a scheduled run goes missing, the workflow
opens an issue assigned to the repository owner and comments when the problem changes.
Editing an issue notifies nobody.

## Retention

Per slug, keep a snapshot dir if ANY of: (a) it is the newest dir containing
`reviewed.json`; (b) it lacks `reviewed.json` and either (i) it contains a
provider or direct artifact and no reviewed dir of the slug is dated after it
(a pending extraction, not yet superseded by a review), or (ii) its date
equals the slug's newest capture date (a fresh capture awaiting extraction or
closure review); (c) another dir's `reviewed.json` names it in `carried_from`;
(d) its source is a PDF (Rec & Park corpus used by backtests); (e) the
repository's explicit retention fixture
[`tests/fixtures/corpus-retention.toml`](../tests/fixtures/corpus-retention.toml)
pins the relative capture path with a reason. A dir whose source body hash
does not match its `source.sha256` is deleted unless (a), (c), (d), or (e)
protects it. References in tests or documents do not protect a non-PDF
capture by themselves.
Everything else is deleted by `schedules prune`, which `schedules automate`
runs before every commit.

Run it by hand with `just schedules prune`.

## Registry Maintenance

The source registry lives at `schedule-tools/src/schedules/registry.toml`.

The hosted `schedules automate` run discovers Rec & Park
`DocumentCenter` IDs from each pool's `official_page_url`. `schedules discover`
rewrites `pdf_url` to the
table-linked current `session_grid` (a unique table grid, or the current
window of a date-disjoint sequential set). Extract then fetches one href
per collapsed window. Discover never writes `content/spots/`.
`publish-pending` writes eligible unique grids, sequential sittings, and
unique table closure flyers directly into the generated candidate and its
checked `main` promotion. The live site updates only after the exact CI,
deployment, and browser checks in the automation receipt pass; unclear
closure notices use the separate draft review PR path below.

Happy path is cron. `--adopt` remains Garfield band-only URL confirmation.
North Beach uses complete-pair discovery. Unique-grid and sequential payload
change does not:

- **Unique table `session_grid`.** CI auto-publishes after extract when
  gates pass. No `just schedules-review` on the happy path. Rossi
  `RossiPool_Fall*.pdf` is a session grid, not a closure flyer.
- **Sequential windows** (Sava Fall 1 + Fall 2, MLK `pt.1` / `pt.2`,
  Balboa interim + fall). Date-disjoint replacements, not Cool/Warm. CI
  extracts one href per window. `publish-pending` projects every
  unpublished window in one sitting, or none. `pdf_url` tracks the
  table-linked current file. Sibling IDs persist across `--adopt` and
  `max_id` jumps. Do **not** `--adopt` Fall 1 then extract that pointer
  locally. That ships one window and is the 10-day trap.
- **North Beach Cool/Warm pair.** Discover requires exactly one table-linked
  original for each physical pool, matching printed effective windows and
  weekday grids. It stores `pool_sources` instead of `pdf_url`. Missing,
  duplicate, conflicting, expired, or unsupported pairs remain blocked.
  Other split formats remain unsupported. A single part cannot be adopted
  as a complete facility schedule.
- **Band-only grid** (Garfield flyer + unlinked fall grid 29799).
  Discover never puts a flyer on `pdf_url`. CI `publish-pending`
  projects a unique table `closure_notice` as `temporarily_closed`. A
  lone off-table grid **auto-adopts** when it proves itself: its
  filename or page 1 names this pool and no other, page 1 carries a
  weekday grid header, its window parsed, it has not ended, and it starts
  after the pinned PDF's window. Extract and the unique-grid
  `publish-pending` gates then run as for a table grid. Anything weaker
  (no grid header, unparsed or overlapping window, two off-table grids)
  stays a blocking FLAG for:

  ```
  just schedules discover --adopt garfield-pool=29799
  ```

- **Facility page fetch failure.** A `fetch_error` decision writes
  nothing to `registry.toml`; persisted band IDs and sequential siblings
  survive the outage. The report says `registry: unchanged`.

- **Persisted view fetch failure.** A persisted `session_grid` ID that no
  longer fetches gives a blocking `persisted_fetch_error` decision whose
  report entry reads:

  ```
  - registry: unchanged (persisted view 29803 failed to fetch; discovery state kept so the ID is not forgotten)
  ```

  The registry is left alone on purpose: changing discovery state during a
  transient DocumentCenter outage would silently forget a sibling grid.
  Auto-publish stays blocked until the view fetches again. When Rec & Park has
  genuinely withdrawn the document, the operator retires it by removing only
  the matching object from that pool's structured `discovery.documents` array
  in `schedule-tools/src/schedules/registry.toml`, preserving every remaining
  sequential or paired sibling. For example, remove
  `{ id = 29803, kind = "session_grid", origin = "persisted" }` from the MLK
  array, then run `just schedules discover --only martin-luther-king-jr-pool`
  and inspect `tmp/discovery-report.md` plus
  `just schedules discover-blocking`. Do not delete the whole discovery state
  or the pool's notes.

`--adopt` of a `session_grid` writes `pdf_url` and sets
`source_status = published`. It persists remaining sibling `session_grid`
IDs. `--adopt` of a `split_part` writes `pdf_url` but does not publish.
`--url` fetches without rewriting the registry. CI never passes `--url`
or `--adopt`.

Leave `official_page_url` pointed at the facility page.

`just schedules discover-blocking` reports the FLAG decisions that currently
block auto-publish, and `just schedules pending-reviews` lists the capture
directories waiting on a human review.

## North Beach paired original PDFs

North Beach's supported pair contains one Cool and one Warm PDF, each linked
from the official facility page. Printed titles establish physical identity;
printed windows must match exactly. Discovery alone does not approve hours.
Each original independently passes the production extraction, schema,
source-cell completeness, dates, and closure checks. The fixed model remains
`gpt-5.5-2026-04-23`, medium reasoning.

Original captures retain `source.pdf`, `source.sha256`, and the configured
OpenAI artifact under their own full-byte identity. A separate capture contains
`source-bundle.json`, `openai-pool-bundle.json`, and, only after acceptance,
`reviewed.json`. Its `bundle_sha256` covers the ordered physical identities,
original URLs, full byte hashes, and full extraction configurations. Bundle
envelopes use `bundle_sha256` and `source_bundle`; single-document envelopes
retain their actual `pdf_sha256` and `source_pdf_url`.

The publisher reopens and verifies both originals and compares the bundle with
fresh discovery and registry membership. It writes one combined dated schedule
and one attestation, or restores both on failure. Component captures cannot
publish individually or carry forward a facility attestation. Review shows both
original PDFs beside one combined candidate. Unresolved closure notices remain
on the draft review-PR path.

Sessions retain `physical_pool` separately from the literal `pool_label_raw`
and normalized cell allocation `pool`, plus `source_sha256` and `source_cell`.
Thus identical times in Cool and Warm remain distinct. An explicit cell
cancellation supplies `excluded_dates` for that session; it does not broaden a
facility closure. Pool-specific closures affect only matching physical pools.
The board and Today list apply exclusions and partial closures in Pacific time;
weekly rows show the physical pool and excluded dates. Expired windows show CHECK.
Each pool page also answers for each of the next six days, starting on tomorrow, using
only the schedule that covers that date. When the last schedule has ended, the page says new hours are unconfirmed,
links the official page and collapses the old timetable. While a pool has no lap or
family swim running, its page lists up to three other public pools with a verified
one left today, from `/agent/public-pools.json`. Pools without verified hours are
left out, so an empty list does not mean that everything is closed.

Unchanged originals with matching configurations reuse their extraction without
model calls. One changed member reuses the other; the bundle is rebuilt and
reverified. A changed prompt, schema, implementation, model configuration, or
rendering dependency invalidates the relevant cache. Exclusion-date uniqueness
is enforced locally; the API transport uses the
[documented Structured Outputs subset](https://developers.openai.com/api/docs/guides/structured-outputs).

## Closure Contract (v2)

Closures without `physical_pool` in the extractor schema are **facility-wide**,
and all-day by default. Single-day closures may carry a partial-day time window
so recurring sub-day events (Aquatics Division Training on the 3rd Thursday of
each month, etc.) need not round up to a whole-day cancellation.

- Fields: `start`, `end`, `reason` (required); `start_time`, `end_time` (optional, both required together).
- Dates are ISO (`YYYY-MM-DD`) and inclusive. Times are 24-hour `HH:MM` and the window is half-open: `[start_time, end_time)`.
- Partial-day windows are only valid on single-day entries (`start == end`). For recurring patterns, expand to one entry per occurrence within the schedule's effective window.
- There is no `pool` field. North Beach paired documents may use `physical_pool` (`cool` or `warm`) for an explicitly scoped closure. Omitted means facility-wide.
- SFUSD and other timed school-only bookings are **not** closures; they are omitted from the output entirely.

The pre-v2 contract was all-day-only, which over-reported "Closed for staff training 11–2" cells as full-day closures. v2 was added in 2026-05; existing all-day closures keep working unchanged (the time fields are additive).

## Reviewing extracted schedules

FLAG URL adopt, sequential grounding repair, and a re-queued bad
auto-publish still use the local reviewer. Eligible unique grids and
successful sequential sittings do not join that queue. Start the local
reviewer with:

```
just schedules-review
```

The command binds to `127.0.0.1` on an available port and opens a browser. The
site scans `data/<slug>/` for review directories with provider JSON but no
`reviewed.json`, including FLAG captures that sit on `main`. Leftovers older
than a later reviewed capture stay hidden, as do band-only extracts whose View
ID is not the current `pdf_url` (Garfield 29799 until `--adopt`). Sequential
slugs list every unpublished kept window. The site then provides:

1. A pending-pool queue and source schedule beside the seeded structured data.
2. Add, edit, and remove controls for sessions, access hours, exceptions, and closures.
3. PDF page and zoom controls, a full-screen source view, and a persistent weekday review cursor.
4. A live source-identity check before editing; changed sources must be refreshed and re-extracted first.
5. An explicit source-cell attestation before save, followed by a second source check.
6. Schema and schedule validation followed by projection into `content/spots/<slug>.md`.

Sequential human repair is **Save-all**, not per-card Save. Confirm every
unpublished kept-window card, then one Save-all writes the edited
envelopes and projects both windows or none (`attested_by: human`; no
0.9 grounding floor). Per-card sequential confirm does not write
`reviewed.json` or `project()`. Saving one sequential window is the
10-day trap. Ordinary Save+project stays for Hamilton-class unique-grid
repair.

Human saves, automatic publication, closure notices, and sequential sittings
share `publish_reviewed` in `publish.py`. Callers retain their eligibility and
live-source checks. Agent transcriptions use `agent-reference` and remain
distinct from human and CI attestations. The shared
boundary writes and projects the whole sitting; any write, validation, or
projection failure restores both content and prior reviewed files byte for byte.
Files newly created during a failed sitting are removed.

Use `just schedules-review --no-open` to print the URL without opening a browser,
or `just schedules-review --port 4317` to choose a fixed local port.

If projection fails after a manual `reviewed.json` edit, run `just schedules project <slug>` to finish.

If you edit an already-reviewed `reviewed.json` by hand, re-run
`just schedules project <slug>`, then `just release`.

To start over from raw extraction on a given pool, delete its `reviewed.json` and re-run `just schedules-review`.

## Eval

```sh
just schedules-eval               # writes tmp/eval-<timestamp>.md
just schedules-eval --stdout      # prints the same report
just schedules-eval --all-dirs    # include historical review dirs (default: latest only)
```

The eval reads existing per-review artifacts — no API calls. Quality baseline
is same-dir provider JSON vs a human Save or omitted `attested_by` (legacy).
CI-attested dirs, including carried CI attestations, are not same-dir truth
and are never scored CI vs CI. Copying an approval does not change its origin.
Agent-reference snapshots are development evidence, not human approval, and
are kept distinct from legacy, human, and CI origins. When the latest dir is
`attested_by: ci` or `attested_by: agent-reference`, eval may look
back to an older human or legacy envelope and list that pair in a
**seasonal-delta** table only. Seasonal-delta F1 is not the quality aggregate.
The evaluator recognizes `reviewed.json` and `source-bundle.json` as evidence
files, so they are not provider predictions. Recorded provider failures and
unsupported historical artifacts are listed as unscored; malformed eligible
provider artifacts fail the command with their path and reason.
The semantic table also compares effective windows, schedule basis, closures,
access hours, access exceptions, physical pools, and exclusions. Missing
reference coverage is `unknown/unmeasured`, not a match; session F1 remains a
narrow session-only diagnostic.

Run before and after any prompt or schema tweak as an observational check.
Do not gate on "require improvement" against a CI-attested fall grid.

## Operating evidence (2026-09-12)

This review used 82 committed capture directories dated 2026-04-19 through
2026-09-09 and the retained decision log through 2026-09-09. Hosted temporary
automation artifacts are not present locally, and the repository does not have
operator-minute, per-source elapsed-time, or intervention records. The run
history therefore describes workflow behavior, not recurring labor cost.

The site defines PostHog events for page views, filters, pool opens, outbound
links, maps, language changes, web vitals, and conditions failures. No local
aggregate or historical export is available, so visitors, pool and locale
usage, planning demand, and user impact are unknown. Outbound clicks remain
intent signals rather than completed visits. Events are dropped when PostHog
is unavailable; the Worker does not retain local aggregates.

The strongest operational evidence is the weekly Monday 16:00 UTC schedule,
source/configuration cache reuse, retained capture corpus, and receipts that
record run status, builds, commands, changed paths, promotion, published
slugs, and deployment URL. Receipts do not record start/end timestamps,
per-source elapsed time, operator minutes, or intervention. Browser batches,
paid calls, holds, cached runs, and deployment outcomes remain in the dated
decision log; individual trials were manual or hosted workflow observations,
not a controlled unattended labor study.

A bounded sample from the decision log separates capture work from schedule
publication. The 2026-09-06 extraction-only cutover made no model requests,
settled at $0, held ten PDF inputs for closure review, and returned one direct
success, seven unchanged direct results, and seven direct failures; it changed
evidence and registry state, not published swimming hours. The 2026-09-08
hosted six-source capture used 33 of a 300-second browser budget, made no model
requests, settled at $0, produced two manual access-hours candidates and four
holds, and published only the separately approved Pomeroy source. The later
deterministic publication run `34413507767` published five supported source
families after exact-commit CI, deployment, and live browser checks; its
retained artifact records the source captures, hashes, reports, and budget
receipts. Browser seconds are run accounting, not an invoice, and none of
these records measures operator minutes or unattended human effort.

| Source family | Current recommendation | Benefit and cost | Evidence and reconsideration trigger |
|---|---|---|---|
| City PDFs and discovery | Retain weekly; simplify cache reuse and deterministic prechecks | Finds changed documents without adding a second scheduler; PDF review and closure holds remain costly | 82 captures and repeated hosted trials support workflow value. Reconsider after source-change and missed-update rates are measured. |
| Browser HTML sources | Retain weekly capture and deterministic parsing | Preserves blocked-source evidence; browser seconds and parser maintenance are ongoing costs | Retained HTML/rendered captures and publication outcomes support the path. Reconsider if change frequency or missed updates does not justify browser work. |
| Structured direct HTML/workbooks | Retain weekly detection and avoid model calls | Low extraction cost; manual publication remains for ambiguous sources | Existing direct artifacts show the path works. Reconsider with source-change and correction rates. |
| Product analytics | Retain instrumentation; defer cadence or product claims | No new machinery or privacy exposure; interpretation waits for aggregates | Request read-only weekly aggregates by pool, locale, event, and result count before changing investment. |
| Conditions | Retain hourly refresh | Protects freshness; user impact is not measured locally | Mechanism and failure logging are present. Reconsider with Worker freshness and failure aggregates. |
| Midnight static rebuild | Superseded on 2026-09-12; retain the hourly conditions refresh only | Date-independent pages and Pacific rollover/print checks removed the need for a calendar rebuild; conditions freshness remains runtime work | The completed date-independent-page and daily-rebuild tasks, `worker/src/index.ts`, and `worker/wrangler.toml` define the current behavior. Revisit only if a new static calendar dependency is introduced. |

The smallest missing measurements are a read-only analytics aggregate, a
receipt export with timestamps and per-source outcomes, an operator-minute
ledger, and source-change/missed-update rates. No cadence, telemetry, external
issue, or production setting was changed by this review.

## Schedule ownership decision (2026-09-12)

At the fixed Pacific date 2026-09-12, the registry contains 25 canonical pools
and the current/upcoming Markdown contains 26 schedule windows. The inventory
below maps every live or future window to retained accepted evidence. The Koret
row also records the later safety withdrawal; it does not renew the original
approval. “Exact”
means the repository’s canonical comparison matches; that comparison ignores
formatting, evidence prose, and notes. North Beach is operationally equivalent
but has a metadata/provenance mismatch.

| Pool | Current/upcoming window(s) | Accepted evidence | Result |
|---|---|---|---|
| Balboa | 2026-09-01–12-12 | `data/balboa-pool/2026-08-20-d6f218710372/reviewed.json` | Exact |
| Coffman | 2026-08-18–12-12 | `data/coffman-pool/2026-08-20-0345cb25881b/reviewed.json` | Exact |
| Garfield | 2026-09-08–12-10 | `data/garfield-pool/2026-08-20-7f5c0074e8dd/reviewed.json` | Exact |
| Hamilton | 2026-08-18–12-12 | `data/hamilton-pool/2026-08-20-c8e193806d9e/reviewed.json` | Exact |
| Martin Luther King Jr. | 2026-08-18–09-26; 2026-09-29–12-12 | `data/martin-luther-king-jr-pool/2026-08-20-838c12e25ad1/reviewed.json` and `data/martin-luther-king-jr-pool/2026-08-20-2e1c7d942a7a/reviewed.json`; document IDs 29802/29803 | Exact |
| Mission | 2026-08-18–10-17 | `data/mission-community-pool/2026-09-02-67f2a420e8fc/reviewed.json` | Exact |
| North Beach | 2026-09-01–12-12 | `data/north-beach-pool/2026-09-06-e494dea3b5f8/reviewed.json` paired bundle | Operational only; metadata/provenance differs |
| Rossi | 2026-08-16–12-10 | `data/rossi-pool/2026-08-20-cb8abdbbedda/reviewed.json` | Exact |
| Sava | 2026-08-29–11-02 (recommendation cutoff) | `data/sava-pool/2026-09-09-4b1055669e1d/reviewed.json`; conflicting November grid `data/sava-pool/2026-10-30-eb848200d8e2/source.pdf`, document IDs 30037/30374 | Prior approval unchanged; recommendations withdrawn from November 3 pending source-conflict review |
| JCCSF | 2026-09-09–09-22 | `data/jccsf/2026-09-09-f1baf58cd35c/reviewed.json` | Exact |
| Koret | 2026-08-12–10-21 (recommendation cutoff) | `data/koret-center/2026-08-23-890e0daca506/reviewed.json`; October 22 and November 7 closure captures | Historical reviews unchanged; availability withdrawn from October 22, not a new attestation |
| Pomeroy | 2026-09-09–09-22 | `data/pomeroy-pool/2026-09-09-e786c784f602/reviewed.json` | Exact |
| 24 Hour Fitness Potrero | 2026-05-17–open | `data/24-hour-fitness-potrero/2026-05-17-c884d75c863b/reviewed.json` | Exact; two equivalent reviews |
| Bay Club Gateway | 2026-09-09–09-22 | `data/bay-club-gateway/2026-09-09-9ae8b6715d45/reviewed.json` | Exact |
| Presidio YMCA Letterman | 2026-09-09–09-13 | `data/presidio-ymca-letterman/2026-09-09-f0f8836ffee8/reviewed.json` | Exact |
| Stonestown YMCA | 2026-08-12–open | `data/stonestown-ymca/2026-08-12-02ae777b67ce/reviewed.json` | Exact |
| Embarcadero YMCA | 2026-09-09–09-22 | `data/embarcadero-ymca/2026-09-09-fe95a6a56f7e/reviewed.json` | Exact |
| Chinatown YMCA | 2026-09-09–09-22 | `data/chinatown-ymca/2026-09-09-fa16884f0c67/reviewed.json` | Exact |
| Fitness SF Fillmore | 2026-09-09–09-22 | `data/fitness-sf-fillmore/2026-09-09-eb19802b51f5/reviewed.json` | Exact |
| City Sports 20th Ave | 2026-09-09–09-22 | `data/city-sports-20th-ave/2026-09-09-e5e94d9f6afd/reviewed.json` | Exact |
| 24 Hour Fitness Ocean | 2026-07-06–open | `data/24-hour-fitness-ocean/2026-06-15-05a7be9dc1fb/reviewed.json` | Exact |
| Equinox | 2026-09-09–09-22 | `data/equinox-sports-club-sf/2026-09-09-bd0fcd0ccae2/reviewed.json` | Exact |
| SFSU Mashouf | 2026-09-09–09-22 | `data/sfsu-mashouf/2026-09-09-7c086f2f60cd/reviewed.json` | Exact |
| UCSF Millberry | 2026-09-09–09-22 | `data/ucsf-millberry/2026-09-09-8f7f3cbf0bf4/reviewed.json` | Exact |
| UCSF Bakar | 2026-09-09–09-22 | `data/ucsf-bakar/2026-09-09-8f7f3cbf0bf4/reviewed.json` | Exact |

Canonical Markdown remains authoritative. Reviewed snapshots support
regeneration, verification, and correction; publication writes them and then
projects them through the stateful window merge. Manual corrections, such as
Sava’s noon repair and Balboa’s December 12 correction, remain represented in
human-attested snapshots. Sequential windows are saved and projected as a
complete set, and North Beach retains ordered Cool/Warm identities, hashes,
URLs, captures, and configurations.

The fixed-date temporary reconstruction found zero operational fact
mismatches, with 24 pools and 25 windows matching full canonical fields and
North Beach the only remaining operational-only case. A latest-only
reconstruction loses MLK’s 2026-09-29 window. North Beach also contains
Markdown enrichment (`reason_code` and source notices) that its accepted bundle
does not reproduce. Retention based only on latest capture recency is therefore
insufficient for simultaneous live windows.

The decision is to keep Markdown authority. A future migration would first
need a read-only verifier that accepts an explicit Pacific `--as-of` date,
indexes accepted envelopes by `(slug, effective_start)`, requires complete
paired/sequential identities, reconstructs only in temporary files, compares
operational and canonical facts, and fails on the North Beach enrichment gap.
Before that verifier exists, retain every accepted envelope supporting a
live/future window, its source bytes and hash, provider/direct artifact,
configuration, attestation/carry chain, sequential siblings, paired bundle
members, and supplemental originals cited by corrections. The ownership rule
does not change in this task.

## Autonomous extraction and publication

`schedules automate` runs the hosted pipeline. It replaces the earlier
rolling-PR workflow: verified updates go straight to `main`, and unclear
closure notices get a separate draft review PR.

The full run is Monday at 16:00 UTC (09:00 Pacific daylight time, 08:00 standard
time). On other days at the same time, `schedules detect-changes` checks the
nine city pools' official documents without model calls or browser capture.
New source hashes, changed extraction configuration, or unresolved discovery
start the existing full pipeline. An unchanged preflight skips it; a failed
preflight falls back to the full pipeline so failures reach the operator issue.
Detection has a ten-minute command deadline inside its fifteen-minute job.
A command timeout writes `source-changes.json` with `detection_timeout` and
fails normally, allowing the gated fallback to run and preserving time for the
evidence upload. Explicit workflow cancellation does not start that fallback.
Detection reports are retained for 30 days. Discovery does not rewrite the
registry in this preflight, and detection never approves or publishes hours.

Every scheduled run also checks canonical pool schedule coverage from today
through seven days ahead in Pacific time. `just schedules coverage` runs the
same read-only check locally. Adjacent schedule windows count as continuous
coverage; a successor separated by even one uncovered date is reported. Known
closures count as covered information, not as available swimming. Sources with
no published end date retain their authored meaning; this check invents no
expiry date. It never extends or edits a schedule.

One deduplicated coverage issue lists the first missing date and next known
window for each affected pool. It closes when coverage is restored. This job
also runs when publication is disabled, so the kill switch cannot hide an
approaching expiry. Reports are retained for 30 days.

The separate `schedules-watchdog` workflow runs daily at 20:00 UTC. It checks
that `schedules.yml` is active and that both its scheduled `read` and `publish`
jobs succeeded within 36 hours. Skipped jobs, alert jobs, and manual runs cannot
supply those heartbeats. A disabled workflow or overdue heartbeat is reported
explicitly in one deduplicated watchdog issue; the watchdog never reenables
publication. Its separate trigger can detect a disabled schedule workflow, but
cannot detect a GitHub-wide scheduler outage or its own disablement.

`schedules.yml` reads every publisher in `schedules/publishers.toml`; `live = true`
controls which workflow publishes each pool's hours. Only non-live publishers
(`ymca`, `equinox`, `usf-koret`, and `pomeroy`) are not yet published by
`schedules.yml`. Legacy manual runs remain available and default to `extract-only`.
Both legacy modes require `SCHEDULES_AUTOMATION_ENABLED=true`; unset means disabled.

Unchanged source/configuration pairs reuse cached extraction without model
calls.

Source GETs retry only transport failures and transient HTTP responses. A
`Retry-After` delay of up to 30 seconds is honored; longer delays defer the
source to a later run rather than retrying early. Missing documents and access
denials are not retried. The operator issue now names affected pools and gives
specific guidance for removed sources, access failures, format changes, source
fact disagreements, and closure review. Raw exception text remains in the
retained extraction report, not the public issue's recovery guidance.

Each full run also retains `metrics.json` beside its publication receipt and
adds a per-pool table to the Actions summary. It distinguishes cached results,
failed results, review holds, and verified live publications. Paired/sequential
captures remain separate results within one pool; counts are not estimates of
operator effort. The receipt records total elapsed time and extraction-command
durations. Missing or unreadable reports remain visible, and a failed deployment
never counts as a live publication. Operator minutes are explicitly unmeasured.
Use these retained observations to compare sources before changing their cadence
or granting an additional model any responsibility.

### Run contract

Paid calls are bounded only by the OpenAI project spend limit; this repository
keeps no ledger of its own. An OpenAI quota or authentication error fails that
pool's paid extraction for the week like any other provider failure, and the
operator issue reports the failed command.

1. Fetch current main into an isolated worktree. Discover once, run structured
   sources, then run the pinned OpenAI provider without a second discovery.
   Cache reuse requires matching source bytes and the full extraction configuration.
2. In `extract-only` mode, retain evidence and stop without projecting content,
   committing, or pushing a candidate.
3. In `publish` mode, independently verify source sessions, dates, and closures.
   Hold unclear pools and retain prior valid data; never extend expired hours.
   Non-production PDF artifacts cannot use the old percentage-based grounding
   check to obtain automatic approval. Human review remains an explicit repair path.
4. Validate the generated-file allowlist before staging and committing. Direct
   source changes to capture time and clock-derived start alone do not create
   content commits. PDF dates remain substantive facts.
5. Push one generated commit to `auto/schedules/<run>-<attempt>-<build>`, wait up
   to twenty minutes for its exact successful CI run (the fifteen-minute job
   plus startup allowance), and fast-forward main only if its head still
   matches the recorded base. No PR and no force push. If main moves, rebuild
   once in a new worktree. Reuse only source/extraction cache files, not previous
   publication decisions or concurrently edited files.
6. Verify the deployed commit, all canonical spot records, live conditions, and
   all pool pages in WebKit and Chromium. The browser checks use a non-Pacific
   visitor timezone, check Today rows and weekly windows, and require map tiles
   to load. A watermark does not fail the map check. Stop after twenty minutes
   if deployment cannot be verified. Only then report a live publication.
7. Append the run's OpenAI token usage to the GitHub step summary.

The content-writing job cannot write issues. A separate read-only-evidence job
updates one operator issue when failures or held pools change. It closes that
issue after a clean run. Repeated identical failures do not create new issues
or comments. A pushed commit without a verified deployment is not a success.

### Closure review PRs

An unclear PDF closure stops that pool before a paid model call when possible.
The extraction report preserves the source hash, notice text, and unresolved
checks even when no model artifact exists. Closure-flyer source mismatches also
enter the review queue. Verified updates for other pools still use checked
direct-main publication.

A separate job (`schedules closure-prs --evidence <dir>`) opens a draft PR on
`review/closures/<pool>-<PDF hash prefix>`. Its generated diff contains only the
source PDF and `closure-review.md`, never guessed closure hours, a CI
attestation, or projected content. The PR includes the source evidence and a
checklist for a human correction. It never auto-merges. Merging the evidence
note alone does not resolve a closure or approve hours.

The full PDF hash is checked before any write. An existing open, closed, or
merged PR for the same pool/source is reused rather than reopened. New PDF bytes
create a new review. Existing review branches without a PR are preserved for
operator recovery; automation does not force-push over reviewer edits. Close an
unresolvable PR with a reason, or add a corrected human-reviewed snapshot and
content changes before merging. Other failures remain in the operator issue.

Extraction-only trials do not open PRs. The PR job has no OpenAI key and cannot
make extraction calls. Its separate GitHub token needs Pull requests read/write
as well as Contents read/write. PR receipts are retained with the run evidence.

### Enablement checklist

Keep these requirements in place for enabled runs:

- Set the cap on paid extraction in the OpenAI project's spend limit. Cloudflare
  plan limits bound the browser captures.
- Store `OPENAI_API_KEY` and a repository-scoped `SCHEDULES_BOT_TOKEN` as Actions
  secrets. The publication token needs Contents read/write and must trigger CI;
  the built-in Actions token is not its publication fallback. The workflow uses
  the built-in token only for read-only CI lookups.
- Store `CLOUDFLARE_BROWSER_API_TOKEN` as a secret and `CLOUDFLARE_ACCOUNT_ID`
  as a repository variable for the blocked-HTML browser captures.
- Keep main's required `check` status, strict updates, administrator enforcement,
  and no force pushes. Permit the publication token to create closure-review PRs;
  auto-merge is not used.
- Set `SCHEDULES_AUTOMATION_ENABLED=true`, dispatch an `extract-only` trial, inspect
  its evidence and usage, then run a checked publication trial. Confirm hosted
  CI, main promotion, and the exact live deployment before declaring autonomy.

### Source-format recovery

The deterministic parsers support Pomeroy's explicit weekday/date-range holiday
notice and City Sports' empty cancellation-reason marker only for an already
identified non-aquatic class. Aquatic, facility-wide, and unscoped cancellations
remain held. Pomeroy validates every weekday in a range; it never infers dates
from a holiday name alone.

Koret's closure-only workbook remains held for review. A reopening month marked
TBD is not a confirmed date; do not invent a dated closure, emit an invalid
`temporarily_closed` model, or restore hours from hidden sheets.

Gateway and Equinox can produce dated **facility-access** exceptions from the
supported explicit holiday formats. They cannot create swim sessions or extend
regular availability. Dates, scope, duplicated hours, and repeated timestamps
must agree; unknown notices and media remain held. Independent daily summaries
and Equinox's Today row must agree with the applicable observed-day weekly or
holiday hours. A disagreement requires clarification, not permission to choose
the more convenient value.

Gateway's recognized Open today widget is a weekly-derived template placeholder,
not independent hours evidence. Its exact captured inline updater and unique,
correctly scoped source/target must match the pinned contract; changed or
ambiguous widgets remain held even when their placeholder happens to agree.
The placeholder must still be a clean hours range. Both complete weekly groups,
explicit holiday reductions (including on the holiday), and whole-page notices
remain checked. Recognition establishes the source role, not that JavaScript
always executes successfully. It does not create swim sessions or change
publication eligibility.

A bare `CLOSED M/D` session exclusion is recognized only as the final line of
a complete observed cell: `Lap Swim` or `Parent & Tot (1) / Senior Swim (3)`,
one printed time range, then one closure date. The notice must belong to that
same non-facility cell. The date must resolve uniquely inside the printed
window and match the cell's weekday. Other program headings or lane counts,
date lists, year suffixes, qualifiers, and unconsumed text remain held in this
bare form.
Mission's two October 20 cell exclusions do not replace its independent timed
and full-day facility notices or turn Parent & Tot into a supported swim
category.

Ambiguous Balboa in-service notices and Sava's conflicting documents/closure
dates remain on the review path. Preserve the source and resolve each notice's
dates, times, and affected programs before publishing; do not extend prior
schedules or drop one sequential window.

Provider failures retain a credential-free `transport.json` recording HTTP
status and an allowlisted failure code. A 429 without a recognized quota code
is reported as rate limiting, not assumed to be exhausted credit. A recognized
`insufficient_quota` response asks the account owner to review billing or the
project limit. Neither 429 case is retried within that extraction call; a later
scheduled extraction or stale-main rebuild is a new attempt. No key, raw error
body, or automatic spending-limit change is part of this recovery.

Changes to the PDF provider or its grounding implementation invalidate the PDF
extraction-configuration fingerprint, including otherwise unchanged PDFs. The
club parser code contributes to the shared direct-artifact configuration, not
the PDF/OpenAI configuration. Inspect an authorized `extract-only` trial before
enabling a new publication rollout; local fixture replays do not establish
current source availability or provider-account health.

### Evidence and recovery

Each run retains `tmp/automation/result.json`, per-build discovery and publication
reports, source PDFs, provider artifacts, accepted snapshots, request/response
files under `api-attempts/`, and browser-capture evidence as a GitHub artifact
for 90 days. The receipt records base and candidate commits, changed paths,
CI URL, outcomes, and confirmed live updates. Each build records its stage and
candidate commit before promotion. The child writes a structured promotion
receipt by atomic file replacement rather than requiring the parent to recover JSON from stdout;
only validated fields enter the retained run result. Failure codes distinguish
candidate CI failure/timeout, promotion failure/timeout, and unverified deployment.
The promotion subprocess has a twenty-two-minute bound. If the child times out or exits unsuccessfully, the
parent checks main read-only: only the exact candidate plus a retained exact-CI
success can proceed to live verification. Otherwise the receipt reports main as
candidate, different, or unknown without claiming publication. An unreadable or
invalid receipt still permits read-only main reconciliation, never publication.
A publish build requires forty-seven minutes remaining before expensive stages
and before promotion: twenty-two for promotion, twenty for live verification,
and five for evidence upload. Every subprocess is bounded by the remaining job
time minus that evidence reserve. The hosted deadline is recorded before
dependency installation, so slow apt setup counts; local runs default to the
same 110-minute lifetime. The main Workers Builds CI gate remains bounded at fifteen
minutes; it does not inherit the longer candidate-promotion wait.
Run artifacts exclude credentials and raw transport logs.

Set `SCHEDULES_AUTOMATION_ENABLED=false` to stop future runs. This does not cancel
a run already started: cancel that run separately when needed.
`SCHEDULES_AUTO_PROJECT=false` also rejects local publication mode.

For incorrect published data, keep automation disabled, inspect the retained
source and receipt, and prepare a scoped corrective commit. Add each incorrect
PDF SHA to
[`schedule-tools/src/schedules/quarantine.toml`](../schedule-tools/src/schedules/quarantine.toml)
so a later `publish-pending` run cannot automatically accept it:

```toml
[[quarantine]]
pdf_sha256 = "<64 lowercase hex characters>"
slug = "hamilton-pool"
reason = "wrong Saturday family swim"
added = "2026-09-12"
```

The quarantine applies to automatic publication; human review may still
attest a corrected source. Remove the row only after the corrected evidence
has been reviewed. Use `just schedules-review` for explicit human correction;
save all related sequential windows together. Test and verify the corrective
deployment before enabling automation again. Do not reset main to recover.

Past trial runs, their spend, and the source exceptions they exposed are in
[`schedules-decision-log.md`](schedules-decision-log.md).

## Future

The [Jev classification trial](jev-trial.md) provides a separate offline replay
and explicit paid-request tool. It has no publication authority. Historical
corpus review and credentialed model evaluation remain prerequisites to any
production routing proposal.

Semantic XLSX fingerprinting remains separate work. This workflow uses existing
source-byte identity and does not introduce semantic identity or canonicalization.

Open source follow-ups (Chinatown, Stonestown, Koret, 24 Hour Fitness, and the
reuse rule for the approved Sava and Balboa reviews) are tracked under
**Deferred schedule work** in
[`schedules-decision-log.md`](schedules-decision-log.md).
