// V1.77 tests: non-main default branch stale-base pre-check, merge-tree evaluation, and verify_stale recovery.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('T21 & T22: command stack stops before running tests on non-main default branch (even with stale PR base), still lands refreshed metadata-only move', async (t) => {
  for (const defaultBranch of ['develop', 'release/2027'] as const) {
    const { world, service, row, remote, hostFor } = await setup(t, 'command', defaultBranch);
    const { work } = world;
    const startsFile = join(world.world.root, 'starts');

    // Disjoint move on default branch while PR `.base.sha` stays stale at world.base -> stops BEFORE any command runs.
    const movedBase = world.commitOn(world.base, { 'docs/note.md': 'Hello\n' }, 'Docs on default');
    git(work, ['checkout', '--quiet', row.branch]);
    row.base = world.base;
    remote.tip = movedBase;
    const staleHost = hostFor([row]);
    await assert.rejects(
      deliverProject(staleHost, await project(staleHost, work, gitPath())),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'base_changed');
        assert.ok(err.message.includes(defaultBranch), err.message);
        assert.doesNotMatch(err.message, /\bmain\b/u);
        assert.doesNotMatch(err.message, /&&/u);
        assert.match(err.message, /git fetch origin/u);
        assert.match(err.message, /git merge/u);
        assert.match(err.message, /push/u);
        assert.match(err.message, /temrax deliver/u);
        return true;
      },
    );
    assert.equal(existsSync(startsFile), false, 'no command should have started');
    assert.equal(service.advances().length, 0);
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);

    // Metadata-only move with stale PR `.base.sha` stops early because GitHub landing refuses stale_base.
    const metaBase = git(work, [
      'commit-tree',
      git(work, ['rev-parse', world.base + '^{tree}']),
      '-p',
      world.base,
      '-m',
      'Empty metadata commit',
    ]);
    remote.tip = metaBase;
    const staleMetaHost = hostFor([row]);
    await assert.rejects(
      deliverProject(staleMetaHost, await project(staleMetaHost, work, gitPath())),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'base_changed');
        assert.match(
          err.message,
          new RegExp(
            `GitHub still records an older base for pull request #7 while ${defaultBranch.replace('/', '\\/')} moved`,
            'u',
          ),
        );
        assert.match(
          err.message,
          new RegExp(
            `git fetch origin", then "git merge origin/${defaultBranch.replace('/', '\\/')}"`,
            'u',
          ),
        );
        assert.doesNotMatch(err.message, /&&/u);
        return true;
      },
    );
    assert.equal(existsSync(startsFile), false, 'no command should start on stale PR base');

    // Once GitHub's PR `.base.sha` matches the metadata-only tip, command stack STILL LANDS!
    row.base = metaBase;
    remote.tip = undefined;
    const metaHost = hostFor([row]);
    assert.equal(
      await deliverProject(metaHost, await project(metaHost, work, gitPath())),
      EXIT.passed,
    );
    assert.equal(world.last().outcome, 'merged');
    assert.equal(service.advances().length, 1);
    assert.equal(service.advances()[0]!.variables.ref, `refs/heads/${defaultBranch}`);
  }
});

test('T22c: pre-check evaluates the merge tree (not HEAD) and cleans up its worktree', async (t) => {
  const { world, service, row, remote, hostFor } = await setup(t, 'counted', 'develop');
  const { work } = world;
  const startsFile = join(world.world.root, 'starts');
  // Base adds docs/other.md (normally test-neutral in counted) plus a base-only marker absent from HEAD.
  const movedBase = world.commitOn(
    world.base,
    { 'docs/other.md': 'Note\n', 'merge-only.flag': 'present\n' },
    'Advance base with merge-only marker',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  assert.equal(existsSync(join(work, 'merge-only.flag')), false, 'marker must not exist on HEAD');
  row.base = world.base;
  remote.tip = movedBase;

  // Adapter checks `merge-only.flag` inside the checked-out tree it receives: returns test impact
  // ONLY when given the merge tree; if HEAD were passed instead, it would wrongly report no impact.
  const baseHost = hostFor([row]);
  const mergeInspectingHost: Host = {
    ...baseHost,
    execution: (slot) => {
      const inner = baseHost.execution(slot);
      if (basename(slot) !== 'adapter') return inner;
      return async (request) => {
        const parsed = JSON.parse(request.input) as { operation: string };
        const result = await inner(request);
        if (parsed.operation === 'layout') {
          const reply = JSON.parse(result.stdout) as {
            output: { classes: { path: string; class: string | null }[] };
          };
          return {
            ...result,
            stdout: JSON.stringify({
              ...reply,
              output: {
                classes: reply.output.classes.map((entry) => ({
                  ...entry,
                  class: 'documentation',
                })),
              },
            }),
          };
        }
        if (parsed.operation === 'affected') {
          const reply = JSON.parse(result.stdout) as Record<string, unknown>;
          const sawMergeMarker = existsSync(join(request.cwd, 'merge-only.flag'));
          return {
            ...result,
            stdout: JSON.stringify({
              ...reply,
              output: sawMergeMarker
                ? {
                    tests: [{ path: 'test/a.test.mjs', testKind: 'unit' }],
                    groups: [],
                    unknown: [],
                  }
                : { tests: [], groups: [], unknown: [] },
            }),
          };
        }
        return result;
      };
    },
  };

  await assert.rejects(
    deliverProject(mergeInspectingHost, await project(mergeInspectingHost, work, gitPath())),
    {
      code: 'base_changed',
      message: /behind develop .*git fetch origin", then "git merge origin\/develop"/u,
    },
  );
  assert.equal(existsSync(startsFile), false);
  assert.equal(service.advances().length, 0);
  assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
  remote.tip = undefined;
});

test('T23: verify_stale and stale_base get recovery sentences on base move, neutral move lands when GitHub records new base, broken receipt gets no false hint', async (t) => {
  const { world, hostFor, row, remote, service, onRead } = await setup(t, 'counted', 'develop');
  const { work } = world;
  const h0 = hostFor([row]);
  assert.equal(await deliverProject(h0, await project(h0, work, gitPath())), EXIT.passed);
  const digest = world.last().green as string;

  // (a) Plain `temrax gate` (no expected.main, queued target) on moved base -> verify_stale exit 1 + plain-gate sentence.
  const movedBase = world.commitOn(
    world.base,
    { 'src/other.ts': 'export const k = 7;\n' },
    'Move base',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  row.base = movedBase;
  const basePlainHost = hostFor([row]);
  const plainGateHost: Host = {
    ...basePlainHost,
    github: () => ({
      run: async (args, input, limit) => {
        const ans = await basePlainHost.github!(gitPath()).run(args, input, limit);
        if (args[1] === 'graphql' && ans.exit === 0) {
          const doc = JSON.parse(new TextDecoder().decode(ans.stdout)) as {
            data?: { repository?: { mergeQueue?: unknown } };
          };
          if (doc.data?.repository && 'mergeQueue' in doc.data.repository) {
            doc.data.repository.mergeQueue = { id: 'MQ_plain' };
            return { exit: 0, stdout: Buffer.from(JSON.stringify(doc)) };
          }
        }
        return ans;
      },
    }),
  };
  const plainExit = await run(
    [
      'gate',
      '--vcs',
      'github',
      '--repository',
      work,
      '--repository-name',
      NAME,
      '--pull-request',
      String(row.number),
      '--gh',
      gitPath(),
      '--git',
      gitPath(),
      '--green',
      digest,
    ],
    plainGateHost,
  );
  const plainLine = world.last();
  assert.equal(plainExit, EXIT.domainBlocked, JSON.stringify(plainLine));
  assert.equal(plainLine.outcome, 'blocked');
  assert.ok(plainLine.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'));
  assert.equal(
    plainLine.decision.message,
    'The branch is behind the default branch on changes that affect verification. Fetch the default branch, merge it into this branch, push, and run "temrax deliver" again.',
  );

  // (b) `deliver` with test-impacting move on `develop` DURING tests -> verify_stale, exit 1, names `develop`, no `&&`.
  row.base = world.base;
  onRead(() => {
    row.base = movedBase;
  });
  const racingHost = hostFor([row]);
  const racingExit = await deliverProject(racingHost, await project(racingHost, work, gitPath()));
  const racingLine = world.last();
  onRead();
  assert.equal(racingExit, EXIT.domainBlocked, JSON.stringify(racingLine));
  assert.equal(racingLine.outcome, 'blocked');
  assert.ok(racingLine.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'));
  assert.match(
    racingLine.decision.message,
    /behind develop .*git fetch origin", then "git merge origin\/develop"/u,
  );
  assert.doesNotMatch(racingLine.decision.message, /&&/u);

  // (c1) Neutral move on `develop` DURING tests when GitHub's recorded PR base also reflects the
  // new tip -> still lands (exit 0, merged).
  const neutralBase = world.commitOn(
    world.base,
    { 'docs/other.md': 'Neutral move during tests.\n' },
    'Neutral move',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  row.base = world.base;
  remote.tip = world.base;
  onRead(() => {
    row.base = neutralBase;
    remote.tip = neutralBase;
  });
  const neutralHost = hostFor([row]);
  const neutralExit = await deliverProject(
    neutralHost,
    await project(neutralHost, work, gitPath()),
  );
  const neutralLine = world.last();
  onRead();
  assert.equal(neutralExit, EXIT.passed, JSON.stringify(neutralLine));
  assert.equal(neutralLine.outcome, 'merged');
  assert.equal(service.advances().length, 2);

  // (c2) Real GitHub behavior: neutral move on `develop` DURING tests moves `remote.tip` while
  // GitHub's recorded PR base (`row.base`) stays old -> passes recheck, landing refuses `stale_base`
  // with an actionable recovery sentence naming `develop` (no `&&`).
  row.base = world.base;
  remote.tip = world.base;
  onRead(() => {
    remote.tip = neutralBase;
  });
  const staleNeutralHost = hostFor([row]);
  const staleNeutralExit = await deliverProject(
    staleNeutralHost,
    await project(staleNeutralHost, work, gitPath()),
  );
  const staleNeutralLine = world.last();
  onRead();
  assert.equal(staleNeutralExit, EXIT.domainBlocked, JSON.stringify(staleNeutralLine));
  assert.equal(staleNeutralLine.outcome, 'merge_refused');
  assert.deepEqual(staleNeutralLine.merge, { refused: 'stale_base' });
  assert.match(
    staleNeutralLine.message,
    /recorded pull request base is behind develop.*git fetch origin", then "git merge origin\/develop".*temrax deliver/u,
  );
  assert.doesNotMatch(staleNeutralLine.message, /&&/u);
  assert.equal(service.advances().length, 2);

  // (c3) Unfetched move on `develop` DURING tests -> gate stops with `pull_changed` naming `develop`.
  row.base = world.base;
  remote.tip = world.base;
  onRead(() => {
    remote.tip = '2'.repeat(40);
  });
  const unfetchedDuringHost = hostFor([row]);
  await assert.rejects(
    deliverProject(unfetchedDuringHost, await project(unfetchedDuringHost, work, gitPath())),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'pull_changed');
      const msg = (error as Error).message;
      assert.match(
        msg,
        /default branch develop moved during verification.*git fetch origin", then "git merge origin\/develop".*temrax deliver/u,
      );
      assert.doesNotMatch(msg, /&&/u);
      return true;
    },
  );
  onRead();
  remote.tip = undefined;

  // (d) Broken receipt (non-base-move verify_stale): keeps verify_stale with NO false base-moved hint.
  row.base = world.base;
  const evidenceRoot = join(world.world.home, '.temrax', 'state', 'verify', 'evidence');
  const greenDoc = JSON.parse(readFileSync(join(evidenceRoot, digest.slice(0, 2), digest), 'utf8'));
  const receiptKey = greenDoc.steps[0].record as string;
  const receiptFile = join(evidenceRoot, receiptKey.slice(0, 2), receiptKey);
  const backup = readFileSync(receiptFile);
  onRead(() => {
    if (existsSync(receiptFile)) writeFileSync(receiptFile, 'corrupted');
  });
  const brokenHost = hostFor([row]);
  const brokenExit = await deliverProject(brokenHost, await project(brokenHost, work, gitPath()));
  const brokenLine = world.last();
  writeFileSync(receiptFile, backup);
  onRead();
  assert.equal(brokenExit, EXIT.domainBlocked, JSON.stringify(brokenLine));
  assert.ok(brokenLine.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'));
  assert.equal(brokenLine.decision.message, undefined);
  assert.equal(service.advances().length, 2);
});
