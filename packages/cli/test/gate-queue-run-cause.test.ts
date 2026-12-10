// `temrax gate queue-run` names why a record's validity is unknown, in closed fields only: each such
// record, its pair, the step that failed, and the failure's cause, class, Git command and helper
// failure, in the output line (`views`), in `queue-run.json` and in the report; the decision stays
// closed and the record does not count.
// The run's execution is the test's: it never starts the reader, so no supervisor helper starts.
// Repositories, records and entries are invented.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { EXIT } from '../src/outcome.ts';
import { run } from '../src/cli.ts';
import { queueWorld } from './support/queue-run-world.ts';

/** An execution whose reader never starts, as a helper that cannot be provisioned leaves it. */
const unstarted = (): Execution => async () => ({
  started: false,
  code: null,
  stdout: '',
  stderr: '',
  aborted: false,
  expired: false,
  confirmedEnd: false,
});

test('a verdict whose view cannot be built is named with its pair, its step and the cause', async (t) => {
  const q = await queueWorld(t);
  const digest = await q.addVerdict();
  const { host } = q.hostWith(() => q.current(), unstarted);
  assert.equal(await run(q.args(), host), EXIT.domainBlocked);
  const line = q.last();
  const views = [
    {
      record: digest,
      base: q.base,
      head: q.head,
      step: 'view',
      cause: 'git_read_failed',
      class: 'not_started',
      operation: null,
      helper: null,
    },
  ];
  assert.deepEqual(line.views, views);
  assert.ok(
    line.decision.reasons.some(
      (reason: any) => reason.code === 'validity_unknown' && reason.record === digest,
    ),
  );
  // The same in the run's files; the decision record does not hold it, and counts no verdict.
  assert.deepEqual(JSON.parse(readFileSync(join(q.out, 'queue-run.json'), 'utf8')).views, views);
  const report = readFileSync(join(q.out, 'report.md'), 'utf8');
  assert.match(report, /^## Records whose validity could not be read$/mu);
  assert.match(report, /view: git_read_failed, not_started$/mu);
  const decision = JSON.parse(readFileSync(join(q.out, 'decision.json'), 'utf8'));
  assert.deepEqual(decision.inputs.verdicts, []);
  assert.ok(!('views' in decision));
});

test('without a record of unknown validity nothing is named', async (t) => {
  const q = await queueWorld(t);
  const { host } = q.hostWith(() => q.current(), unstarted);
  assert.equal(await run(q.args(), host), EXIT.domainBlocked);
  assert.deepEqual(q.last().views, []);
  const report = readFileSync(join(q.out, 'report.md'), 'utf8');
  assert.doesNotMatch(report, /Records whose validity could not be read/u);
});
