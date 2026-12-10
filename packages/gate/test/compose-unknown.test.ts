// A record whose validity the composition cannot compute stays `validity_unknown` and blocks; the
// answer also names why: the record, its pair, the step that failed (the view of the pair, or the
// changes from its base or head to the subject's) and the failure's own message, bounded. The
// judgement and the decision record do not change with it. Repositories and records are invented.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { gitGovernanceStore } from '@temrax/verify';
import { judgeGate, type GateAnswer, type GateInput } from '../src/index.ts';
import { authorizeContract, gateRepository } from './support/repository.ts';
import { contractHead, reviewView, verdict, type VerdictOptions } from './support/world.ts';

async function world(t: TestContext) {
  const repository = gateRepository(t, { delivery: { 'src/a.ts': 'export const a = 2;\n' } });
  const contract = await authorizeContract(repository, contractHead());
  const input: GateInput = {
    git: repository.git,
    subject: {
      repository: 'temrax/demo',
      pullRequest: 7,
      base: repository.base,
      head: repository.head,
      merge: repository.merge,
    },
    contract,
    green: null,
    verification: null,
    viewOf: async () => ({ sha256: reviewView.sha256, paths: [...reviewView.paths] }),
  };
  const verdicts = gitGovernanceStore(repository.git, 'verdict');
  const add = async (fields: VerdictOptions = {}) =>
    (await verdicts.add(verdict({ base: repository.base, head: repository.head, ...fields })))
      .digest;
  return { repository, input, add };
}

function decided(answer: GateAnswer) {
  assert.equal(answer.status, 'decided', JSON.stringify(answer));
  if (answer.status !== 'decided') throw new Error('refused');
  return answer;
}

const unknownRoles = (answer: ReturnType<typeof decided>) =>
  answer.decision.reasons
    .filter((reason) => reason.code === 'validity_unknown')
    .map((reason) => [reason.role, reason.record]);

test('a view that cannot be built names the record, its pair and the view failure', async (t) => {
  const { repository, input, add } = await world(t);
  const digest = await add();
  const answer = decided(
    await judgeGate({
      ...input,
      viewOf: async () => {
        throw new Error('git_read_failed: reader exit 3: git rev-list failed: fatal: bad object');
      },
    }),
  );
  assert.deepEqual(unknownRoles(answer), [['review', digest]]);
  assert.deepEqual(answer.unknownValidity, [
    {
      record: digest,
      base: repository.base,
      head: repository.head,
      step: 'view',
      detail: 'git_read_failed: reader exit 3: git rev-list failed: fatal: bad object',
    },
  ]);
  // The twin: the view is built, the record is effective, and nothing is named.
  const twin = decided(await judgeGate(input));
  assert.deepEqual(unknownRoles(twin), []);
  assert.deepEqual(twin.unknownValidity, []);
  // The cause changes nothing the decision record holds.
  assert.equal(answer.decision.inputs.verdicts.length, 0);
});

test('a record whose base or head Git cannot read names the step of its changes', async (t) => {
  const { input, add } = await world(t);
  const unknownBase = 'f'.repeat(40);
  const digest = await add({ base: unknownBase, job: 'job-base' });
  const answer = decided(await judgeGate(input));
  assert.deepEqual(unknownRoles(answer), [['review', digest]]);
  const [entry] = answer.unknownValidity ?? [];
  assert.equal(entry?.step, 'base_changes');
  assert.equal(entry?.base, unknownBase);
  assert.ok((entry?.detail.length ?? 0) > 0);
});

test('a record of the head side that Git cannot read names its own step', async (t) => {
  const { input, add } = await world(t);
  const unknownHead = 'e'.repeat(40);
  const digest = await add({ head: unknownHead, job: 'job-head' });
  const answer = decided(await judgeGate(input));
  assert.deepEqual(unknownRoles(answer), [['review', digest]]);
  assert.equal(answer.unknownValidity?.[0]?.step, 'head_changes');
});

test('the named cause is bounded widely and holds no control or format character', async (t) => {
  const { input, add } = await world(t);
  await add();
  const answer = decided(
    await judgeGate({
      ...input,
      viewOf: async () => {
        throw new Error(`line one\nline two\u0007\u0085\u202e${'x'.repeat(5000)}`);
      },
    }),
  );
  const detail = answer.unknownValidity?.[0]?.detail ?? '';
  // Wide: whoever publishes the detail makes it public first and only then shortens it.
  assert.equal(detail.length, 4096);
  assert.match(detail, /^line one line two {3}x+$/u);
});
