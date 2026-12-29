import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { type ObservationReport } from '@temrax/observer';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { SOURCE_OPTIONS, observedProject } from '../src/observe.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import { costModel } from '../src/ui/cost-model.ts';
import { git } from './support/observed.ts';
import { store } from './support/timing-pull.ts';
import { makeWorld } from './support/world.ts';

const MAIN = 'refs/heads/main';
const DAY_MS = 24 * 60 * 60 * 1000;
const dayAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);

const put = (file: string, content: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

test('observe and ui keep both verified landings of one session 110 days apart without any option', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'observe-full-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repository = join(root, 'project');
  const home = join(root, 'home');
  const obs = join(root, 'obs');
  mkdirSync(repository);
  mkdirSync(home);
  mkdirSync(join(root, 'local'));
  mkdirSync(obs);

  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  git(repository, null, 'config', 'remote.origin.url', 'https://github.com/toy-org/toy-repo.git');
  put(join(repository, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(repository, `${dayAgo(200)}T00:00:00Z`, 'add', '--', 'temrax.config.json');
  git(repository, `${dayAgo(200)}T00:00:00Z`, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Start');

  const worktree = join(root, 'work');
  git(
    repository,
    `${dayAgo(120)}T02:59:00Z`,
    'worktree',
    'add',
    '--quiet',
    '-b',
    'change-1',
    worktree,
    'main',
  );
  const worktreeReal = realpathSync.native(worktree);

  const decisions: string[] = [];
  const makeDecision = (pullRequest: number, base: string, head: string, tree: string) => {
    const record = fixtureObject('decision-212.json');
    Object.assign(record, {
      decision: 'merge',
      effectLevel: 'required',
      disclosures: [],
      reasons: [],
      subject: { repository: 'toy-org/toy-repo', pullRequest, base, head, tree },
    });
    record.required.assignments = [];
    record.inputs.verify = 'd'.repeat(64);
    decisions.push(
      canonicalGovernanceText(parseGovernanceRecord(JSON.stringify(record), 'gate-decision')),
    );
  };

  // Landing #1: 120 days ago.
  const d1 = dayAgo(120);
  const base1 = git(repository, null, 'rev-parse', 'main');
  put(join(worktree, 'f1.txt'), 'first\n');
  git(worktree, `${d1}T03:00:10Z`, 'add', '-A');
  git(worktree, `${d1}T03:00:10Z`, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Work 1');
  const head1 = git(worktree, null, 'rev-parse', 'HEAD');
  const tree1 = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
  git(repository, `${d1}T03:00:30Z`, 'merge', '--squash', '--quiet', 'change-1');
  git(repository, `${d1}T03:00:30Z`, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Change 1 (#1)');
  makeDecision(1, base1, head1, tree1);

  // Landing #2: 10 days ago (110 days after #1), same worktree & same session.
  const d2 = dayAgo(10);
  const base2 = git(repository, null, 'rev-parse', 'main');
  git(worktree, `${d2}T02:59:00Z`, 'checkout', '--quiet', '-b', 'change-2', 'main');
  put(join(worktree, 'f2.txt'), 'second\n');
  git(worktree, `${d2}T03:00:10Z`, 'add', '-A');
  git(worktree, `${d2}T03:00:10Z`, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Work 2');
  const head2 = git(worktree, null, 'rev-parse', 'HEAD');
  const tree2 = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
  git(repository, `${d2}T03:00:30Z`, 'merge', '--squash', '--quiet', 'change-2');
  git(repository, `${d2}T03:00:30Z`, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Change 2 (#2)');
  git(worktree, `${d2}T03:10:00Z`, 'checkout', '--quiet', '--detach', 'main');
  makeDecision(2, base2, head2, tree2);
  store(repository, 'decisions', decisions, `${d2}T03:00:20Z`);

  // One Claude session containing usage for both #1 (120 days ago) and #2 (10 days ago).
  const fixture = readFileSync(
    new URL('../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
    'utf8',
  );
  const sessionId = '0e1d2c3b-4a59-4687-9a5b-6c7d8e9f0a99';
  const part1 = fixture
    .replaceAll('example-session-1', sessionId)
    .replaceAll('example-message-', 'msg-1-')
    .replaceAll('example-request-', 'req-1-')
    .replaceAll('example-model-a', 'claude-haiku-5-5')
    .replaceAll('"output_tokens":40,', '"output_tokens":400000,')
    .replaceAll('2030-01-02T', `${d1}T`)
    .replaceAll('"/work/example-project"', JSON.stringify(worktreeReal));
  const part2 = fixture
    .replaceAll('example-session-1', sessionId)
    .replaceAll('example-message-', 'msg-2-')
    .replaceAll('example-request-', 'req-2-')
    .replaceAll('example-model-a', 'claude-haiku-5-5')
    .replaceAll('"output_tokens":40,', '"output_tokens":400000,')
    .replaceAll('2030-01-02T', `${d2}T`)
    .replaceAll('"/work/example-project"', JSON.stringify(worktreeReal));
  put(
    join(
      home,
      '.claude',
      'projects',
      worktreeReal.replace(/[^A-Za-z0-9]/gu, '-'),
      `${sessionId}.jsonl`,
    ),
    `${part1.trimEnd()}\n${part2.trimEnd()}\n`,
  );

  const lines: string[] = [];
  const host = {
    platform: process.platform,
    home,
    node: process.execPath,
    environment: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      LOCALAPPDATA: join(root, 'local'),
    },
    transport: () => {
      throw new Error('no network');
    },
    write: (line: string) => lines.push(line),
    output: () => undefined,
    execution: () => {
      throw new Error('none');
    },
    wslExecution: () => {
      throw new Error('none');
    },
    wslShell: async () => ({ code: null, stdout: '' }),
  };

  // Default call without any history option reads both landings and attributes cost to each.
  const exit = await run(
    ['observe', '--repository', repository, '--main', MAIN, '--root', obs],
    host as never,
  );
  assert.equal(exit, EXIT.passed);
  const line = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
  assert.equal(line.deliveries, 2);
  assert.deepEqual(line.proofs, { verified: 0, open: 0, earlier: 2 });
  assert.equal(line.historyWindow, undefined);
  const report = JSON.parse(readFileSync(line.reportJson as string, 'utf8')) as ObservationReport;
  assert.deepEqual(report.deliveries.map((item) => item.delivery).sort(), ['1', '2']);
  for (const item of report.deliveries) {
    assert.equal(item.state, 'checked');
    assert.ok(Number(item.cost.maxUsd ?? 0) > 0, `expected cost on delivery ${item.delivery}`);
  }
  assert.equal(report.figures.costPerCheckedDelivery.deliveries, 2);
  assert.ok(Number(report.figures.costPerCheckedDelivery.perDelivery?.maxUsd ?? 0) > 0);
  assert.equal(report.figures.fullCostPerSuccessfulDelivery.deliveries, 2);
  assert.ok(Number(report.figures.fullCostPerSuccessfulDelivery.perDelivery?.maxUsd ?? 0) > 0);

  // Removed --all-history option is refused cleanly.
  const unknownExit = await run(
    ['observe', '--repository', repository, '--main', MAIN, '--root', obs, '--all-history'],
    host as never,
  );
  assert.equal(unknownExit, EXIT.refused);

  // UI without any history option keeps both outcomes from before the first proof.
  const options = parseOptions(
    ['--repository', repository, '--main', MAIN, '--root', obs],
    SOURCE_OPTIONS,
  );
  const opened = await (await observedProject(host as never, options)).open();
  const view = await opened.stored();
  assert.ok(view !== null);
  const model = costModel(view);
  assert.deepEqual(
    model.outcomes
      .map((item): readonly [string, string] => [item.id, item.state])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
    [
      ['1', 'earlier'],
      ['2', 'earlier'],
    ],
  );
});

test('observe keeps landings behind an old-dated commit without any option', async (t) => {
  const world = makeWorld(t, {
    config: { schemaVersion: 2, observation: { predicate: 'merged-router-approval' } },
  });
  const repo = world.repository;
  const storeRoot = join(world.root, 'store');
  mkdirSync(storeRoot, { recursive: true });

  git(repo, `${dayAgo(240)}T00:00:00Z`, 'commit', '--amend', '--no-edit');
  writeFileSync(join(repo, 'first.txt'), 'first\n');
  git(repo, `${dayAgo(150)}T00:00:00Z`, 'add', 'first.txt');
  git(repo, `${dayAgo(150)}T00:00:00Z`, 'commit', '-m', 'First change (#10)');

  writeFileSync(join(repo, 'backdated.txt'), 'backdated\n');
  git(repo, `${dayAgo(320)}T00:00:00Z`, 'add', 'backdated.txt');
  git(repo, `${dayAgo(320)}T00:00:00Z`, 'commit', '-m', 'Backdated change (#15)');

  writeFileSync(join(repo, 'recent.txt'), 'recent\n');
  git(repo, `${dayAgo(5)}T00:00:00Z`, 'add', 'recent.txt');
  git(repo, `${dayAgo(5)}T00:00:00Z`, 'commit', '-m', 'Recent change (#20)');

  const exit = await run(
    ['observe', '--repository', repo, '--main', MAIN, '--root', storeRoot],
    world.host,
  );
  assert.equal(exit, EXIT.passed);
  const line = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
  assert.equal(line.deliveries, 3);
  const report = JSON.parse(readFileSync(line.reportJson as string, 'utf8')) as ObservationReport;
  assert.deepEqual(report.deliveries.map((item) => item.delivery).sort(), ['10', '15', '20']);
});
