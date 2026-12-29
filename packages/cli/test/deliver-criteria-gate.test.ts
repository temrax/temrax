import assert from 'node:assert/strict';
import test from 'node:test';
import { decisionRecord, deriveRequired } from '@temrax/gate';
import { parseDeliveryProof } from '@temrax/schema/governance';
import { deliveryDuties } from '../src/cures.ts';
import { prepareProof, withGateProof } from '../src/delivery-proof.ts';
import { decisionSummary } from '../src/gate.ts';
import { checkedBase } from '../src/verify-plan.ts';
import { commit, countedStock, measured, stock } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { REVIEWED } from './support/review-checkout.ts';

test('only an assignment beyond QA requires a review of the request', async (t) => {
  const { world, target } = await setup(t, 'pass', false, {
    files: {},
    configText: JSON.stringify({
      ...REVIEWED,
      schemaVersion: 8,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' }, verdict: { effectLevel: 'required' } },
      review: { ...REVIEWED.review, required: [{ role: 'code-review', paths: ['src/a.ts'] }] },
      qa: { required: [{ role: 'code-review', paths: 'repository' }] },
    }),
  });
  const { work, host, base } = world;
  const { repo, branch, name } = target;
  const head = commit(
    work,
    'Criterion screen in ui/screen.ts: second screen => export const screen = 2;',
  );
  const { config } = await checkedBase(repo, base);
  const plan = await prepareProof(host, {
    repo,
    config,
    base,
    head,
    branch,
    site: 'github.com',
    repository: name,
  });
  assert.ok(plan);
  const finish = await plan.compare('1'.repeat(64), head);
  assert.ok(finish);
  const answer = {
    outcome: 'merged',
    base,
    head,
    tree: git(work, ['rev-parse', 'HEAD^{tree}']),
    message: 'Delivered.',
  };
  const withRole = (changed: string[], expected: 'only' | 'also') => {
    const required = deriveRequired({ config, changed, contract: null });
    assert.equal(required.assignments[0]?.qa, expected);
    const judgement = {
      required,
      open: true,
      verify: '1'.repeat(64),
      disclosures: [],
      reasons: [],
      counted: { verdicts: [], results: ['2'.repeat(64)], acceptances: [] },
    };
    const decision = decisionRecord({
      judgement,
      effectLevel: 'required',
      subject: { repository: name, pullRequest: 1, base, head, tree: answer.tree },
      inputs: { contract: '3'.repeat(64), configuration: '4'.repeat(64), diff: '5'.repeat(64) },
    });
    const summary = decisionSummary({
      status: 'decided',
      decision,
      judgement,
      digest: '6'.repeat(64),
      repeated: false,
      current: true,
      report: '',
    });
    return withGateProof({ ...answer, decision: summary }, finish, deliveryDuties(config, changed));
  };
  const reviewed = await withRole(['src/a.ts', 'ui/screen.ts'], 'also');
  assert.equal(
    reviewed.message,
    "Checks passed, proof open: 1 of 1 criterion proven. The review did not see the user's own words. Delivered.",
  );
  const ref = 'refs/temrax/proofs';
  const first = git(work, ['ls-tree', '--name-only', ref]);
  assert.deepEqual(parseDeliveryProof(git(work, ['show', ref + ':' + first])).review, {
    request: false,
  });
  const planned = await withRole(['ui/screen.ts'], 'only');
  assert.equal(
    planned.message,
    'Verified: 1 of 1 criterion, checked by a line in ui/screen.ts. Delivered.',
  );
});

test('a storage failure leaves the ordinary message of an older project unchanged', async (t) => {
  const { world, target } = await setup(t);
  const { work, host, base, head } = world;
  const { repo, branch, name } = target;
  const { config } = await checkedBase(repo, base);
  const plan = await prepareProof(host, {
    repo,
    config,
    base,
    head,
    branch,
    site: 'github.com',
    repository: name,
  });
  assert.ok(plan);
  const finish = await plan.compare('5'.repeat(64), head);
  assert.ok(finish);
  git(work, ['update-ref', 'refs/temrax/proofs/occupied', base]);
  const result = await finish({
    subject: { base, head, tree: git(work, ['rev-parse', 'HEAD^{tree}']) },
    review: null,
    landed: true,
    decisionStored: true,
  });
  assert.equal(result.proof.state, 'open');
  assert.equal(result.sentence, '');
});

test('unavailable observations cannot prove a result or authorize reuse', async (t) => {
  const { world, target } = await setup(t);
  const { work, host, base } = world;
  const head = commit(work, stock, measured(countedStock));
  const { repo, branch, name } = target;
  const { config } = await checkedBase(repo, base);
  const plan = await prepareProof(host, {
    repo,
    config,
    base,
    head,
    branch,
    site: 'github.com',
    repository: name,
  });
  assert.ok(plan?.reusable);
  const absent = '2'.repeat(64);
  assert.equal(await plan.reusable(absent), false);
  const finish = await plan.compare(absent, head);
  assert.ok(finish);
  const result = await finish({
    subject: { head, base, tree: git(work, ['rev-parse', 'HEAD^{tree}']) },
    landed: true,
    decisionStored: true,
    review: null,
  });
  assert.equal(result.proof.state, 'open');
  assert.equal(result.proof.criteria[0]?.reason, 'unreadable_values');
  assert.match(result.sentence, /The reported values could not be read completely\./u);
});

test('a reason supplied by the author is not a diagnostic, even when the words coincide', async (t) => {
  const { world, target } = await setup(t);
  const { work, host, base } = world;
  const { repo, branch, name } = target;
  const { config } = await checkedBase(repo, base);
  const start = (head: string) =>
    prepareProof(host, { repo, config, base, head, branch, site: 'github.com', repository: name });
  const head = commit(
    work,
    'Criterion printer open: named_twice\nCriterion receipt open: line_not_added',
  );
  const plan = await start(head);
  assert.ok(plan, 'explicitly open criteria do not stop');
  const finish = await plan.compare('3'.repeat(64), head);
  assert.ok(finish);
  const answer = await finish({
    subject: { base, head, tree: git(work, ['rev-parse', 'HEAD^{tree}']) },
    review: null,
    landed: true,
    decisionStored: true,
  });
  assert.match(answer.sentence, /printer is open: "named_twice"\./u);
  assert.match(answer.sentence, /receipt is open: "line_not_added"\./u);
  const conflict = commit(
    work,
    'Criterion printer open: named_twice\nCriterion printer: print one page => 1',
  );
  assert.equal(await start(conflict), null);
  assert.equal(world.last().unreadable[0].why, 'named_twice');
});

test('a later withdrawal cannot hide an earlier change of expected value', async (t) => {
  const { world, target } = await setup(t);
  const { work, host, base } = world;
  const { repo, branch, name } = target;
  const { config } = await checkedBase(repo, base);
  commit(work, 'Criterion amount: two remain => 2');
  commit(work, 'Criterion amount: three remain => 3');
  const head = commit(
    work,
    'Criterion amount dropped: superseded\nCriterion screen in ui/screen.ts: second screen => export const screen = 2;',
  );
  const plan = await prepareProof(host, {
    repo,
    config,
    base,
    head,
    branch,
    site: 'github.com',
    repository: name,
  });
  assert.ok(plan);
  const finish = await plan.compare('4'.repeat(64), head);
  assert.ok(finish);
  const answer = await finish({
    subject: { base, head, tree: git(work, ['rev-parse', 'HEAD^{tree}']) },
    review: null,
    landed: true,
    decisionStored: true,
  });
  assert.equal(
    answer.sentence,
    'Verified: 1 of 1 criterion, checked by a line in ui/screen.ts; 1 dropped: amount (superseded); 1 expected value changed: amount (first 2, now 3).',
  );
});
