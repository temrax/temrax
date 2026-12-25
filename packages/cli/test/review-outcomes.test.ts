import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseResult } from '@temrax/schema';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { NAME, PULL, apiHost, reportOf, reviewCalls, setup, stored } from './support/review.ts';

test(
  'review: round 1 writes a bound verdict and its report; a rerun on the same pair runs no job',
  compiledToyOptions(),
  async (t) => {
    const answer = [
      'VERDICT: APPROVE',
      'FINDING: minor | in-scope | T1 | example.ts:1 | a name could be clearer | rename',
    ].join('\n');
    const pull = await setup(t, answer);
    assert.equal(await run(pull.args('status'), pull.world.host), EXIT.passed);
    const status = pull.lastLine();
    assert.deepEqual((status.plan as { status: string; round: number }).round, 1);
    assert.deepEqual(status.records, []);

    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed);
    const line = pull.lastLine();
    assert.equal(line.status, 'written');
    assert.equal(line.outcome, 'approve');
    assert.deepEqual(line.findings, { blocker: 0, major: 0, minor: 1 });
    const text = 'FINDING: minor | in-scope | T1 | example.ts:1 | a name could be clearer | rename';
    assert.deepEqual(line.findingLines, [{ severity: 'minor', line: text }]);
    assert.deepEqual(line.reasons, []);
    assert.deepEqual(line.report, { status: 'reported' });
    const verdicts = stored(pull, 'refs/temrax/verdicts', 'verdict');
    assert.equal(verdicts.length, 1);
    const verdict = verdicts[0]!;
    assert.equal(verdict.binding.repository, NAME);
    assert.equal(verdict.binding.pullRequest, PULL);
    assert.equal(verdict.binding.head, pull.head);
    assert.deepEqual(verdict.binding.assignment, { role: 'code-review', round: 1 });
    assert.deepEqual(verdict.findings, { blocker: 0, major: 0, minor: 1 });
    assert.equal(verdict.readProfile, 'strict');
    // The result.json bytes the record names are the file the command wrote.
    const result = parseResult(readFileSync(line.result as string, 'utf8'));
    assert.equal(result.status, 'finished');
    const digest = (line.record as { digest: string }).digest;
    const report = reportOf(pull, digest);
    assert.match(report, /^## Temrax review: approved; no fix needed\n/u);
    assert.ok(report.includes('- Findings: Blocker 0, Major 0, Minor 1 ('));
    assert.ok(report.includes('### Minor\n\n- FINDING: minor | in-scope | T1 | example.ts:1'));
    // The bound request named round 1 and its required items.
    const calls = reviewCalls(pull.stub);
    assert.equal(calls.length, 1);
    assert.ok(
      calls[0]!.input.includes(
        'Role: code-review. Round 1. Head limit 2. This is the first review',
      ),
    );

    // The same pair again: the verdict is effective, no job runs and the report repeats.
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed);
    const again = pull.lastLine();
    assert.equal(again.status, 'current');
    assert.deepEqual(again.report, { status: 'repeated' });
    assert.deepEqual(again.findingLines, line.findingLines);
    assert.equal(reviewCalls(pull.stub).length, 1);
    assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1);

    // Without the report, as in another clone, the answer does not pretend that there is none.
    pull.git(['update-ref', '-d', `refs/temrax/reports/${PULL}`]);
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed);
    assert.equal(pull.lastLine().findingLines, null);
    assert.deepEqual(pull.lastLine().findings, line.findings);
  },
);

test(
  'review: a moved head makes the verdict stale; the same role reviews the delta in round 2, then the rounds are exhausted',
  compiledToyOptions(),
  async (t) => {
    const changes = [
      'VERDICT: REQUEST_CHANGES',
      'FINDING: major | in-scope | T1 | example.ts:1 | the value is wrong | fix it',
    ].join('\n');
    const pull = await setup(t, changes);
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.domainBlocked);
    assert.deepEqual(pull.lastLine().reasons, ['changes_required']);
    await pull.moveHead('export const example = 3;\n');
    assert.equal(await run(pull.args('status'), pull.world.host), EXIT.passed);
    assert.deepEqual(pull.lastLine().plan, {
      status: 'review',
      round: 2,
      scope: ['base:example.ts', 'candidate:example.ts'],
      delta: ['example.ts'],
      shortCheck: true,
    });
    pull.stub.behave({ billing: 'subscription', answer: changes });
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.domainBlocked);
    const line = pull.lastLine();
    assert.equal((line.record as { round: number }).round, 2);
    const calls = reviewCalls(pull.stub);
    assert.equal(calls.length, 2);
    assert.ok(calls[1]!.input.includes('Round 2. Head limit 2. This is a short check'));
    assert.ok(calls[1]!.input.includes('Delta paths:\n- example.ts\n'));
    const verdicts = stored(pull, 'refs/temrax/verdicts', 'verdict');
    assert.deepEqual(verdicts.map((verdict) => verdict.binding.assignment.round).sort(), [1, 2]);
    // Another move: round 3 is above review.rounds, so no job runs and no probe record is written.
    await pull.moveHead('export const example = 4;\n');
    const record = join(pull.world.root, 'probe-exhausted.json');
    assert.equal(
      await run(pull.args('run', ['--probe-record', record]), pull.world.host),
      EXIT.domainBlocked,
    );
    assert.equal(pull.lastLine().status, 'blocked');
    assert.deepEqual(pull.lastLine().reasons, ['rounds_exhausted']);
    assert.equal(reviewCalls(pull.stub).length, 2);
    assert.equal(existsSync(record), false);
  },
);

test(
  'review: observing records a request for changes and its findings without blocking',
  compiledToyOptions(),
  async (t) => {
    const answer = [
      'VERDICT: REQUEST_CHANGES',
      '- FINDING: minor | out-of-scope | T2 | example.ts:1 | style | none',
      'FINDING: blocker | in-scope | T1 | example.ts:1 | breaks | fix',
      'FINDING: major | in-scope | T3 | example.ts:1 | loses | keep',
    ].join('\n');
    const pull = await setup(t, answer, { effectLevel: 'observing' });
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed);
    const line = pull.lastLine();
    assert.equal(line.status, 'written');
    assert.equal(line.effectLevel, 'observing');
    assert.equal(line.wouldBlock, true);
    assert.deepEqual(line.reasons, ['changes_required']);
    assert.deepEqual(line.findings, { blocker: 1, major: 1, minor: 1 });
    assert.deepEqual(
      (line.findingLines as { line: string }[]).map((finding) => finding.line),
      // In the order of the answer, not of their weight.
      [
        '- FINDING: minor | out-of-scope | T2 | example.ts:1 | style | none',
        'FINDING: blocker | in-scope | T1 | example.ts:1 | breaks | fix',
        'FINDING: major | in-scope | T3 | example.ts:1 | loses | keep',
      ],
    );
    const [verdict] = stored(pull, 'refs/temrax/verdicts', 'verdict');
    assert.deepEqual(verdict!.findings, { blocker: 1, major: 1, minor: 1 });
    const report = reportOf(pull, (line.record as { digest: string }).digest);
    assert.ok(report.includes('- Effect level: observing; would block\n'));
    assert.ok(report.includes('- Findings: Blocker 1, Major 1, Minor 1 ('));
    // Asked again, the answer has them from this report, the worst first.
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed);
    const again = pull.lastLine().findingLines as { severity: string }[];
    assert.deepEqual(
      again.map(({ severity }) => severity),
      ['blocker', 'major', 'minor'],
    );
    assert.equal(reviewCalls(pull.stub).length, 1);
  },
);

test(
  'review: an answer without a canonical verdict line blocks the job, writes nothing and never passes',
  compiledToyOptions(),
  async (t) => {
    for (const answer of [
      'Verdict: approved, looks good.',
      'All fine.',
      'VERDICT: APPROVE\nVERDICT: REQUEST_CHANGES',
    ]) {
      const pull = await setup(t, answer, { effectLevel: 'observing' });
      assert.equal(await run(pull.args('run'), pull.world.host), EXIT.jobBlocked, answer);
      const line = pull.lastLine();
      assert.equal(line.status, 'job_blocked');
      assert.match(String(line.cause), /^verdict_/u);
      assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
      assert.equal(existsSync(join(pull.bare, 'refs', 'temrax', 'reports')), false);
      // The round stays free.
      assert.equal(await run(pull.args('status'), pull.world.host), EXIT.passed);
      assert.equal((pull.lastLine().plan as { round: number }).round, 1);
    }
  },
);

test(
  'review: a role job that finishes with a blocked state writes its result and blocks; a finished one passes',
  compiledToyOptions(),
  async (t) => {
    const pull = await setup(t, 'VERDICT: APPROVE');
    let answer = 'blocked\nThe check cannot run without the fixture.';
    const host = apiHost(pull.world, () => answer);
    const role = (name: string) => ['--role', name, '--operation', 'role', '--route', 'api-first'];
    assert.equal(await run(pull.args('run', role('qa-check')), host), EXIT.domainBlocked);
    const line = pull.lastLine();
    assert.equal(line.status, 'written');
    assert.equal(line.state, 'blocked');
    assert.deepEqual(line.reasons, ['state_blocked']);
    const results = stored(pull, 'refs/temrax/results', 'role-result');
    assert.equal(results.length, 1);
    assert.equal(results[0]!.operation, 'role');
    assert.equal(results[0]!.state, 'blocked');
    assert.equal(results[0]!.readProfile, 'strict');
    assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
    answer = 'finished\nAll checks ran.';
    assert.equal(await run(pull.args('run', role('qa-other')), host), EXIT.passed);
    // The role calls went to the Responses API, never to the client executable.
    assert.equal(reviewCalls(pull.stub).length, 0);
    assert.equal(pull.lastLine().state, 'finished');
    assert.equal(stored(pull, 'refs/temrax/results', 'role-result').length, 2);
  },
);
