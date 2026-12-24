import { test } from "node:test";
import assert from "node:assert/strict";

import { reportOperatorIssue } from "../../scripts/lib/operator-issue.mjs";

const marker = "<!-- schedule-test -->";
const context = { repo: { owner: "owner", repo: "repo" } };

function tracker(issues = []) {
  const calls = [];
  const record = (name, apply = () => {}) => async (args) => { calls.push([name, args]); apply(args); };
  const find = (number) => issues.find((issue) => issue.number === number);
  return {
    calls,
    names: () => calls.map(([name]) => name),
    github: {
      paginate: async () => issues.filter((issue) => issue.state === "open"),
      rest: { issues: {
        listForRepo() {},
        create: record("create", ({ title, body, assignees }) => issues.push({ number: issues.length + 1, state: "open", title, body, assignees })),
        update: record("update", ({ issue_number, ...change }) => Object.assign(find(issue_number), change)),
        addAssignees: record("assign", ({ issue_number, assignees }) => Object.assign(find(issue_number), { assignees })),
        createComment: record("comment"),
      } },
    },
  };
}
const report = (t, problem) => reportOperatorIssue({ github: t.github, context, marker, title: "Needs attention", problem });
const failing = (alert, state = alert) => ({ state, alert, lines: ["Details"] });

test("a new problem opens one issue assigned to the owner", async () => {
  const t = tracker();
  assert.equal(await report(t, failing("Publication failed: ci_failed")), "created");
  assert.deepEqual(t.calls[0][1].assignees, ["owner"]);
  assert.equal(await report(t, failing("Publication failed: ci_failed")), "unchanged");
  assert.deepEqual(t.names(), ["create"]);
});

test("a changed alert comments, because an edit notifies nobody", async () => {
  const t = tracker();
  await report(t, failing("", { held: ["sava-pool"] }));
  assert.equal(await report(t, failing("", { held: ["rossi-pool"] })), "updated");
  assert.equal(t.names().includes("comment"), false);
  assert.equal(await report(t, failing("Publication failed: ci_failed")), "notified");
  assert.equal(t.calls.find(([name]) => name === "comment")[1].body, "Publication failed: ci_failed");
  assert.equal(await report(t, failing("Publication failed: ci_failed", { held: ["sava-pool"] })), "updated");
  assert.equal(t.names().filter((name) => name === "comment").length, 1);
});

test("a problem that recovers and returns alerts again", async () => {
  const t = tracker();
  await report(t, failing("Publication failed: ci_failed"));
  await report(t, failing("", { held: ["sava-pool"] }));
  assert.equal(await report(t, failing("Publication failed: ci_failed")), "notified");
});

test("an older unassigned issue gains the owner and an alert", async () => {
  const t = tracker([{ number: 1, state: "open", body: `${marker}\nold body`, assignees: [] }]);
  assert.equal(await report(t, failing("Publication failed: ci_failed")), "notified");
  assert.deepEqual(t.names(), ["assign", "comment", "update"]);
});

test("a failed comment is retried on the next run", async () => {
  const t = tracker([{ number: 1, state: "open", body: marker, assignees: [{ login: "owner" }] }]);
  const { createComment } = t.github.rest.issues;
  t.github.rest.issues.createComment = async () => { throw new Error("unavailable"); };
  await assert.rejects(report(t, failing("Publication failed: ci_failed")), /unavailable/);
  t.github.rest.issues.createComment = createComment;
  assert.equal(await report(t, failing("Publication failed: ci_failed")), "notified");
});

test("recovery closes only the issue that carries this marker", async () => {
  const t = tracker([
    { number: 1, state: "open", body: "<!-- another -->" },
    { number: 2, state: "open", body: marker, pull_request: {} },
    { number: 3, state: "open", body: marker },
  ]);
  assert.equal(await report(t, null), "closed");
  assert.deepEqual(t.calls, [["update", { owner: "owner", repo: "repo", issue_number: 3, state: "closed" }]]);
  assert.equal(await report(t, null), "healthy");
});
