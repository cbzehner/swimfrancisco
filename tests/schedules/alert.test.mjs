import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scheduleProblem } from "../../schedules/alert.mjs";

const today = "2026-12-28";
const pool = (last, held = []) => ({ published: 5, last, held: held.map((date) => ({ date, reasons: [], times: "" })) });
const publisher = (pools, rest = {}) => ({ publisher: "rec-park", live: true, status: "unchanged", missing: [], unread: [], errors: [], pools, ...rest });
const problem = (results, jobs = { read: "success", publish: "success" }) => scheduleProblem({ results, today, jobs, runUrl: "https://example.org/run" });

test("an ordinary day says nothing", () => {
  assert.equal(problem([publisher({ sava: pool("2027-01-20", ["2027-01-01"]) })]), null);
});

test("three days on CHECK, a stopped run or an unread page reaches the owner", () => {
  assert.match(problem([publisher({ sava: pool("2027-01-20", ["2026-12-28", "2026-12-29", "2026-12-30"]) })]).alert, /show CHECK for the next 3 days: sava/);
  assert.match(problem([publisher({ sava: pool(null) })]).alert, /sava/);
  assert.match(problem([], { read: "failure", publish: "skipped" }).alert, /stopped \(read, publish\)/);
  assert.match(problem([], { read: "failure", publish: "skipped" }).alert, /Published hours are unchanged/);
  assert.match(problem([], { read: "success", publish: "failure" }).alert, /may or may not have changed/);
  const unread = problem([publisher({ sava: pool("2027-01-20") }, { unread: ["https://example.org/holiday"] })]);
  assert.match(unread.alert, /could not be fully read: rec-park/);
  assert.match(unread.lines.join("\n"), /example\.org\/holiday/);
});

test("hours ending soon are listed but do not interrupt anyone", () => {
  const ending = problem([publisher({ sava: pool("2027-01-02") })]);
  assert.equal(ending.alert, "");
  assert.match(ending.lines.join("\n"), /sava: verified hours end within a week/);
});

test("publishers that are not live are never a problem", () => {
  assert.equal(problem([publisher({ sava: pool(null) }, { live: false, errors: ["x"] })]), null);
});

test("the job that runs agents cannot push, and the job that pushes runs no agent", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/schedules.yml", import.meta.url), "utf8");
  const [read, publish] = [workflow.split("\n  read:\n")[1].split("\n  publish:\n")[0], workflow.split("\n  publish:\n")[1].split("\n  alert:\n")[0]];
  assert.doesNotMatch(read, /SCHEDULES_BOT_TOKEN|contents: write|GITHUB_TOKEN|github\.token/);
  assert.match(read, /persist-credentials: false/);
  assert.match(read, /schedules\/run\.mjs read/);
  assert.doesNotMatch(publish, /ANTHROPIC|OPENAI|CODEX|run\.mjs read|claude|codex/);
  assert.match(publish, /schedules\/run\.mjs publish/);
  assert.match(workflow, /group: schedules-extract\n/);
  // A failed staging step must stop the job instead of reading as "unchanged".
  assert.match(publish, /staged="\$\(node scripts\/check-build-ci\.mjs stage\)"/);
  // A run for one publisher knows nothing about the others, so it may not close their alert.
  assert.match(workflow.split("\n  alert:\n")[1], /if: always\(\) && github\.ref == 'refs\/heads\/main' && !inputs\.only/);
});

test("untrusted discovery text cannot create links or mentions in an operator issue", () => {
  const attack = "https://example.org/path\n@someone [click](https://invalid.example)";
  const issue = problem([publisher({}, { unread: [attack], errors: [attack], missing: [{ url: attack, error: attack }] })]);
  assert.doesNotMatch(issue.lines.join("\n"), /@someone|\[click\]|invalid\.example/);
});
