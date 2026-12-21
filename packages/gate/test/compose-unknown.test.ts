import { fixtureViews } from './support/review-views.ts';
// A record whose validity the composition cannot compute stays `validity_unknown` and blocks; the
// answer also names why, in closed fields only: the record, its pair, the step that failed (the view
// of the pair, or the changes from its base or head to the subject's), and the failure's cause,
// class, Git command and helper failure, each a value of its list or `other`. No message of the
// failure is kept, whatever it holds. The judgement and the decision record do not change with it.
// Values that look like a token or a home path are built at run time; repositories and records are
// invented.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { gitGovernanceStore } from '@temrax/verify';
import { judgeGate, ValidityFailureError, type GateAnswer, type GateInput } from '../src/index.ts';
import { authorizeContract, gateRepository } from './support/repository.ts';
import { contractHead, reviewView, verdict, type VerdictOptions } from './support/world.ts';

const secretLike = ['gh', 'p_', 'A1b2'.repeat(6)].join('');
const homeLike = ['', 'home', 'Some One', 'repository'].join('/');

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
    viewOf: fixtureViews(repository.git, reviewView),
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

test("a view that cannot be built names the record, its pair and the view's closed failure", async (t) => {
  const { repository, input, add } = await world(t);
  const digest = await add();
  const answer = decided(
    await judgeGate({
      ...input,
      viewOf: async () => {
        throw new ValidityFailureError({
          cause: 'git_read_failed',
          class: 'object_missing',
          operation: 'rev-list',
          helper: null,
        });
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
      cause: 'git_read_failed',
      class: 'object_missing',
      operation: 'rev-list',
      helper: null,
    },
  ]);
  // The twin: the view is built, the record is effective, and nothing is named.
  const twin = decided(await judgeGate(input));
  assert.deepEqual(unknownRoles(twin), []);
  assert.deepEqual(twin.unknownValidity, []);
  // The cause changes nothing the decision record holds.
  assert.equal(answer.decision.inputs.verdicts.length, 0);
});

test('a failure off every list, or of another kind, is named by list values only', async (t) => {
  const { input, add } = await world(t);
  await add();
  const offList = decided(
    await judgeGate({
      ...input,
      viewOf: async () => {
        throw new ValidityFailureError({
          cause: `cause ${secretLike}`,
          class: homeLike,
          operation: 'push',
          helper: {
            call: secretLike,
            program: 'evil.exe',
            code: 'EWHAT',
            status: Number.NaN,
            signal: 'SIGWHAT',
          },
        });
      },
    }),
  );
  const [entry] = offList.unknownValidity ?? [];
  assert.deepEqual(
    {
      cause: entry?.cause,
      class: entry?.class,
      operation: entry?.operation,
      helper: entry?.helper,
    },
    {
      cause: 'unknown',
      class: 'other',
      operation: 'other',
      helper: { call: 'other', program: 'other', code: 'other', status: null, signal: 'other' },
    },
  );
  // A plain error: its message, whatever it holds, never reaches the answer.
  const plain = decided(
    await judgeGate({
      ...input,
      viewOf: async () => {
        throw new Error(`${secretLike} at ${homeLike}`);
      },
    }),
  );
  const json = JSON.stringify(plain);
  assert.ok(!json.includes(secretLike) && !json.includes('Some One'), json);
  assert.deepEqual(
    plain.unknownValidity?.map((view) => [view.cause, view.class, view.operation, view.helper]),
    [['unknown', 'other', null, null]],
  );
});

test("an output the supervisor confirmed incomplete keeps its own class on the gate's list", async (t) => {
  const { input, add } = await world(t);
  await add();
  const answer = decided(
    await judgeGate({
      ...input,
      viewOf: async () => {
        throw new ValidityFailureError({
          cause: 'git_read_failed',
          class: 'output_incomplete',
          operation: null,
          helper: null,
        });
      },
    }),
  );
  assert.deepEqual(
    answer.unknownValidity?.map((view) => [view.step, view.cause, view.class, view.operation]),
    [['view', 'git_read_failed', 'output_incomplete', null]],
  );
});

test('a missing legacy base prevents reconstruction of the recorded view', async (t) => {
  const { input, add } = await world(t);
  const unknownBase = 'f'.repeat(40);
  const digest = await add({ base: unknownBase, job: 'job-base' });
  const answer = decided(await judgeGate(input));
  assert.deepEqual(unknownRoles(answer), [['review', digest]]);
  const [entry] = answer.unknownValidity ?? [];
  assert.equal(entry?.step, 'view');
  assert.equal(entry?.base, unknownBase);
  assert.equal(entry?.cause, 'unknown');
  assert.deepEqual(answer.decision.inputs.verdicts, []);
});

test('a missing legacy head prevents reconstruction of the recorded view', async (t) => {
  const { input, add } = await world(t);
  const unknownHead = 'e'.repeat(40);
  const digest = await add({ head: unknownHead, job: 'job-head' });
  const answer = decided(await judgeGate(input));
  assert.deepEqual(unknownRoles(answer), [['review', digest]]);
  assert.equal(answer.unknownValidity?.[0]?.step, 'view');
  assert.equal(answer.unknownValidity?.[0]?.head, unknownHead);
  assert.deepEqual(answer.decision.inputs.verdicts, []);
});
