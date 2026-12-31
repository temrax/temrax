import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DeliveryProof } from '@temrax/schema/governance';
import { proofSentence } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { commit, measured, stock } from './support/criteria.ts';
import { project, report } from './support/delivery-reviews.ts';
import { LUNA } from './support/review-answers.ts';
import { API_MODEL } from './support/review-platform.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

for (const both of [false, true]) {
  test(
    'two required reviews, original request seen by ' + (both ? 'both' : 'only the first'),
    async (t) => {
      const p = await project(t, true);
      commit(p.work, 'Criterion price: price in francs => 5');
      commit(p.work, stock + '\nCriterion price dropped: no longer requested', report);
      assert.equal(await p.review(true), 'written');
      assert.equal(await p.review(both, 'second'), 'written');
      const { answer, exit } = await p.delivery.deliver();
      assert.equal(exit, 0, JSON.stringify(answer));
      assert.equal(answer.outcome, 'merged');
      assert.deepEqual(p.recorded(), { request: both });
      assert.deepEqual(p.calls, [API_MODEL, LUNA.model]);
      assert.equal(p.delivery.calls.requests, 0);
      assert.equal(answer.proof.state, both ? 'verified' : 'open');
      assert.deepEqual(answer.decision.models, [API_MODEL, LUNA.model]);
      assert.equal(answer.decision.request, both);
      if (both)
        assert.ok(
          answer.message.startsWith(
            'Verified: 1 of 1 criterion, checked by a test and by ' +
              API_MODEL +
              ' and ' +
              LUNA.model +
              '; 1 dropped: price (no longer requested).',
          ),
          answer.message,
        );
      else assert.match(answer.message, /The review did not see the user's own words\./u);
    },
  );
}

test('a required review before delivery lets passing tests land', async (t) => {
  const p = await project(t);
  commit(p.work, stock, report);
  assert.equal(await p.review(true), 'written');
  const { exit, answer } = await p.delivery.deliver();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  assert.deepEqual(answer.decision.models, [API_MODEL]);
});

test('a required review before delivery cannot make a failing test land', async (t) => {
  const p = await project(t);
  const reported =
    "const items = ['one', 'two']; await t.test('units-after=' + items.length, () => {});";
  commit(p.work, stock, measured("if (process.pid) throw Error('stock mismatch'); " + reported));
  assert.equal(await p.review(true), 'written');
  const { exit, answer } = await p.delivery.deliver();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
  assert.equal(answer.outcome, 'blocked');
  assert.equal(answer.reason, 'red_evidence');
  assert.deepEqual(answer.failures[0].failed, ['stock']);
});

test('the reviewer covers the whole result when evidence comes from different sources', () => {
  const common = {
    in: null,
    text: 'stock',
    expected: '2',
    state: 'proven',
    reason: null,
    named: 'before',
    changed: null,
  } as const;
  const measured = { ...common, id: 'units', by: 'test' } as const;
  const checked = { ...common, id: 'vet', by: 'check' } as const;
  const file = { ...common, id: 'readme', by: 'file', in: 'README.md' } as const;
  const proof: DeliveryProof = {
    schemaVersion: 1,
    kind: 'delivery-proof',
    subject: { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40) },
    verify: 'd'.repeat(64),
    review: { request: true },
    criteria: [measured, checked, file],
    none: null,
    unreadable: 0,
  };
  const status = { stored: true, legacy: false, landed: true, incomplete: false };
  const reviewed = { ...status, models: ['first'] };
  assert.equal(
    proofSentence(proof, 'verified', reviewed),
    'Verified: 3 of 3 criteria, reviewed by first: 1 checked by a test, 1 by vet, 1 by a line in README.md.',
  );
  assert.equal(
    proofSentence({ ...proof, criteria: [checked, file] }, 'verified', {
      ...status,
      models: ['first', 'second'],
    }),
    'Verified: 2 of 2 criteria, reviewed by first and second: 1 checked by vet, 1 by a line in README.md.',
  );
  assert.equal(
    proofSentence({ ...proof, review: null }, 'verified', status),
    'Verified: 3 of 3 criteria, 1 checked by a test, 1 by vet, 1 by a line in README.md.',
  );
  const line = { ...file, id: 'second' };
  assert.equal(
    proofSentence({ ...proof, criteria: [file, line] }, 'verified', reviewed),
    'Verified: 2 of 2 criteria, checked by lines in README.md and by first.',
  );
  const separate = { ...line, in: 'guide.md' };
  assert.equal(
    proofSentence({ ...proof, criteria: [file, separate] }, 'verified', reviewed),
    'Verified: 2 of 2 criteria, reviewed by first: 1 checked by a line in README.md, 1 by a line in guide.md.',
  );
  const other = { ...measured, id: 'left' };
  const dropped = { ...file, state: 'dropped', by: null, reason: 'obsolete' } as const;
  assert.equal(
    proofSentence({ ...proof, criteria: [measured, other, dropped] }, 'verified', reviewed),
    'Verified: 2 of 2 criteria, checked by tests and by first; 1 dropped: readme (obsolete).',
  );
});
