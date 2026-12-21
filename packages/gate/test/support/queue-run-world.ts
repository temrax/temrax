import { fixtureViews } from './review-views.ts';
// The gate in the merge queue run (`docs/design/queue-gate.md`, "The queue run of temrax gate"): the
// group commit Q bound to its current queue entry and the head H, Q's tree the merge of H onto B,
// and the judgement from the published records with the local gate's composition. The platform, the
// transport and the views are the test's; Git, the stores and the judgement are real. In stage 1a
// every judged decision carries `verify_missing`, so a twin is the absence of a reason, never an
// open gate. Repositories, records, entries and accounts are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import teamProject from '../../../core/test/fixtures/team-project.json' with { type: 'json' };
import type { TestContext } from 'node:test';
import {
  baseConfiguration,
  gitGovernanceStore,
  refTips,
  storeContract,
  type GitRepository,
} from '@temrax/verify';
import {
  judgeQueueRun,
  writeContractChoice,
  type EntryRead,
  type PublishedTip,
  type QueueRunAnswer,
  type QueueRunInput,
} from '../../src/index.ts';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { gateRepository, type GateRepository } from './repository.ts';
import {
  contractHead,
  reviewView,
  subject,
  verdict,
  type ConfigOptions,
  type VerdictOptions,
} from './world.ts';

export const NAME = subject.repository;
export const PULL = 7;
export const ENTRY = 'MQE_lQDOExample0000000001';
export const CONTRACTS = 'refs/temrax/contracts';
const DELIVERY = { 'src/a.ts': 'export const a = 2;\n' };

export const current = (head: string): EntryRead => ({
  outcome: 'current',
  entry: { entry: ENTRY, pull: PULL, head },
});

/** The squash commit the queue builds: the merge tree of base and head, with the base as its parent. */
export function squash(repository: GateRepository, base: string, head: string): string {
  const tree = repository.run('merge-tree', '--write-tree', base, head).split('\n')[0]!;
  return repository.run('commit-tree', tree, '-p', base, '-m', `Delivery (#${PULL})`);
}

function mergeTreeOf(repository: GateRepository, base: string, head: string) {
  try {
    const answer = execFileSync(
      testGit,
      ['-C', repository.git.repository, 'merge-tree', '--write-tree', base, head],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return { tree: answer.split('\n')[0]! };
  } catch (error) {
    if ((error as { status?: number }).status === 1) return { conflict: true as const };
    throw error;
  }
}

export async function tipsOf(git: GitRepository, refs: readonly string[]): Promise<PublishedTip[]> {
  const held = new Map(
    (await refTips(git, refs)).map((line) => line.split('\0') as [string, string]),
  );
  return refs.map((ref) => ({ ref, commit: held.get(ref) ?? null }));
}

interface WorldOptions {
  readonly config?: ConfigOptions;
  readonly delivery?: Readonly<Record<string, string | null>>;
  /** Another delivery that moved `main` after the head was made. */
  readonly mainMove?: Readonly<Record<string, string | null>>;
  /** Write the operator's contract choice for H. */
  readonly choose?: boolean;
  readonly singleUser?: boolean;
}

export async function queueWorld(t: TestContext, options: WorldOptions = {}) {
  const repository = gateRepository(t, {
    config: options.singleUser
      ? options.config
      : {
          gateEffect: 'required',
          ...options.config,
          extra: {
            operation: teamProject.operation,
            delivery: teamProject.delivery,
            ...options.config?.extra,
          },
        },
    delivery: options.delivery ?? DELIVERY,
  });
  const { head } = repository;
  const before = repository.base;
  const base =
    options.mainMove === undefined
      ? before
      : repository.commitOn(before, options.mainMove, 'Another delivery');
  const group = squash(repository, base, head);
  const config = (await baseConfiguration(repository.git, base)).config;
  const contract =
    options.singleUser && options.choose === false
      ? ''
      : await storeContract({ ...repository.git, ref: CONTRACTS }, contractHead(), ['Owner-One']);
  if (options.choose !== false) {
    const chosen = await writeContractChoice(repository.git, config, {
      repository: NAME,
      pullRequest: PULL,
      head,
      contract,
    });
    assert.equal(chosen.status, 'written');
  }
  const calls = { entry: 0, fetched: [] as string[], fetchRecords: 0, listRecords: 0 };
  const input = (seams: Partial<QueueRunInput> = {}): QueueRunInput => ({
    git: repository.git,
    repository: NAME,
    base,
    group,
    enforcing: ['scripts/ci/'],
    entry: async () => {
      calls.entry += 1;
      return current(head);
    },
    // Q and H are in the repository already: the fetch is only counted.
    fetchCommit: async (commit) => {
      calls.fetched.push(commit);
    },
    mergeTree: async (left, right) => mergeTreeOf(repository, left, right),
    fetchRecords: async (refs) => {
      calls.fetchRecords += 1;
      return tipsOf(repository.git, refs);
    },
    listRecords: async (refs) => {
      calls.listRecords += 1;
      return tipsOf(repository.git, refs);
    },
    viewOf: fixtureViews(repository.git, reviewView),
    ...seams,
  });
  const verdicts = gitGovernanceStore(repository.git, 'verdict');
  return {
    repository,
    before,
    base,
    head,
    group,
    config,
    contract,
    calls,
    input,
    run: (seams: Partial<QueueRunInput> = {}) => judgeQueueRun(input(seams)),
    /** A verdict on (B, H) unless the options name another pair. */
    addVerdict: async (fields: VerdictOptions = {}) => {
      const record = verdict({ repository: NAME, pullRequest: PULL, base, head, ...fields });
      return (
        await verdicts.add(
          options.singleUser
            ? record
            : { ...record, schemaVersion: 2, team: { account: 'example-developer' } },
        )
      ).digest;
    },
  };
}

type QueueWorld = Awaited<ReturnType<typeof queueWorld>>;

/** Both reviews the standard configuration requires for the contract's risk tag, approving. */
export async function bothReviews(
  world: QueueWorld,
  fields: VerdictOptions = {},
): Promise<string[]> {
  return [
    await world.addVerdict(fields),
    await world.addVerdict({ role: 'second-review', used: 'astra', ...fields }),
  ].sort();
}

export const codes = (answer: QueueRunAnswer) => answer.reasons.map((reason) => reason.code);
export const decisionCodes = (answer: QueueRunAnswer) =>
  answer.decision?.record.reasons.map((reason) => [reason.code, reason.role]) ?? null;
