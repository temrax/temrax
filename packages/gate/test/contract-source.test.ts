import { fixtureViews } from './support/review-views.ts';
// Where the gate reads the delivery's contract head (`docs/design/gate.md`, "The composition", step
// 3): from the approval store, else from the contract store, both by the digest of its canonical
// bytes. The source never changes whether the head is authorized. Before, a head stored only in the
// contract store was `contract_unknown`; the merge queue run has only the published contract store.
// Repositories, records and accounts are invented.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { canonicalText, sha256, storeContract } from '@temrax/verify';
import { judgeGate, type GateAnswer, type GateInput } from '../src/index.ts';
import { gateRepository, plantRecords, type GateRepository } from './support/repository.ts';
import { contractHead, reviewView } from './support/world.ts';

const CONTRACTS = 'refs/temrax/contracts';
const APPROVALS = 'refs/temrax/approvals';

function inputOf(repository: GateRepository, contract: string): GateInput {
  return {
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
}

function contractCodes(answer: GateAnswer): string[] {
  assert.equal(answer.status, 'decided', JSON.stringify(answer));
  if (answer.status !== 'decided') return [];
  return answer.decision.reasons
    .map((reason) => reason.code)
    .filter((code) => code.startsWith('contract_'));
}

function world(t: TestContext) {
  return gateRepository(t, { delivery: { 'src/a.ts': 'export const a = 2;\n' } });
}

test('a head only the contract store holds is read from it and judged authorized', async (t) => {
  const repository = world(t);
  const digest = await storeContract({ ...repository.git, ref: CONTRACTS }, contractHead(), [
    'Owner-One',
  ]);
  assert.deepEqual(contractCodes(await judgeGate(inputOf(repository, digest))), []);
  // Planted in the approval store as well, it is the same head: the same answer.
  plantRecords(repository, APPROVALS, [canonicalText(contractHead())]);
  assert.deepEqual(contractCodes(await judgeGate(inputOf(repository, digest))), []);
});

test('the source changes nothing about authorization: superseded, unauthorized and unknown heads stay closed', async (t) => {
  const repository = world(t);
  const first = contractHead();
  const digest = await storeContract({ ...repository.git, ref: CONTRACTS }, first, ['Owner-One']);
  await storeContract(
    { ...repository.git, ref: CONTRACTS },
    { ...first, risks: ['regression', 'security'], revision: 2, previous: digest },
    ['Owner-One'],
  );
  // Revision 1, read from the contract store, is superseded.
  assert.deepEqual(contractCodes(await judgeGate(inputOf(repository, digest))), [
    'contract_unauthorized',
  ]);
  // A head only in the approval store, of a package the contract store does not hold.
  const foreign = { ...first, package: 'other' };
  plantRecords(repository, APPROVALS, [canonicalText(foreign)]);
  assert.deepEqual(
    contractCodes(await judgeGate(inputOf(repository, sha256(canonicalText(foreign))))),
    ['contract_unauthorized'],
  );
  // A digest no store holds.
  assert.deepEqual(contractCodes(await judgeGate(inputOf(repository, 'c'.repeat(64)))), [
    'contract_unknown',
  ]);
});

test('a green record is never judged without its recheck sources; without a green record none are needed', async (t) => {
  const repository = world(t);
  const digest = await storeContract({ ...repository.git, ref: CONTRACTS }, contractHead(), [
    'Owner-One',
  ]);
  const answer = await judgeGate({ ...inputOf(repository, digest), green: 'a'.repeat(64) });
  assert.equal(answer.status, 'refused');
  if (answer.status === 'refused')
    assert.deepEqual(answer.reason, {
      code: 'verify_refused',
      detail: { refusal: 'recheck_unavailable' },
    });
  const twin = await judgeGate(inputOf(repository, digest));
  assert.equal(twin.status, 'decided');
});
