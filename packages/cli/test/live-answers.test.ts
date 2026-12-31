// Every write of the command to refs, settings or worktrees ends what it remembers of them, also
// one that fails. Reading ends nothing.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { judgePreliminary, type GateAnswer } from '@temrax/gate';
import type { ContractHead } from '@temrax/schema/verify';
import type { TeamEvent } from '@temrax/vcs-github';
import { endsLiveAnswers, reading } from '../../core/test/support/live-answers.ts';
import { fetchBranch, fetchGitHostMain, fetchGithubCommit } from '../src/collection.ts';
import { fetchTeam } from '../src/commands/team-git.ts';
import { runMergeStep, type MergeStep } from '../src/gate-merge.ts';
import { ownRepository } from '../src/gate-queue-run.ts';
import { advanceOriginTrackingRef, pushConditionally } from '../src/git-push.ts';
import { EXIT } from '../src/outcome.ts';
import { fetchCommit } from '../src/records-fetch.ts';
import { confirm } from '../src/verify-confirm.ts';
import { git } from './support/gate-world.ts';
import { gitPath, makeHost } from './support/world.ts';

function folderOf(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-live-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** A checkout with two commits. */
function checkout(t: TestContext) {
  const repository = join(folderOf(t), 'work');
  mkdirSync(repository);
  git(repository, ['init', '--quiet', '--initial-branch=main']);
  const commit = () => {
    git(repository, ['commit', '--quiet', '--allow-empty', '-m', 'Toy']);
    return git(repository, ['rev-parse', 'HEAD']);
  };
  const base = commit();
  const head = commit();
  return { repo: { repository, git: gitPath() }, base, head };
}

const answered = { run: async () => ({ exit: 0, stdout: '', stderr: '' }) };
const origin = {
  protocol: 'https',
  host: 'git.example.invalid',
  displayHost: 'git.example.invalid',
  url: 'https://git.example.invalid/toy/box.git',
} as unknown as Parameters<typeof pushConditionally>[2];

test('every fetch ends the live answers', async (t) => {
  const { repo, head } = checkout(t);
  const { repository } = repo;
  // No Git starts here, so nothing reaches a network.
  const programs = { git: join(repository, 'none'), gh: undefined };
  const main = 'refs/remotes/origin/main';
  assert.ok(
    await endsLiveAnswers(() => fetchBranch(repository, main, programs, null, 'github.com')),
  );
  const host = { environment: {}, gitPush: () => answered };
  assert.ok(
    await endsLiveAnswers(async () =>
      assert.equal(await fetchGitHostMain(host, repository, main, repo.git, origin), true),
    ),
  );
  assert.ok(
    await endsLiveAnswers(async () => {
      await assert.rejects(fetchCommit(repo, join(repository, 'none'), head));
    }),
  );
  const event = { repository: 'toy/box', commit: head } as unknown as TeamEvent;
  const empty = { repository: folderOf(t), git: repo.git };
  assert.ok(
    await endsLiveAnswers(() =>
      fetchTeam(empty, event, 'https://github.com', 'invented', () => ''),
    ),
  );
  // A commit that the fetch refuses before it starts changes nothing.
  assert.equal(
    await endsLiveAnswers(() => fetchGithubCommit(repository, 'main', programs, 'toy/box')),
    false,
  );
});

test('a push and the tracking ref that follows it end the live answers', async (t) => {
  const { repo, base, head } = checkout(t);
  const { host } = makeHost(t);
  const seen: number[] = [];
  const runner = {
    async run({ args }: { readonly args: readonly string[] }) {
      seen.push(reading());
      return args.includes('push')
        ? { exit: 0, stdout: ` \t${head}:refs/heads/main\t${base}..${head}\nDone\n`, stderr: '' }
        : { exit: 1, stdout: '', stderr: '' };
    },
  };
  let before = 0;
  assert.ok(
    await endsLiveAnswers(async () => {
      before = reading();
      await pushConditionally({ ...host, gitPush: () => runner }, repo, origin, {
        target: 'main',
        base,
        head,
      });
    }),
  );
  // Before the push, and between it and the look at the remote.
  assert.deepEqual(seen, [before + 1, before + 2]);
  const track = async () => assert.equal(await advanceOriginTrackingRef(repo, 'main', head), true);
  assert.equal(await endsLiveAnswers(track), true);
  assert.equal(git(repo.repository, ['rev-parse', 'refs/remotes/origin/main']), head);
  // The ref is there already, so the second time only reads.
  assert.equal(await endsLiveAnswers(track), false);
});

test('the decision of the gate and its merge start without live answers', async (t) => {
  const { repo, base, head } = checkout(t);
  const subject = { repository: 'toy/box', pullRequest: 3, base, head, merge: head };
  const input = { git: repo, subject, authors: { candidate: base } };
  assert.ok(
    await endsLiveAnswers(() =>
      judgePreliminary(input as unknown as Parameters<typeof judgePreliminary>[0]),
    ),
  );

  const seen: Record<string, number> = {};
  const step = (decision: 'merge' | 'block') =>
    ({
      pull: { id: 3 },
      tips: async () => {
        seen['tips'] = reading();
        return [];
      },
      judge: async () =>
        ({
          status: 'decided',
          current: true,
          digest: 'digest',
          report: 'report',
          decision: { effectLevel: 'required', decision, subject },
        }) as unknown as GateAnswer,
      vcs: {
        report: async () => ({ repeated: false }),
        merge: async () => {
          seen['merge'] = reading();
          return { outcome: 'merged', pull: {} };
        },
      },
    }) as unknown as MergeStep;
  assert.ok(await endsLiveAnswers(() => runMergeStep(step('merge'))));
  assert.equal(seen['merge'], seen['tips']! + 1);
  assert.equal(await endsLiveAnswers(() => runMergeStep(step('block'))), false);
});

test('an own repository and a temporary worktree end the live answers', async (t) => {
  const { repo, base, head } = checkout(t);
  assert.ok(await endsLiveAnswers(() => ownRepository(repo.git, folderOf(t))));
  const { host } = makeHost(t);
  const contract = { scope: ['**'] } as unknown as ContractHead;
  const seen: number[] = [];
  const last = await endsLiveAnswers(async () => {
    seen.push(reading());
    const exit = await confirm(
      host,
      { ...repo, base, head, contract } as unknown as Parameters<typeof confirm>[1],
      async () => {
        seen.push(reading());
        return EXIT.passed;
      },
    );
    assert.equal(exit, EXIT.passed);
    seen.push(reading());
  });
  assert.ok(last);
  assert.equal(new Set(seen).size, 3);
});
