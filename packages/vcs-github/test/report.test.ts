// `report` in single-user mode: checked on the platform, stored locally, nothing written to GitHub.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adapter,
  memoryReports,
  MISSING,
  ok,
  platform,
  pullAnswer,
  records,
} from './support/world.ts';

const HEAD = 'f'.repeat(40);
const RECORD = 'a'.repeat(64);

test('a report for the head now is stored locally; a repeat keeps the first; GitHub only reads', async (t) => {
  const world = records(t);
  const github = platform({ read: () => ok(pullAnswer({})) });
  const reports = memoryReports();
  const vcs = adapter(github.runner, world.local, reports.store);
  assert.deepEqual(await vcs.report(7, { head: HEAD, record: RECORD, body: 'first\n' }), {
    repeated: false,
  });
  assert.deepEqual(await vcs.report(7, { head: HEAD, record: RECORD, body: 'second\n' }), {
    repeated: true,
  });
  assert.equal(reports.stored.get(`7 ${RECORD}`)?.body, 'first\n');
  assert.equal(github.enqueues().length, 0);
  assert.ok(github.calls.every((call) => call.query.startsWith('query(')));
});

test('a report for another head, a missing or closed request, or a malformed report is not stored', async (t) => {
  const world = records(t);
  const reports = memoryReports();
  const vcs = (answer: string, exit = 0) =>
    adapter(
      platform({ read: () => ({ exit, stdout: answer }) }).runner,
      world.local,
      reports.store,
    );
  await assert.rejects(
    vcs(pullAnswer({})).report(7, { head: 'e'.repeat(40), record: RECORD, body: 'x' }),
    { reason: 'head_mismatch' },
  );
  await assert.rejects(vcs(MISSING, 1).report(7, { head: HEAD, record: RECORD, body: 'x' }), {
    reason: 'missing_pr',
  });
  await assert.rejects(
    vcs(pullAnswer({ state: 'CLOSED' })).report(7, { head: HEAD, record: RECORD, body: 'x' }),
    { reason: 'unknown_state' },
  );
  for (const report of [
    null,
    { head: HEAD, record: RECORD },
    { head: HEAD, record: RECORD, body: '' },
    { head: HEAD, record: RECORD.slice(1), body: 'x' },
    { head: HEAD.toUpperCase(), record: RECORD, body: 'x' },
    { head: HEAD, record: RECORD, body: '\ud800' },
  ])
    await assert.rejects(vcs(pullAnswer({})).report(7, report as never), {
      reason: 'invalid_input',
    });
  assert.equal(reports.stored.size, 0);
});
