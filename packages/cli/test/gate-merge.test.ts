// The merge step of `temrax gate` on a real local VCS adapter (REQ-GATE-001, -007, -009): it merges
// only an open, current decision of a required gate, bound to the states the decision names; an
// observing gate never merges; a moved record ref is judged again; the adapter's refusals and a
// refused report merge nothing. The judgement itself is replaced here; `gate.test.ts` composes the
// real one. Repositories and records are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import type { Vcs } from '@temrax/core/vcs';
import { decisionRecord, renderGateReport } from '@temrax/gate';
import type { GateAnswer, Judgement } from '@temrax/gate';
import { governanceRecordDigest } from '@temrax/schema/governance';
import { createLocalVcs } from '@temrax/vcs-local';
import type { LocalVcs } from '@temrax/vcs-local';
import { VerifyRefusal } from '@temrax/verify';
import { JUDGEMENTS, runMergeStep } from '../src/gate-merge.ts';
import type { MergeStep } from '../src/gate-merge.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath } from './support/world.ts';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'Example Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example Author',
  GIT_COMMITTER_EMAIL: 'author@example.invalid',
};
const git = (directory: string, ...args: string[]) =>
  execFileSync(gitPath(), ['-C', directory, ...args], { encoding: 'utf8', env: GIT_ENV }).trim();

const PULL = 3;

interface Bench {
  readonly vcs: LocalVcs;
  readonly bare: string;
  readonly base: string;
  readonly head: string;
  readonly tree: string;
  main(): string;
  /** Moves `main` to a new commit on the base, as another delivery's merge does. */
  moveMain(): string;
  reports(): string | null;
}

async function bench(t: TestContext, options: { queue?: boolean } = {}): Promise<Bench> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-gate-merge-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  const bare = join(root, 'vcs');
  mkdirSync(work);
  git(work, 'init', '--quiet', '--initial-branch', 'main');
  writeFileSync(join(work, 'a.txt'), 'one\n');
  git(work, 'add', '--all');
  git(work, 'commit', '--quiet', '-m', 'base');
  const base = git(work, 'rev-parse', 'HEAD');
  writeFileSync(join(work, 'a.txt'), 'two\n');
  git(work, 'commit', '--quiet', '-am', 'head');
  const head = git(work, 'rev-parse', 'HEAD');
  const vcs = await createLocalVcs(bare, { queue: options.queue === true });
  git(work, 'push', '--quiet', bare, `${base}:refs/heads/main`, `${head}:refs/heads/delivery`);
  await vcs.openDraft({ id: PULL, base, head });
  await vcs.ready(PULL);
  return {
    vcs,
    bare,
    base,
    head,
    tree: git(work, 'rev-parse', `${head}^{tree}`),
    main: () => git(bare, 'rev-parse', 'refs/heads/main'),
    moveMain() {
      git(work, 'checkout', '--quiet', '--detach', base);
      writeFileSync(join(work, 'b.txt'), 'other delivery\n');
      git(work, 'add', '--all');
      git(work, 'commit', '--quiet', '-m', 'other');
      const moved = git(work, 'rev-parse', 'HEAD');
      git(work, 'push', '--quiet', bare, `${moved}:refs/heads/main`);
      return moved;
    },
    reports() {
      try {
        return git(bare, 'rev-parse', '--verify', '--quiet', `refs/temrax/reports/${PULL}`);
      } catch {
        return null;
      }
    },
  };
}

const judgement = (open: boolean): Judgement => ({
  open,
  required: { assignments: [], acceptances: [] },
  counted: { verdicts: [], results: [], acceptances: [] },
  verify: null,
  disclosures: [],
  reasons: open ? [] : [{ code: 'verify_missing', role: null, surface: null, record: null }],
});

interface AnswerOptions {
  readonly open?: boolean;
  readonly effectLevel?: 'observing' | 'required';
  readonly current?: boolean;
  /** The tree the decision names in place of the head's. */
  readonly tree?: string;
}

/** A decided answer of the composition for the bench's pull request. */
function decided(world: Bench, options: AnswerOptions = {}): GateAnswer {
  const judged = judgement(options.open ?? true);
  const decision = decisionRecord({
    judgement: judged,
    effectLevel: options.effectLevel ?? 'required',
    subject: {
      repository: 'example-org/example-repo',
      pullRequest: PULL,
      base: world.base,
      head: world.head,
      tree: options.tree ?? world.tree,
    },
    inputs: { contract: 'c'.repeat(64), configuration: 'd'.repeat(64), diff: 'e'.repeat(64) },
  });
  const digest = governanceRecordDigest(decision);
  return {
    status: 'decided',
    decision,
    digest,
    repeated: false,
    current: options.current ?? true,
    judgement: judged,
    report: renderGateReport(decision, digest),
  };
}

interface Stepping {
  readonly step: MergeStep;
  readonly judged: () => number;
}

/** A merge step over the bench with fixed tips and the answers given, the last one repeating. */
function stepOf(
  world: Bench,
  answers: readonly GateAnswer[],
  fields: Partial<Pick<MergeStep, 'tips' | 'vcs'>> = {},
): Stepping {
  let calls = 0;
  return {
    step: {
      pull: { version: 1, id: PULL, base: world.base, head: world.head, state: 'ready' },
      vcs: fields.vcs ?? world.vcs,
      tips: fields.tips ?? (async () => ['refs/temrax/verdicts\0' + 'a'.repeat(40) + '\0']),
      judge: async () => answers[Math.min(calls++, answers.length - 1)]!,
    },
    judged: () => calls,
  };
}

test('an open, current decision of a required gate merges exactly the decided states', async (t) => {
  const world = await bench(t);
  const { step } = stepOf(world, [decided(world)]);
  const run = await runMergeStep(step);
  assert.equal(run.outcome, 'merged');
  assert.equal(run.exit, EXIT.passed);
  assert.equal(run.judgements, 1);
  assert.equal(world.main(), world.head);
  assert.deepEqual('report' in run ? run.report : null, { status: 'reported' });
  assert.notEqual(world.reports(), null);
});

test('a block decision is reported and merges nothing', async (t) => {
  const world = await bench(t);
  const run = await runMergeStep(stepOf(world, [decided(world, { open: false })]).step);
  assert.equal(run.outcome, 'blocked');
  assert.equal(run.exit, EXIT.domainBlocked);
  assert.equal(world.main(), world.base);
  assert.notEqual(world.reports(), null);
});

for (const open of [true, false])
  test(`an observing gate never merges: would-${open ? 'merge' : 'block'} exits 0`, async (t) => {
    const world = await bench(t);
    const answer = decided(world, { open, effectLevel: 'observing' });
    assert.equal(
      answer.status === 'decided' && answer.decision.decision,
      open ? 'would-merge' : 'would-block',
    );
    const run = await runMergeStep(stepOf(world, [answer]).step);
    assert.equal(run.outcome, 'observed');
    assert.equal(run.exit, EXIT.passed);
    assert.equal(world.main(), world.base);
    assert.equal((await world.vcs.read(PULL)).state, 'ready');
    assert.notEqual(world.reports(), null);
  });

test('an open decision that is not current is judged again, and merges once it is', async (t) => {
  const world = await bench(t);
  const stepping = stepOf(world, [decided(world, { current: false }), decided(world)]);
  const run = await runMergeStep(stepping.step);
  assert.equal(run.outcome, 'merged');
  assert.equal(run.judgements, 2);
  assert.equal(stepping.judged(), 2);
  assert.equal(world.main(), world.head);
});

test('an open decision that never becomes current merges nothing after the last judgement', async (t) => {
  const world = await bench(t);
  const stepping = stepOf(world, [decided(world, { current: false })]);
  const run = await runMergeStep(stepping.step);
  assert.equal(run.outcome, 'not_current');
  assert.equal(run.exit, EXIT.jobBlocked);
  assert.equal(run.judgements, JUDGEMENTS);
  assert.equal(stepping.judged(), JUDGEMENTS);
  assert.equal(world.main(), world.base);
  // Nothing was published for a decision that was not current.
  assert.equal(world.reports(), null);
});

test('record refs that move between the judgement and the merge are judged again', async (t) => {
  const world = await bench(t);
  let reads = 0;
  // Every read sees another tip: the decision is never the one to merge on.
  const tips = async () => [`refs/temrax/verdicts\0${String(reads++).padStart(40, '0')}\0`];
  const run = await runMergeStep(stepOf(world, [decided(world)], { tips }).step);
  assert.equal(run.outcome, 'not_current');
  assert.equal(run.judgements, JUDGEMENTS);
  assert.equal(world.main(), world.base);
  // Twin: tips that hold still merge.
  const held = await runMergeStep(stepOf(world, [decided(world)]).step);
  assert.equal(held.outcome, 'merged');
});

test('record refs that cannot be listed count as moved', async (t) => {
  const world = await bench(t);
  const tips = async (): Promise<readonly string[]> => {
    throw new VerifyRefusal('git_failed');
  };
  const run = await runMergeStep(stepOf(world, [decided(world)], { tips }).step);
  assert.equal(run.outcome, 'not_current');
  assert.equal(world.main(), world.base);
});

test('a stale base is refused by the adapter and merges nothing', async (t) => {
  const world = await bench(t);
  const moved = world.moveMain();
  const run = await runMergeStep(stepOf(world, [decided(world)]).step);
  assert.equal(run.outcome, 'merge_refused');
  assert.equal(run.exit, EXIT.domainBlocked);
  assert.equal(run.outcome === 'merge_refused' && run.reason, 'stale_base');
  assert.equal(world.main(), moved);
  assert.equal((await world.vcs.read(PULL)).state, 'ready');
});

test('the merge is bound to the tree the decision names', async (t) => {
  const world = await bench(t);
  const run = await runMergeStep(stepOf(world, [decided(world, { tree: world.base })]).step);
  // The decision's tree is not what lands: the adapter refuses and nothing moves.
  assert.equal(run.outcome === 'merge_refused' && run.reason, 'tree_mismatch');
  assert.equal(run.exit, EXIT.jobBlocked);
  assert.equal(world.main(), world.base);
});

test('a refused judgement publishes and merges nothing', async (t) => {
  const world = await bench(t);
  const refused: GateAnswer = {
    status: 'refused',
    reason: { code: 'store_refused', detail: { store: 'verdicts' } },
  };
  const run = await runMergeStep(stepOf(world, [refused]).step);
  assert.equal(run.outcome, 'refused');
  assert.equal(run.exit, EXIT.jobBlocked);
  assert.equal(world.main(), world.base);
  assert.equal(world.reports(), null);
});

test('a report the adapter refuses stops the merge', async (t) => {
  const world = await bench(t);
  const vcs: Pick<Vcs, 'merge' | 'report'> = {
    merge: (request) => world.vcs.merge(request),
    report: async () => {
      throw new AdapterRefusal('head_mismatch');
    },
  };
  const run = await runMergeStep(stepOf(world, [decided(world)], { vcs }).step);
  assert.equal(run.outcome, 'report_failed');
  assert.equal(run.exit, EXIT.jobBlocked);
  assert.equal(world.main(), world.base);
});

test('in queue mode an open decision enqueues and main waits for the queue', async (t) => {
  const world = await bench(t, { queue: true });
  const run = await runMergeStep(stepOf(world, [decided(world)]).step);
  assert.equal(run.outcome, 'enqueued');
  assert.equal(run.exit, EXIT.passed);
  assert.equal(world.main(), world.base);
  assert.equal((await world.vcs.read(PULL)).state, 'queued');
});

test('a second run after the merge answers merged again and changes nothing', async (t) => {
  const world = await bench(t);
  await runMergeStep(stepOf(world, [decided(world)]).step);
  const reports = world.reports();
  const again = await runMergeStep(stepOf(world, [decided(world)]).step);
  assert.equal(again.outcome, 'merged');
  assert.deepEqual('report' in again ? again.report : null, { status: 'repeated' });
  assert.equal(world.main(), world.head);
  assert.equal(world.reports(), reports);
});
