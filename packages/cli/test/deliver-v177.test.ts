// V1.77 tests: early stale-base pre-check sharing `recheck.ts`, exact `pull_refused` diagnostics,
// `github_unavailable` network vs sign-in classification without leaking `gh` output, `verify_stale`
// guidance, and `temrax doctor` missing test-command tool findings.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { classifyGhFailure, ghCommand, type GhRunner } from '@temrax/core';
import type { StackAdapter } from '@temrax/core/evidence';
import { mergeCommit } from '@temrax/vcs-github';
import { changedPaths, localEvidenceStore, recheck } from '@temrax/verify';
import { ownCheckout } from '../src/checkout-owner.ts';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import {
  baseImpactBeforeVerify,
  checkDefaultBranch,
  checkoutPull,
  deliverProject,
  project,
} from '../src/deliver.ts';
import type { DoctorReport } from '../src/doctor.ts';
import { gateVerified } from '../src/gate.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { checkedBase, installedAdapter, stepEnvironment } from '../src/verify-plan.ts';
import { journalFolder } from '../src/verify-marker.ts';
import { setup } from './support/delivery.ts';
import { gateWorld, git, NAME } from './support/gate-world.ts';
import { commitAll, makeRepository, PASSED, TOOL } from './support/test-command.ts';
import { gitPath, makeDoctorWorld, makeHost } from './support/world.ts';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

test('T20: single-rule counter-test — pre-check and gate recheck agree on every moved-path case', async (t) => {
  // Counted (test-neutral for docs/other.md) vs recheck across all 11 moved-path & adapter cases,
  // reproducing real GitHub where PR `.base.sha` stays at base0 while default branch tip moves.
  const { world, hostFor, row, remote, service, listings } = await setup(t, 'counted');
  const { work } = world;
  const repo = { repository: work, git: gitPath() };
  const base0 = row.base;
  const head = row.head;

  // Produce a real green record on (base0, head) once.
  const initHost = hostFor([row]);
  assert.equal(
    await deliverProject(initHost, await project(initHost, work, gitPath())),
    EXIT.passed,
  );
  const greenDigest = world.last().green as string;
  const startsFile = join(world.world.root, 'starts');
  const startsBefore = readFileSync(startsFile, 'utf8');
  const listingsBefore = listings();
  const advancesBefore = service.advances().length;

  const env = stepEnvironment(world.host.platform, world.host.environment)!;

  type AdapterMode = 'normal' | 'null-layout' | 'refuse-layout' | 'omit-layout' | 'refuse-affected';
  type MatrixCase = {
    readonly label: string;
    readonly files: Record<string, string> | null; // null = metadata-only empty commit
    readonly expected: 'holds' | 'stale';
    readonly reason?: string;
    readonly adapterMode?: AdapterMode;
  };

  const withAdapterMode = (baseHost: Host, mode: AdapterMode): Host => {
    if (mode === 'normal') return baseHost;
    return {
      ...baseHost,
      execution: (slot) => {
        const inner = baseHost.execution(slot);
        if (basename(slot) !== 'adapter') return inner;
        return async (request) => {
          const parsed = JSON.parse(request.input) as {
            operation: string;
            input: { paths?: readonly string[] };
          };
          const result = await inner(request);
          const reply = JSON.parse(result.stdout) as Record<string, unknown>;
          if (parsed.operation === 'layout' && mode === 'null-layout') {
            return {
              ...result,
              stdout: JSON.stringify({
                ...reply,
                output: {
                  classes: (parsed.input.paths ?? []).map((path) => ({ path, class: null })),
                },
              }),
            };
          }
          if (parsed.operation === 'layout' && mode === 'omit-layout') {
            return {
              ...result,
              stdout: JSON.stringify({
                ...reply,
                output: { classes: [{ path: 'other/unrelated.md', class: 'documentation' }] },
              }),
            };
          }
          if (
            (parsed.operation === 'layout' && mode === 'refuse-layout') ||
            (parsed.operation === 'affected' && mode === 'refuse-affected')
          ) {
            return {
              ...result,
              stdout: JSON.stringify({
                protocol: 'temrax-stack',
                version: 1,
                operation: parsed.operation,
                request: reply.request,
                outcome: 'refused',
                reason: 'tool_failed',
              }),
            };
          }
          return result;
        };
      },
    };
  };

  const cases: readonly MatrixCase[] = [
    { label: 'empty metadata commit', files: null, expected: 'holds' },
    {
      label: 'test-neutral docs/other.md',
      files: { 'docs/other.md': 'Note.\n' },
      expected: 'holds',
    },
    {
      label: 'source src/other.ts',
      files: { 'src/other.ts': 'export const y = 2;\n' },
      expected: 'stale',
      reason: 'test_impact',
    },
    {
      label: 'CI rule .github/workflows/ci.yml',
      files: { '.github/workflows/ci.yml': 'name: ci\n' },
      expected: 'stale',
      reason: 'rule_path_moved',
    },
    {
      label: 'rule text AGENTS.md',
      files: { 'AGENTS.md': '# Rules\n' },
      expected: 'stale',
      reason: 'rule_path_moved',
    },
    {
      label: 'config folder .claude/settings.json',
      files: { '.claude/settings.json': '{}\n' },
      expected: 'stale',
      reason: 'rule_path_moved',
    },
    {
      label: 'mixed docs + source',
      files: { 'docs/other.md': 'Note.\n', 'src/other.ts': 'export const z = 3;\n' },
      expected: 'stale',
      reason: 'test_impact',
    },
    {
      label: 'unmapped layout class null',
      files: { 'assets/logo.svg': '<svg/>\n' },
      expected: 'stale',
      reason: 'test_impact',
      adapterMode: 'null-layout',
    },
    {
      label: 'adapter refuses layout',
      files: { 'docs/other.md': 'Note.\n' },
      expected: 'stale',
      reason: 'adapter_refused',
      adapterMode: 'refuse-layout',
    },
    {
      label: 'adapter omits path from layout',
      files: { 'docs/other.md': 'Note.\n' },
      expected: 'stale',
      reason: 'adapter_refused',
      adapterMode: 'omit-layout',
    },
    {
      label: 'adapter refuses affected',
      files: { 'docs/other.md': 'Note.\n' },
      expected: 'stale',
      reason: 'adapter_refused',
      adapterMode: 'refuse-affected',
    },
  ];

  // A recheck checkout that an ended delivery left two days ago, as Git's worktree leaves it.
  const checkouts = join(placesOf(initHost.home).state, 'gate', 'checkouts');
  const left = join(checkouts, 'recheck-left01');
  mkdirSync(left, { recursive: true });
  writeFileSync(join(left, '.git'), 'gitdir: /invented/repository/worktrees/recheck-left01\n');
  const before = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  utimesSync(left, before, before);

  for (const entry of cases) {
    const mode = entry.adapterMode ?? 'normal';
    const base1 =
      entry.files === null
        ? git(work, [
            'commit-tree',
            git(work, ['rev-parse', base0 + '^{tree}']),
            '-p',
            base0,
            '-m',
            'Meta',
          ])
        : world.commitOn(base0, entry.files, 'Move: ' + entry.label);
    git(work, ['checkout', '--quiet', row.branch]);
    const configuration = await checkedBase(repo, base1);
    const merged = await mergeCommit(repo, base1, head);
    assert.ok(!('conflict' in merged), entry.label);
    const moved = await changedPaths(repo, base0, base1);

    const modeHost = withAdapterMode(hostFor([row]), mode);
    const after = await ownCheckout(modeHost, repo.repository, async (owned) => {
      const adapter = installedAdapter(modeHost, repo, configuration, merged.tree, {
        profile: { environment: env },
        places: owned,
      });
      const journal = await journalFolder(repo, configuration.settings.git.approvalRef, owned);
      return await recheck({
        repository: repo,
        store: { ...repo, ref: configuration.settings.git.approvalRef },
        evidence: localEvidenceStore(owned.evidence),
        journal,
        green: greenDigest,
        candidate: merged.commit,
        base: base1,
        adapter,
      });
    });
    assert.equal(after.outcome, entry.expected, `recheck outcome for ${entry.label}`);
    if (entry.reason) {
      assert.equal(after.outcome, 'stale');
      assert.equal(after.reason, entry.reason, `recheck reason for ${entry.label}`);
    }

    // All 11 rows (including adapter_refused & null layout) are evaluated through baseImpactBeforeVerify.
    const before = await baseImpactBeforeVerify(
      modeHost,
      repo,
      configuration,
      base1,
      merged,
      moved,
    );
    assert.equal(
      before === null ? 'holds' : 'stale',
      after.outcome,
      `before vs after mismatch for ${entry.label}`,
    );
    if (before !== null && after.outcome === 'stale') {
      assert.equal(before.reason, after.reason, `before vs after reason for ${entry.label}`);
    }

    // Real-GitHub simulation: row.base stays at stale base0 while remote.tip moves to base1!
    row.base = base0;
    remote.tip = base1;
    const h = withAdapterMode(hostFor([row]), mode);
    if (entry.expected === 'stale') {
      await assert.rejects(deliverProject(h, await project(h, work, gitPath())), {
        code: 'base_changed',
        message: /behind main .*git fetch origin", then "git merge origin\/main"/u,
      });
    } else {
      // Even a test-neutral move stops early when GitHub still holds stale PR baseRefOid (`answers.ts:337`),
      // and includes PowerShell-safe recovery steps naming the default branch.
      await assert.rejects(deliverProject(h, await project(h, work, gitPath())), (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'base_changed');
        assert.match(
          err.message,
          /GitHub still records an older base for pull request #7 while main moved/u,
        );
        assert.match(err.message, /git fetch origin", then "git merge origin\/main"/u);
        assert.doesNotMatch(err.message, /&&/u);
        return true;
      });
    }
    assert.equal(readFileSync(startsFile, 'utf8'), startsBefore, entry.label);
    assert.equal(listings(), listingsBefore, entry.label);
    assert.equal(service.advances().length, advancesBefore, entry.label);
    assert.equal(git(work, ['status', '--porcelain']), '', entry.label);
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
  }
  // The rechecks removed the checkout that was left, and each took its own away with its note.
  assert.deepEqual(readdirSync(checkouts), []);
  remote.tip = undefined;
});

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
