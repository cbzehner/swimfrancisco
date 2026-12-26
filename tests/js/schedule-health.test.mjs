import test from 'node:test';
import assert from 'node:assert/strict';
import { automationHealth } from '../../scripts/lib/schedule-health.mjs';

const now = '2026-10-20T20:00:00Z';
const job = (name, completed_at, conclusion = 'success') => ({ name, completed_at, conclusion });
const health = jobs => automationHealth({ workflowState: 'active', now, jobs });

test('recent read and publish jobs are healthy', () => {
  const report = health([job('read', '2026-10-20T13:15:00Z'), job('publish', '2026-10-20T13:20:00Z')]);
  assert.deepEqual(report.issues, []);
  assert.equal(report.last_read_at, '2026-10-20T13:15:00Z');
  assert.equal(report.last_publish_at, '2026-10-20T13:20:00Z');
});

test('a successful read cannot hide a broken publish job', () => {
  assert.deepEqual(
    health([job('read', '2026-10-20T13:15:00Z'), job('publish', '2026-10-20T13:20:00Z', 'failure')])
      .issues.map(issue => issue.code),
    ['publish_overdue'],
  );
});

test('skipped and future jobs cannot provide a heartbeat', () => {
  const report = health([job('publish', '2026-10-20T13:20:00Z', 'skipped'), job('read', '2026-10-21T13:15:00Z')]);
  assert.deepEqual(report.issues.map(issue => issue.code), ['read_overdue', 'publish_overdue']);
});

test('disabled workflow is an explicit problem', () => {
  const report = automationHealth({
    workflowState: 'disabled_inactivity',
    now,
    jobs: [job('read', '2026-10-20T13:15:00Z'), job('publish', '2026-10-20T13:20:00Z')],
  });
  assert.deepEqual(report.issues.map(issue => issue.code), ['workflow_disabled']);
});

test('alert jobs alone do not count as schedule runs', () => {
  assert.equal(health([job('alert', '2026-10-20T13:25:00Z')]).issues.length, 2);
});
