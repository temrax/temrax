import { fixtureViews } from './support/review-views.ts';
// The composition (REQ-GATE-001, -004, -008, -016, REQ-CORE-012): it reads the base configuration,
// the contract, the verdicts, role results and acceptances from their Git stores, computes validity,
// standing and the images, judges, writes the decision record and answers. These cases run without
// a green record, so every decision blocks at least with `verify_missing`; the open path runs in
// `compose-green.test.ts`. Repositories, records and accounts are invented.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, test, type TestContext } from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import {
  canonicalGovernanceText,
  governanceRecordDigest,
  governanceRefs,
  type Acceptance,
} from '@temrax/schema/governance';
import { changedPaths, gitGovernanceStore, localEvidenceStore, sha256 } from '@temrax/verify';
import {
  decisionRecord,
  diffDigest,
  judgeGate,
  surfaceImages,
  writeAcceptance,
} from '../src/index.ts';
import type { GateAnswer, GateInput } from '../src/index.ts';
import { authorizeContract, copyRepository, gateRepository } from './support/repository.ts';
import type { GateRepository, RepositoryOptions } from './support/repository.ts';
import { contractHead, reviewView, screens, verdict } from './support/world.ts';
import type { VerdictOptions } from './support/world.ts';

const unused = () => Promise.reject(new Error('no recheck runs without a green record'));
const adapter: StackAdapter = {
  describe: unused,
  steps: unused,
  inventory: unused,
  evidence: unused,
  layout: unused,
  affected: unused,
};

interface GateWorld {
  readonly repository: GateRepository;
  readonly contract: string;
  readonly input: GateInput;
  /** A verdict on the delivery's pair, written through the store. */
  addVerdict(options?: VerdictOptions): Promise<string>;
  judge(fields?: Partial<GateInput>): Promise<GateAnswer>;
  /** The digests the decisions store holds. */
  decisions(): Promise<string[]>;
}

async function gateWorld(t: TestContext, options: RepositoryOptions = {}): Promise<GateWorld> {
  const repository = gateRepository(t, options);
  const contract = await authorizeContract(repository, contractHead());
  return openWorld(t, repository, contract);
}

function openWorld(t: TestContext, repository: GateRepository, contract: string): GateWorld {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-gate-evidence-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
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
    verification: { evidence: localEvidenceStore(folder), journal: folder, adapter },
    viewOf: fixtureViews(repository.git, reviewView),
  };
  const verdicts = gitGovernanceStore(repository.git, 'verdict');
  const decisions = gitGovernanceStore(repository.git, 'gate-decision');
  return {
    repository,
    contract,
    input,
    async addVerdict(fields = {}) {
      const added = await verdicts.add(
        verdict({ base: repository.base, head: repository.head, ...fields }),
      );
      return added.digest;
    },
    judge: (fields = {}) => judgeGate({ ...input, ...fields }),
    decisions: async () => (await decisions.list()).map((entry) => entry.digest),
  };
}

/** Both reviews the standard configuration requires, approving. */
async function bothReviews(world: GateWorld): Promise<string[]> {
  return [
    await world.addVerdict(),
    await world.addVerdict({ role: 'second-review', used: 'astra' }),
  ].sort();
}

// Keep a snapshot before and after the two reviews. In particular a round conflict
// must start with an empty verdict store, and no decision may leak to another case.
let plain: GateWorld;
let reviewed: GateWorld;
let countedReviews: string[];
before(async (t) => {
  assert.ok('after' in t);
  plain = await gateWorld(t);
  reviewed = copyWorld(t, plain);
  countedReviews = await bothReviews(reviewed);
});

function copyWorld(t: TestContext, source: GateWorld): GateWorld {
  return openWorld(t, copyRepository(t, source.repository), source.contract);
}

function decided(answer: GateAnswer) {
  assert.equal(answer.status, 'decided', JSON.stringify(answer));
  if (answer.status !== 'decided') throw new Error('refused');
  return answer;
}

const codesOf = (answer: GateAnswer) =>
  decided(answer).decision.reasons.map((entry) => [entry.code, entry.role, entry.surface]);

function refused(answer: GateAnswer, code: string) {
  assert.equal(answer.status, 'refused');
  if (answer.status !== 'refused') throw new Error('decided');
  assert.equal(answer.reason.code, code);
  return answer.reason.detail;
}

describe('gate composition', { concurrency: 3 }, () => {
  test('the composition reads the stores, judges and writes an observing decision', async (t) => {
    const world = copyWorld(t, reviewed);
    const { repository } = world;
    const answer = decided(await world.judge());
    const { decision } = answer;
    assert.equal(decision.decision, 'would-block');
    assert.equal(decision.effectLevel, 'observing');
    assert.deepEqual(decision.disclosures, ['observing-no-merge-guarantee']);
    assert.deepEqual(codesOf(answer), [
      ['acceptance_missing', null, 'screens'],
      ['verify_missing', null, null],
    ]);
    const changed = await changedPaths(repository.git, repository.base, repository.merge);
    assert.deepEqual(decision.subject, {
      repository: 'temrax/demo',
      pullRequest: 7,
      base: repository.base,
      head: repository.head,
      tree: repository.run('rev-parse', `${repository.merge}^{tree}`),
    });
    assert.deepEqual(decision.inputs, {
      contract: world.contract,
      configuration: sha256(
        repository.run('cat-file', 'blob', `${repository.base}:temrax.config.json`) + '\n',
      ),
      diff: diffDigest(changed),
      verify: null,
      verdicts: countedReviews,
      results: [],
      acceptances: [],
    });
    assert.equal(answer.digest, governanceRecordDigest(decision));
    assert.deepEqual(await world.decisions(), [answer.digest]);
    assert.equal(answer.repeated, false);
    assert.equal(answer.current, true);
    assert.match(answer.report, /^# Gate decision: would block$/mu);
    assert.match(answer.report, /Observing: no merge guarantee/u);
  });

  test('two replays of the same state give the identical record, stored once', async (t) => {
    const world = copyWorld(t, reviewed);
    const first = decided(await world.judge());
    const second = decided(await world.judge());
    assert.equal(second.digest, first.digest);
    assert.equal(canonicalGovernanceText(second.decision), canonicalGovernanceText(first.decision));
    assert.equal(second.repeated, true);
    assert.equal(second.report, first.report);
    assert.deepEqual(await world.decisions(), [first.digest]);
  });

  test('a required gate blocks without the observing disclosure', async (t) => {
    const world = await gateWorld(t, { config: { gateEffect: 'required' } });
    await bothReviews(world);
    const { decision } = decided(await world.judge());
    assert.equal(decision.decision, 'block');
    assert.equal(decision.effectLevel, 'required');
    assert.deepEqual(decision.disclosures, []);
  });

  test("an approver's acceptance through the writer satisfies the touched surface", async (t) => {
    const world = copyWorld(t, reviewed);
    const written = await writeAcceptance(
      gitGovernanceStore(world.repository.git, 'acceptance'),
      {
        git: world.repository.git,
        repository: 'temrax/demo',
        account: 'Owner-One',
        head: world.repository.head,
        contract: world.contract,
        surfaces: ['screens'],
        acceptedAt: '2026-12-08T10:00:00Z',
      },
      (await import('./support/world.ts')).configOf(),
    );
    assert.equal(written.status, 'written');
    const answer = decided(await world.judge());
    assert.deepEqual(codesOf(answer), [['verify_missing', null, null]]);
    assert.deepEqual(answer.decision.inputs.acceptances, [
      written.status === 'written' ? written.digest : '',
    ]);
  });

  /** An acceptance of the head's screens image, stored as it is, for any account. */
  async function storedAcceptance(world: GateWorld, account: string): Promise<string> {
    const { repository } = world;
    const record: Acceptance = {
      schemaVersion: 1,
      kind: 'acceptance',
      approver: { account },
      repository: 'temrax/demo',
      accepted: {
        head: repository.head,
        tree: repository.run('rev-parse', `${repository.head}^{tree}`),
        surfaces: await surfaceImages(repository.git, repository.head, [screens]),
      },
      contract: world.contract,
      acceptedAt: '2026-12-08T10:00:00Z',
      provenance: 'interactive-text-rule',
    };
    return (await gitGovernanceStore(repository.git, 'acceptance').add(record)).digest;
  }

  test('an acceptance from an unlisted account does not count', async (t) => {
    const world = copyWorld(t, reviewed);
    const digest = await storedAcceptance(world, 'Someone-Else');
    const answer = decided(await world.judge());
    assert.deepEqual(answer.decision.reasons, [
      { code: 'acceptance_unlisted', role: null, surface: 'screens', record: digest },
      { code: 'verify_missing', role: null, surface: null, record: null },
    ]);
    // The twin: the listed account.
    await storedAcceptance(world, 'Owner-One');
    assert.deepEqual(codesOf(await world.judge()), [['verify_missing', null, null]]);
  });

  test('a base move keeps an acceptance outside the baseline and changes the image inside', async (t) => {
    const world = copyWorld(t, reviewed);
    const { repository } = world;
    const digest = await storedAcceptance(world, 'Owner-One');
    // Outside the baseline and outside the reviewed view: everything still holds.
    const outside = repository.commitOn(repository.base, { 'charts/line.ts': 'line 2;\n' });
    const kept = decided(
      await world.judge({
        subject: {
          ...world.input.subject,
          base: outside,
          merge: repository.mergeOf(outside, repository.head),
        },
      }),
    );
    assert.deepEqual(codesOf(kept), [['verify_missing', null, null]]);
    assert.deepEqual(kept.decision.inputs.acceptances, [digest]);
    // Inside the baseline: the image that lands changed, so the acceptance needs renewing.
    const inside = repository.commitOn(repository.base, { 'baselines/ui/home.png': 'home 2\n' });
    const moved = decided(
      await world.judge({
        subject: {
          ...world.input.subject,
          base: inside,
          merge: repository.mergeOf(inside, repository.head),
        },
      }),
    );
    assert.deepEqual(moved.decision.reasons, [
      { code: 'image_changed', role: null, surface: 'screens', record: digest },
      { code: 'verify_missing', role: null, surface: null, record: null },
    ]);
    assert.deepEqual(moved.decision.inputs.acceptances, []);
  });

  test('a view that cannot be built gives an unknown validity, which blocks', async (t) => {
    const world = copyWorld(t, reviewed);
    const [first, second] = countedReviews;
    const answer = decided(
      await world.judge({
        viewOf: async () => {
          throw new Error('the view cannot be built');
        },
      }),
    );
    const unknown = answer.decision.reasons.filter((entry) => entry.code === 'validity_unknown');
    assert.deepEqual(unknown.map((entry) => entry.record).sort(), [first, second].sort());
    assert.deepEqual(answer.decision.inputs.verdicts, []);
    // A view under today's rules that differs from the reviewed one is a stale record.
    const stale = decided(
      await world.judge({ viewOf: async () => ({ sha256: 'f'.repeat(64), paths: ['src/a.ts'] }) }),
    );
    assert.equal(stale.decision.reasons.filter((entry) => entry.code === 'record_stale').length, 2);
  });

  test('a newer block outranks an older approval of the same role', async (t) => {
    const world = copyWorld(t, plain);
    const older = await world.addVerdict({ round: 1 });
    const newer = await world.addVerdict({ round: 2, line: 'VERDICT: REQUEST_CHANGES' });
    await world.addVerdict({ role: 'second-review', used: 'astra' });
    const answer = decided(await world.judge());
    assert.ok(
      answer.decision.reasons.some(
        (entry) => entry.code === 'changes_requested' && entry.record === newer,
      ),
    );
    assert.ok(!answer.decision.inputs.verdicts.includes(older));
  });

  test('a stored decision is never an input: an older merge record changes nothing', async (t) => {
    const world = copyWorld(t, reviewed);
    const first = decided(await world.judge());
    // An approving record for the same subject, as an older run might have left it.
    const approving = decisionRecord({
      judgement: { ...first.judgement, open: true, reasons: [] },
      effectLevel: 'observing',
      subject: first.decision.subject,
      inputs: {
        contract: first.decision.inputs.contract,
        configuration: first.decision.inputs.configuration,
        diff: first.decision.inputs.diff,
      },
    });
    await gitGovernanceStore(world.repository.git, 'gate-decision').add({
      ...approving,
      inputs: { ...approving.inputs, verify: 'e'.repeat(64) },
    });
    const again = decided(await world.judge());
    assert.equal(again.digest, first.digest);
    assert.equal(again.decision.decision, 'would-block');
  });

  test('a record or contract ref that moves during the judgement makes it not current', async (t) => {
    const world = copyWorld(t, reviewed);
    let wrote = false;
    const answer = decided(
      await world.judge({
        viewOf: async () => {
          // Another writer adds a verdict while the gate reads.
          if (!wrote) {
            wrote = true;
            await world.addVerdict({ role: 'qa', used: 'opus', job: 'concurrent' });
          }
          return { sha256: reviewView.sha256, paths: [...reviewView.paths] };
        },
      }),
    );
    assert.equal(answer.current, false);
    assert.equal(decided(await world.judge()).current, true);
  });

  test('an absent ref that turns into a dangling symbolic ref makes it not current', async (t) => {
    const world = copyWorld(t, reviewed);
    const { repository } = world;
    // The result store has no ref yet; during the judgement it becomes a symbolic ref to nothing,
    // which Git does not list and the store reader would refuse.
    const answer = decided(
      await world.judge({
        viewOf: async () => {
          repository.run('symbolic-ref', governanceRefs['role-result'], 'refs/temrax/nowhere');
          return { sha256: reviewView.sha256, paths: [...reviewView.paths] };
        },
      }),
    );
    assert.equal(answer.current, false);
    // The next judgement reads the broken store and refuses.
    assert.equal(refused(await world.judge(), 'store_refused').store, 'results');
  });

  test('the observer healthy, absent or broken changes nothing in the decision', async (t) => {
    const world = copyWorld(t, reviewed);
    const { repository } = world;
    const absent = decided(await world.judge());
    repository.run('update-ref', 'refs/temrax/observation', repository.base);
    const healthy = decided(await world.judge());
    const blob = repository.run('rev-parse', `${repository.base}:src/a.ts`);
    repository.run('update-ref', 'refs/temrax/observation', blob);
    const broken = decided(await world.judge());
    assert.equal(healthy.digest, absent.digest);
    assert.equal(broken.digest, absent.digest);
    assert.equal(broken.current, true);
  });

  test('the contract guards: an unknown or superseded contract blocks', async (t) => {
    const world = copyWorld(t, reviewed);
    const unknown = 'd'.repeat(64);
    const missing = decided(await world.judge({ contract: unknown }));
    assert.deepEqual(missing.decision.reasons[0], {
      code: 'contract_unknown',
      role: null,
      surface: null,
      record: unknown,
    });
    assert.deepEqual(missing.decision.required.acceptances, []);
    // An addendum supersedes the first revision: a caller naming the first is refused it.
    await authorizeContract(world.repository, {
      ...contractHead({ risks: ['privacy', 'security'] }),
      revision: 2,
      previous: world.contract,
    });
    const superseded = decided(await world.judge());
    assert.ok(
      superseded.decision.reasons.some(
        (entry) => entry.code === 'contract_unauthorized' && entry.record === world.contract,
      ),
    );
  });

  test('a named green record the evidence store does not hold is verify_missing', async (t) => {
    const world = copyWorld(t, reviewed);
    const answer = decided(await world.judge({ green: 'c'.repeat(64) }));
    assert.equal(answer.decision.inputs.verify, null);
    assert.ok(answer.decision.reasons.some((entry) => entry.code === 'verify_missing'));
  });

  test('a refused read writes nothing: a round conflict, a broken store', async (t) => {
    const world = copyWorld(t, plain);
    const { repository } = world;
    const first = await world.addVerdict({ job: 'a' });
    const second = await world.addVerdict({ job: 'b' });
    const detail = refused(await world.judge(), 'store_refused');
    assert.equal(detail.store, 'verdicts');
    assert.equal(detail.code, 'round_conflict');
    assert.deepEqual(
      [...((detail.detail as { digests: string[] }).digests ?? [])].sort(),
      [first, second].sort(),
    );
    assert.deepEqual(await world.decisions(), []);

    const other = copyWorld(t, reviewed);
    const blob = other.repository.run('rev-parse', `${other.repository.base}:src/a.ts`);
    other.repository.run('update-ref', governanceRefs.acceptance, blob);
    const broken = refused(await other.judge(), 'store_refused');
    assert.equal(broken.store, 'acceptances');
    assert.equal(broken.code, 'store_broken');
    assert.deepEqual(await other.decisions(), []);
    assert.ok(repository);
  });

  test('an unreadable configuration, a ref collision, a missing commit refuse', async (t) => {
    const unreadable = await gateWorld(t, { configText: '{ not json' });
    refused(await unreadable.judge(), 'configuration_refused');
    const colliding = await gateWorld(t, {
      config: { extra: { evidence: { git: { contractRef: 'refs/temrax/decisions' } } } },
    });
    assert.deepEqual(refused(await colliding.judge(), 'ref_collision'), {
      kinds: ['gate-decision'],
    });
    const world = copyWorld(t, plain);
    const detail = refused(
      await world.judge({ subject: { ...world.input.subject, merge: 'f'.repeat(40) } }),
      'git_failed',
    );
    assert.deepEqual(detail, { commit: 'merge' });
    for (const refusedWorld of [unreadable, colliding, world])
      assert.equal(
        refusedWorld.repository.run('for-each-ref', governanceRefs['gate-decision']),
        '',
      );
  });

  test('a decision the record reader refuses is not cut, not written, and refused', async (t) => {
    // 256 path roles plus the second role: 257 assignments, one more than the record holds.
    const required = [...Array(256).keys()].map((index) => ({
      role: `r${String(index).padStart(3, '0')}`,
      paths: 'repository' as const,
    }));
    const world = await gateWorld(t, { config: { required } });
    assert.deepEqual(refused(await world.judge(), 'decision_unrecordable'), {
      refusal: 'invalid_document',
    });
    assert.deepEqual(await world.decisions(), []);
  });

  test('the composed gate report names omitted scoped commands and lists none when an unowned file changes', async (t) => {
    const stack = {
      adapter: 'command' as const,
      commands: [
        {
          name: 'backend',
          paths: ['backend/'],
          tool: 'tool',
          format: 'junit-xml' as const,
          reports: 'stdout' as const,
        },
        {
          name: 'web',
          paths: ['web/'],
          tool: 'tool',
          format: 'junit-xml' as const,
          reports: 'stdout' as const,
        },
        {
          name: 'lint',
          paths: 'repository' as const,
          tool: 'tool',
          format: 'junit-xml' as const,
          reports: 'stdout' as const,
        },
      ],
    };
    const scoped = await gateWorld(t, {
      config: { version: 10, extra: { evidence: { stack } } },
      delivery: { 'web/a.ts': 'export const web = 1;\n' },
    });
    const narrowed = decided(await scoped.judge());
    assert.match(narrowed.report, /- Skipped `backend`\. No changed path matched this command\./u);
    assert.doesNotMatch(narrowed.report, /- Skipped `web`\./u);
    assert.doesNotMatch(narrowed.report, /- Skipped `lint`\./u);

    const unowned = await gateWorld(t, {
      config: { version: 10, extra: { evidence: { stack } } },
      delivery: { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' },
    });
    const full = decided(await unowned.judge());
    assert.doesNotMatch(full.report, /- Skipped `/u);
  });
});
