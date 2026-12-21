import { fixtureViews } from './support/review-views.ts';
// The composition on a green record (REQ-GATE-001, -008): a real verify run of verify's toy world,
// with a version-5 base configuration and an authorized version-2 contract head, so the gate can
// open. The recheck runs on the merge commit; a newer block outranks the older approval; the
// green record's contract must be the one the caller names; an observing run never counts.
// Repositories, records and accounts are invented.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import { changedPaths, gitGovernanceStore, recordDigest, storeContract } from '@temrax/verify';
import { judgeGate } from '../src/index.ts';
import type { GateAnswer, GateInput } from '../src/index.ts';
import { profiles, reviewView, verdict } from './support/world.ts';
import type { VerdictOptions } from './support/world.ts';
import {
  inventoryAnswer,
  passing,
  verificationWorld,
} from '../../verify/test/support/verification.ts';

const unused = () => Promise.reject(new Error('the recheck of an unmoved base asks nothing'));
const adapter: StackAdapter = {
  describe: unused,
  steps: unused,
  inventory: unused,
  evidence: unused,
  layout: unused,
  affected: unused,
};

/** The toy package's contract as an authorized version-2 head. */
const toyHead: ContractHeadV2 = {
  schemaVersion: 2,
  kind: 'contract-head',
  package: 'TOY-1',
  scope: ['docs/toy.md', 'toy/'],
  risks: ['toy-risk'],
  criteria: [],
  protective: false,
  surfaces: [],
  revision: 1,
  previous: null,
  authorizer: { role: 'architect', profile: null },
};

/** A version-5 base configuration: one required first review on every path. */
const configuration = (gate: 'observing' | 'required') => ({
  schemaVersion: 5,
  router: { assignments: [{ role: 'review', profiles: ['sol', 'fable'] }] },
  models: Object.values(profiles),
  review: {
    familyPolicy: [{ role: 'review', policy: 'other-family' }],
    required: [{ role: 'review', paths: 'repository' }],
  },
  mergeGovernance: { approvers: ['Owner-One'], gate: { effectLevel: gate } },
});

interface GreenWorld {
  readonly input: GateInput;
  addVerdict(options?: VerdictOptions): Promise<string>;
  judge(fields?: Partial<GateInput>): Promise<GateAnswer>;
}

async function greenWorld(
  t: TestContext,
  options: { gate?: 'observing' | 'required'; verify?: 'observing' | 'required' } = {},
): Promise<GreenWorld> {
  const world = await verificationWorld(t, {
    contract: toyHead,
    verify: { effectLevel: options.verify ?? 'required' },
    configuration: configuration(options.gate ?? 'required'),
  });
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const verification = await world.verify(answer, approval.digest, passing());
  assert.equal(verification.result.verdict, 'passed');
  const { toy, head, base } = world.world;
  rmSync(join(toy.repository, '.toy-reports'), { recursive: true, force: true });
  const git = { repository: toy.repository, git: toy.git };
  const changed = await changedPaths(git, base, head);
  const boundView = {
    sha256: reviewView.sha256,
    paths: [...new Set([...reviewView.paths, ...changed])].sort(),
  };
  const contract = await storeContract({ ...git, ref: 'refs/temrax/contracts' }, toyHead, [
    'Owner-One',
  ]);
  assert.equal(contract, recordDigest(toyHead));
  const input: GateInput = {
    git,
    subject: { repository: 'temrax/toy', pullRequest: 3, base, head, merge: head },
    contract,
    green: verification.green!,
    verification: { evidence: world.store, journal: world.journalRoot, adapter },
    viewOf: fixtureViews(git, boundView),
  };
  const verdicts = gitGovernanceStore(git, 'verdict');
  return {
    input,
    async addVerdict(fields = {}) {
      const record = verdict({
        repository: 'temrax/toy',
        pullRequest: 3,
        base,
        head,
        view: boundView,
        ...fields,
      });
      return (await verdicts.add(record)).digest;
    },
    judge: (fields = {}) => judgeGate({ ...input, ...fields }),
  };
}

function decided(answer: GateAnswer) {
  assert.equal(answer.status, 'decided', JSON.stringify(answer));
  if (answer.status !== 'decided') throw new Error('refused');
  return answer;
}

test('a green, rechecked delivery with its review merges; a newer block then blocks', async (t) => {
  const world = await greenWorld(t);
  const approving = await world.addVerdict();
  const open = decided(await world.judge());
  assert.equal(open.decision.decision, 'merge');
  assert.deepEqual(open.decision.reasons, []);
  assert.deepEqual(open.decision.disclosures, []);
  assert.equal(open.decision.inputs.verify, world.input.green);
  assert.deepEqual(open.decision.inputs.verdicts, [approving]);
  assert.equal(open.current, true);
  // A later round asks for changes: the newer block outranks the older approval and the stored
  // merge decision alike.
  const changes = await world.addVerdict({ round: 2, line: 'VERDICT: REQUEST_CHANGES' });
  const closed = decided(await world.judge());
  assert.equal(closed.decision.decision, 'block');
  assert.deepEqual(closed.decision.reasons, [
    { code: 'changes_requested', role: 'review', surface: null, record: changes },
  ]);
  assert.deepEqual(closed.decision.inputs.verdicts, []);
});

test('an observing gate would merge, with the disclosure', async (t) => {
  const world = await greenWorld(t, { gate: 'observing' });
  await world.addVerdict();
  const { decision, report } = decided(await world.judge());
  assert.equal(decision.decision, 'would-merge');
  assert.deepEqual(decision.disclosures, ['observing-no-merge-guarantee']);
  assert.match(report, /^# Gate decision: would merge$/mu);
  assert.match(report, /Observing: no merge guarantee/u);
});

test('the green record must be bound to the contract the caller names', async (t) => {
  const world = await greenWorld(t);
  await world.addVerdict();
  // Another package's authorized contract: a caller cannot swap in a weaker one. The gate reads
  // its head from the contract store, where it is its package's authorized revision, so the first
  // guard passes; the green record is bound to another contract, and the second guard blocks.
  const other = { ...toyHead, package: 'TOY-2', risks: [] };
  const digest = await storeContract({ ...world.input.git, ref: 'refs/temrax/contracts' }, other, [
    'Owner-One',
  ]);
  const answer = decided(await world.judge({ contract: digest }));
  assert.deepEqual(
    answer.decision.reasons.map((entry) => entry.code),
    ['verify_contract_mismatch'],
  );
});

test('a green record of an observing verify run does not count', async (t) => {
  const world = await greenWorld(t, { verify: 'observing' });
  await world.addVerdict();
  const answer = decided(await world.judge());
  assert.deepEqual(answer.decision.reasons, [
    { code: 'verify_observing', role: null, surface: null, record: world.input.green },
  ]);
});

test('a green record that does not apply to the merge commit is stale', async (t) => {
  const world = await greenWorld(t);
  await world.addVerdict();
  // A merge commit that is not the merge of the green head onto the base.
  const answer = decided(
    await world.judge({ subject: { ...world.input.subject, merge: world.input.subject.base } }),
  );
  assert.ok(
    answer.decision.reasons.some(
      (entry) => entry.code === 'verify_stale' && entry.record === world.input.green,
    ),
  );
});
