// Exercise the real review, gate and delivery with a stand-in for each network boundary.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { parseDeliveryProof, type DeliveryProof } from '@temrax/schema/governance';
import { run } from '../src/cli.ts';
import { criteriaStop, gateCure, proofSentence } from '../src/cures.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { json, message, reasoning, response } from '../../router/test/support/openai.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { commit, deliveries, measured, stock } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { git, NAME, PULL } from './support/gate-world.ts';
import { LUNA } from './support/review-answers.ts';
import { REVIEWED } from './support/review-checkout.ts';
import { API_MODEL, OPENAI_KEY, plainExecution, PROMPT } from './support/review-platform.ts';
import { gitPath, MODEL } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const words = 'Two items must remain in stock.';
const noReview =
  'Not verified: this project requires a review, and none is recorded. Nothing was merged.';
const step =
  "Put the user's words, word for word, into a file outside the project and run temrax review run --request-file <file>";
const report = measured(
  "const items = ['one', 'two']; await t.test('units-after=' + items.length, () => {});",
);
const pair = {
  router: {
    ...REVIEWED.router,
    assignments: [...REVIEWED.router.assignments, { role: 'second', profiles: ['luna'] }],
  },
  models: [...REVIEWED.models, LUNA],
  review: {
    familyPolicy: [...REVIEWED.review.familyPolicy, { role: 'second', policy: 'other-model' }],
    required: [...REVIEWED.review.required, { role: 'second', paths: 'repository' }],
    rounds: 3,
  },
};

async function project(
  t: TestContext,
  two = false,
  knows = false,
  rounds?: number,
  verdict = 'APPROVE',
) {
  const at = await setup(t, 'pass', false, {
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('empty',()=>{});",
      ...(knows ? { 'AGENTS.md': 'Criterion <name>: <request> => <value>\n' } : {}),
    },
    configText: JSON.stringify({
      ...REVIEWED,
      ...(two ? pair : {}),
      ...(rounds === undefined ? {} : { review: { ...REVIEWED.review, rounds } }),
      schemaVersion: 8,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' }, verdict: { effectLevel: 'required' } },
    }),
  });
  const { world: w, row, hostFor } = at;
  const { work } = w;
  const calls: string[] = [];
  let n = 0;
  async function review(withWords: boolean, role = 'code-review') {
    row.head = git(work, ['rev-parse', 'HEAD']);
    n++;
    const file = (name: string, value: string) => w.world.file(name + '-' + n, value);
    const host: Host = {
      ...hostFor([row]),
      environment: { ...w.host.environment, [OPENAI_KEY]: 'invented-openai-value-never-real' },
      execution: () => plainExecution,
      transport: async (url, init) => {
        if (url.endsWith('/responses/input_tokens'))
          return json({ object: 'response.input_tokens', input_tokens: 1000 });
        const body = JSON.parse(String(init.body));
        if (withWords) assert.ok(JSON.stringify(body).includes(words));
        calls.push(body.model);
        return json(
          response(body.model, [reasoning, message('VERDICT: ' + verdict)], {
            tools: body.tools,
            effort: 'high',
          }),
        );
      },
    };
    const exit = await run(
      [
        'review',
        'run',
        '--vcs',
        'github',
        '--gh',
        file('gh', 'x'),
        '--repository',
        work,
        '--repository-name',
        NAME,
        '--pull-request',
        String(PULL),
        '--role',
        role,
        '--git',
        gitPath(),
        '--authors',
        file(
          'authors',
          JSON.stringify({
            candidate: row.head,
            entries: [{ kind: 'author', family: 'claude', model: MODEL }],
          }),
        ),
        '--prompt-file',
        file('prompt', PROMPT),
        '--result',
        w.world.root + '/result-' + n + '.json',
        ...(withWords ? ['--request-file', file('order', words)] : []),
      ],
      host,
    );
    assert.equal(exit, verdict === 'APPROVE' ? 0 : EXIT.domainBlocked, JSON.stringify(w.last()));
    return w.last().status;
  }
  const delivery = deliveries(at);
  function recorded() {
    const ref = 'refs/temrax/proofs';
    const id = git(work, ['ls-tree', '--name-only', ref]);
    return parseDeliveryProof(git(work, ['show', ref + ':' + id])).review;
  }
  return { work, review, recorded, calls, delivery };
}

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

test('a missing or stale review names the file, and only the current approval counts', async (t) => {
  const p = await project(t);
  commit(p.work, stock, report);
  const missing = await p.delivery.deliver();
  assert.ok(missing.answer.hint?.startsWith(noReview), JSON.stringify(missing.answer));
  assert.ok(missing.answer.hint?.includes(step), JSON.stringify(missing.answer));
  assert.equal(await p.review(false), 'written');
  commit(p.work, 'Criterion units-after: two items must still be in stock => 2');
  const stale = await p.delivery.deliver();
  assert.ok(stale.answer.hint?.includes(step), JSON.stringify(stale.answer));
  assert.ok(!stale.answer.hint.includes(noReview));
  assert.equal(stale.answer.decision.reasons[0].code, 'record_stale');
  assert.equal(await p.review(true), 'written');
  assert.equal(await p.review(true), 'current');
  const { answer, exit } = await p.delivery.deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.deepEqual(p.recorded(), { request: true });
  assert.deepEqual(answer.decision.models, [API_MODEL]);
  assert.equal(answer.proof.state, 'verified');
  assert.deepEqual(p.calls, [API_MODEL, API_MODEL]);
  assert.equal(p.delivery.calls.requests, 0);
});

test('delivery says when the reviews are used up, and only then leaves the next one to the user', async (t) => {
  for (const rounds of [1, 2]) {
    const p = await project(t, false, false, rounds);
    commit(p.work, stock, report);
    assert.equal(await p.review(false), 'written');
    commit(p.work, 'Criterion units-after: two items must still be in stock => 2');
    const { answer, exit } = await p.delivery.deliver();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    assert.equal(answer.decision.reasons[0].code, 'record_stale');
    if (rounds === 1) {
      assert.ok(
        answer.hint.startsWith('This change has used the one review that review.rounds allows.'),
        answer.hint,
      );
      assert.ok(answer.hint.includes('Only the user decides on more'), answer.hint);
      assert.ok(answer.hint.includes('goes from 1 to the number the user names'), answer.hint);
      assert.ok(!answer.hint.includes(step), answer.hint);
    } else {
      assert.ok(answer.hint.includes(step), answer.hint);
      assert.ok(!answer.hint.includes('Only the user'), answer.hint);
    }
    assert.deepEqual(p.calls, [API_MODEL]);
  }
});

test('delivery on the last permitted review that asks for changes leaves the next one to the user', async (t) => {
  for (const rounds of [1, 2]) {
    const p = await project(t, false, false, rounds, 'REQUEST_CHANGES');
    commit(p.work, stock, report);
    assert.equal(await p.review(false), 'written');
    const { answer, exit } = await p.delivery.deliver();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    assert.equal(answer.decision.reasons[0].code, 'changes_requested');
    assert.equal(answer.hint.includes('Only the user decides on more'), rounds === 1, answer.hint);
    assert.deepEqual(p.calls, [API_MODEL]);
  }
});

test('an existing reminder includes the review before the last step and does not repeat', async (t) => {
  const p = await project(t, false, true);
  commit(p.work, 'Work', report);
  const first = await p.delivery.deliver();
  assert.equal(first.answer.reason, 'criteria_missing');
  assert.equal(first.answer.next.at(-2), step + '.');
  assert.equal(first.answer.next.at(-3), 'Commit and push.');
  assert.match(first.answer.next.at(-1), /^Run "temrax deliver" again\./u);
  const second = await p.delivery.deliver();
  assert.ok(second.answer.hint?.includes(step), JSON.stringify(second.answer));
  assert.equal(second.answer.decision.reasons[0].code, 'assignment_missing');
});

test('following the reminder reviews the pushed criteria once and then delivers', async (t) => {
  const p = await project(t, false, true);
  commit(p.work, 'Work', report);
  const { answer } = await p.delivery.deliver();
  assert.equal(answer.reason, 'criteria_missing');
  assert.deepEqual(answer.next.slice(-3), [
    'Commit and push.',
    step + '.',
    'Run "temrax deliver" again. Temrax compares both values as text: 107.7 is not 107.70.',
  ]);
  commit(p.work, stock);
  assert.equal(await p.review(true), 'written');
  const result = await p.delivery.deliver();
  assert.equal(result.exit, 0, JSON.stringify(result.answer));
  assert.equal(result.answer.proof.state, 'verified');
  assert.deepEqual(p.calls, [API_MODEL]);
  assert.equal(p.delivery.calls.requests, 0);
});

test('without a named criterion the proof cannot tell whether the reviewer saw the words', async (t) => {
  const p = await project(t, false, true);
  commit(p.work, 'Criterion none: only a dependency update', report);
  assert.equal(await p.review(true), 'written');
  const { answer, exit } = await p.delivery.deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.proof.state, 'open');
  assert.match(answer.message, /no result was named \(only a dependency update\)/u);
  assert.doesNotMatch(answer.message, /The review did not see the user's own words/u);
  assert.deepEqual(p.recorded(), { request: false });
  assert.deepEqual(p.calls, [API_MODEL]);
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

test('a history-only stop does not ask for another review after the fetch', () => {
  const cut = {
    incomplete: true,
    missing: false,
    unreadable: [],
    tests: [],
    files: [],
    later: false,
  };
  const steps = (missing: boolean, review: boolean) =>
    criteriaStop({ ...cut, missing }, { adapter: 'node' }, false, review).next;
  assert.deepEqual(steps(false, true), [
    'Run "git fetch --unshallow", then "temrax deliver" again.',
  ]);
  assert.ok(steps(true, true).includes(step + '.'));
  assert.ok(!steps(true, false).some((line) => line.includes('--request-file')));
});

test('only a missing review can say none is recorded', () => {
  const role = 'review';
  const required = { assignments: [{ role }] };
  const duties = { reviewers: [role], planners: [] };
  const missing = { required, reasons: [{ code: 'assignment_missing', role }] };
  const old =
    'This change needs a current review of the role "review". Run temrax review run, then temrax deliver again.';
  assert.equal(gateCure(missing, duties), old);
  assert.equal(
    gateCure(missing, duties, true),
    noReview +
      ' This change needs a current review of the role "review". ' +
      step +
      ', then temrax deliver again.',
  );
  const partial = {
    ...missing,
    required: { assignments: [{ role: 'first' }, { role }] },
    models: [API_MODEL],
  };
  const next = gateCure(partial, { ...duties, reviewers: ['first', role] }, true);
  assert.ok(next?.includes(step));
  assert.ok(!next?.includes(noReview));
  const plan = gateCure(missing, { reviewers: [], planners: [role] }, true);
  assert.ok(!plan?.includes(noReview));
});

test('the combined plan and rejected review retain the original advice on legacy projects', () => {
  const role = 'code-review';
  for (const code of ['changes_requested', 'assignment_missing', 'record_stale']) {
    const required = { assignments: [{ role }] };
    const decision = { required, reasons: [{ role, code }] };
    const duties = { planners: [role], reviewers: [role] };
    const old =
      code === 'changes_requested'
        ? 'The review of the role "code-review" asks for changes. Correct the findings, commit, push and run temrax review run, then temrax deliver again.'
        : 'This change needs a current QA plan and a current review of the role "code-review". Run temrax qa, then temrax review run, then temrax deliver again. What is current costs nothing.';
    assert.equal(gateCure(decision, duties), old);
    assert.ok(gateCure(decision, duties, true)?.includes(step));
  }
});
