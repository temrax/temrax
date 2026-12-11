// The acceptance writer (REQ-GATE-004, -005, D-4): what the interactive `temrax gate accept` calls.
// Only a listed approver writes one, only for the authorized contract and its declared surfaces;
// the tree and every image are computed from Git, never taken from the caller; no field names a
// model. Every refusal writes nothing, and the first refusal in the note's order decides.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import { governanceRefs } from '@temrax/schema/governance';
import { canonicalText, gitGovernanceStore, recordDigest } from '@temrax/verify';
import { surfaceImages, writeAcceptance } from '../src/index.ts';
import type { AcceptanceInput, AcceptanceWrite } from '../src/index.ts';
import { authorizeContract, gateRepository, plantRecords } from './support/repository.ts';
import type { GateRepository } from './support/repository.ts';
import { configOf, contractHead, digestOf, screens, versionOneHead } from './support/world.ts';

const config = configOf();

async function world(t: TestContext) {
  const repository = gateRepository(t);
  const contract = await authorizeContract(repository, contractHead());
  const input: AcceptanceInput = {
    git: repository.git,
    repository: 'temrax/demo',
    account: 'Owner-One',
    head: repository.head,
    contract,
    surfaces: ['screens'],
    acceptedAt: '2026-12-08T10:00:00Z',
  };
  const store = gitGovernanceStore(repository.git, 'acceptance');
  const write = (fields: Partial<AcceptanceInput> = {}, base: EffectiveConfig = config) =>
    writeAcceptance(store, { ...input, ...fields }, base);
  return { repository, contract, input, store, write };
}

/** No acceptance was stored: the store's ref does not exist. */
function nothingWritten(repository: GateRepository) {
  assert.equal(repository.run('for-each-ref', governanceRefs.acceptance), '');
}

function refusedWith(answer: AcceptanceWrite, code: string) {
  assert.equal(answer.status, 'refused');
  assert.equal(answer.status === 'refused' ? answer.reason.code : null, code);
}

test('a listed approver accepts the head: tree and images come from Git', async (t) => {
  const { repository, contract, store, write } = await world(t);
  const answer = await write();
  assert.equal(answer.status, 'written');
  if (answer.status !== 'written') return;
  assert.equal(answer.repeated, false);
  const tree = repository.run('rev-parse', `${repository.head}^{tree}`);
  assert.deepEqual(answer.record, {
    schemaVersion: 1,
    kind: 'acceptance',
    approver: { account: 'Owner-One' },
    repository: 'temrax/demo',
    accepted: {
      head: repository.head,
      tree,
      surfaces: await surfaceImages(repository.git, repository.head, [screens]),
    },
    contract,
    acceptedAt: '2026-12-08T10:00:00Z',
    provenance: 'interactive-text-rule',
  });
  // No field names a model or a profile.
  assert.doesNotMatch(JSON.stringify(answer.record), /model|profile|family/u);
  assert.deepEqual(
    (await store.list()).map((entry) => entry.digest),
    [answer.digest],
  );
  // The same acceptance again is stored once.
  const again = await write();
  assert.equal(again.status === 'written' && again.repeated, true);
  assert.equal(again.status === 'written' && again.digest, answer.digest);
});

test('the account compares without case; an unlisted one writes nothing', async (t) => {
  const { repository, write } = await world(t);
  refusedWith(await write({ account: 'Someone-Else' }), 'approver_unlisted');
  refusedWith(await write({}, configOf({ approvers: [] })), 'approver_unlisted');
  nothingWritten(repository);
  assert.equal((await write({ account: 'owner-one' })).status, 'written');
});

test('only the latest authorized revision of the contract is accepted for', async (t) => {
  const { repository, contract, write } = await world(t);
  refusedWith(await write({ contract: digestOf('unknown contract') }), 'contract_unauthorized');
  // A version-1 head in the approval store is never authorized.
  plantRecords(repository, 'refs/temrax/approvals', [canonicalText(versionOneHead)]);
  refusedWith(await write({ contract: recordDigest(versionOneHead) }), 'contract_unauthorized');
  // An addendum supersedes revision 1.
  const second = {
    ...contractHead({ risks: ['privacy', 'security'] }),
    revision: 2,
    previous: contract,
  };
  const latest = await authorizeContract(repository, second);
  refusedWith(await write(), 'contract_unauthorized');
  nothingWritten(repository);
  assert.equal((await write({ contract: latest })).status, 'written');
});

test('only declared surfaces, at least one', async (t) => {
  const { repository, write } = await world(t);
  const unknown = await write({ surfaces: ['screens', 'sound'] });
  refusedWith(unknown, 'surface_unknown');
  assert.deepEqual(unknown.status === 'refused' && unknown.reason.detail, { surfaces: ['sound'] });
  refusedWith(await write({ surfaces: [] }), 'surface_unknown');
  nothingWritten(repository);
  // Duplicates collapse; both surfaces are sorted by ID.
  const both = await write({ surfaces: ['screens', 'charts', 'screens'] });
  assert.deepEqual(
    both.status === 'written' && both.record.accepted.surfaces.map((entry) => entry.id),
    ['charts', 'screens'],
  );
});

test('a head that is not a commit of the repository writes nothing', async (t) => {
  const { repository, write } = await world(t);
  refusedWith(await write({ head: 'f'.repeat(40) }), 'git_failed');
  nothingWritten(repository);
});

test('a record the reader refuses writes nothing', async (t) => {
  const { repository, write } = await world(t);
  const answer = await write({ acceptedAt: 'yesterday' });
  refusedWith(answer, 'invalid_record');
  assert.deepEqual(answer.status === 'refused' && answer.reason.detail, {
    refusal: 'invalid_document',
  });
  nothingWritten(repository);
});

test('a broken store refuses the addition', async (t) => {
  const { repository, write } = await world(t);
  // The ref names a blob, not a commit.
  const blob = repository.run('rev-parse', `${repository.base}:src/a.ts`);
  repository.run('update-ref', governanceRefs.acceptance, blob);
  const answer = await write();
  refusedWith(answer, 'store_refused');
  assert.equal(answer.status === 'refused' && answer.reason.detail.reason, 'store_broken');
});

test('the first refusal in order decides', async (t) => {
  const { write } = await world(t);
  const everything: Partial<AcceptanceInput> = {
    account: 'Someone-Else',
    contract: digestOf('unknown contract'),
    surfaces: ['sound'],
    head: 'f'.repeat(40),
  };
  refusedWith(await write(everything, configOf({ version: 4 })), 'gate_unconfigured');
  const colliding = configOf({
    extra: { evidence: { git: { contractRef: 'refs/temrax/decisions' } } },
  });
  const collision = await write(everything, colliding);
  refusedWith(collision, 'ref_collision');
  assert.deepEqual(collision.status === 'refused' && collision.reason.detail, {
    kinds: ['gate-decision'],
  });
  refusedWith(await write(everything), 'approver_unlisted');
  refusedWith(await write({ ...everything, account: 'Owner-One' }), 'contract_unauthorized');
});

test('the gate never takes a tree or an image from the caller', async (t) => {
  const { write } = await world(t);
  const answer = await write({ tree: 'e'.repeat(40), images: ['x'] } as Partial<AcceptanceInput>);
  assert.equal(answer.status, 'written');
  assert.notEqual(answer.status === 'written' && answer.record.accepted.tree, 'e'.repeat(40));
});

test('a base configuration of version 6 writes an acceptance as version 5 does; version 4 stays unconfigured', async (t) => {
  const { write } = await world(t);
  refusedWith(await write({}, configOf({ version: 4 })), 'gate_unconfigured');
  const six = await write({}, configOf({ version: 6 }));
  assert.equal(six.status, 'written');
});
