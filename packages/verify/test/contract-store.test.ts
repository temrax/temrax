// The contract store (REQ-GATE-016, REQ-PROD-016): authorized contract revisions under the contract
// ref, one chain per package. An unauthorized removal of a risk tag or a surface blocks; an
// authorized addendum passes and supersedes the earlier revision; the store refuses what its
// readers would not take (claim 8), and verify and the plan binding share one digest.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import type { ContractHeadV2 } from '@temrax/schema/verify';
import {
  authorizedContract,
  canonicalText,
  checkContract,
  planBinding,
  recordDigest,
  repositoryHead,
  usesRepositoryHead,
  resolveChain,
  sha256,
  storeContract,
  VerifyRefusal,
  type ContractStore,
} from '../src/index.ts';
import { toyContract, toyRepository, type ToyRepository } from './support/world.ts';

const refusedWith = (code: string) => (error: unknown) =>
  error instanceof VerifyRefusal && error.code === code;
const approvers = ['toy-owner'];

test('only the exact repository scope on a single-user base needs no stored chain', () => {
  const expected: ContractHeadV2 = {
    schemaVersion: 2,
    kind: 'contract-head',
    package: 'REPOSITORY',
    scope: 'repository',
    risks: [],
    criteria: [],
    protective: false,
    surfaces: [],
    revision: 1,
    previous: null,
    authorizer: { role: 'architect', profile: null },
  };
  assert.deepEqual(repositoryHead(), expected);
  const team = resolveConfig({ project: JSON.stringify({ schemaVersion: 5, ...teamProject }) });
  const digest = recordDigest(expected);
  assert.equal(usesRepositoryHead(team, digest), false);
  assert.equal(usesRepositoryHead(resolveConfig(), digest), true);
  assert.equal(
    usesRepositoryHead(resolveConfig(), recordDigest({ ...expected, scope: ['toy/'] })),
    false,
  );
});

function first(overrides: Partial<ContractHeadV2> = {}): ContractHeadV2 {
  return {
    schemaVersion: 2,
    kind: 'contract-head',
    package: 'TOY-1',
    scope: ['docs/toy.md', 'toy/'],
    risks: ['toy-db', 'toy-risk'],
    criteria: [
      { id: 'toy-criterion', tests: ['toy/test/alpha.test.ts'] },
      { id: 'toy-look', tests: ['toy/test/look.test.ts'] },
    ],
    protective: true,
    surfaces: [
      {
        id: 'toy-panel',
        mode: 'owner',
        paths: ['toy/panel/'],
        baseline: ['toy/look/panel.png'],
        criterion: null,
      },
      {
        id: 'toy-view',
        mode: 'regression',
        paths: ['toy/view/'],
        baseline: ['toy/look/view/'],
        criterion: 'toy-look',
      },
    ],
    revision: 1,
    previous: null,
    authorizer: { role: 'architect', profile: 'toy-architect' },
    ...overrides,
  };
}
/** The next revision of `previous` with `change` applied, by the given authorizer. */
function next(
  previous: ContractHeadV2,
  change: (head: ContractHeadV2) => ContractHeadV2,
  authorizer: ContractHeadV2['authorizer'] = { role: 'architect', profile: 'toy-architect' },
): ContractHeadV2 {
  return change({
    ...previous,
    revision: previous.revision + 1,
    previous: recordDigest(previous),
    authorizer,
  });
}
const approver = (account = 'toy-owner') => ({ role: 'approver', account }) as const;

function contractWorld(t: TestContext): { toy: ToyRepository; store: ContractStore } {
  const toy = toyRepository(t);
  return { toy, store: { repository: toy.repository, git: toy.git, ref: 'refs/temrax/contracts' } };
}
/** Puts one more entry onto the contract ref by hand, as a forger with repository access could. */
function plant(toy: ToyRepository, store: ContractStore, text: string, name = ''): void {
  const blob = toy.feed(text, 'hash-object', '-w', '--no-filters', '--stdin');
  // The store names an entry by the SHA-256 of its exact bytes.
  const entry = `100644 blob ${blob}\t${name || sha256(text)}`;
  const tip = toy.run('for-each-ref', '--format=%(objectname)', store.ref);
  const listing = tip === '' ? '' : toy.run('ls-tree', tip);
  const tree = toy.feed([listing, entry].filter(Boolean).join('\n') + '\n', 'mktree');
  const commit = toy.run('commit-tree', tree, ...(tip === '' ? [] : ['-p', tip]), '-m', 'planted');
  toy.run('update-ref', store.ref, commit);
}

test('a first revision by the architect is the package contract; storing it again moves nothing', async (t) => {
  const { toy, store } = contractWorld(t);
  const head = first();
  assert.deepEqual(await authorizedContract(store, 'TOY-1', approvers), { outcome: 'none' });
  const digest = await storeContract(store, head, approvers);
  assert.equal(digest, recordDigest(head));
  const tip = toy.run('rev-parse', store.ref);
  assert.equal(await storeContract(store, head, approvers), digest);
  assert.equal(toy.run('rev-parse', store.ref), tip);
  const chain = await authorizedContract(store, 'TOY-1', approvers);
  assert.equal(chain.outcome, 'authorized');
  assert.deepEqual(chain.outcome === 'authorized' && chain.latest, { head, digest });
  assert.deepEqual(await checkContract(store, head, approvers), { outcome: 'bound', digest });
  // Verify and the gate share one digest: the plan binding carries the same one.
  const binding = planBinding({
    head: '1'.repeat(40),
    tree: '2'.repeat(40),
    base: '3'.repeat(40),
    contract: head,
    profile: '4'.repeat(64),
    basePlan: {
      schemaVersion: 1,
      kind: 'base-plan',
      base: '3'.repeat(40),
      configuration: '5'.repeat(64),
      adapter: { name: 'toy', version: 1 },
      changed: [],
      unknown: [],
      selection: 'complete',
      unknownPolicy: 'broad',
      groups: [],
      steps: [],
    },
  });
  assert.equal(binding.contract, digest);
  // Another package has no contract.
  assert.deepEqual(await authorizedContract(store, 'TOY-2', approvers), { outcome: 'none' });
});

test('an unauthorized removal of a risk tag or a surface blocks; the store never adds it', async (t) => {
  for (const [label, change] of [
    ['risk tag', (head: ContractHeadV2) => ({ ...head, risks: ['toy-db'] })],
    ['surface', (head: ContractHeadV2) => ({ ...head, surfaces: head.surfaces.slice(1) })],
  ] as const) {
    const { toy, store } = contractWorld(t);
    const one = first();
    await storeContract(store, one, approvers);
    const removal = next(one, change);
    await assert.rejects(storeContract(store, removal, approvers), refusedWith('invalid_contract'));
    // A forger who plants the revision by hand breaks the whole chain of the package.
    plant(toy, store, canonicalText(removal));
    assert.deepEqual(await authorizedContract(store, 'TOY-1', approvers), {
      outcome: 'unauthorized',
      revision: 2,
      reason: 'narrowing_unapproved',
    });
    for (const head of [removal, one])
      assert.deepEqual(
        await checkContract(store, head, approvers),
        { outcome: 'refused', reason: 'contract_unauthorized' },
        label,
      );
    // Nothing is added on top of a broken chain.
    const later = next(removal, (head) => ({ ...head, risks: [...head.risks, 'toy-z'] }));
    await assert.rejects(storeContract(store, later, approvers), refusedWith('invalid_contract'));
  }
});

test('an authorized addendum passes and supersedes the earlier revision', async (t) => {
  const { store } = contractWorld(t);
  const one = first();
  await storeContract(store, one, approvers);
  // The architect may only add: a risk tag, a criterion test, a surface path.
  const two = next(one, (head) => ({
    ...head,
    risks: [...head.risks, 'toy-sec'],
    criteria: [
      { id: 'toy-criterion', tests: ['toy/test/alpha.test.ts', 'toy/test/beta.test.ts'] },
      head.criteria[1]!,
    ],
    surfaces: [{ ...head.surfaces[0]!, paths: ['toy/panel/', 'toy/panel2/'] }, head.surfaces[1]!],
  }));
  const digest = await storeContract(store, two, approvers);
  assert.deepEqual(await checkContract(store, two, approvers), { outcome: 'bound', digest });
  assert.deepEqual(await checkContract(store, one, approvers), {
    outcome: 'refused',
    reason: 'contract_superseded',
  });
  // A listed approver may narrow: the third revision drops the surface and a risk tag.
  const three = next(
    two,
    (head) => ({ ...head, risks: ['toy-db'], surfaces: [] }),
    approver('Toy-Owner'),
  );
  const third = await storeContract(store, three, approvers);
  assert.deepEqual(await checkContract(store, three, approvers), {
    outcome: 'bound',
    digest: third,
  });
  assert.deepEqual(await checkContract(store, two, approvers), {
    outcome: 'refused',
    reason: 'contract_superseded',
  });
  // Judged with a base whose list no longer names the approver, the chain no longer holds.
  assert.deepEqual(await authorizedContract(store, 'TOY-1', ['toy-other']), {
    outcome: 'unauthorized',
    revision: 3,
    reason: 'approver_unlisted',
  });
  assert.deepEqual(await checkContract(store, three, ['toy-other']), {
    outcome: 'refused',
    reason: 'contract_unauthorized',
  });
});

test('an approver who is not listed authorizes nothing, not even a first revision', async (t) => {
  const { store } = contractWorld(t);
  const head = first({ authorizer: approver('toy-intruder') });
  await assert.rejects(storeContract(store, head, approvers), refusedWith('invalid_contract'));
  await assert.rejects(storeContract(store, head, []), refusedWith('invalid_contract'));
  const architect = first();
  await storeContract(store, architect, approvers);
  const narrowing = next(architect, (h) => ({ ...h, protective: false }), approver('toy-intruder'));
  await assert.rejects(storeContract(store, narrowing, approvers), refusedWith('invalid_contract'));
});

test('a version-1 head reads as before; a version-2 head needs a contract store', async (t) => {
  const { store } = contractWorld(t);
  assert.deepEqual(await checkContract(store, toyContract(), approvers), { outcome: 'legacy' });
  assert.deepEqual(await checkContract(null, toyContract(), approvers), { outcome: 'legacy' });
  assert.deepEqual(await checkContract(null, first(), approvers), {
    outcome: 'refused',
    reason: 'contract_unauthorized',
  });
  // A version-2 head the store does not hold is not authorized.
  assert.deepEqual(await checkContract(store, first(), approvers), {
    outcome: 'refused',
    reason: 'contract_unauthorized',
  });
  // A version-1 head never enters the store.
  await assert.rejects(
    storeContract(store, toyContract() as never, approvers),
    refusedWith('invalid_contract'),
  );
});

test('claim 8: the store adds only a head its readers would take', async (t) => {
  const { store } = contractWorld(t);
  for (const head of [
    first({ risks: ['toy-risk', 'toy-db'] }),
    first({ revision: 2 }),
    first({ previous: 'a'.repeat(64) }),
    first({ package: 'toy/1' }),
    { ...first(), extra: true } as never,
  ])
    await assert.rejects(storeContract(store, head, approvers), refusedWith('invalid_contract'));
  // A second revision must name the stored first one and follow it.
  const one = first();
  await storeContract(store, one, approvers);
  const wrongPrevious = { ...next(one, (head) => head), previous: 'b'.repeat(64) };
  await assert.rejects(
    storeContract(store, wrongPrevious, approvers),
    refusedWith('invalid_contract'),
  );
  const gap = { ...next(one, (head) => head), revision: 3 };
  await assert.rejects(storeContract(store, gap, approvers), refusedWith('invalid_contract'));
  await assert.rejects(
    storeContract(store, first({ risks: ['toy-db'] }), approvers),
    refusedWith('invalid_contract'),
  );
  // Two writers of the second revision: the first one wins, the other is refused.
  await storeContract(
    store,
    next(one, (head) => ({ ...head, risks: [...head.risks, 'toy-z1'] })),
    approvers,
  );
  await assert.rejects(
    storeContract(
      store,
      next(one, (head) => ({ ...head, risks: [...head.risks, 'toy-z2'] })),
      approvers,
    ),
    refusedWith('invalid_contract'),
  );
});

test('claim 8: a forged, non-canonical or foreign entry breaks the store; a fork or gap breaks the chain', async (t) => {
  const one = first();
  const cases: [string, (toy: ToyRepository, store: ContractStore) => void, string][] = [
    ['a version-1 head', (toy, s) => plant(toy, s, canonicalText(toyContract())), 'forged_record'],
    [
      'a pretty-printed head',
      (toy, s) => plant(toy, s, JSON.stringify(one, null, 2)),
      'forged_record',
    ],
    [
      'bytes under a foreign digest',
      (toy, s) => plant(toy, s, canonicalText(one), 'c'.repeat(64)),
      'forged_record',
    ],
    [
      'a record of another kind',
      (toy, s) => {
        const marker = {
          schemaVersion: 1,
          kind: 'marker',
          revision: 0,
          lastGreen: null,
          running: null,
          updatedAt: '2026-12-07T10:00:00Z',
        } as const;
        plant(toy, s, canonicalText(marker));
      },
      'forged_record',
    ],
  ];
  for (const [label, forge, code] of cases) {
    const { toy, store } = contractWorld(t);
    await storeContract(store, one, approvers);
    forge(toy, store);
    await assert.rejects(authorizedContract(store, 'TOY-1', approvers), refusedWith(code), label);
  }
  // A symbolic ref is no store.
  const { toy, store } = contractWorld(t);
  await storeContract(store, one, approvers);
  toy.run('symbolic-ref', 'refs/temrax/elsewhere', store.ref);
  await assert.rejects(
    authorizedContract({ ...store, ref: 'refs/temrax/elsewhere' }, 'TOY-1', approvers),
    refusedWith('contract_store_broken'),
  );
  // Two second revisions (a fork) or a third without a second (a gap) break the chain.
  for (const [label, heads] of [
    [
      'fork',
      [
        next(one, (head) => ({ ...head, risks: [...head.risks, 'toy-z1'] })),
        next(one, (head) => ({ ...head, risks: [...head.risks, 'toy-z2'] })),
      ],
    ],
    ['gap', [{ ...next(one, (head) => head), revision: 3 }]],
  ] as const) {
    const world = contractWorld(t);
    await storeContract(world.store, one, approvers);
    for (const head of heads) plant(world.toy, world.store, canonicalText(head));
    const chain = await authorizedContract(world.store, 'TOY-1', approvers);
    // Both break at revision 2: a second head of it, or a head missing it.
    assert.deepEqual(
      chain,
      { outcome: 'unauthorized', revision: 2, reason: 'chain_broken' },
      label,
    );
  }
});

/** Puts a later commit on the contract ref whose tree is the tip's with `change` applied. */
function rewrite(toy: ToyRepository, store: ContractStore, change: (lines: string[]) => string[]) {
  const tip = toy.run('rev-parse', store.ref);
  const tree = toy.feed(change(toy.run('ls-tree', tip).split('\n')).join('\n') + '\n', 'mktree');
  toy.run('update-ref', store.ref, toy.run('commit-tree', tree, '-p', tip, '-m', 'later'));
}

test('the store only grows: a later commit that drops or replaces a revision breaks it', async (t) => {
  for (const label of ['dropped', 'replaced'] as const) {
    const { toy, store } = contractWorld(t);
    const one = first();
    const two = next(one, (head) => ({ ...head, risks: [...head.risks, 'toy-z1'] }));
    await storeContract(store, one, approvers);
    const second = await storeContract(store, two, approvers);
    const firstBlob = toy.run('rev-parse', `${store.ref}:${recordDigest(one)}`);
    // Without moving the ref back: a descendant commit without revision 2, or naming another blob
    // under its digest, would make revision 1 the package contract again.
    rewrite(toy, store, (lines) =>
      label === 'dropped'
        ? lines.filter((line) => !line.endsWith(second))
        : lines.map((line) =>
            line.endsWith(second) ? `100644 blob ${firstBlob}\t${second}` : line,
          ),
    );
    await assert.rejects(
      authorizedContract(store, 'TOY-1', approvers),
      refusedWith('contract_store_broken'),
      label,
    );
    await assert.rejects(
      checkContract(store, one, approvers),
      refusedWith('contract_store_broken'),
    );
    const rival = next(one, (head) => ({ ...head, risks: [...head.risks, 'toy-z2'] }));
    await assert.rejects(
      storeContract(store, rival, approvers),
      refusedWith('contract_store_broken'),
    );
  }
  // A later commit that only adds keeps the store whole.
  const { toy, store } = contractWorld(t);
  const one = first();
  await storeContract(store, one, approvers);
  plant(toy, store, canonicalText(first({ package: 'TOY-2' })));
  assert.equal((await authorizedContract(store, 'TOY-2', approvers)).outcome, 'authorized');
  assert.equal((await authorizedContract(store, 'TOY-1', approvers)).outcome, 'authorized');
});

test('a repeated write is judged like a first one: only the current contract stores again', async (t) => {
  const { toy, store } = contractWorld(t);
  const one = first();
  await storeContract(store, one, approvers);
  const two = next(one, (head) => ({ ...head, risks: ['toy-db'] }), approver());
  const digest = await storeContract(store, two, approvers);
  const tip = toy.run('rev-parse', store.ref);
  // The current contract stores again and moves nothing.
  assert.equal(await storeContract(store, two, approvers), digest);
  assert.equal(toy.run('rev-parse', store.ref), tip);
  // The superseded revision does not, nor the current one judged with a list that drops its approver.
  await assert.rejects(storeContract(store, one, approvers), refusedWith('invalid_contract'));
  await assert.rejects(storeContract(store, two, ['toy-other']), refusedWith('invalid_contract'));
  assert.equal(toy.run('rev-parse', store.ref), tip);
});

test('only a listed person can authorize a contract revision', () => {
  const listed = ['Toy-Owner', 'toy-owner[bot]'];
  const authorize = (login: string) => {
    const head = first({ authorizer: approver(login) });
    return resolveChain([{ head, digest: recordDigest(head) }], head.package, listed);
  };
  assert.equal(authorize('toy-owner').outcome, 'authorized');
  assert.deepEqual(authorize('toy-owner[bot]'), {
    outcome: 'unauthorized',
    revision: 1,
    reason: 'approver_unlisted',
  });
});
