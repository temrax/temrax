// `temrax observe` as the collection that starts itself (REQ-OBS-016, -019, -020): the host names
// the root and the sources, every client record of the project is read whether or not its
// worktree exists, archived rollouts are read, a gate decision record binds a head whose branch is
// gone, the staleness line names what is not yet stored, and the measurement line is off unless
// asked for.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import {
  MAIN,
  observed,
  PATTERN,
  PROMPT_CANARY,
  SESSION_CANARY,
  git,
  type Observed,
} from './support/observed.ts';
import { makeWorld, type World } from './support/world.ts';

const V2 = { schemaVersion: 2, observation: { predicate: 'merged-router-approval' } };
const PREFIX = 'TEMRAX_OBS_OBSERVATION_';

const args = (project: Observed, extra: readonly string[] = []) => [
  'observe',
  '--repository',
  project.repository,
  '--main',
  MAIN,
  '--delivery-pattern',
  PATTERN,
  '--router-results',
  project.runs,
  ...extra,
];
const last = (world: World) => JSON.parse(world.lines.at(-1)!) as Record<string, any>;
const reportOf = (root: string, line: Record<string, unknown>): ObservationReport =>
  JSON.parse(readFileSync(join(root, line.reportJson as string), 'utf8'));
const transcriptOf = (world: World, project: Observed) =>
  join(
    world.home,
    '.claude',
    'projects',
    project.worktree.replace(/[^A-Za-z0-9]/gu, '-'),
    `${SESSION_CANARY}.jsonl`,
  );
// The worktree of TOY.1 removed after the merge, as a worker removes its own.
const removeWorktree = (project: Observed) =>
  git(project.repository, null, 'worktree', 'remove', '--force', project.worktree);

test('the host names the root and the sources: a call names no folder', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const root = join(world.root, 'store');
  mkdirSync(root);
  const host = {
    ...world.host,
    environment: {
      ...world.host.environment,
      TEMRAX_OBS_REPOSITORY: project.repository,
      [`${PREFIX}ROOT`]: root,
      [`${PREFIX}ROUTER_RESULTS`]: project.runs,
    },
  };
  assert.equal(
    await run(['observe', '--main', MAIN, '--delivery-pattern', PATTERN], host),
    EXIT.passed,
  );
  const report = reportOf(root, last(world));
  assert.equal(report.run!.sources.find((source) => source.adapter === 'router-result')!.read, 3);
  assert.equal(report.deliveries[0]!.cost.valued, 3);
  assert.ok(!existsSync(join(project.repository, '.temrax')));
  // Twin: a host that names nothing and a call without the repository write nothing anywhere.
  const before = readdirSync(world.root).sort();
  assert.notEqual(
    await run(['observe', '--main', MAIN, '--delivery-pattern', PATTERN], world.host),
    EXIT.passed,
  );
  assert.deepEqual(readdirSync(world.root).sort(), before);
  assert.ok(!existsSync(join(project.repository, '.temrax')));
});

test('a record of a removed worktree is read below a project folder and stored without a delivery', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  removeWorktree(project);
  // Without a project folder the record of a folder that is no worktree is not read.
  assert.equal(await run(args(project), world.host), EXIT.passed);
  let report = reportOf(project.repository, last(world));
  assert.equal(report.run!.sources[0]!.read, 0);
  // Below a named project folder it is read and stored; no window binds it, so it is unattributed.
  assert.equal(await run(args(project, ['--project-folder', world.root]), world.host), EXIT.passed);
  report = reportOf(project.repository, last(world));
  assert.equal(report.run!.sources[0]!.read, 1);
  assert.ok(report.figures.unattributed.valued >= 2);
});

test('a record collected and then deleted by the client is still in the report', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const first = reportOf(project.repository, last(world));
  rmSync(transcriptOf(world, project));
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const second = reportOf(project.repository, last(world));
  assert.equal(second.run!.sources[0]!.read, 0);
  assert.equal(second.deliveries[0]!.cost.valued, first.deliveries[0]!.cost.valued);
  assert.equal(second.deliveries[0]!.cost.maxUsd, first.deliveries[0]!.cost.maxUsd);
});

test('a rollout Codex moved to archived sessions is read like one in sessions', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const sessions = join(world.home, '.codex', 'sessions');
  const archived = join(world.home, '.codex', 'archived_sessions');
  renameSync(sessions, archived);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const report = reportOf(project.repository, last(world));
  assert.equal(report.run!.sources.find((source) => source.adapter === 'codex-rollout')!.read, 1);
  // Twin: a Codex home named on the host replaces the user's own.
  const elsewhere = join(world.root, 'other-codex-home');
  mkdirSync(elsewhere);
  const host = {
    ...world.host,
    environment: { ...world.host.environment, [`${PREFIX}CODEX_HOMES`]: elsewhere },
  };
  assert.equal(await run(args(project), host), EXIT.passed);
  const other = reportOf(project.repository, last(world));
  assert.equal(other.run!.sources.find((source) => source.adapter === 'codex-rollout')!.read, 0);
});

// A gate decision record as the launcher stores it at submit: one blob named by its digest in the
// tree of the store's tip commit.
function storeDecision(project: Observed, pullRequest: number, head: string) {
  const template = JSON.parse(
    readFileSync(
      new URL('../../schema/test/fixtures/governance-v1/gate-decision.json', import.meta.url),
      'utf8',
    ),
  );
  template.subject = {
    ...template.subject,
    pullRequest,
    head,
    base: head,
    tree: git(project.repository, null, 'rev-parse', `${head}^{tree}`),
  };
  const text = JSON.stringify(template);
  const digest = createHash('sha256').update(text, 'utf8').digest('hex');
  const run = (args: string[], input?: string) =>
    execFileSync(testGit, args, { cwd: project.repository, input, encoding: 'utf8' }).trim();
  const blob = run(['hash-object', '-w', '--stdin'], text);
  const tree = run(['mktree'], `100644 blob ${blob}\t${digest}\n`);
  const commit = run([
    '-c',
    'user.name=toy',
    '-c',
    'user.email=toy@example.invalid',
    'commit-tree',
    tree,
    '-m',
    'toy decision',
  ]);
  run(['update-ref', 'refs/temrax/decisions', commit]);
}

test('a gate decision record binds a reviewed head whose branch was deleted', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  removeWorktree(project);
  git(project.repository, null, 'branch', '-D', 'toy/one');
  // Without the record the approval of TOY.1's head waits beside the open line's review.
  assert.equal(await run(args(project), world.host), EXIT.passed);
  let line = last(world);
  let report = reportOf(project.repository, line);
  assert.equal(report.run!.routerResultsAwaitingBinding, 2);
  assert.notEqual(line.staleness.oldestUnstored, null);
  assert.match(line.stalenessLine, /oldest source record not yet stored \d{4}-/u);
  // With the record of pull request 11 at that head, the approval binds to TOY.1.
  storeDecision(project, 11, project.merged);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  line = last(world);
  report = reportOf(project.repository, line);
  assert.equal(report.run!.routerResultsAwaitingBinding, 1);
  assert.equal(report.deliveries[0]!.state, 'checked');
  // A record of a pull request the main line did not merge binds nothing.
  const lone = makeWorld(t);
  const other = observed(lone, V2);
  removeWorktree(other);
  git(other.repository, null, 'branch', '-D', 'toy/one');
  storeDecision(other, 99, other.merged);
  assert.equal(await run(args(other), lone.host), EXIT.passed);
  assert.equal(reportOf(other.repository, last(lone)).run!.routerResultsAwaitingBinding, 2);
});

test('the staleness line names the collection before; the measurement line is off unless asked', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const first = last(world);
  assert.equal(first.staleness.previousCollection, null);
  assert.equal(first.staleness.pendingInbox, 0);
  assert.ok(!('measurementLine' in first));
  assert.equal(await run(args(project, ['--measurement-line', 'TOY.1']), world.host), EXIT.passed);
  const second = last(world);
  assert.equal(typeof second.staleness.previousCollection, 'string');
  assert.match(
    second.stalenessLine,
    /^observation collected \S+; previous collection \S+; inbox pending 0;/u,
  );
  const measured = second.measurementLine as string;
  assert.match(measured, /^Observer: TOY\.1 checked · cost /u);
  assert.match(measured, / · coverage (complete|incomplete)/u);
  // Claim 20: figures, states and identifiers only.
  for (const canary of [PROMPT_CANARY, SESSION_CANARY, project.worktree, world.root])
    assert.ok(!measured.includes(canary), canary);
  // A delivery the report does not hold has no line.
  assert.equal(await run(args(project, ['--measurement-line', 'TOY.9']), world.host), EXIT.passed);
  assert.equal(last(world).measurementLine, null);
});

test('a head the queue landed on a moved base binds its window and review through its decision record', async (t) => {
  // TOY.1 lands on a main line that moved after the line branched: the squash commit's tree holds a
  // file the head never held, so no tree of the main line equals a head the worktree held.
  const landed = (world: World) => {
    const project = observed(world, V2);
    git(project.repository, null, 'reset', '--quiet', '--hard', 'HEAD~1');
    git(project.repository, null, 'config', 'user.name', 'toy');
    git(project.repository, null, 'config', 'user.email', 'toy@example.invalid');
    writeFileSync(join(project.repository, 'moved.txt'), 'moved\n');
    git(project.repository, null, 'add', '--', 'moved.txt');
    git(
      project.repository,
      '2030-01-02T23:00:00Z',
      'commit',
      '--quiet',
      '--no-gpg-sign',
      '-m',
      'base moved',
    );
    execFileSync(testGit, ['-C', project.repository, 'merge', '--squash', '--quiet', 'toy/one']);
    execFileSync(
      testGit,
      [
        '-C',
        project.repository,
        'commit',
        '--quiet',
        '--no-gpg-sign',
        '--allow-empty',
        '-m',
        'TOY.1 One thing (#11)',
      ],
      {
        env: {
          ...process.env,
          GIT_COMMITTER_DATE: '2030-01-03T00:00:00Z',
          GIT_AUTHOR_DATE: '2030-01-03T00:00:00Z',
        },
      },
    );
    return project;
  };
  const world = makeWorld(t);
  const project = landed(world);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const without = reportOf(project.repository, last(world));
  storeDecision(project, 11, project.merged);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const withRecord = reportOf(project.repository, last(world));
  const toy = (report: ObservationReport) =>
    report.deliveries.find((item) => item.delivery === 'TOY.1')!;
  // Without the record no window binds the session and the review waits; with it both bind.
  assert.deepEqual(
    [without.run!.sessions.placed, without.run!.routerResultsAwaitingBinding],
    [0, 2],
  );
  assert.deepEqual(
    [withRecord.run!.sessions.placed, withRecord.run!.routerResultsAwaitingBinding],
    [2, 1],
  );
  assert.ok(toy(withRecord).cost.valued > toy(without).cost.valued);
});
