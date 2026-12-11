// Counter-test (Gegenprobe) of `installCarriedChain` (row M7.6f): the contract chain the trusted
// planner carries in its plan, which the verify job installs into its contract store before it
// plans.
//
// The oracle was written from the design notes alone: the paragraph "The contract chain travels with
// the plan" in docs/design/queue-gate.md, and the binding rules of the contract store in
// docs/design/config-v5-contract-head-v2.md (revisions numbered from 1, each naming the digest of
// the one before; an approver authorizer must be listed, compared without case; a revision that
// narrows its predecessor counts only with a listed approver, an addendum with either role). No
// expectation was taken from the implementation or its tests. The store's state before the call is
// data for the oracle, which also says whether the store is written. Each case runs in a toy
// repository of its own; the store is built there through its own writer.
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type { ContractAuthorizer, ContractHead, ContractHeadV2 } from '@temrax/schema/verify';
import {
  authorizedContract,
  checkContract,
  installCarriedChain,
  readPublishedContracts,
  recordDigest,
  storeContract,
  type CarriedChain,
  type ContractStore,
} from '../src/index.ts';
import { toyContract, toyRepository } from './support/world.ts';

// ---------------------------------------------------------------------------------------------
// The oracle, from the notes alone.

/** The store's state before the call: absent (no tip), or present with the revisions it holds. */
type StoreState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly revisions: readonly ContractHeadV2[] };

interface Expected {
  readonly answer: CarriedChain;
  /** Every digest the store holds afterwards, sorted. */
  readonly stored: readonly string[];
  /** After `ready`: the package's chain the store reads back, digest by digest in revision order. */
  readonly chain: readonly string[];
}

const keepsAll = (larger: readonly string[], smaller: readonly string[]) =>
  smaller.every((value) => larger.includes(value));

/**
 * Whether `next` narrows `previous`: it changes the scope, drops a risk tag, lowers `protective`,
 * drops a criterion or a criterion test, drops a surface, changes a surface's mode or criterion, or
 * drops a surface path or baseline entry. Entries compare as exact strings.
 */
function narrows(previous: ContractHeadV2, next: ContractHeadV2): boolean {
  if (JSON.stringify(previous.scope) !== JSON.stringify(next.scope)) return true;
  if (!keepsAll(next.risks, previous.risks)) return true;
  if (previous.protective && !next.protective) return true;
  for (const criterion of previous.criteria) {
    const kept = next.criteria.find((candidate) => candidate.id === criterion.id);
    if (kept === undefined || !keepsAll(kept.tests, criterion.tests)) return true;
  }
  for (const surface of previous.surfaces) {
    const kept = next.surfaces.find((candidate) => candidate.id === surface.id);
    if (kept === undefined) return true;
    if (kept.mode !== surface.mode || kept.criterion !== surface.criterion) return true;
    if (!keepsAll(kept.paths, surface.paths) || !keepsAll(kept.baseline, surface.baseline))
      return true;
  }
  return false;
}

const listed = (account: string, approvers: readonly string[]) =>
  approvers.some((approver) => approver.toLowerCase() === account.toLowerCase());

/** The heads with distinct digests: a record is named by the digest of its bytes. */
function distinct(heads: readonly ContractHeadV2[]): ContractHeadV2[] {
  const seen = new Map<string, ContractHeadV2>();
  for (const head of heads) seen.set(recordDigest(head), head);
  return [...seen.values()];
}

/**
 * One package's chain among its revisions: the digests in revision order when it is whole and
 * authorized under `approvers`, else null. An empty list is no chain.
 */
function oracleChain(
  revisions: readonly ContractHeadV2[],
  approvers: readonly string[],
): string[] | null {
  const heads = distinct(revisions);
  const ordered: ContractHeadV2[] = [];
  for (let number = 1; number <= heads.length; number += 1) {
    const atNumber = heads.filter((head) => head.revision === number);
    // Exactly one head per revision 1 to N; N heads fill 1 to N only when none is missing.
    if (atNumber.length !== 1) return null;
    ordered.push(atNumber[0] as ContractHeadV2);
  }
  const digests: string[] = [];
  for (const [index, head] of ordered.entries()) {
    const predecessor = index === 0 ? null : (ordered[index - 1] as ContractHeadV2);
    if (head.previous !== (predecessor === null ? null : recordDigest(predecessor))) return null;
    const approved =
      head.authorizer.role === 'approver' && listed(head.authorizer.account, approvers);
    if (head.authorizer.role === 'approver' && !approved) return null;
    if (predecessor !== null && narrows(predecessor, head) && !approved) return null;
    digests.push(recordDigest(head));
  }
  return digests;
}

const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const sortedDigests = (heads: readonly ContractHeadV2[]) =>
  heads.map((head) => recordDigest(head)).sort();

function oracle(
  heads: readonly ContractHead[],
  bound: string,
  approvers: readonly string[],
  before: StoreState,
): Expected {
  const storedBefore = before.kind === 'absent' ? [] : sortedDigests(before.revisions);
  const refused = (reason: 'chain_missing' | 'chain_unauthorized' | 'chain_mismatch') => ({
    answer: { outcome: 'refused', reason } as const,
    stored: storedBefore,
    chain: [],
  });
  // The bound head must be among the carried heads, as a version-2 head.
  const boundHead = heads.find((head) => recordDigest(head) === bound);
  if (boundHead === undefined || boundHead.schemaVersion !== 2) return refused('chain_missing');
  // Every version-2 head of its package forms that package's authorized chain, bound as latest.
  const carried = heads.filter(
    (head): head is ContractHeadV2 =>
      head.schemaVersion === 2 && head.package === boundHead.package,
  );
  const chain = oracleChain(carried, approvers);
  if (chain === null || chain.at(-1) !== bound) return refused('chain_unauthorized');
  // An absent store gets the chain written; a present one is not written and must read it back.
  if (before.kind === 'absent')
    return { answer: { outcome: 'ready', written: true }, stored: [...chain].sort(), chain };
  const ofPackage = before.revisions.filter((head) => head.package === boundHead.package);
  const present = oracleChain(ofPackage, approvers);
  if (present === null || !sameList(present, chain)) return refused('chain_mismatch');
  return { answer: { outcome: 'ready', written: false }, stored: storedBefore, chain };
}

// ---------------------------------------------------------------------------------------------
// The heads. Contents are data, so one head is the same record in every repository.

const architect: ContractAuthorizer = { role: 'architect', profile: 'toy-architect' };
const approverOf = (account: string): ContractAuthorizer => ({ role: 'approver', account });
const approvers = ['toy-owner'];

function first(contractPackage: string, change: Partial<ContractHeadV2> = {}): ContractHeadV2 {
  return {
    schemaVersion: 2,
    kind: 'contract-head',
    package: contractPackage,
    scope: ['docs/toy.md', 'toy/'],
    risks: ['toy-risk'],
    criteria: [{ id: 'toy-criterion', tests: ['toy/test/alpha.test.ts'] }],
    protective: true,
    surfaces: [],
    revision: 1,
    previous: null,
    authorizer: architect,
    ...change,
  };
}

/** The next revision of `previous` adding the risk tag `risk`, by the architect unless changed. */
function after(
  previous: ContractHeadV2,
  risk: string,
  change: Partial<ContractHeadV2> = {},
): ContractHeadV2 {
  return {
    ...previous,
    risks: [...previous.risks, risk].sort(),
    revision: previous.revision + 1,
    previous: recordDigest(previous),
    authorizer: architect,
    ...change,
  };
}

const a1 = first('TOY-1');
const a2 = after(a1, 'toy-two');
const a3 = after(a2, 'toy-three');
/** Another revision 2 of the same package, also an addendum of `a1`. */
const a2Other = after(a1, 'toy-alt');
/** Another revision 1 of the same package. */
const a1Other = first('TOY-1', { risks: ['toy-other'] });
/** `a2` naming the wrong predecessor. */
const a2WrongPrevious: ContractHeadV2 = { ...a2, previous: recordDigest(a1Other) };
const b1 = first('TOY-2');
const b2 = after(b1, 'toy-two');
const b1Other = first('TOY-2', { risks: ['toy-beta'] });
const legacy = toyContract({ package: 'TOY-1' });

const approved2 = after(a1, 'toy-two', { authorizer: approverOf('toy-owner') });
const unlisted2 = after(a1, 'toy-two', { authorizer: approverOf('toy-stranger') });
const approved1 = first('TOY-1', { authorizer: approverOf('toy-owner') });
const unlisted1 = first('TOY-1', { authorizer: approverOf('toy-stranger') });
const afterUnlisted1 = after(unlisted1, 'toy-two');
/** Drops the risk tag `toy-risk`: a narrowing. */
const dropped = after(a1, 'toy-two', { risks: ['toy-two'] });
const droppedApproved: ContractHeadV2 = { ...dropped, authorizer: approverOf('toy-owner') };
const droppedUnlisted: ContractHeadV2 = { ...dropped, authorizer: approverOf('toy-stranger') };
const afterDroppedApproved = after(droppedApproved, 'toy-three');
const lowered = after(a1, 'toy-two', { protective: false });
const widened = after(a1, 'toy-two', { scope: 'repository' });
const criterionDropped = after(a1, 'toy-two', { criteria: [] });
const grown = after(a1, 'toy-two', {
  criteria: [
    { id: 'toy-criterion', tests: ['toy/test/alpha.test.ts', 'toy/test/beta.test.ts'] },
    { id: 'toy-look', tests: ['toy/test/look.test.ts'] },
  ],
  surfaces: [
    {
      id: 'toy-panel',
      mode: 'owner',
      paths: ['toy/panel/'],
      baseline: ['toy/look/panel.png'],
      criterion: null,
    },
  ],
});

// ---------------------------------------------------------------------------------------------
// The cases.

interface Case {
  readonly title: string;
  readonly heads: readonly ContractHead[];
  readonly bound: string;
  readonly approvers?: readonly string[];
  /** The revisions written into the store before the call, in order; absent when not given. */
  readonly stored?: readonly ContractHeadV2[];
}

const d = (head: ContractHead) => recordDigest(head);

const cases: readonly Case[] = [
  // Whole chains bound at their latest revision, into an absent store.
  { title: 'a chain of one revision bound at it', heads: [a1], bound: d(a1) },
  { title: 'a chain of two revisions bound at the latest', heads: [a1, a2], bound: d(a2) },
  { title: 'a chain of three revisions bound at the latest', heads: [a1, a2, a3], bound: d(a3) },
  { title: 'a chain of three given out of order', heads: [a3, a1, a2], bound: d(a3) },
  { title: 'heads of another package mixed in', heads: [b1, a2, b2, a1], bound: d(a2) },
  { title: 'another package with a broken chain mixed in', heads: [a1, b2, a2], bound: d(a2) },
  // The plan carries each head as a record under the digest of its bytes, so a head given twice is
  // one record, not a second head of its revision.
  { title: 'a duplicate head of the chain', heads: [a1, a2, a1], bound: d(a2) },
  { title: 'the bound head given twice', heads: [a2, a1, a2], bound: d(a2) },
  {
    title: 'a version-1 head of the same package beside the chain',
    heads: [a1, legacy, a2],
    bound: d(a2),
  },
  { title: 'an addendum by a listed approver', heads: [a1, approved2], bound: d(approved2) },
  {
    title: 'an addendum by an approver listed in another case',
    heads: [a1, approved2],
    bound: d(approved2),
    approvers: ['Toy-Owner'],
  },
  { title: 'a first revision by a listed approver', heads: [approved1], bound: d(approved1) },
  {
    title: 'a narrowing by a listed approver',
    heads: [a1, droppedApproved],
    bound: d(droppedApproved),
  },
  {
    title: 'an architect addendum adding a criterion test and a surface',
    heads: [a1, grown],
    bound: d(grown),
  },
  {
    title: 'an architect addendum after an approved narrowing',
    heads: [a1, droppedApproved, afterDroppedApproved],
    bound: d(afterDroppedApproved),
  },

  // The bound head is not the latest, or the chain is not whole.
  { title: 'bound at the first of two revisions', heads: [a1, a2], bound: d(a1) },
  { title: 'bound at the middle of three revisions', heads: [a1, a2, a3], bound: d(a2) },
  { title: 'a gap between revisions 1 and 3', heads: [a1, a3], bound: d(a3) },
  { title: 'revisions 2 and 3 without revision 1', heads: [a2, a3], bound: d(a3) },
  {
    title: 'a revision naming the wrong predecessor',
    heads: [a1, a2WrongPrevious],
    bound: d(a2WrongPrevious),
  },
  { title: 'two heads of revision 2 bound at one', heads: [a1, a2, a2Other], bound: d(a2) },
  {
    title: 'two heads of revision 2 bound at the other',
    heads: [a1, a2Other, a2],
    bound: d(a2Other),
  },
  { title: 'two heads of revision 1', heads: [a1, a1Other], bound: d(a1) },

  // Authorizers.
  { title: 'an addendum by an unlisted approver', heads: [a1, unlisted2], bound: d(unlisted2) },
  { title: 'a first revision by an unlisted approver', heads: [unlisted1], bound: d(unlisted1) },
  {
    title: 'an architect addendum after a first revision by an unlisted approver',
    heads: [unlisted1, afterUnlisted1],
    bound: d(afterUnlisted1),
  },
  {
    title: 'an approver revision with no approvers listed',
    heads: [a1, approved2],
    bound: d(approved2),
    approvers: [],
  },
  { title: 'an architect revision dropping a risk tag', heads: [a1, dropped], bound: d(dropped) },
  { title: 'an architect revision lowering protective', heads: [a1, lowered], bound: d(lowered) },
  { title: 'an architect revision widening the scope', heads: [a1, widened], bound: d(widened) },
  {
    title: 'an architect revision dropping a criterion',
    heads: [a1, criterionDropped],
    bound: d(criterionDropped),
  },
  {
    title: 'a narrowing by an unlisted approver',
    heads: [a1, droppedUnlisted],
    bound: d(droppedUnlisted),
  },

  // The bound head is missing.
  { title: 'the bound head absent from the carried heads', heads: [a1, a2], bound: d(a3) },
  { title: 'no carried heads at all', heads: [], bound: d(a1) },
  { title: 'only another package carried', heads: [b1, b2], bound: d(a1) },
  { title: 'the bound head a version-1 head', heads: [a1, legacy], bound: d(legacy) },

  // A present store.
  {
    title: 'a store holding exactly the carried chain',
    heads: [a1, a2],
    bound: d(a2),
    stored: [a1, a2],
  },
  {
    title: 'a store holding exactly a carried chain of one',
    heads: [a1],
    bound: d(a1),
    stored: [a1],
  },
  {
    title: 'a store holding the carried chain and another package',
    heads: [a2, a1],
    bound: d(a2),
    stored: [b1, a1, a2],
  },
  {
    title: 'a store holding the carried chain and another chain of the other package',
    heads: [b1Other, a1, a2],
    bound: d(a2),
    stored: [a1, b1, a2],
  },
  {
    title: 'a store holding a longer chain of the package',
    heads: [a1, a2],
    bound: d(a2),
    stored: [a1, a2, a3],
  },
  {
    title: 'a store holding a shorter chain of the package',
    heads: [a1, a2],
    bound: d(a2),
    stored: [a1],
  },
  { title: 'a store holding only another package', heads: [a1], bound: d(a1), stored: [b1, b2] },
  {
    title: 'a store holding another revision 2 of the package',
    heads: [a1, a2],
    bound: d(a2),
    stored: [a1, a2Other],
  },
  {
    title: 'a store holding the first revision while the carried chain is unauthorized',
    heads: [a1, dropped],
    bound: d(dropped),
    stored: [a1],
  },
  {
    title: 'a store holding the chain while the bound head is missing',
    heads: [a1],
    bound: d(a2),
    stored: [a1],
  },
];

// ---------------------------------------------------------------------------------------------
// Each case in a toy repository of its own; the repositories are apart, so the cases run side by
// side.

describe('installCarriedChain against the oracle', { concurrency: 8 }, () => {
  for (const entry of cases) defineCase(entry);
});

function defineCase(entry: Case): void {
  test(entry.title, async (context) => {
    const toy = toyRepository(context);
    const store: ContractStore = {
      repository: toy.repository,
      git: toy.git,
      ref: 'refs/temrax/contracts',
    };
    const caseApprovers = entry.approvers ?? approvers;
    for (const head of entry.stored ?? []) await storeContract(store, head, caseApprovers);
    const before = await readPublishedContracts(store);
    assert.equal(before.tip === null, entry.stored === undefined, 'the store as set up');
    const state: StoreState =
      entry.stored === undefined
        ? { kind: 'absent' }
        : { kind: 'present', revisions: entry.stored };
    const expected = oracle(entry.heads, entry.bound, caseApprovers, state);

    const answer = await installCarriedChain(store, entry.heads, entry.bound, caseApprovers);
    assert.deepEqual(answer, expected.answer);

    // The tip moves exactly when the oracle says the store is written.
    const afterCall = await readPublishedContracts(store);
    const written = expected.answer.outcome === 'ready' && expected.answer.written;
    if (written) {
      assert.equal(before.tip, null);
      assert.notEqual(afterCall.tip, null);
      // Written in revision order: Git's own history of the ref, oldest first, holds growing
      // prefixes of the chain, one revision more at each step.
      const trees = toy
        .run('rev-list', '--reverse', '--first-parent', store.ref)
        .split('\n')
        .map((commit) => toy.run('ls-tree', '--name-only', commit).split('\n').sort().join(' '));
      const steps = trees.filter((tree, index) => index === 0 || tree !== trees[index - 1]);
      assert.deepEqual(
        steps,
        expected.chain.map((_, index) =>
          expected.chain
            .slice(0, index + 1)
            .sort()
            .join(' '),
        ),
      );
    } else {
      assert.equal(afterCall.tip, before.tip);
    }
    assert.deepEqual(
      afterCall.revisions.map((revision) => revision.digest).sort(),
      expected.stored,
    );

    if (expected.answer.outcome === 'ready') {
      const boundHead = entry.heads.find((head) => d(head) === entry.bound) as ContractHeadV2;
      assert.deepEqual(await checkContract(store, boundHead, caseApprovers), {
        outcome: 'bound',
        digest: entry.bound,
      });
      const chain = await authorizedContract(store, boundHead.package, caseApprovers);
      assert.equal(chain.outcome, 'authorized');
      if (chain.outcome === 'authorized')
        assert.deepEqual(
          chain.revisions.map((revision) => revision.digest),
          expected.chain,
        );
    }
  });
}

test('the oracle covers every outcome of the table', () => {
  const outcomes = new Set(
    cases.map((entry) => {
      const state: StoreState =
        entry.stored === undefined
          ? { kind: 'absent' }
          : { kind: 'present', revisions: entry.stored };
      const { answer } = oracle(entry.heads, entry.bound, entry.approvers ?? approvers, state);
      return answer.outcome === 'ready' ? `ready ${answer.written}` : answer.reason;
    }),
  );
  assert.deepEqual([...outcomes].sort(), [
    'chain_mismatch',
    'chain_missing',
    'chain_unauthorized',
    'ready false',
    'ready true',
  ]);
});
