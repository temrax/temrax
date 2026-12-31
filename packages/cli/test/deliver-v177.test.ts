// V1.77 tests: early stale-base pre-check sharing `recheck.ts` across moved-path cases.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { mergeCommit } from '@temrax/vcs-github';
import { changedPaths, localEvidenceStore, recheck } from '@temrax/verify';
import { ownCheckout } from '../src/checkout-owner.ts';
import { baseImpactBeforeVerify, project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { checkedBase, installedAdapter, stepEnvironment } from '../src/verify-plan.ts';
import { journalFolder } from '../src/verify-marker.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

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
