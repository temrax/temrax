// Row M7.6f: the contract chain the trusted planner carries stands in for job V's contract store.
// `installCarriedChain` writes it into a store without a tip, writes nothing into one that has a
// tip, and requires the store to read back exactly the carried chain. Each case with its twin.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import {
  authorizedContract,
  checkContract,
  installCarriedChain,
  readPublishedContracts,
  recordDigest,
  storeContract,
  type ContractStore,
} from '../src/index.ts';
import { toyRepository } from './support/world.ts';

const approvers = ['toy-owner'];

function first(): ContractHeadV2 {
  return {
    schemaVersion: 2,
    kind: 'contract-head',
    package: 'TOY-1',
    scope: ['toy/'],
    risks: ['toy-risk'],
    criteria: [{ id: 'toy-criterion', tests: ['toy/test/alpha.test.ts'] }],
    protective: false,
    surfaces: [],
    revision: 1,
    previous: null,
    authorizer: { role: 'architect', profile: 'toy-architect' },
  };
}

/** The next revision: an addendum that adds a criterion, as an architect may. */
function next(previous: ContractHeadV2, id: string): ContractHeadV2 {
  return {
    ...previous,
    criteria: [...previous.criteria, { id, tests: [`toy/test/${id}.test.ts`] }],
    revision: previous.revision + 1,
    previous: recordDigest(previous),
  };
}

function store(t: TestContext): ContractStore {
  const toy = toyRepository(t);
  return { repository: toy.repository, git: toy.git, ref: 'refs/temrax/contracts' };
}

const one = first();
const two = next(one, 'toy-second');
const other: ContractHeadV2 = { ...first(), package: 'TOY-2' };

test('a store without a tip gets the carried chain in revision order; checkContract then binds the head', async (t) => {
  const fresh = store(t);
  // As pin-13's V found it: no store, so the bound head is unauthorized.
  assert.deepEqual(await checkContract(fresh, two, approvers), {
    outcome: 'refused',
    reason: 'contract_unauthorized',
  });
  // Carried out of order and with another package's head beside it.
  const installed = await installCarriedChain(
    fresh,
    [two, other, one],
    recordDigest(two),
    approvers,
  );
  assert.deepEqual(installed, { outcome: 'ready', written: true });
  const chain = await authorizedContract(fresh, 'TOY-1', approvers);
  assert.equal(chain.outcome, 'authorized');
  if (chain.outcome !== 'authorized') return;
  assert.deepEqual(
    chain.revisions.map((revision) => revision.digest),
    [recordDigest(one), recordDigest(two)],
  );
  assert.deepEqual(await checkContract(fresh, two, approvers), {
    outcome: 'bound',
    digest: recordDigest(two),
  });
  // Only the package's chain was written, nothing of the other package.
  const stored = await readPublishedContracts(fresh);
  assert.deepEqual(
    stored.revisions.map((revision) => revision.head.package),
    ['TOY-1', 'TOY-1'],
  );
});

test('a store with the same chain is not written; one with another chain refuses chain_mismatch', async (t) => {
  const present = store(t);
  await storeContract(present, one, approvers);
  await storeContract(present, two, approvers);
  const tip = (await readPublishedContracts(present)).tip;
  assert.deepEqual(await installCarriedChain(present, [one, two], recordDigest(two), approvers), {
    outcome: 'ready',
    written: false,
  });
  assert.equal((await readPublishedContracts(present)).tip, tip);
  // A store with a third revision of the package does not read back the carried chain.
  const longer = store(t);
  await storeContract(longer, one, approvers);
  await storeContract(longer, two, approvers);
  await storeContract(longer, next(two, 'toy-third'), approvers);
  assert.deepEqual(await installCarriedChain(longer, [one, two], recordDigest(two), approvers), {
    outcome: 'refused',
    reason: 'chain_mismatch',
  });
  // A store whose tip holds only another package: nothing of the chain reads back.
  const foreign = store(t);
  await storeContract(foreign, other, approvers);
  assert.deepEqual(await installCarriedChain(foreign, [one, two], recordDigest(two), approvers), {
    outcome: 'refused',
    reason: 'chain_mismatch',
  });
});

test('a chain without the bound head, a superseded head and a partial chain refuse', async (t) => {
  assert.deepEqual(await installCarriedChain(store(t), [one], recordDigest(two), approvers), {
    outcome: 'refused',
    reason: 'chain_missing',
  });
  // The bound head is a superseded revision: the carried chain's latest is another head.
  assert.deepEqual(await installCarriedChain(store(t), [one, two], recordDigest(one), approvers), {
    outcome: 'refused',
    reason: 'chain_unauthorized',
  });
  // The plan carries the bound head without its predecessor: the chain is broken.
  const partial = store(t);
  assert.deepEqual(await installCarriedChain(partial, [two], recordDigest(two), approvers), {
    outcome: 'refused',
    reason: 'chain_unauthorized',
  });
  assert.equal((await readPublishedContracts(partial)).tip, null, 'nothing was written');
  // A revision authorized by an approver the base does not list.
  const unlisted = next(one, 'toy-unlisted');
  const byStranger: ContractHeadV2 = {
    ...unlisted,
    authorizer: { role: 'approver', account: 'someone-else' },
  };
  assert.deepEqual(
    await installCarriedChain(store(t), [one, byStranger], recordDigest(byStranger), approvers),
    { outcome: 'refused', reason: 'chain_unauthorized' },
  );
  // The twin: the whole chain with its latest revision bound.
  assert.deepEqual(await installCarriedChain(store(t), [one, two], recordDigest(two), approvers), {
    outcome: 'ready',
    written: true,
  });
});
