// The answers once the reviews of a change are used up: in the state with the last verdict still asking
// for changes, with a call that names the pull request by options, and in a replacing pull request.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, FINDING } from './support/review-answers.ts';
import { REVIEWED, reviewCheckout } from './support/review-checkout.ts';
import { git } from './support/review-platform.ts';
import { edit, setup } from './support/review-rounds.ts';
import { MODEL } from './support/world.ts';

const USER = 'Only the user decides on more';
const ONE = { blocker: 0, major: 1, minor: 0 };

test('the last permitted review that asks for changes already leaves the next one to the user', async (t) => {
  for (const rounds of [1, 2]) {
    const c = reviewCheckout(t, {
      ...REVIEWED,
      review: { ...REVIEWED.review, rounds },
      mergeGovernance: { ...REVIEWED.mergeGovernance, approvers: ['Owner-One'] },
    });
    const writer = c.session('claude-code', MODEL);
    c.api.answer = FINDING;
    // The run that wrote the verdict, the same call again, and status.
    for (const action of ['run', 'run', 'status'] as const) {
      const { line } = await c.review(writer, action);
      const where = `${rounds} ${action}: ${line.hint}`;
      assert.equal(line.hint.includes(USER), rounds === 1, where);
      assert.equal(line.hint.includes('correct the findings'), true, where);
      if (rounds > 1) continue;
      assert.ok(line.hint.includes('once the correction is pushed'), where);
      assert.deepEqual(line.findings, ONE, where);
      assert.equal(line.findingLines.length, 1, where);
    }
    assert.equal(c.api.requests, 1);
  }
});

test('a call that names the pull request by options gets the words and the findings too', async (t) => {
  const { p, invoke, state } = setup(t, false, 1);
  p.api.answer = FINDING;
  assert.equal((await invoke('run', EXIT.domainBlocked)).status, 'written');
  const check = (answer: any) => {
    assert.ok(answer.hint.includes(USER), answer.hint);
    assert.match(
      answer.hint,
      /temrax review authorize --git .* --pull-request 7 .* --role code-review/u,
    );
    assert.deepEqual(answer.findings, ONE);
    assert.equal(answer.findingLines.length, 1);
  };
  // The verdict is current and red, then a correction is refused.
  check(await invoke('run', EXIT.domainBlocked));
  check(await invoke('status', EXIT.passed));
  p.head = p.commitOn(p.head, edit(2));
  const refused = await invoke('run', EXIT.domainBlocked);
  assert.equal(refused.reason.code, 'rounds_exhausted');
  check(refused);
  check(await invoke('status', EXIT.passed));
  assert.equal(state.calls > 0 && p.api.requests, 1);
});

test('a replacing pull request is told the findings of the review that used up its rounds', async (t) => {
  const { p, invoke, state } = setup(t, false, 1);
  p.api.answer = FINDING;
  await invoke('run', EXIT.domainBlocked);
  state.number = 8;
  p.head = p.commitOn(p.head, edit(2));
  for (const action of ['run', 'status'] as const) {
    const answer = await invoke(action, action === 'run' ? EXIT.domainBlocked : EXIT.passed);
    assert.ok(answer.hint.includes(USER), answer.hint);
    assert.deepEqual(answer.findings, ONE, action);
    assert.equal(answer.findingLines?.length, 1, action);
  }
  assert.equal(p.api.requests, 1);
});

test('the next reviewer gets the findings of the last round and judges what moved', async (t) => {
  const { p, invoke } = setup(t, false, 3);
  const sent = () => p.api.body.replaceAll('\\n', '\n');
  p.api.answer = FINDING;
  await invoke('run', EXIT.domainBlocked);
  assert.match(sent(), /This is the first review of the change\./u);
  assert.doesNotMatch(sent(), /follow-up/u);
  p.head = p.commitOn(p.head, edit(2));
  p.api.answer = APPROVE;
  assert.equal((await invoke('run', EXIT.passed)).status, 'written');
  assert.match(
    sent(),
    /This is a follow-up\. Check first whether the findings of round 1 below are cured\. Then judge the delta and what it touches\./u,
  );
  assert.ok(sent().includes('Findings of round 1:\n- major | example.ts:1 | the value is wrong\n'));
  assert.doesNotMatch(sent(), /review the change again/u);
  assert.equal(p.api.requests, 2);
});

test('an approval, and a report that does not match its record, name no findings to the next reviewer', async (t) => {
  const minor = FINDING.replace('major', 'minor');
  const cases = [
    { what: 'approved', answer: minor.replace('REQUEST_CHANGES', 'APPROVE'), change: null },
    { what: 'other severity', answer: FINDING, change: ['major | example', 'minor | example'] },
  ] as const;
  for (const { what, answer, change } of cases) {
    const { p, invoke } = setup(t, false, 3);
    const read = (...args: string[]) => git(p.world.repository, args);
    p.api.answer = answer;
    await invoke('run', change === null ? EXIT.passed : EXIT.domainBlocked);
    if (change !== null) {
      const reports = 'refs/temrax/reports/7';
      const name = read('ls-tree', '--name-only', reports);
      const kept = read('show', `${reports}:${name}`);
      assert.ok(kept.includes(change[0]), kept);
      const blob = read(
        'hash-object',
        '-w',
        p.world.file('other-report.md', kept.replaceAll(change[0], change[1])),
      );
      const tree = execFileSync('git', ['-C', p.world.repository, 'mktree'], {
        input: `100644 blob ${blob}\t${name}\n`,
        encoding: 'utf8',
      }).trim();
      read('update-ref', reports, tree);
    }
    p.head = p.commitOn(p.head, edit(2));
    p.api.answer = APPROVE;
    assert.equal((await invoke('run', EXIT.passed)).record.round, 2, what);
    const sent = p.api.body.replaceAll('\\n', '\n');
    assert.match(sent, /This is a follow-up\. Judge the delta and what it touches\./u, what);
    assert.doesNotMatch(sent, /Findings of round 1|the value is wrong/u, what);
  }
});
