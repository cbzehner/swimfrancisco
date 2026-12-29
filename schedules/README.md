# Swim schedules

Two agents read what each pool publishes. Code puts a date on the site only when both
agree and every rule passes. Any other date shows CHECK with a link to the pool's own
page. Only publishers marked `live = true` change swimmers’ pages.

Rec & Park uses this workflow for all nine city pools. A citywide training closure
applies even if a pool’s own sheet shows regular hours. Each reader must account
for each copy. Cite the timed notice when another copy omits the hours. The checks
can also confirm a repeated cutoff across sheets.
If a citywide closure notice gives several distinct time windows, the checks
hold affected openings until the source makes each window clear. A matching
quote alone cannot establish which dates or programs each window covers.
A maintenance notice that clearly names another pool applies only there.

A lap session over ten hours on a schedule that also lists lap sessions of four
hours or less goes to CHECK. Compare the printed AM and PM markers and look for
a later copy of the same schedule before treating the long session as correct.

## One run

`.github/workflows/schedules.yml` runs every morning in two jobs.

1. **read** captures each publisher's pages and documents. It reuses a reading for up to 14 days if the sources, instructions and models stay the same. Otherwise a reader (OpenAI) and a checker (Claude) each return facts
   with exact quotes. The checker also browses the official site for pages we missed.
   A page it finds is captured, and both agents read again. For Rec & Park,
   Opus 5.6 then screens new questions about hours and programs for the owner.
2. **publish** runs no agent. It works out every date from the record, proves that each
   page will show exactly that, and pushes the change.

The agents read untrusted pages, so their job cannot push. The job that can push takes
the evidence in `schedules/record/` and the per-publisher capture status in `state.json`.

## Visitor hours and prices

The same run reads when visitors can use the two Aquatic Park clubs and what one visit
costs there and at a city pool. Each `[[visit]]` in `publishers.toml` is one place. They
have their own playbook and schema, so a change to one never makes the agents read every
swim schedule again. The checker does not browse for these.

`visits.mjs` decides each group (`hours`, `fees`, `payment`) by itself:

- **Hours and prices need both agents.** Every weekday, time, date and price must also be
  printed in its own quote.
- **A warning needs one agent.** A closed day or a holiday rule from either one counts.
- **Only this season's hours are kept.** They end on the season's last printed day.
- **Prices end the day before a later price list starts.** The run then reads it again. If
  only a later list is printed, prices wait for its date.

`data/visits.json` holds what was decided, for places marked `live = true`. A group
ends 7 to 14 days after a run last confirmed it, or sooner if its season or price list ends.
`checked` is the day the entry was written, so it can be a few days older. If the source changes and nobody can read it, or the
agents disagree, the group comes down at once. A disagreement is read again the next day.
The Aquatic Park and city pool pages show the file. A page names its place with `visit`,
and so does each club. The next run drops a group that has ended, and until then
`static/js/visits.js` hides it. The official link stays.

## Files

| Path | What it holds |
| --- | --- |
| `publishers.toml` | Who prints hours and which pages to read. Written by hand |
| `PLAYBOOK.md` | How the agents read schedules. Settle a recurring disagreement here |
| `VISITS.md` | How the agents read visitor hours and prices |
| `record/<publisher>/` | What was printed and what each agent answered. Written by runs |
| `calendar.mjs` | Turns facts into open times for a date |
| `decide.mjs` | Every rule that can hold a date back |
| `visits.mjs` | Decides visitor hours and prices, and writes `data/visits.json` |
| `pages.mjs` | Writes `content/spots/`, and checks the result with the site's own code |

## Why a date shows CHECK

- The agents gave different times.
- A quote is not on the page, or does not print the time.
- It is a holiday, and the source does not state that day's hours.
- A notice for all of the publisher's pools closes this one then.
- A page is missing, or the checker found one that nobody could read.
- Jev sees a possible closure that neither agent reported.
- The source changed and could not be read. Its old hours come down.

Jev is optional. Local `just schedules-agents` runs omit Jev even with an
inherited key. The [paid operator command](../docs/secrets.md#schedule-checks)
requires approval even in preview. The report says when its key is absent. If Jev fails, the
next run retries it without asking both readers to start over.

An unreachable site is different. Verified dates stay until they run out.

## Commands

You need `pdftotext` and `pdftoppm` (Poppler, in the devenv shell) and logged-in
`codex` and `claude` commands.

```sh
just schedules-agents --preview                 # read everything, decide, change no page
just schedules-agents --only rec-park --preview # one publisher
just schedules-agents publish --preview         # decide again from the last reading
```

The report is in `tmp/schedule-run/report.md`. Each workflow run also shows it.

## Schedule update emails

The schedule workflow compares the previous and proposed pages for today through
370 days ahead. It uses the site's schedule logic for swim sessions, facility
access and closures. Expired dates and changes to verification metadata alone
stay quiet. Each run archives grouped differences in `receipt.json` with its
decision artifacts.

Club hours, club fees and pool prices use the same emails. You hear about a new price,
an announced price increase, new hours, a newly announced closed day, and a fact that
came down. You do not hear about a fact that was only confirmed again.
A long closure sends about one email a week, as more of its days come into view.

- Swim schedule reductions, and dates or visitor facts that become unverified, trigger
  an early warning before promotion, without waiting for your review.
- After the production check confirms the exact commit, the owner gets one
  email summarizing all changed pools, with processing and verification times.
- If promotion fails or production verification times out, the owner gets
  an alert instead of confirmation. Runs that stop before preparing a change
  or lose their runner still depend on GitHub monitoring.

The Worker sends these messages separately from city questions. Failed
delivery produces a workflow warning and does not block the schedule.
A manual run with no staged changes tests authentication without sending mail.

## Questions for the city

The hourly Worker checks the latest deployed Rec & Park record. It emails the
[configured owner](../docs/secrets.md#owner-email) a plain-text
message with official links. Check the questions, edit them and forward them
to the city if useful. Only you contact the city. Email never changes hours.

Before a question about disputed hours or an unfamiliar program enters the
digest, Claude Opus 5.6 checks the timetable excerpts and both readings.
A label alone does not warrant an email when both readers agree. Conflicting
age limits for the same session do. Opus cannot change hours, dismiss GitHub
alerts or write the email.

The read job batches new questions into one tool-free call with a five-minute
timeout and a $2 CLI budget. The publish job checks each decision against the
question, evidence, policy and model. It reuses matching decisions, including
rejections. A missing decision keeps that question out of the digest and
raises a GitHub alert. The next read retries.

Requests for the next schedule bypass Opus when both readers agree on the
end date. The Worker asks about hours up to 14 days ahead and
replacement schedules within seven days of expiry. It skips records at least
14 days old. Technical failures stay in GitHub.

The Worker targets one message per Pacific day with new questions only.
The private `review` key in the conditions KV namespace holds the send date
and question IDs. A failed send retries on the next tick. A duplicate is
possible if delivery succeeds but saving the IDs fails or two ticks overlap.

## When you get an alert

An issue assigned to you means one of these:

- **A pool shows CHECK for three days.** Read the reasons in the report. If the agents
  disagree about what a phrase means, add a line to `PLAYBOOK.md`.
- **The checker found a page nobody reads.** Add it to `pages`, or to `ignore` if it
  says nothing about public swimming.
- **A page could not be captured.** Check whether the publisher moved it.
- **The run stopped.** Check the deployed revision and the run. Promotion can succeed before the smoke check fails.
- **Schedule automation is not running reliably.** The daily `schedules-watchdog` workflow opens this issue if `schedules.yml` is inactive or lacks a successful scheduled `read` or `publish` job within 36 hours.

- **A source may list a new swim program.** Open the publisher’s source in the record.
  Either reader can flag a new program. A separate PDF text check also looks for
  unfamiliar swim labels near times. It can miss labels or flag a class by mistake.
  The alert alone leaves verified hours in place. An unfamiliar program never creates
  a swim session automatically.

For a new name for an existing program, update the playbook, the printed label check and the PDF check.
For a new audience or activity, review the schema, calendar, page mapping, filters
and translations together. Add a test that follows the new session to the displayed
schedule. Keep simultaneous sessions distinct, as with lap swim and Parent and Tot.

The legacy Python schedule pipeline was retired at Git tag `legacy-schedules-archive`.
Publishers without `live = true` (currently `ymca`, `equinox`, `pomeroy`, and `usf-koret`)
are still read in preview mode for verification, but do not auto-publish and raise no
operator alert when their pages expire; their pages stay static and fall back to `CHECK`
with official links once their current windows end (Chinatown YMCA and Koret: 2026-12-31;
Equinox: 2027-01-05; Presidio/Stonestown/Embarcadero YMCA and Pomeroy: 2027-01-07) until
they are promoted to `live = true`.

To pause a publisher, remove `live = true` from `schedules/publishers.toml`, fix
`content/spots/<pool>.md` (or clear its schedules to show `CHECK`), and push. Then fix the
underlying rule in `PLAYBOOK.md` or `decide.mjs`, replay the record, and re-enable `live = true`.

To correct a wrong club hour or pool price now, remove `live = true` from its `[[visit]]`
entry, correct or delete the group in `data/visits.json`, and push. A run leaves the
entry alone while the place is not live.
