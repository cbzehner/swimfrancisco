// One open GitHub issue per problem. Editing an issue notifies nobody, so the
// owner is assigned once and gets a comment whenever the problem changes.
const stateMarker = (value) => `<!-- state:${Buffer.from(JSON.stringify(value)).toString("base64")} -->`;
const alertMarker = (value) => `<!-- alert:${Buffer.from(value).toString("base64")} -->`;

/**
 * @param problem null when healthy; otherwise:
 *   state: everything the body reports. An identical state changes nothing.
 *   alert: what the owner must hear about, or "" for a routine update.
 */
export async function reportOperatorIssue({ github, context, marker, title, problem }) {
  const { owner, repo } = context.repo;
  const open = await github.paginate(github.rest.issues.listForRepo,
    { owner, repo, state: "open", creator: "github-actions[bot]", per_page: 100 });
  const issue = open.find((item) => !item.pull_request && item.body?.includes(marker));
  if (!problem) {
    if (issue) await github.rest.issues.update({ owner, repo, issue_number: issue.number, state: "closed" });
    return issue ? "closed" : "healthy";
  }
  const state = stateMarker(problem.state);
  const alert = alertMarker(problem.alert);
  const body = [marker, state, alert, ...problem.lines].join("\n");
  if (!issue) {
    await github.rest.issues.create({ owner, repo, title, body, assignees: [owner] });
    return "created";
  }
  if (!issue.assignees?.length) {
    await github.rest.issues.addAssignees({ owner, repo, issue_number: issue.number, assignees: [owner] });
  }
  if (issue.body.includes(state) && issue.body.includes(alert)) return "unchanged";
  // Comment before recording the alert: a failed comment is retried next run.
  const notify = problem.alert !== "" && !issue.body.includes(alert);
  if (notify) await github.rest.issues.createComment({ owner, repo, issue_number: issue.number, body: problem.alert });
  await github.rest.issues.update({ owner, repo, issue_number: issue.number, body });
  return notify ? "notified" : "updated";
}
