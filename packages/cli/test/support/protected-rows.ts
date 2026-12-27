// Use the real GitHub reader and merge step with a current approval.
// Fixed rules-table facts need no processes. Commit-shape cases use the real repository.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { decisionRecord, renderGateReport, type Judgement } from '@temrax/gate';
import { governanceRecordDigest } from '@temrax/schema/governance';
import {
  adapter,
  landingAnswer,
  ok,
  platform,
  pullAnswer,
} from '../../../vcs-github/test/support/world.ts';
import { handOver, mergeSummary } from '../../src/gate.ts';
import { runMergeStep } from '../../src/gate-merge.ts';
import { git, NAME, PULL } from './gate-world.ts';
import { deliver, type World } from './deliver-protected.ts';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const tree = 'c'.repeat(40);
const local = { repository: resolve('one-commit'), git: resolve('fixture-git') };

interface Commits {
  base: string;
  head: string;
  tree: string;
}

function currentApproval({ base, head, tree }: Commits) {
  const judgement: Judgement = {
    open: true,
    required: { assignments: [], acceptances: [] },
    counted: { verdicts: [], results: [], acceptances: [] },
    verify: null,
    disclosures: [],
    reasons: [],
  };
  const decision = decisionRecord({
    judgement,
    effectLevel: 'required',
    subject: { repository: NAME, pullRequest: PULL, base, head, tree },
    inputs: { contract: 'c'.repeat(64), configuration: 'd'.repeat(64), diff: 'e'.repeat(64) },
  });
  const digest = governanceRecordDigest(decision);
  return {
    status: 'decided' as const,
    judgement,
    decision,
    digest,
    current: true,
    repeated: false,
    report: renderGateReport(decision, digest),
  };
}

// Only the Git reads of an ordinary one-commit branch. Reject any other command.
function gitAnswer(args: string[]) {
  switch (args.join(' ')) {
    case 'cat-file --batch-check=%(objectname) %(objecttype)':
      return `${base} commit\n${head} commit\n`;
    case `merge-base --is-ancestor ${base} ${head}`:
      return '';
    case `rev-parse --verify ${head}^{tree}`:
      return tree + '\n';
    case `rev-list --count ${head} ^${base}`:
      return '1\n';
    case `rev-list --count --min-parents=2 ${head} ^${base}`:
      return '0\n';
    default:
      return assert.fail(args.join(' '));
  }
}

async function withMemoryGit<T>(t: TestContext, run: () => Promise<T>) {
  const mock = t.mock.method(
    childProcess,
    'execFile',
    (
      file: string,
      argv: string[],
      _options: unknown,
      done: (error: null, stdout: string) => void,
    ) => {
      assert.equal(file, local.git);
      const at = argv.indexOf('-C');
      assert.ok(at >= 0);
      assert.equal(argv[at + 1], local.repository);
      done(null, gitAnswer(argv.slice(at + 2)));
      return {};
    },
  );
  try {
    syncBuiltinESMExports();
    return await run();
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

function approvedStep(vcs: ReturnType<typeof adapter>, commits: Commits) {
  const { base, head } = commits;
  return runMergeStep({
    pull: { version: 1, id: PULL, base, head, state: 'ready' },
    vcs: { report: vcs.report.bind(vcs), merge: vcs.fastForward! },
    tips: async () => [],
    judge: async () => currentApproval(commits),
  });
}

// Use the fixture's actual Git history and its own service so that updates remain observable.
export async function landWithGit(at: World) {
  const { base, head } = at.row;
  const tree = git(at.world.work, ['rev-parse', head + '^{tree}']);
  const vcs = adapter(at.service.runner, at.target.repo, undefined, {
    repository: NAME,
    target: at.remote.main,
  });
  const step = await approvedStep(vcs, { base, head, tree });
  assert.deepEqual(at.service.enqueues(), []);
  assert.ok(step.outcome === 'merged' || step.outcome === 'verified');
  return {
    exit: step.exit,
    outcome: step.outcome,
    ...(step.outcome === 'verified'
      ? handOver(NAME, step.merge, at.world.work, process.platform)
      : {}),
  };
}

export async function ruleInMemory(t: TestContext, at: World) {
  const target = at.remote.main;
  const answer = landingAnswer(base, head, false, target, NAME);
  Object.assign(answer.data.repository.defaultBranchRef, at.remote.rules);
  Object.assign(answer.data.repository, at.remote.merges);
  const github = platform({
    read: () =>
      ok(
        pullAnswer(
          {
            headRefOid: head,
            baseRefName: target,
            baseRefOid: base,
            baseRef: { target: { oid: base } },
          },
          { mergeQueue: null, defaultBranchRef: { name: target } },
        ),
      ),
    landing: () => ok(JSON.stringify(answer)),
  });
  const vcs = adapter(github.runner, local, undefined, { repository: NAME, target });
  const step = await withMemoryGit(t, () => approvedStep(vcs, { base, head, tree }));
  assert.deepEqual(github.advances(), []);
  assert.deepEqual(github.enqueues(), []);
  assert.ok(step.outcome === 'verified' || step.outcome === 'merge_refused');
  return {
    exit: step.exit,
    outcome: step.outcome,
    merge: mergeSummary(step),
    ...(step.outcome === 'verified' ? handOver(NAME, step.merge, null, process.platform) : {}),
  };
}

export async function realDelivery(at: World) {
  const exit = await deliver(at);
  const line = at.world.last();
  assert.equal(line.exit, exit);
  return line;
}
