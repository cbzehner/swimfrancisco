const HOUR = 60 * 60 * 1000;

export function automationHealth({ workflowState, jobs, now = new Date() }) {
  const instant = new Date(now).getTime();
  if (!Number.isFinite(instant)) throw new Error('Invalid watchdog clock');
  const successes = jobs.filter(job => job.conclusion === 'success'
    && Number.isFinite(Date.parse(job.completed_at)) && Date.parse(job.completed_at) <= instant);
  const latest = names => successes.filter(job => names.includes(job.name))
    .map(job => job.completed_at).sort().at(-1) || null;
  const lastRead = latest(['read']);
  const lastPublish = latest(['publish']);
  const issues = [];
  if (workflowState !== 'active') issues.push({ code: 'workflow_disabled', message: 'The schedule workflow is not active.' });
  if (!lastRead || instant - Date.parse(lastRead) > 36 * HOUR) {
    issues.push({ code: 'read_overdue', message: 'No successful scheduled schedule read in the last 36 hours.' });
  }
  if (!lastPublish || instant - Date.parse(lastPublish) > 36 * HOUR) {
    issues.push({ code: 'publish_overdue', message: 'No successful scheduled schedule publish in the last 36 hours.' });
  }
  return { checked_at: new Date(instant).toISOString(), last_read_at: lastRead,
    last_publish_at: lastPublish, issues };
}
