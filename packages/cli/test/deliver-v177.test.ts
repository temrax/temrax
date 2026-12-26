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

test('T25, T26 & T27: pull_refused distinguishes every cause, guards closed PRs, rejects bad branch names and titles', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'pass', 'develop');
  const secretToken = 'ghp_' + 'X'.repeat(36);

  // T25a: draft PR on deliver names #7 and draft, 0 closed calls; qa accepts draft.
  let closedCalls = 0;
  await assert.rejects(
    checkoutPull(
      hostFor(
        [{ ...row, draft: true, title: 'TITLE-CANARY-99 ' + secretToken }],
        [],
        () => closedCalls++,
      ),
      target,
      'deliver',
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
      assert.match(err.message, /#7/u);
      assert.match(err.message, /draft/iu);
      assert.doesNotMatch(err.message, /TITLE-CANARY-99|ghp_/u);
      return true;
    },
  );
  assert.equal(closedCalls, 0);
  const qaOk = await checkoutPull(
    hostFor([{ ...row, draft: true }], [], () => closedCalls++),
    target,
    'qa',
  );
  assert.equal(qaOk.number, 7);
  assert.equal(closedCalls, 0);

  // T25b: 3 open PRs (exceeds old per_page=2) — names all 3 numbers and targets, 0 closed calls.
  await assert.rejects(
    checkoutPull(
      hostFor(
        [
          { ...row, number: 5, ref: 'develop', title: 'TITLE-CANARY-99' },
          { ...row, number: 6, ref: 'alt-base' },
          { ...row, number: 8, ref: 'release/2027' },
        ],
        [],
        () => closedCalls++,
      ),
      target,
      'deliver',
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
      assert.match(err.message, /#5 \(to develop\)/u);
      assert.match(err.message, /#6 \(to alt-base\)/u);
      assert.match(err.message, /#8 \(to release\/2027\)/u);
      assert.doesNotMatch(err.message, /TITLE-CANARY-99/u);
      return true;
    },
  );
  assert.equal(closedCalls, 0);

  // T25c: single PR to wrong target branch (main, release/2027, Develop) says "Retarget", not "Open or retarget".
  for (const wrongRef of ['main', 'release/2027', 'Develop']) {
    await assert.rejects(
      checkoutPull(
        hostFor([{ ...row, number: 8, ref: wrongRef }], [], () => closedCalls++),
        target,
        'deliver',
      ),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
        assert.match(err.message, /#8/u);
        assert.ok(err.message.includes(wrongRef), err.message);
        assert.ok(err.message.includes('develop'), err.message);
        assert.match(err.message, /Retarget pull request #8 to develop/u);
        assert.doesNotMatch(err.message, /Open or retarget/iu);
        return true;
      },
    );
  }
  assert.equal(closedCalls, 0);

  // T25d: #539 head-mismatch refusal preserved verbatim, 0 closed calls.
  await assert.rejects(
    checkoutPull(
      hostFor([{ ...row, head: COMMIT_A }], [], () => closedCalls++),
      target,
      'deliver',
    ),
    {
      code: 'pull_refused',
      message: /GitHub shows another commit for this pull request than this checkout has/u,
    },
  );
  assert.equal(closedCalls, 0);

  // T25e: fork PR (alone or paired with a same-repo PR) triggers 0 closed calls and stays pull_refused.
  for (const mixed of [
    [{ ...row, source: 'another/fork' }],
    [row, { ...row, source: 'another/fork' }],
  ]) {
    await assert.rejects(
      checkoutPull(
        hostFor(mixed, [], () => closedCalls++),
        target,
        'deliver',
      ),
      { code: 'pull_refused' },
    );
  }
  assert.equal(closedCalls, 0);

  // T25/T26 on qa: multiple open PRs, wrong target, and already-merged PR all refuse with exact guidance.
  await assert.rejects(
    checkoutPull(
      hostFor([
        { ...row, number: 5, ref: 'develop' },
        { ...row, number: 6, ref: 'main' },
      ]),
      target,
      'qa',
    ),
    { code: 'pull_refused', message: /#5 \(to develop\), #6 \(to main\)/u },
  );
  await assert.rejects(checkoutPull(hostFor([{ ...row, number: 8, ref: 'main' }]), target, 'qa'), {
    code: 'pull_refused',
    message: /#8 targets main, not the default branch develop/u,
  });
  await assert.rejects(
    checkoutPull(
      hostFor(
        [],
        [
          {
            number: 4,
            state: 'closed',
            merged: '2026-12-22T22:00:00Z',
            branch: row.branch,
            source: NAME,
            target: NAME,
            head: target.head,
            ref: 'develop',
            commit: COMMIT_B,
          },
        ],
      ),
      target,
      'qa',
    ),
    { code: 'pull_refused', message: /#4 to develop is already merged .*Nothing left to deliver/u },
  );

  // T26a: 0 open PRs + same-repo merged closed PR -> names #4, commit, "Nothing left to deliver".
  closedCalls = 0;
  await assert.rejects(
    checkoutPull(
      hostFor(
        [],
        [
          {
            number: 4,
            state: 'closed',
            merged: '2026-12-22T22:00:00Z',
            branch: row.branch,
            source: NAME,
            target: NAME,
            head: target.head,
            ref: 'develop',
            commit: COMMIT_B,
            title: 'TITLE-CANARY-99',
          },
        ],
        () => closedCalls++,
      ),
      target,
      'deliver',
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
      assert.match(err.message, /#4/u);
      assert.ok(err.message.includes(COMMIT_B));
      assert.match(err.message, /Nothing left to deliver/u);
      assert.doesNotMatch(err.message, /TITLE-CANARY-99/u);
      return true;
    },
  );
  assert.equal(closedCalls, 1);

  // T26a-stacked: closed PR merged into another branch (stacked PR) NEVER says "Nothing left to deliver".
  closedCalls = 0;
  await assert.rejects(
    checkoutPull(
      hostFor(
        [],
        [
          {
            number: 4,
            state: 'closed',
            merged: '2026-12-22T22:00:00Z',
            branch: row.branch,
            source: NAME,
            target: NAME,
            head: target.head,
            ref: 'feature/parent',
            commit: COMMIT_B,
          },
        ],
        () => closedCalls++,
      ),
      target,
      'deliver',
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
      assert.match(err.message, /#4/u);
      assert.match(err.message, /feature\/parent/u);
      assert.match(err.message, /develop/u);
      assert.doesNotMatch(err.message, /Nothing left to deliver/iu);
      return true;
    },
  );
  assert.equal(closedCalls, 1);

  // T26-default-branch: standing on the default branch itself asks to create a branch first.
  const onDefaultTarget = { ...target, branch: 'develop' };
  const onDefaultHost = {
    ...hostFor([]),
    github: () => ({
      run: async (args: readonly string[], input: Uint8Array | null, limit: number) => {
        if (args[3]?.includes('head=example-org%3Adevelop'))
          return { exit: 0, stdout: Buffer.from('[]') };
        return hostFor([]).github!(gitPath()).run(args, input, limit);
      },
    }),
  };
  await assert.rejects(checkoutPull(onDefaultHost, onDefaultTarget, 'deliver'), (err: unknown) => {
    assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
    assert.match(err.message, /on the default branch develop\. Create a branch/u);
    assert.doesNotMatch(err.message, /for branch develop to develop/u);
    return true;
  });

  // T26b–e: valid non-matching closed rows (empty, unmerged with merged_at null even if
  // merge_commit_sha is set, foreign repo / deleted fork, or reused branch with an older head)
  // NEVER say "already merged" / "Nothing left" and still report no open pull request.
  for (const closed of [
    [],
    [
      {
        number: 4,
        state: 'closed',
        merged: null,
        branch: row.branch,
        source: NAME,
        target: NAME,
        head: target.head,
        ref: 'develop',
        commit: COMMIT_B,
      },
    ],
    [
      {
        number: 4,
        state: 'closed',
        merged: '2026-12-22T22:00:00Z',
        branch: row.branch,
        source: 'other/fork',
        target: NAME,
        head: target.head,
        ref: 'develop',
        commit: COMMIT_B,
      },
    ],
    [
      {
        number: 4,
        state: 'closed',
        merged: '2026-12-22T22:00:00Z',
        branch: row.branch,
        source: null,
        target: NAME,
        head: target.head,
        ref: 'develop',
        commit: COMMIT_B,
      },
    ],
    [
      {
        number: 4,
        state: 'closed',
        merged: '2026-12-22T22:00:00Z',
        branch: row.branch,
        source: NAME,
        target: NAME,
        head: COMMIT_A, // older merged head != current target.head
        ref: 'develop',
        commit: COMMIT_B,
      },
    ],
  ]) {
    await assert.rejects(checkoutPull(hostFor([], closed), target, 'deliver'), (err: unknown) => {
      assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
      assert.match(err.message, /No open pull request/u);
      assert.doesNotMatch(err.message, /already merged|Nothing left to deliver/iu);
      return true;
    });
  }

  // T26f / V1.154: malformed closed-PR rows (null/empty entries, missing/non-SHA merge commit on a
  // merged row, or wrong state) cannot establish that the PR was not merged -> github_unavailable
  // without ever advising the user to open another PR.
  for (const malformed of [
    [null],
    [{}],
    [
      {
        number: 4,
        state: 'closed',
        merged: '2026-12-22T22:00:00Z',
        branch: row.branch,
        source: NAME,
        target: NAME,
        head: target.head,
        ref: 'develop',
        commit: null,
      },
    ],
    [
      {
        number: 4,
        state: 'open',
        merged: '2026-12-22T22:00:00Z',
        branch: row.branch,
        source: NAME,
        target: NAME,
        head: target.head,
        ref: 'develop',
        commit: COMMIT_B,
      },
    ],
    [
      {
        number: 4,
        state: 'closed',
        merged: '2026-12-22T22:00:00Z',
        branch: row.branch,
        source: NAME,
        target: NAME,
        head: target.head,
        ref: 'develop',
        commit: 'not-a-sha',
      },
    ],
  ]) {
    await assert.rejects(
      checkoutPull(hostFor([], malformed), target, 'deliver'),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
        assert.match(err.message, /already merged/u);
        assert.match(err.message, /inspect your pull requests on GitHub/u);
        assert.doesNotMatch(
          err.message,
          /No open pull request found|Push this branch and open one pull request/iu,
        );
        return true;
      },
    );
  }

  // T27b: invalid branch names failing isBranchName NEVER appear in pull_refused messages.
  for (const badRef of [
    'bad name',
    'bad\nname',
    'a+b',
    'größe',
    'a..b',
    'a@{1}',
    'x'.repeat(256),
  ]) {
    await assert.rejects(
      checkoutPull(hostFor([{ ...row, number: 9, ref: badRef }]), target, 'deliver'),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
        assert.equal(err.message.includes(badRef), false, `leaked invalid branch ${badRef}`);
        return true;
      },
    );
  }
  // PG-4: run `deliverProject` with a marker title and an invalid branch name; neither may appear
  // in the refusal message, stdout (`lines`), or terminal/stderr (`shown`).
  const shown: string[] = [];
  const startLines = world.world.lines.length;
  const titleMarker = 'SECRET-PR-TITLE-CANARY-PG4';
  const badBranchMarker = 'bad\x07branch-PG4';
  const baseHost = hostFor([{ ...row, number: 9, ref: badBranchMarker, title: titleMarker }]);
  const streamHost: Host = {
    ...baseHost,
    terminal: () => ({
      show: (text: string) => shown.push(text),
      ask: async () => '',
    }),
  };
  await assert.rejects(deliverProject(streamHost, target), (err: unknown) => {
    assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
    assert.equal(err.message.includes(titleMarker), false, 'PR title leaked into refusal message');
    assert.equal(
      err.message.includes(badBranchMarker),
      false,
      'invalid branch leaked into refusal message',
    );
    return true;
  });
  const emittedStdout = world.world.lines.slice(startLines).join('\n');
  const emittedTerminal = shown.join('\n');
  for (const stream of [emittedStdout, emittedTerminal]) {
    assert.equal(stream.includes(titleMarker), false, 'PR title leaked into output stream');
    assert.equal(
      stream.includes(badBranchMarker),
      false,
      'invalid branch leaked into output stream',
    );
  }

  // LK-1: closed-PR row with title + invalid branch, and proxy HTTP 407 with synthetic user/pass
  // URL, must leak none of their markers into refusal message, stdout lines, or terminal output.
  const closedShown: string[] = [];
  const closedStart = world.world.lines.length;
  const closedHost: Host = {
    ...hostFor(
      [],
      [
        {
          number: 12,
          state: 'closed',
          merged: '2026-12-22T22:00:00Z',
          branch: row.branch,
          source: NAME,
          target: NAME,
          head: target.head,
          ref: badBranchMarker,
          commit: COMMIT_B,
          title: titleMarker,
        },
      ],
    ),
    terminal: () => ({
      show: (text: string) => closedShown.push(text),
      ask: async () => '',
    }),
  };
  await assert.rejects(deliverProject(closedHost, target), (err: unknown) => {
    assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
    assert.equal(err.message.includes(titleMarker), false, 'closed PR title leaked');
    assert.equal(err.message.includes(badBranchMarker), false, 'closed invalid branch leaked');
    return true;
  });
  for (const stream of [world.world.lines.slice(closedStart).join('\n'), closedShown.join('\n')]) {
    assert.equal(stream.includes(titleMarker), false, 'closed PR title leaked into stream');
    assert.equal(
      stream.includes(badBranchMarker),
      false,
      'closed invalid branch leaked into stream',
    );
  }

  const proxyShown: string[] = [];
  const proxyStart = world.world.lines.length;
  const proxyCreds = ['proxy-user-lk1', 'proxy-pass-lk1'];
  const proxyAuth = proxyCreds.join(':');
  const proxyUrl = `http://${proxyAuth}@proxy.example.invalid:8080`;
  const proxyHost: Host = {
    ...hostFor([]),
    github: () => ({
      run: async () => ({
        exit: 1,
        stdout: Buffer.from(`Proxy Authentication Required via ${proxyUrl}`),
        failure: 'proxy_auth' as const,
      }),
    }),
    terminal: () => ({
      show: (text: string) => proxyShown.push(text),
      ask: async () => '',
    }),
  };
  await assert.rejects(deliverProject(proxyHost, target), (err: unknown) => {
    assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
    assert.match(err.message, /HTTP 407/u);
    for (const marker of [...proxyCreds, 'proxy.example.invalid']) {
      assert.equal(err.message.includes(marker), false, `proxy marker ${marker} leaked`);
    }
    return true;
  });
  const proxySerialized = JSON.stringify([world.world.lines.slice(proxyStart), proxyShown]);
  for (const marker of [...proxyCreds, 'proxy.example.invalid']) {
    assert.equal(
      proxySerialized.includes(marker),
      false,
      `proxy marker ${marker} leaked to stream`,
    );
  }
});

test('T28 & T29: github_unavailable separates auth vs network vs uncertain and never prints raw gh output', async (t) => {
  const { world, target, hostFor } = await setup(t, 'pass', 'main');
  const secretCanary = 'ghp_' + 'Z'.repeat(36);
  const proxyCanary = 'https://proxy.corp.internal:8443/u';
  const ipCanary = '10.42.99.7';
  const acctCanary = 'acct-canary-private';
  const errCanary = 'RAW-STDERR-CANARY';
  const outCanary = 'RAW-STDOUT-CANARY';

  // Real stand-in `gh` script via `ghCommand` to verify bounded stderr classification & zero leak.
  const stubScript = world.world.file(
    'gh-stub.mjs',
    [
      "const mode = process.env.STUB_MODE || 'generic';",
      `const secret = ${JSON.stringify(secretCanary + ' ' + proxyCanary + ' ' + ipCanary + ' ' + acctCanary)};`,
      "if (mode === 'auth4') { process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\\n' + secret + ' RAW-STDERR-CANARY\\n'); process.exit(4); }",
      "if (mode === 'auth401') { process.stdout.write(JSON.stringify({ message: 'Bad credentials', status: '401', extra: secret + ' RAW-STDOUT-CANARY' })); process.stderr.write('gh: Bad credentials (HTTP 401) ' + secret + '\\n'); process.exit(1); }",
      "if (mode === 'network') { process.stderr.write('error connecting to api.github.com\\n' + secret + ' RAW-STDERR-CANARY\\n'); process.exit(1); }",
      "if (mode === 'network2') { process.stderr.write('check your internet connection or https://githubstatus.com\\n' + secret + ' RAW-STDERR-CANARY\\n'); process.exit(1); }",
      "if (mode === 'uncertain404') { process.stdout.write(JSON.stringify({ message: 'Not Found', status: '404' })); process.stderr.write('gh: Not Found (HTTP 404) ' + secret + '\\n'); process.exit(1); }",
      "if (mode === 'noisy') { process.stderr.write('error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com\\n' + 'A'.repeat(1_200_000)); process.exit(1); }",
      "if (mode === 'grandchild_stderr') { const { spawn } = await import('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'ignore', 'inherit'], detached: true }).unref(); process.stderr.write('error connecting to api.github.com\\n'); process.exit(1); }",
    ].join('\n'),
  );

  const runStub = (mode: string, timeout = 5000): GhRunner => {
    process.env.STUB_MODE = mode;
    return ghCommand({ program: process.execPath, prefix: [stubScript], timeout });
  };

  const checkNoLeak = (text: string) => {
    for (const canary of [secretCanary, proxyCanary, ipCanary, acctCanary, errCanary, outCanary])
      assert.equal(text.includes(canary), false, `leaked canary ${canary} in: ${text}`);
  };

  try {
    // 1. Auth via exit 4 -> names gh auth login, NOT internet, zero canaries.
    const auth4Runner = runStub('auth4');
    await assert.rejects(
      checkoutPull({ ...hostFor([]), github: () => auth4Runner }, target, 'deliver'),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
        assert.match(err.message, /gh auth login/u);
        assert.doesNotMatch(err.message, /internet|network/iu);
        checkNoLeak(err.message);
        return true;
      },
    );

    // 2. Auth via HTTP 401 -> names gh auth login, NOT internet, zero canaries.
    const auth401Runner = runStub('auth401');
    await assert.rejects(
      checkoutPull({ ...hostFor([]), github: () => auth401Runner }, target, 'deliver'),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
        assert.match(err.message, /gh auth login/u);
        assert.doesNotMatch(err.message, /internet|network/iu);
        checkNoLeak(err.message);
        return true;
      },
    );

    // 3. Network failure (each real gh offline phrase separately) -> names internet/network, NOT sign-in, zero canaries.
    for (const netMode of ['network', 'network2'] as const) {
      const netRunner = runStub(netMode);
      await assert.rejects(
        checkoutPull({ ...hostFor([]), github: () => netRunner }, target, 'deliver'),
        (err: unknown) => {
          assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
          assert.match(err.message, /internet|network/iu);
          assert.doesNotMatch(err.message, /gh auth login|sign-in|signed in/iu);
          checkNoLeak(err.message);
          return true;
        },
      );
    }

    // 4. Uncertain (HTTP 404 / generic) -> names BOTH internet AND sign-in/access, zero canaries.
    const uncertRunner = runStub('uncertain404');
    await assert.rejects(
      checkoutPull({ ...hostFor([]), github: () => uncertRunner }, target, 'deliver'),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
        assert.match(err.message, /internet/iu);
        assert.match(err.message, /sign-in/iu);
        checkNoLeak(err.message);
        return true;
      },
    );

    // 4b. Flag-free init (`checkDefaultBranch`) & `qa` also separate auth vs network vs uncertain.
    for (const [mode, mustMatch, mustNotMatch] of [
      ['auth4', /gh auth login/u, /internet|network/iu],
      ['network', /internet|network/iu, /gh auth login|sign-in|signed in/iu],
      ['network2', /internet|network/iu, /gh auth login|sign-in|signed in/iu],
      ['uncertain404', /internet.*sign-in|sign-in.*internet/iu, /RAW-STDERR-CANARY/u],
    ] as const) {
      const stub = runStub(mode);
      const stubHost = { ...hostFor([]), github: () => stub };
      await assert.rejects(checkDefaultBranch(stubHost, target), (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
        assert.match(err.message, mustMatch);
        assert.doesNotMatch(err.message, mustNotMatch);
        checkNoLeak(err.message);
        return true;
      });
      await assert.rejects(checkoutPull(stubHost, target, 'qa'), (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
        assert.match(err.message, mustMatch);
        assert.doesNotMatch(err.message, mustNotMatch);
        checkNoLeak(err.message);
        return true;
      });
    }

    // 5. >1 MiB stderr settles cleanly without failing and classifies network.
    const noisy = await runStub('noisy').run(['api'], null, 16384);
    assert.equal(noisy.exit, 1);
    assert.equal(noisy.failure, 'network');
    assert.equal('stderr' in noisy, false);

    // 6. Grandchild holding stderr open settles within timeout.
    const held = await runStub('grandchild_stderr', 300).run(['api'], null, 16384);
    assert.equal(held.exit, null);

    // Direct classifier unit check: empty stdout + exit 1 without stderr stays undefined (uncertain).
    assert.equal(classifyGhFailure(1, new Uint8Array(), new Uint8Array()), undefined);
    assert.equal(classifyGhFailure(4, new Uint8Array(), new Uint8Array()), 'auth');
  } finally {
    delete process.env.STUB_MODE;
  }
});

test('T31 & T32: temrax doctor reports missing test-command tools as findings without failing checks or spawning tools', async (t) => {
  const world = makeDoctorWorld(t);
  const projRootA = join(world.root, 'proj-a');
  mkdirSync(projRootA, { recursive: true });
  const projectDir = makeRepository(projRootA, {
    'tool.mjs': TOOL,
    'unit.json': JSON.stringify({ write: { '{reports}/unit.xml': PASSED } }),
    gradlew: '#!/bin/sh\nexit 0\n',
    'gradlew.bat': '@echo off\r\nexit /b 0\r\n',
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'dotnet-1',
              tool: 'dotnet-definitely-missing-v177',
              args: ['test', '--results-directory', '{reports}'],
              format: 'trx',
              reports: [{ files: '{reports}/a.trx' }],
            },
            {
              name: 'extra-2',
              tool: 'missing-tool-v177',
              args: ['--out={reports}/b.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/b.xml' }],
            },
            {
              name: 'node-ok',
              tool: 'node',
              args: ['tool.mjs', 'unit.json', '{reports}'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/unit.xml' }],
            },
            {
              name: 'wrapper-ok',
              tool: './gradlew',
              wrapper: ['gradlew', 'gradlew.bat'],
              args: ['test'],
              format: 'junit-xml',
              reports: [{ files: 'build/test-results/TEST-*.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  });
  commitAll(projectDir, {});

  // Create external bin dir with a witness script that MUST NOT be executed by doctor, plus node dir.
  const extBin = join(world.root, 'ext-bin');
  mkdirSync(extBin, { recursive: true });
  const witnessFile = join(world.root, 'witness-spawned');
  const toolInCheckout = join(
    projectDir,
    process.platform === 'win32'
      ? 'dotnet-definitely-missing-v177.cmd'
      : 'dotnet-definitely-missing-v177',
  );
  writeFileSync(toolInCheckout, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', {
    mode: 0o755,
  });

  // Also put a real symlink on PATH pointing inside checkout -> must STILL be reported missing!
  if (process.platform !== 'win32') {
    symlinkSync(toolInCheckout, join(extBin, 'dotnet-definitely-missing-v177'));
  }
  const nmBin = join(world.root, 'node_modules', '.bin');
  mkdirSync(nmBin, { recursive: true });
  const nmTool = join(
    nmBin,
    process.platform === 'win32' ? 'missing-tool-v177.cmd' : 'missing-tool-v177',
  );
  writeFileSync(nmTool, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', {
    mode: 0o755,
  });

  const witnessName = process.platform === 'win32' ? 'witness-tool-v177.cmd' : 'witness-tool-v177';
  const witnessTool = join(extBin, witnessName);
  writeFileSync(
    witnessTool,
    process.platform === 'win32'
      ? `@echo off\r\necho ran > "${witnessFile}"\r\n`
      : `#!/bin/sh\necho ran > "${witnessFile}"\n`,
    { mode: 0o755 },
  );
  if (process.platform !== 'win32') chmodSync(witnessTool, 0o755);

  const relBin = join(projectDir, 'bin');
  mkdirSync(relBin, { recursive: true });
  const relTool = join(
    relBin,
    process.platform === 'win32' ? 'missing-tool-v177.cmd' : 'missing-tool-v177',
  );
  writeFileSync(relTool, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', {
    mode: 0o755,
  });
  if (process.platform !== 'win32') chmodSync(relTool, 0o755);

  const testPath = [projectDir, nmBin, './bin', extBin, dirname(process.execPath)].join(delimiter);
  const hostWithPath: Host = {
    ...world.host,
    environment: { ...world.host.environment, PATH: testPath },
  };

  // (a) Bare `temrax doctor` in projectDir: exit 0, no verify.* checks, names both missing tools!
  const prevCwd = process.cwd();
  process.chdir(projectDir);
  try {
    const exit = await run(['doctor'], hostWithPath);
    const report = JSON.parse(world.lines.at(-1)!) as DoctorReport;
    assert.equal(exit, EXIT.passed, JSON.stringify(report));
    assert.deepEqual(
      report.checks.filter((c) => c.id.startsWith('verify.')),
      [],
    );
    assert.ok(report.checks.every((c) => c.status !== 'blocked'));
    assert.deepEqual(report.missingCommandTools, [
      { command: 'dotnet-1', tool: 'dotnet-definitely-missing-v177' },
      { command: 'extra-2', tool: 'missing-tool-v177' },
    ]);
    assert.ok(
      report.operatorSteps.some(
        (s) => s.includes('dotnet-1') && s.includes('dotnet-definitely-missing-v177'),
      ),
    );
    assert.ok(
      report.operatorSteps.some((s) => s.includes('extra-2') && s.includes('missing-tool-v177')),
    );
    assert.equal(
      report.operatorSteps.some((s) => s.includes('node-ok') || s.includes('wrapper-ok')),
      false,
    );
  } finally {
    process.chdir(prevCwd);
  }

  // (b) `--verify-repository` also exits 0 and reports the exact same missing tools!
  const verifyExit = await run(
    ['doctor', '--verify-repository', projectDir, '--git', gitPath()],
    hostWithPath,
  );
  const verifyReport = JSON.parse(world.lines.at(-1)!) as DoctorReport;
  assert.equal(verifyExit, EXIT.passed, JSON.stringify(verifyReport));
  assert.deepEqual(verifyReport.missingCommandTools, [
    { command: 'dotnet-1', tool: 'dotnet-definitely-missing-v177' },
    { command: 'extra-2', tool: 'missing-tool-v177' },
  ]);

  // (c) Valid twin with witness-tool-v177 on PATH: found without spawning (no witness file).
  const projRootB = join(world.root, 'proj-b');
  mkdirSync(projRootB, { recursive: true });
  const okDir = makeRepository(projRootB, {
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      evidence: {
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'witness-cmd',
              tool: 'witness-tool-v177',
              args: ['--out={reports}/a.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/a.xml' }],
            },
          ],
        },
      },
    }),
  });
  process.chdir(okDir);
  try {
    assert.equal(await run(['doctor'], hostWithPath), EXIT.passed);
    const okReport = JSON.parse(world.lines.at(-1)!) as DoctorReport;
    assert.deepEqual(okReport.missingCommandTools, []);
    assert.equal(existsSync(witnessFile), false, 'doctor must never spawn configured tools');
  } finally {
    process.chdir(prevCwd);
  }

  // (d) Broken or symlinked temrax.config.json in cwd never crashes or blocks bare doctor.
  const brokenDir = join(world.root, 'broken-cfg');
  mkdirSync(brokenDir);
  writeFileSync(join(brokenDir, 'temrax.config.json'), '{not valid json');
  process.chdir(brokenDir);
  try {
    assert.equal(await run(['doctor'], hostWithPath), EXIT.passed);
    const brokenReport = JSON.parse(world.lines.at(-1)!) as DoctorReport;
    assert.deepEqual(brokenReport.missingCommandTools, []);
  } finally {
    process.chdir(prevCwd);
  }

  if (process.platform !== 'win32') {
    const symDir = join(world.root, 'sym-cfg');
    mkdirSync(symDir);
    symlinkSync(join(projectDir, 'temrax.config.json'), join(symDir, 'temrax.config.json'));
    process.chdir(symDir);
    try {
      assert.equal(await run(['doctor'], hostWithPath), EXIT.passed);
      assert.deepEqual((JSON.parse(world.lines.at(-1)!) as DoctorReport).missingCommandTools, []);
    } finally {
      process.chdir(prevCwd);
    }
  }
});

test('T24: existing behind-base refusals preserved on non-main default branch (with stale PR base) and 0 test starts', async (t) => {
  const { world, service, row, remote, hostFor } = await setup(t, 'command', 'develop');
  const { work } = world;
  const startsFile = join(world.world.root, 'starts');

  // 1. Unfetched base SHA (PR `.base.sha` stays at world.base, default branch tip moved) -> exit 3
  // base_changed with the full staleBaseHint naming `develop` and exact PowerShell-safe commands.
  row.base = world.base;
  remote.tip = '1'.repeat(40);
  const unfetchedHost = hostFor([row]);
  await assert.rejects(
    deliverProject(unfetchedHost, await project(unfetchedHost, work, gitPath())),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'base_changed');
      const msg = (error as Error).message;
      assert.match(
        msg,
        /behind develop .*git fetch origin", then "git merge origin\/develop".*temrax deliver/u,
      );
      assert.doesNotMatch(msg, /&&/u);
      return true;
    },
  );

  // 2. temrax.config.json changed on develop -> exit 3 base_changed naming develop.
  const cfgText = readFileSync(join(work, 'temrax.config.json'), 'utf8');
  remote.tip = world.commitOn(
    world.base,
    { 'temrax.config.json': cfgText + '\n' },
    'Config change',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  const cfgHost = hostFor([row]);
  await assert.rejects(deliverProject(cfgHost, await project(cfgHost, work, gitPath())), {
    code: 'base_changed',
    message: /configuration of develop/u,
  });

  // 3. Merge conflict on authored file -> exit 1 merge_refused (judgements: 0).
  remote.tip = world.commitOn(world.base, { 'src/a.ts': 'export const a = 42;\n' }, 'Conflict');
  git(work, ['checkout', '--quiet', row.branch]);
  const conflictHost = hostFor([row]);
  const exit = await deliverProject(conflictHost, await project(conflictHost, work, gitPath()));
  const answer = world.last();
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(answer.outcome, 'merge_refused');
  assert.equal(answer.merge.refused, 'merge_conflict');
  assert.equal(answer.judgements, 0);

  // 4. Overlapping clean merge on authored file -> exit 3 base_changed naming develop.
  const baseWithOverlap = world.commitOn(
    world.base,
    { 'src/overlap.txt': 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n' },
    'Seed overlap file',
  );
  const overlappingHead = world.commitOn(
    baseWithOverlap,
    { 'src/overlap.txt': 'HEAD1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n' },
    'Head overlap',
  );
  const overlappingBase = world.commitOn(
    baseWithOverlap,
    { 'src/overlap.txt': 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nBASE8\n' },
    'Base overlap',
  );
  git(work, ['checkout', '--quiet', '-B', row.branch, overlappingHead]);
  row.head = overlappingHead;
  row.base = baseWithOverlap;
  remote.tip = overlappingBase;
  const overlapHost = hostFor([row]);
  await assert.rejects(deliverProject(overlapHost, await project(overlapHost, work, gitPath())), {
    code: 'base_changed',
    message: /overlapping changes from develop/u,
  });

  assert.equal(existsSync(startsFile), false);
  assert.equal(service.advances().length, 0);
  remote.tip = undefined;
});

test('T33: no new CLI options accepted on deliver or qa', async (t) => {
  const { host, lines } = makeHost(t);
  for (const argv of [
    ['deliver', '--skip-recheck'],
    ['deliver', '--offline'],
    ['qa', '--offline'],
  ]) {
    assert.equal(await run(argv, host), EXIT.refused, argv.join(' '));
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'invalid_option', argv.join(' '));
  }
});

test('checkoutPull accepts draft PRs for review and refuses malformed or wrong-target review PRs', async (t) => {
  const { target, row, hostFor } = await setup(t, 'pass', 'develop');
  const draft = { ...row, draft: true };

  // A draft PR to the default branch is accepted for review, while deliver refuses it.
  const reviewed = await checkoutPull(hostFor([draft]), target, 'review');
  assert.deepEqual(reviewed, {
    number: row.number,
    base: row.base,
    pullBase: row.base,
    head: row.head,
    main: 'develop',
  });
  await assert.rejects(checkoutPull(hostFor([draft]), target, 'deliver'), {
    code: 'pull_refused',
    message: /still a draft\. Mark it ready for review/u,
  });

  // Malformed PR row for review uses the non-deliver generic message (open one PR, not ready).
  await assert.rejects(checkoutPull(hostFor('not-an-array'), target, 'review'), (err: unknown) => {
    assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
    assert.match(err.message, /open one pull request to develop in the same repository/u);
    assert.doesNotMatch(err.message, /ready/u);
    return true;
  });

  // Wrong target for review is still refused cleanly.
  await assert.rejects(checkoutPull(hostFor([{ ...draft, ref: 'main' }]), target, 'review'), {
    code: 'pull_refused',
    message: /targets main, not the default branch develop/u,
  });
});

test('T30: exit-zero command without report gives no_results and names prerequisites and problems before config edit in verify run and deliver', async (t) => {
  const assertNoReportOrder = (hint: unknown) => {
    assert.equal(hint, cures.noReport);
    const text = String(hint);
    const problemsAt = text.indexOf('"problems"');
    const outputAt = text.indexOf('"output"');
    const prereqAt = text.indexOf('dependencies are installed and built');
    const configAt = text.indexOf('temrax.config.json');
    assert.ok(problemsAt >= 0, text);
    assert.ok(outputAt >= 0, text);
    assert.ok(prereqAt >= 0, text);
    assert.ok(configAt >= 0, text);
    assert.ok(problemsAt < configAt, `problems must precede config edit: ${text}`);
    assert.ok(outputAt < configAt, `output must precede config edit: ${text}`);
    assert.ok(prereqAt < configAt, `prerequisites must precede config edit: ${text}`);
  };

  // 1. Command project whose exit-0 command prints output and writes no report.
  const silent = await setup(t, 'command');
  const silentUnit = JSON.stringify({
    write: {},
    print: 'Missing restored dependency\n',
    exit: 0,
  });
  const silentSlow = JSON.stringify({
    write: {},
    print: 'Build prerequisite missing\n',
    exit: 0,
  });
  writeFileSync(join(silent.world.work, 'unit.json'), silentUnit);
  writeFileSync(join(silent.world.work, 'slow.json'), silentSlow);
  git(silent.world.work, ['add', 'unit.json', 'slow.json']);
  git(silent.world.work, ['commit', '-qm', 'Exit zero without reports']);
  silent.row.head = git(silent.world.work, ['rev-parse', 'HEAD']).trim();

  // (a) verify run
  const verifyExit = await run(
    [
      'verify',
      'run',
      '--repository',
      silent.world.work,
      '--base',
      silent.row.base,
      '--git',
      gitPath(),
    ],
    silent.world.host,
  );
  const verifyLine = silent.world.last();
  assert.equal(verifyExit, EXIT.domainBlocked, JSON.stringify(verifyLine));
  assert.equal(verifyLine.reason, 'no_results');
  assert.equal(verifyLine.commands[0].exit, 0);
  assert.ok(verifyLine.commands[0].problems.length > 0, JSON.stringify(verifyLine.commands));
  assert.ok(typeof verifyLine.commands[0].output === 'string');
  assertNoReportOrder(verifyLine.hint);

  // (b) deliver
  const deliverHost = silent.hostFor([silent.row]);
  const deliverExit = await deliverProject(
    deliverHost,
    await project(deliverHost, silent.world.work, gitPath()),
  );
  const deliverLine = silent.world.last();
  assert.equal(deliverExit, EXIT.domainBlocked, JSON.stringify(deliverLine));
  assert.equal(deliverLine.outcome, 'blocked');
  assert.equal(deliverLine.reason, 'no_results');
  assert.equal(deliverLine.commands[0].exit, 0);
  assert.ok(deliverLine.commands[0].problems.length > 0, JSON.stringify(deliverLine.commands));
  assertNoReportOrder(deliverLine.hint);
  assert.equal(silent.service.advances().length, 0);

  // 2. Control 1: non-command (Node) stack with no results (all tests skipped) gives cures.noResult.
  const skipped = await gateWorld(t, {
    config: {
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      '.gitignore': '.temrax/\n',
      'package.json': JSON.stringify({ name: 'skipped', scripts: { test: 'node --test' } }),
      'src/a.js': 'export const a = 1;\n',
      'test/a.test.mjs':
        "import test from 'node:test';\ntest('only skipped', { skip: true }, () => {});\n",
    },
  });
  const skipVerifyExit = await run(
    ['verify', 'run', '--repository', skipped.work, '--base', skipped.base, '--git', gitPath()],
    skipped.host,
  );
  const skipVerifyLine = skipped.last();
  assert.equal(skipVerifyExit, EXIT.domainBlocked, JSON.stringify(skipVerifyLine));
  assert.equal(skipVerifyLine.reason, 'no_results');
  assert.equal(skipVerifyLine.hint, cures.noResult);
  assert.doesNotMatch(skipVerifyLine.hint, /"problems"|temrax\.config\.json/u);

  // 3. Control 2: exit-0 command writing a valid passing report passes with no hint in verify run and deliver.
  const passing = await setup(t, 'command');
  const passVerifyExit = await run(
    [
      'verify',
      'run',
      '--repository',
      passing.world.work,
      '--base',
      passing.row.base,
      '--git',
      gitPath(),
    ],
    passing.world.host,
  );
  const passVerifyLine = passing.world.last();
  assert.equal(passVerifyExit, EXIT.passed, JSON.stringify(passVerifyLine));
  assert.equal(passVerifyLine.outcome, 'passed');
  assert.equal(passVerifyLine.hint, undefined);

  const passHost = passing.hostFor([passing.row]);
  const passDeliverExit = await deliverProject(
    passHost,
    await project(passHost, passing.world.work, gitPath()),
  );
  const passDeliverLine = passing.world.last();
  assert.equal(passDeliverExit, EXIT.passed, JSON.stringify(passDeliverLine));
  assert.equal(passDeliverLine.outcome, 'merged');
  assert.equal(passDeliverLine.hint, undefined);
  assert.equal(passing.service.advances().length, 1);
});
