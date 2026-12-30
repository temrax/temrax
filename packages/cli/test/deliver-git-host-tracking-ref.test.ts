// V1.360 M6: Direct push delivery to a non-GitHub Git host updates local
// `refs/remotes/origin/<target>` best-effort so immediate `temrax observe` sees the delivery
// without a manual `git fetch`, while strictly refusing to move backwards, across divergence,
// through symbolic/non-commit refs, or under spoofed grafts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { updateNonSymrefAtomically, type GitPushRunner } from '../src/git-push.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, runRealGit } from './support/git-host.ts';
import { typedIn } from './support/typed-in.ts';
import { gitPath } from './support/world.ts';

function realLocalBridge(originUrl: string, bare: string): () => GitPushRunner {
  return () => ({
    async run(invocation) {
      const mappedArgs = invocation.args.map((arg) =>
        arg === originUrl
          ? bare
          : arg === 'protocol.https.allow=always'
            ? 'protocol.file.allow=always'
            : arg,
      );
      return runRealGit(
        gitPath(),
        mappedArgs,
        invocation.cwd,
        { ...invocation.env, GIT_ALLOW_PROTOCOL: 'file' },
        invocation.timeoutMs,
      );
    },
  });
}

function tryRevParse(cwd: string, ref: string): string | null {
  try {
    return git(cwd, ['rev-parse', '--verify', '--quiet', ref]);
  } catch {
    return null;
  }
}

test('M6 valid twin: confirmed direct push advances refs/remotes/origin/<target> so immediate observe sees delivery without git fetch (main, linked worktree, and initially absent ref)', async (t) => {
  const originUrl = 'https://gitlab.example/team/sub/m6-live.git';
  const { world, branch, invoke } = await gitHostSetup(t, { origin: originUrl });
  const bare = join(world.world.root, 'remote.git');
  git(world.world.root, ['init', '--bare', '--quiet', '--initial-branch', 'main', bare]);
  git(world.work, ['push', '--quiet', bare, `${world.base}:refs/heads/main`]);
  git(world.work, ['push', '--quiet', '--no-verify', bare, `${world.head}:refs/heads/${branch}`]);
  // Seed local origin/main at base (stale relative to upcoming push).
  git(world.work, ['update-ref', 'refs/remotes/origin/main', world.base]);
  assert.equal(tryRevParse(world.work, 'refs/remotes/origin/main'), world.base);

  const liveHost: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: realLocalBridge(originUrl, bare),
  };

  // 1. Direct delivery from main checkout advances local refs/remotes/origin/main to head.
  const landed = await invoke(liveHost);
  assert.equal(landed.exit, EXIT.passed, JSON.stringify(landed.answer));
  assert.equal(landed.answer.outcome, 'merged');
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), world.head);
  assert.equal(
    tryRevParse(world.work, 'refs/remotes/origin/main'),
    world.head,
    'confirmed direct push must advance local refs/remotes/origin/main without git fetch',
  );

  // Immediate `temrax observe` (no --fetch, no git fetch) must observe the delivered commit.
  const obsRoot = join(world.world.root, 'obs-store');
  mkdirSync(obsRoot, { recursive: true });
  const obsExit = await run(['observe', '--repository', world.work, '--root', obsRoot], liveHost);
  assert.equal(obsExit, EXIT.passed, world.world.lines.at(-1));
  const observed = JSON.parse(world.world.lines.at(-1)!) as {
    readonly deliveries?: number;
    readonly verifyResultsAwaitingBinding?: number;
  };
  assert.ok(
    (observed.deliveries ?? 0) >= 1,
    `immediate observe must find the direct-pushed delivery without git fetch: ${JSON.stringify(observed)}`,
  );
  assert.equal(
    observed.verifyResultsAwaitingBinding ?? 0,
    0,
    `immediate observe must bind the direct-pushed delivery without git fetch: ${JSON.stringify(observed)}`,
  );

  // 2. Linked worktree delivery when refs/remotes/origin/main is initially absent creates it cleanly.
  git(world.work, ['update-ref', '-d', 'refs/remotes/origin/main']);
  assert.equal(tryRevParse(world.work, 'refs/remotes/origin/main'), null);
  const linked = join(world.world.root, 'linked-wt');
  git(world.work, ['worktree', 'add', '--quiet', '-b', 'feature/m6-wt', linked, world.head]);
  writeFileSync(join(linked, 'wt-m6.txt'), 'linked worktree delivery\n');
  git(linked, ['add', '--all']);
  git(linked, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Linked worktree commit for M6',
  ]);
  const wtHead = git(linked, ['rev-parse', 'HEAD']);
  git(linked, ['push', '--quiet', '--no-verify', bare, `${wtHead}:refs/heads/feature/m6-wt`]);
  typedIn(t, linked);
  const wtExit = await run(['deliver'], liveHost);
  const wtAnswer = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(wtExit, EXIT.passed, JSON.stringify(wtAnswer));
  assert.equal(wtAnswer.outcome, 'merged');
  assert.equal(
    tryRevParse(world.work, 'refs/remotes/origin/main'),
    wtHead,
    'direct push from linked worktree must create/advance shared refs/remotes/origin/main',
  );
  typedIn(t, world.work);
});

test('M6 safety refusals: never rewinds, overwrites diverged/symbolic/non-commit tracking ref, or trusts grafts; refused push never moves ref', async (t) => {
  const originUrl = 'https://gitlab.example/team/sub/m6-safety.git';
  const { world, branch, invoke } = await gitHostSetup(t, { origin: originUrl });
  const bare = join(world.world.root, 'remote.git');
  git(world.world.root, ['init', '--bare', '--quiet', '--initial-branch', 'main', bare]);
  git(world.work, ['push', '--quiet', bare, `${world.base}:refs/heads/main`]);

  // Create a diverged commit on a separate orphan branch (NOT an ancestor of world.head).
  const currentBranch = git(world.work, ['branch', '--show-current']);
  git(world.work, ['checkout', '--quiet', '--orphan', 'diverged-local']);
  git(world.work, ['rm', '-rf', '--quiet', '.']);
  writeFileSync(join(world.work, 'unrelated.txt'), 'diverged history\n');
  git(world.work, ['add', '--all']);
  git(world.work, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Diverged unrelated commit',
  ]);
  const divergedCommit = git(world.work, ['rev-parse', 'HEAD']);
  git(world.work, ['checkout', '--quiet', currentBranch]);

  const liveHost: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: realLocalBridge(originUrl, bare),
  };

  // 1. Refused push (branch not pushed yet) must leave refs/remotes/origin/main untouched at base.
  git(world.work, ['update-ref', 'refs/remotes/origin/main', world.base]);
  const refused = await invoke(liveHost);
  assert.equal(refused.exit, EXIT.refused);
  assert.equal(tryRevParse(world.work, 'refs/remotes/origin/main'), world.base);

  // 2. Diverged refs/remotes/origin/main + poisoned .git/info/grafts spoofing ancestry:
  //    delivery still confirms and merges on remote, while local tracking ref stays untouched.
  git(world.work, ['push', '--quiet', '--no-verify', bare, `${world.head}:refs/heads/${branch}`]);
  git(world.work, ['update-ref', 'refs/remotes/origin/main', divergedCommit]);
  const infoDir = join(world.work, '.git', 'info');
  mkdirSync(infoDir, { recursive: true });
  writeFileSync(join(infoDir, 'grafts'), `${world.head} ${divergedCommit}\n`);

  const landedDiverged = await invoke(liveHost);
  assert.equal(landedDiverged.exit, EXIT.passed, JSON.stringify(landedDiverged.answer));
  assert.equal(landedDiverged.answer.outcome, 'merged');
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), world.head);
  assert.equal(
    tryRevParse(world.work, 'refs/remotes/origin/main'),
    divergedCommit,
    'diverged refs/remotes/origin/main must never be overwritten even with poisoned .git/info/grafts',
  );

  // 3. Symbolic ref refs/remotes/origin/main -> refs/remotes/origin/other must stay symbolic.
  const secondCommit = (() => {
    writeFileSync(join(world.work, 'second.txt'), 'second commit\n');
    git(world.work, ['add', '--all']);
    git(world.work, [
      '-c',
      'user.name=Example Author',
      '-c',
      'user.email=author@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'Second commit for symref check',
    ]);
    return git(world.work, ['rev-parse', 'HEAD']);
  })();
  git(world.work, ['push', '--quiet', '--no-verify', bare, `${secondCommit}:refs/heads/${branch}`]);
  git(world.work, ['update-ref', 'refs/remotes/origin/other', world.base]);
  git(world.work, ['symbolic-ref', 'refs/remotes/origin/main', 'refs/remotes/origin/other']);

  const landedSymref = await invoke(liveHost);
  assert.equal(landedSymref.exit, EXIT.passed, JSON.stringify(landedSymref.answer));
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), secondCommit);
  assert.equal(
    git(world.work, ['symbolic-ref', 'refs/remotes/origin/main']),
    'refs/remotes/origin/other',
    'symbolic refs/remotes/origin/main must never be replaced or dereferenced',
  );
  assert.equal(
    tryRevParse(world.work, 'refs/remotes/origin/other'),
    world.base,
    'target of symbolic refs/remotes/origin/main must remain untouched',
  );

  // 4. Ahead refs/remotes/origin/main (descendant of head) must never be rewound.
  const thirdCommit = (() => {
    writeFileSync(join(world.work, 'third.txt'), 'third commit\n');
    git(world.work, ['add', '--all']);
    git(world.work, [
      '-c',
      'user.name=Example Author',
      '-c',
      'user.email=author@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'Third commit',
    ]);
    return git(world.work, ['rev-parse', 'HEAD']);
  })();
  // Create a fourth commit strictly ahead of thirdCommit, then reset branch back to thirdCommit.
  writeFileSync(join(world.work, 'fourth.txt'), 'ahead commit\n');
  git(world.work, ['add', '--all']);
  git(world.work, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Ahead commit',
  ]);
  const aheadCommit = git(world.work, ['rev-parse', 'HEAD']);
  git(world.work, ['reset', '--hard', '--quiet', thirdCommit]);
  git(world.work, ['push', '--quiet', '--no-verify', bare, `${thirdCommit}:refs/heads/${branch}`]);
  git(world.work, ['update-ref', '--no-deref', 'refs/remotes/origin/main', aheadCommit]);

  const landedAhead = await invoke(liveHost);
  assert.equal(landedAhead.exit, EXIT.passed, JSON.stringify(landedAhead.answer));
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), thirdCommit);
  assert.equal(
    tryRevParse(world.work, 'refs/remotes/origin/main'),
    aheadCommit,
    'ahead refs/remotes/origin/main must never be rewound',
  );

  // 5. Non-commit ref (blob OID) at refs/remotes/origin/main must never be overwritten.
  const blobOid = git(world.work, ['rev-parse', `${thirdCommit}:third.txt`]);
  git(world.work, ['update-ref', '--no-deref', 'refs/remotes/origin/main', blobOid]);
  const fourthCommit = (() => {
    writeFileSync(join(world.work, 'fifth.txt'), 'fifth commit\n');
    git(world.work, ['add', '--all']);
    git(world.work, [
      '-c',
      'user.name=Example Author',
      '-c',
      'user.email=author@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'Fifth commit for non-commit ref check',
    ]);
    return git(world.work, ['rev-parse', 'HEAD']);
  })();
  git(world.work, ['push', '--quiet', '--no-verify', bare, `${fourthCommit}:refs/heads/${branch}`]);
  const landedBlob = await invoke(liveHost);
  assert.equal(landedBlob.exit, EXIT.passed, JSON.stringify(landedBlob.answer));
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), fourthCommit);
  assert.equal(
    tryRevParse(world.work, 'refs/remotes/origin/main'),
    blobOid,
    'non-commit refs/remotes/origin/main must never be overwritten',
  );

  // 6. Lock-atomic symref race regression: even when a symref resolves to oldValue (simulating a
  //    concurrent symref replacement right before update-ref), updateNonSymrefAtomically aborts
  //    under the held ref lock and leaves the symbolic ref untouched.
  git(world.work, ['update-ref', '--no-deref', 'refs/remotes/origin/other', thirdCommit]);
  git(world.work, ['symbolic-ref', 'refs/remotes/origin/main', 'refs/remotes/origin/other']);
  const raceUpdated = await updateNonSymrefAtomically(
    { repository: world.work, git: gitPath() },
    'refs/remotes/origin/main',
    fourthCommit,
    thirdCommit,
  );
  assert.equal(
    raceUpdated,
    false,
    'updateNonSymrefAtomically must abort on symref resolving to oldValue',
  );
  assert.equal(
    git(world.work, ['symbolic-ref', 'refs/remotes/origin/main']),
    'refs/remotes/origin/other',
    'symbolic ref must remain intact after lock-atomic abort',
  );
  assert.equal(existsSync(join(infoDir, 'grafts')), true);
});

test('M6 acceptance-3 regressions: failed/unconfirmed push leaves tracking ref untouched, and held lock never fails or retries confirmed delivery', async (t) => {
  const originUrl = 'https://gitlab.example/team/sub/m6-acc3.git';
  const { world, branch, invoke } = await gitHostSetup(t, { origin: originUrl });
  const bare = join(world.world.root, 'remote.git');
  git(world.world.root, ['init', '--bare', '--quiet', '--initial-branch', 'main', bare]);
  git(world.work, ['push', '--quiet', bare, `${world.base}:refs/heads/main`]);
  git(world.work, ['push', '--quiet', '--no-verify', bare, `${world.head}:refs/heads/${branch}`]);
  git(world.work, ['update-ref', 'refs/remotes/origin/main', world.base]);

  const realBridge = realLocalBridge(originUrl, bare)();

  // 1. Failed push (non-zero status from remote) -> refused (push_failed) and tracking ref stays at base.
  let pushAttempts = 0;
  const failingHost: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => ({
      async run(invocation) {
        if (invocation.args.includes('push')) {
          pushAttempts += 1;
          return {
            exit: 1,
            stdout: '',
            stderr: 'fatal: unable to access remote: connection reset by peer\n',
          };
        }
        return realBridge.run(invocation);
      },
    }),
  };
  const failed = await invoke(failingHost);
  assert.equal(failed.exit, EXIT.refused, JSON.stringify(failed.answer));
  assert.equal(failed.answer.refusal, 'push_failed');
  assert.equal(pushAttempts, 1);
  assert.equal(tryRevParse(world.work, 'refs/remotes/origin/main'), world.base);

  // 2. Unconfirmed push (push exits 0 without advancing remote tip) -> refused (update_unconfirmed)
  //    and tracking ref stays at base.
  let unconfirmedAttempts = 0;
  const unconfirmedHost: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => ({
      async run(invocation) {
        if (invocation.args.includes('push')) {
          unconfirmedAttempts += 1;
          return { exit: 0, stdout: '', stderr: '' };
        }
        return realBridge.run(invocation);
      },
    }),
  };
  const unconfirmed = await invoke(unconfirmedHost);
  assert.equal(unconfirmed.exit, EXIT.refused, JSON.stringify(unconfirmed.answer));
  assert.equal(unconfirmed.answer.refusal, 'update_unconfirmed');
  assert.equal(unconfirmedAttempts, 1);
  assert.equal(tryRevParse(world.work, 'refs/remotes/origin/main'), world.base);

  // 3. Held tracking-ref lock: confirmed delivery still succeeds without retrying push, and
  //    leaves refs/remotes/origin/main untouched at base.
  const lockFile = join(world.work, '.git', 'refs', 'remotes', 'origin', 'main.lock');
  mkdirSync(join(world.work, '.git', 'refs', 'remotes', 'origin'), { recursive: true });
  writeFileSync(lockFile, 'held\n');
  t.after(() => rmSync(lockFile, { force: true }));

  let confirmedPushCalls = 0;
  const lockedHost: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => ({
      async run(invocation) {
        if (invocation.args.includes('push')) confirmedPushCalls += 1;
        return realBridge.run(invocation);
      },
    }),
  };
  const landedLocked = await invoke(lockedHost);
  assert.equal(landedLocked.exit, EXIT.passed, JSON.stringify(landedLocked.answer));
  assert.equal(landedLocked.answer.outcome, 'merged');
  assert.equal(
    confirmedPushCalls,
    1,
    'tracking-ref refresh failure must never retry a confirmed push',
  );
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), world.head);
  assert.equal(
    tryRevParse(world.work, 'refs/remotes/origin/main'),
    world.base,
    'held lock prevents tracking-ref update without breaking confirmed delivery',
  );
});
