// V1.77 tests: early stale-base pre-check sharing `recheck.ts`, exact `pull_refused` diagnostics,
// `github_unavailable` network vs sign-in classification without leaking `gh` output, `verify_stale`
// guidance, and `temrax doctor` missing test-command tool findings.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { classifyGhFailure, ghCommand, type GhRunner } from '@temrax/core';
import type { StackAdapter } from '@temrax/core/evidence';
import { mergeCommit } from '@temrax/vcs-github';
import { changedPaths, localEvidenceStore, recheck } from '@temrax/verify';
import { run } from '../src/cli.ts';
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
import {
  checkedBase,
  installedAdapter,
  stepEnvironment,
  verifyPlaces,
} from '../src/verify-plan.ts';
import { journalFolder } from '../src/verify-marker.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { commitAll, makeRepository, PASSED, TOOL } from './support/test-command.ts';
import { gitPath, makeDoctorWorld, makeHost } from './support/world.ts';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

test('T20: single-rule counter-test — pre-check and gate recheck agree on every moved-path case', async (t) => {
  // 1. Counted (test-neutral for docs/other.md) vs recheck across 8 moved-path scenarios.
  const { world, hostFor, row, service, listings } = await setup(t, 'counted');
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

  const places = verifyPlaces(placesOf(world.world.home).state);
  const env = stepEnvironment(world.host.platform, world.host.environment)!;

  type MatrixCase = {
    readonly label: string;
    readonly files: Record<string, string> | null; // null = metadata-only empty commit
    readonly expected: 'holds' | 'stale';
    readonly reason?: string;
    readonly wrapAdapter?: (inner: StackAdapter) => StackAdapter;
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
      wrapAdapter: (inner) => ({
        ...inner,
        layout: async (paths) => ({
          outcome: 'answered',
          output: { classes: paths.map((path) => ({ path, class: null })) },
        }),
      }),
    },
    {
      label: 'adapter refuses layout',
      files: { 'docs/other.md': 'Note.\n' },
      expected: 'stale',
      reason: 'adapter_refused',
      wrapAdapter: (inner) => ({
        ...inner,
        layout: async () => ({ outcome: 'refused', reason: 'tool_failed' }),
      }),
    },
    {
      label: 'adapter omits path from layout',
      files: { 'docs/other.md': 'Note.\n' },
      expected: 'stale',
      reason: 'adapter_refused',
      wrapAdapter: (inner) => ({
        ...inner,
        layout: async () => ({ outcome: 'answered', output: { classes: [] } }),
      }),
    },
    {
      label: 'adapter refuses affected',
      files: { 'docs/other.md': 'Note.\n' },
      expected: 'stale',
      reason: 'adapter_refused',
      wrapAdapter: (inner) => ({
        ...inner,
        affected: async () => ({ outcome: 'refused', reason: 'tool_failed' }),
      }),
    },
  ];

  for (const entry of cases) {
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

    const adapterBase = installedAdapter(initHost, repo, configuration, merged.tree, {
      profile: { environment: env },
      places,
    });
    const adapter = entry.wrapAdapter ? entry.wrapAdapter(adapterBase) : adapterBase;
    const journal = await journalFolder(repo, configuration.settings.git.approvalRef, places);
    const after = await recheck({
      repository: repo,
      store: { ...repo, ref: configuration.settings.git.approvalRef },
      evidence: localEvidenceStore(places.evidence),
      journal,
      green: greenDigest,
      candidate: merged.commit,
      base: base1,
      adapter,
    });
    assert.equal(after.outcome, entry.expected, `recheck outcome for ${entry.label}`);
    if (entry.reason) {
      assert.equal(after.outcome, 'stale');
      assert.equal(after.reason, entry.reason, `recheck reason for ${entry.label}`);
    }

    if (!entry.wrapAdapter) {
      const before = await baseImpactBeforeVerify(
        initHost,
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
      // Also verify full deliverProject stops before running any tests when stale!
      if (entry.expected === 'stale') {
        row.base = base1;
        const h = hostFor([row]);
        await assert.rejects(deliverProject(h, await project(h, work, gitPath())), {
          code: 'base_changed',
          message: /behind main .*git fetch origin && git merge origin\/main/u,
        });
        assert.equal(readFileSync(startsFile, 'utf8'), startsBefore, entry.label);
        assert.equal(listings(), listingsBefore, entry.label);
        assert.equal(service.advances().length, advancesBefore, entry.label);
        assert.equal(git(work, ['status', '--porcelain']), '', entry.label);
        assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
      }
    }
  }
});

test('T21 & T22: command stack stops before running tests on non-main default branch, still lands metadata-only move', async (t) => {
  for (const defaultBranch of ['develop', 'release/2027'] as const) {
    const { world, service, row, hostFor } = await setup(t, 'command', defaultBranch);
    const { work } = world;
    const startsFile = join(world.world.root, 'starts');

    // Disjoint move on default branch -> stops BEFORE any command runs.
    const movedBase = world.commitOn(world.base, { 'docs/note.md': 'Hello\n' }, 'Docs on default');
    git(work, ['checkout', '--quiet', row.branch]);
    row.base = movedBase;
    const staleHost = hostFor([row]);
    await assert.rejects(
      deliverProject(staleHost, await project(staleHost, work, gitPath())),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'base_changed');
        assert.ok(err.message.includes(defaultBranch), err.message);
        assert.doesNotMatch(err.message, /\bmain\b/u);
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

    // Metadata-only move (moved = []) on command stack -> STILL LANDS!
    row.base = git(work, [
      'commit-tree',
      git(work, ['rev-parse', world.base + '^{tree}']),
      '-p',
      world.base,
      '-m',
      'Empty metadata commit',
    ]);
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
  const { world, service, row, hostFor } = await setup(t, 'pass', 'develop');
  const { work } = world;
  // Advance default branch with a change that affects tests (real Tier-1 node stack).
  row.base = world.commitOn(world.base, { 'docs/other.md': 'Note\n' }, 'Advance base');
  git(work, ['checkout', '--quiet', row.branch]);
  const h = hostFor([row]);
  await assert.rejects(deliverProject(h, await project(h, work, gitPath())), {
    code: 'base_changed',
    message: /behind develop .*git fetch origin && git merge origin\/develop/u,
  });
  assert.equal(service.advances().length, 0);
  assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
});

test('T23: verify_stale gets recovery sentence on base move, NOT on broken receipt', async (t) => {
  const { world, hostFor, row, service, onRead } = await setup(t, 'counted', 'develop');
  const { work } = world;
  const h0 = hostFor([row]);
  assert.equal(await deliverProject(h0, await project(h0, work, gitPath())), EXIT.passed);
  const digest = world.last().green as string;

  // (a) Gate recheck with green digest from old base after default branch moved to src/other.ts.
  const movedBase = world.commitOn(
    world.base,
    { 'src/other.ts': 'export const k = 7;\n' },
    'Move base',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  row.base = movedBase;
  const gateHost = hostFor([row]);
  const gateExit = await gateVerified(
    gateHost,
    { repository: work, git: gitPath() },
    NAME,
    gitPath(),
    { number: row.number, base: movedBase, head: row.head, main: 'develop' },
    digest,
  );
  const gateLine = world.last();
  assert.equal(gateExit, EXIT.domainBlocked, JSON.stringify(gateLine));
  assert.equal(gateLine.outcome, 'blocked');
  assert.ok(gateLine.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'));
  assert.match(
    gateLine.decision.message,
    /behind develop .*git fetch origin && git merge origin\/develop/u,
  );
  assert.match(gateLine.decision.message, /push/iu);
  assert.match(gateLine.decision.message, /temrax deliver/u);

  // (b) Base move during tests (between checkoutPull and gate read): pull_changed names default branch.
  row.base = world.base;
  onRead(() => {
    row.base = movedBase;
  });
  const racingHost = hostFor([row]);
  await assert.rejects(deliverProject(racingHost, await project(racingHost, work, gitPath())), {
    code: 'pull_changed',
    message: /develop moved during verification.*git fetch origin && git merge origin\/develop/u,
  });
  onRead();

  // (c) Broken receipt (non-base-move verify_stale): keeps verify_stale with NO false base-moved hint.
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
  assert.equal(service.advances().length, 1);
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

  // T25c: single PR to wrong target branch (main, release/2027, Develop).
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

  // T26b–f: closed unmerged (merged_at null even with merge_commit_sha), foreign repo, reused branch
  // with different head, malformed SHA, or empty list -> NEVER says "already merged" / "Nothing left".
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
        source: NAME,
        target: NAME,
        head: COMMIT_A, // older merged head != current target.head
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
    await assert.rejects(checkoutPull(hostFor([], closed), target, 'deliver'), (err: unknown) => {
      assert.ok(err instanceof Error && 'code' in err && err.code === 'pull_refused');
      assert.match(err.message, /No open pull request/u);
      assert.doesNotMatch(err.message, /already merged|Nothing left to deliver/iu);
      return true;
    });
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
  assert.equal(world.world.lines.length >= 0, true);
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
      "if (mode === 'network') { process.stderr.write('error connecting to api.github.com\\ndial tcp: lookup api.github.com: no such host ' + secret + ' RAW-STDERR-CANARY\\n'); process.exit(1); }",
      "if (mode === 'uncertain404') { process.stdout.write(JSON.stringify({ message: 'Not Found', status: '404' })); process.stderr.write('gh: Not Found (HTTP 404) ' + secret + '\\n'); process.exit(1); }",
      "if (mode === 'noisy') { process.stderr.write('dial tcp: no such host\\n' + 'A'.repeat(1_200_000)); process.exit(1); }",
      "if (mode === 'grandchild_stderr') { const { spawn } = await import('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'ignore', 'inherit'], detached: true }).unref(); process.stderr.write('dial tcp: no such host'); process.exit(1); }",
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
    // 1. Auth via exit 4 -> names sign-in, NOT internet, zero canaries.
    const auth4Runner = runStub('auth4');
    await assert.rejects(
      checkoutPull({ ...hostFor([]), github: () => auth4Runner }, target, 'deliver'),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
        assert.match(err.message, /gh auth login|signed in/iu);
        assert.doesNotMatch(err.message, /internet|network/iu);
        checkNoLeak(err.message);
        return true;
      },
    );

    // 2. Auth via HTTP 401 -> names sign-in, NOT internet, zero canaries.
    const auth401Runner = runStub('auth401');
    await assert.rejects(
      checkoutPull({ ...hostFor([]), github: () => auth401Runner }, target, 'deliver'),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'code' in err && err.code === 'github_unavailable');
        assert.match(err.message, /gh auth login|signed in/iu);
        assert.doesNotMatch(err.message, /internet|network/iu);
        checkNoLeak(err.message);
        return true;
      },
    );

    // 3. Network failure (DNS / dial tcp) -> names internet/network, NOT sign-in, zero canaries.
    const netRunner = runStub('network');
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
      ['auth4', /gh auth login|signed in/iu, /internet|network/iu],
      ['network', /internet|network/iu, /gh auth login|sign-in|signed in/iu],
      ['uncertain404', /internet/iu, /RAW-STDERR-CANARY/u],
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

  // Also put a symlink on PATH pointing inside checkout -> must STILL be reported missing!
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

test('T24: existing behind-base refusals preserved on non-main default branch with 0 test starts', async (t) => {
  const { world, service, row, hostFor } = await setup(t, 'command', 'develop');
  const { work } = world;
  const startsFile = join(world.world.root, 'starts');

  // 1. Unfetched base SHA -> exit 3 base_changed.
  row.base = '1'.repeat(40);
  const unfetchedHost = hostFor([row]);
  await assert.rejects(
    deliverProject(unfetchedHost, await project(unfetchedHost, work, gitPath())),
    {
      code: 'base_changed',
    },
  );

  // 2. temrax.config.json changed on develop -> exit 3 base_changed naming develop.
  const cfgText = readFileSync(join(work, 'temrax.config.json'), 'utf8');
  row.base = world.commitOn(world.base, { 'temrax.config.json': cfgText + '\n' }, 'Config change');
  git(work, ['checkout', '--quiet', row.branch]);
  const cfgHost = hostFor([row]);
  await assert.rejects(deliverProject(cfgHost, await project(cfgHost, work, gitPath())), {
    code: 'base_changed',
    message: /configuration of develop/u,
  });

  // 3. Merge conflict on authored file -> exit 1 merge_refused (judgements: 0).
  row.base = world.commitOn(world.base, { 'src/a.ts': 'export const a = 42;\n' }, 'Conflict');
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
  row.base = overlappingBase;
  const overlapHost = hostFor([row]);
  await assert.rejects(deliverProject(overlapHost, await project(overlapHost, work, gitPath())), {
    code: 'base_changed',
    message: /overlapping changes from develop/u,
  });

  assert.equal(existsSync(startsFile), false);
  assert.equal(service.advances().length, 0);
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
