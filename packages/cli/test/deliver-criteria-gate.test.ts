import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDeliveryProof } from '@temrax/schema/governance';
import { prepareProof, withGateProof } from '../src/delivery-proof.ts';
import { checkedBase } from '../src/verify-plan.ts';
import { commit, measured, stock } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';

test('only an assignment beyond QA requires a review of the request', async (t) => {
  const { world, target } = await setup(t);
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
  const finish = await plan.compare('1'.repeat(64));
  assert.ok(finish);
  const answer = {
    outcome: 'merged',
    base,
    head,
    tree: git(work, ['rev-parse', 'HEAD^{tree}']),
    message: 'Delivered.',
  };
  const withRole = (qa: string) =>
    withGateProof({ ...answer, decision: { required: { assignments: [{ qa }] } } }, finish);
  const reviewed = await withRole('also');
  assert.equal(
    reviewed.message,
    "Checks passed, proof open: 1 of 1 criterion proven. The review did not see the user's own words. Delivered.",
  );
  const ref = 'refs/temrax/proofs';
  const first = git(work, ['ls-tree', '--name-only', ref]);
  assert.deepEqual(parseDeliveryProof(git(work, ['show', ref + ':' + first])).review, {
    request: false,
  });
  const planned = await withRole('only');
  assert.equal(
    planned.message,
    'Verified: 1 of 1 criterion, checked by a line in ui/screen.ts. Delivered.',
  );
});

test('unavailable observations cannot prove a result or authorize reuse', async (t) => {
  const { world, target } = await setup(t);
  const { work, host, base } = world;
  const head = commit(work, stock, measured("await t.test('units-after=2', () => {});"));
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
  const finish = await plan.compare(absent);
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
