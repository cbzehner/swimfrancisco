# Agent-read schedules

This proposal describes the original design. See the [operator guide](../../schedules/README.md) for the implementation and [publisher settings](../../schedules/publishers.toml) for rollout status.

## What changes for people

A swimmer opens a pool page and sees the next days with exact swim times. Each
day is either verified or says CHECK and links to the official page.

You do nothing in an ordinary week. When a pool publishes a new schedule, agents
read it, check it and publish it. You hear about it only when a pool stays on
CHECK for three days or a publisher's "verified through" date is about to pass.

## Why

- Since September 9, pool pages changed in 390 page-commits. The weekly hours
  changed 19 times.
- Since October 20, 40 of 65 runs failed, and 37 of those blocked other pools
  that were ready.
- About 31,000 lines of Python and Python tests support this.
- A one-page playbook and no site-specific code matched the published site on
  171 of 176 pool-dates across six sources. Most of the published answers were
  never checked by a human, so this shows agreement with the site and not accuracy.

## How it works

One daily job handles about 11 publishers independently. A publisher is whoever
writes the hours: Rec & Park covers nine pools, the YMCA four.

1. **Watch** (code). Capture everything on the publisher's list of expected
   pages and documents. If all of it was captured and nothing changed, extend
   "verified through" and stop.
2. **Read** (agent). One agent reads everything the publisher printed and
   returns facts. Every fact has an exact quote and its source. It has no tools,
   network access or credentials.
3. **Check** (agent). A second agent, from another model family, starts at the
   official website and answers "when can I swim on each date?" It never sees
   the first answer. It can only fetch pages on the publisher's own domains, and
   it reports any schedule or notice that isn't on the expected list.
4. **Compare** (code). Compile both answers to open times per pool, program and
   date. Apply the hard rules below.
5. **Publish** (code). Commit the dates on which both agents agree. Every other
   affected date becomes CHECK. One publisher's failure never blocks the others.

### Who can publish what

| Situation | Result |
| --- | --- |
| Both agents agree and every hard rule passes | Publish |
| The agents differ on a date | CHECK until the source changes |
| A hard rule fails | CHECK. No agent can override it |
| The source changed but couldn't be read or checked | Withdraw the affected hours now |
| The source can't be reached | Keep verified dates, then CHECK after "verified through" |

The agents make the publishing call by agreeing, and nobody waits for you. Code
only enforces the rules you set in advance.

A result is tied to a hash of the publisher's complete capture, not of one PDF. The
job doesn't ask again until that changes, so it can't retry its way to a yes. The
cost is that an unclear seasonal PDF can leave a date on CHECK for months. When the
same disagreement recurs, settle it once in the playbook.

"Parent and Tot" is the first example. It caused 15 of the 16 differences in the
seven-PDF test, and the reader was right to list it. The city's June 2026 schedules
define it as "Family swim for kids up to 6 and their Parents". They mark "Parent/Tot
Lessons" separately as needing registration. The live site leaves out Hamilton's and
Rossi's sessions. Proposed rule: publish it as its own program, found under the
Family filter, and never publish the lessons.

A third agent that breaks ties is left out. It would turn a detected doubt into a
confident answer, and it can't fix a mistake both agents share. Reconsider it only
if the shadow run shows that disagreement alone misses the coverage target, and
replay shows that tie-breaking recovers those dates safely.

### Hard rules

- **Holidays.** On a public holiday or its eve, regular hours become CHECK unless
  the source states that day's hours.
- **Scope.** A notice for all of a publisher's pools applies to each of them.
- **Complete sources.** Every expected page was captured. A missing one, or a new
  one the checker found, blocks the dates it could affect.
- **Exceptions.** Every closure, cancellation or special-hours notice in the source
  is used by a fact or listed as not applying. Any other one blocks its dates.
- **Quotes.** Each quote appears in the captured source and contains the fact's
  times.
- **Expiry.** Nothing shows past its printed end date or "verified through".

## Where Jev fits

[Jev](https://docs.typesafe.ai/introduction) answers small typed questions with a
probability. It doesn't write text. TypeSafe documents weak spots in
[date comparison, counting, multi-step reasoning and adversarial text](https://docs.typesafe.ai/model-jaggedness).
That rules it out as either agent. It suits two checks that are hard to write as
code:

| Check | Question | Failure it catches |
| --- | --- | --- |
| Closures | Given everything a publisher printed: does any notice close this pool, or shorten its hours, on this date? | A closure both agents missed, including one printed on another pool's PDF |
| Scope | For each notice: this pool, all pools, one session, lessons only, or unclear? | A citywide notice applied to one pool |

**Jev has a veto and nothing else.** If it reports or suspects a closure and the
agents show regular hours, the date becomes CHECK. A clear answer never publishes
anything, because Jev sees the same captured text as the reader. It can't notice a
page nobody captured.

### First test, December 23, 2026

`jev-1.16.0` answered about 4,000 questions for roughly one cent. Correct answers
came from the published schedules, which mostly haven't been checked by a human.

| Test | Result |
| --- | --- |
| Closure dates across seven winter PDFs read together | Found all 27, plus an early finish at Rossi we hadn't listed as a closure. No false alarms on the other 98 dates |
| Two real Balboa mistakes both readers had made | Caught December 12 (0.98). Unsure about October 20 (0.38) |
| Planted wrong times, days and programs in older PDFs | Doubted 100%, 98% and 97% |
| Correct sessions in those older PDFs | Wrongly doubted 6% |

The closure check is the one to carry into the replay. Treating anything from 0.3
up as a possible closure would have caught both Balboa mistakes and all 37 closure
dates, while wrongly flagging 4 of 192 ordinary dates. That cutoff was chosen after
seeing the answers, so it needs a fresh test. All four wrong flags are Thursdays
near an "every 4th Thursday" notice. Work out in code which Thursday a date is, and
put it in the question.

Checking every session is accurate but too jumpy for a veto. At a 0.3 cutoff it
would put 11% to 17% of pool-days on CHECK. Record it during the shadow run and
don't let it block anything.

**Adopt the closure check only if it earns its place.** Count only wrong hours that
get past both agents and every hard rule. Keep it if it clearly reduces those
without pushing verified dates below the 98% target. One lucky catch isn't enough.

Pin `jev-1.16.0`, which TypeSafe supports through at least December 2028. Either
way, delete `jev_trial.py`: it sorts documents by type, and this design has no such
step.

## Data

One facts file per publisher is the only record:

- `window`: the printed start and end
- `weekly`: day, program, start, end, pool label, quote, source
- `changes`: dates, scope, closed or special hours, quote, source
- `not_applied`: notices that change nothing, with a reason
- `verified_through` and the hash of the complete capture

The build compiles facts into dated open times. The browser shows those times and
no longer combines weekly rows, closures, exceptions and overlapping windows. The
usual week still comes straight from `weekly`. Captured sources stay in Git beside
the facts they support.

## Code

New code is JavaScript, like the rest of the build. The Python isn't ported. It is
deleted as each publisher switches over.

| Part | Rough lines |
| --- | --- |
| `sources.toml`, playbook | 200 |
| Watch, read, check | 400 |
| Rules, comparison, calendar | 350 |
| Tests and a permanent replay set | 500 |

These are estimates. Data commits run the rules and a site build, never the code
tests. Code tests never read live data.

Deleted: discovery, per-site parsers, publication gates, the review site, the eval
harness, pruning, promotion scripts, closure PRs and `limits.toml`.

## Getting there

0. **Before December 31.** In the current pipeline, stop one pool from blocking
   the others and make alerts notify. City schedules end between December 31 and
   January 2.
1. **Replay.** Run the reader on all retained PDFs, the known holiday mistakes and
   planted errors. Run it more than once to measure consistency. Test Jev here.
2. **Shadow.** Run beside the current site for four weeks without publishing.
3. **Exit test.** You check 100 pool-dates by hand, weighted toward holidays and
   changes. Any wrong published hour stops the switch. At least 98% of dates must be
   verified rather than CHECK. A clean result is encouraging but doesn't prove an
   error rate, because dates that share a schedule aren't independent.
4. **Switch** one publisher at a time, city pools last. Delete each old parser as
   its replacement takes over.

## Measures

- Wrong hours shown, from a monthly hand-checked sample: zero.
- Dates in the next seven days with verified hours: 98%.
- Pools blocked by another publisher's failure: zero.
- Your time: under 15 minutes a month.

## Credentials

The reader and checker use the `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` secrets
already in GitHub Actions. Jev needs a `TYPESAFE_API_KEY` secret there if it is
adopted.

## Open decisions

- Which model runs each role. The replay should decide.
- How long the shadow run lasts if few schedules change during it.
