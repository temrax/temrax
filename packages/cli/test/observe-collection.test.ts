// `temrax observe` as the collection that starts itself (REQ-OBS-016, -019, -020): the host names
// the root and the sources, every client record of the project is read whether or not its
// worktree exists, archived rollouts are read, a gate decision record binds a head whose branch is
// gone, the staleness line names what is not yet stored, and the measurement line is off unless
// asked for.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, parse } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireLock, measurementLine, type ObservationReport } from '@temrax/observer';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { run } from '../src/cli.ts';
import { observe } from '../src/observe.ts';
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
  '--root',
  project.store,
  '--delivery-pattern',
  PATTERN,
  '--router-results',
  project.runs,
  ...extra,
];
const last = (world: World) => JSON.parse(world.lines.at(-1)!) as Record<string, any>;
const reportOf = (root: string, line: Record<string, unknown>): ObservationReport =>
  JSON.parse(readFileSync(line.reportJson as string, 'utf8'));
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
  // Twin: a host that names nothing and a call outside a project write nothing anywhere.
  const before = readdirSync(world.root).sort();
  const folder = process.cwd();
  t.after(() => process.chdir(folder));
  process.chdir(world.root);
  assert.notEqual(
    await run(['observe', '--main', MAIN, '--delivery-pattern', PATTERN], world.host),
    EXIT.passed,
  );
  process.chdir(folder);
  assert.deepEqual(readdirSync(world.root).sort(), before);
  assert.ok(!existsSync(join(project.repository, '.temrax')));
});

test('a record of a removed worktree is read below a project folder and stored without a delivery', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  removeWorktree(project);
  // Without a project folder the record of a folder that is no worktree is not read.
  assert.equal(await run(args(project), world.host), EXIT.passed);
  let report = reportOf(project.store, last(world));
  assert.equal(report.run!.sources[0]!.read, 0);
  // Below a named project folder it is read and stored; no window binds it, so it is unattributed.
  assert.equal(await run(args(project, ['--project-folder', world.root]), world.host), EXIT.passed);
  report = reportOf(project.store, last(world));
  assert.equal(report.run!.sources[0]!.read, 1);
  assert.ok(report.figures.unattributed.valued >= 2);
});

test('a record collected and then deleted by the client is still in the report', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const first = reportOf(project.store, last(world));
  rmSync(transcriptOf(world, project));
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const second = reportOf(project.store, last(world));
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
  const report = reportOf(project.store, last(world));
  assert.equal(report.run!.sources.find((source) => source.adapter === 'codex-rollout')!.read, 1);
  // Twin: a Codex home named on the host replaces the user's own.
  const elsewhere = join(world.root, 'other-codex-home');
  mkdirSync(elsewhere);
  const host = {
    ...world.host,
    environment: { ...world.host.environment, [`${PREFIX}CODEX_HOMES`]: elsewhere },
  };
  assert.equal(await run(args(project), host), EXIT.passed);
  const other = reportOf(project.store, last(world));
  assert.equal(other.run!.sources.find((source) => source.adapter === 'codex-rollout')!.read, 0);
});

// A gate decision record as the launcher stores it at submit: one blob named by its digest in the
// tree of the store's tip commit.
function storeDecision(project: Observed, pullRequest: number, head: string, at = head) {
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
    base: at,
    tree: git(project.repository, null, 'rev-parse', `${at}^{tree}`),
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
  let report = reportOf(project.store, line);
  assert.equal(report.run!.routerResultsAwaitingBinding, 2);
  assert.notEqual(line.staleness.oldestUnstored, null);
  assert.match(line.stalenessLine, /oldest source record not yet stored \d{4}-/u);
  // With the record of pull request 11 at that head, the approval binds to TOY.1.
  storeDecision(project, 11, project.merged);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  line = last(world);
  report = reportOf(project.store, line);
  assert.equal(report.run!.routerResultsAwaitingBinding, 1);
  assert.equal(report.deliveries[0]!.state, 'checked');
  // A record of a pull request the main line did not merge binds nothing.
  const lone = makeWorld(t);
  const other = observed(lone, V2);
  removeWorktree(other);
  git(other.repository, null, 'branch', '-D', 'toy/one');
  storeDecision(other, 99, other.merged);
  assert.equal(await run(args(other), lone.host), EXIT.passed);
  assert.equal(reportOf(other.store, last(lone)).run!.routerResultsAwaitingBinding, 2);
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

for (const [schemaVersion, enabled, hostSwitch, expected] of [
  [7, true, 'off', true],
  [7, false, 'on', false],
  [7, undefined, 'on', false],
  [6, undefined, 'off', true],
] as const) {
  test(`observe v${schemaVersion} with project switch ${enabled} and host switch ${hostSwitch}`, async (t) => {
    const world = makeWorld(t);
    const project = observed(world, {
      schemaVersion,
      observation: { ...V2.observation, measurementLine: enabled },
    });
    const host = {
      ...world.host,
      environment: { ...world.host.environment, [`${PREFIX}MEASUREMENT_LINE`]: hostSwitch },
    };
    assert.equal(await run(args(project), host), EXIT.passed);
    assert.ok(!('measurementLine' in last(world)));
    assert.equal(await run(args(project, ['--measurement-line', 'TOY.1']), host), EXIT.passed);
    const output = last(world);
    const line = measurementLine(reportOf(project.store, output), 'TOY.1');
    assert.match(line!, /^Observer: TOY\.1 checked /u);
    assert.equal('measurementLine' in output, expected);
    if (expected) assert.equal(output.measurementLine, line);
  });
}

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
  const without = reportOf(project.store, last(world));
  storeDecision(project, 11, project.merged);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const withRecord = reportOf(project.store, last(world));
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

test('work in the same folder after the landing belongs to no outcome', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const before = reportOf(project.store, last(world));
  // The session goes on in its worktree on the day after TOY.1 landed, on the same branch.
  const transcript = transcriptOf(world, project);
  const text = readFileSync(transcript, 'utf8');
  const later = text.replaceAll('2030-01-02T', '2030-01-04T').replaceAll('example-', 'later-');
  writeFileSync(transcript, text + later);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const after = reportOf(project.store, last(world));
  const toy = (report: ObservationReport) =>
    report.deliveries.find((item) => item.delivery === 'TOY.1')!;
  assert.deepEqual(toy(after).cost, toy(before).cost);
  const loose = (report: ObservationReport) => report.figures.unattributed.valued;
  assert.equal(loose(after), loose(before) + 2);
});

test('a repository the host names as a link is refused before anything is read', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const link = join(world.root, 'linked-repository');
  symlinkSync(project.repository, link, 'junction');
  const host = {
    ...world.host,
    environment: { ...world.host.environment, TEMRAX_OBS_REPOSITORY: link },
  };
  assert.equal(
    await run(['observe', '--main', MAIN, '--delivery-pattern', PATTERN], host),
    EXIT.refused,
  );
  assert.equal(last(world).refusal, 'source_refused');
  assert.ok(!existsSync(join(project.repository, '.temrax')));
  // Twin: the real folder is read.
  const real = {
    ...world.host,
    environment: {
      ...world.host.environment,
      TEMRAX_OBS_REPOSITORY: project.repository,
      [PREFIX + 'ROOT']: project.store,
    },
  };
  assert.equal(
    await run(['observe', '--main', MAIN, '--delivery-pattern', PATTERN], real),
    EXIT.passed,
  );
});

test('a reviewed commit Git no longer knows binds through its decision record', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  // A review of a head whose objects are gone (branch deleted, objects collected).
  const gone = 'ab'.repeat(20);
  const approval = JSON.parse(readFileSync(join(project.runs, 'approve', 'result.json'), 'utf8'));
  approval.binding.candidate = gone;
  mkdirSync(join(project.runs, 'gone'));
  writeFileSync(
    join(project.runs, 'gone', 'result.json'),
    `${JSON.stringify(approval, null, 2)}\n`,
  );
  assert.equal(await run(args(project), world.host), EXIT.passed);
  assert.equal(reportOf(project.store, last(world)).run!.routerResultsAwaitingBinding, 2);
  storeDecision(project, 11, gone, project.merged);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  assert.equal(reportOf(project.store, last(world)).run!.routerResultsAwaitingBinding, 1);
});

test('a project folder that is a file system root reads the records below it', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  removeWorktree(project);
  const root = parse(world.root).root;
  assert.equal(await run(args(project, ['--project-folder', root]), world.host), EXIT.passed);
  // Every record below the root is the project's: the removed worktree's, and on a POSIX host also
  // the other fixture's, which records a folder below `/`. Without the root as project folder none.
  const report = reportOf(project.store, last(world));
  assert.ok(report.run!.sources[0]!.read >= 1);
  assert.ok(report.figures.unattributed.valued >= 2);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  assert.equal(reportOf(project.store, last(world)).run!.sources[0]!.read, 0);
});

test('the previous collection advances when a run appends nothing; a busy run counts its inbox', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  for (let index = 0; index < 3; index++)
    assert.equal(await run(args(project), world.host), EXIT.passed);
  const lines = world.lines.slice(-3).map((line) => JSON.parse(line));
  assert.equal(lines[2].appended, 0);
  assert.equal(lines[2].staleness.previousCollection, lines[1].staleness.collectedAt);
  // The journal held every event of these runs, so none of them went through the inbox again.
  assert.deepEqual(lines[2].emitted, {
    ...{ written: 0, refused: 0, failed: 0 },
    known: lines[0].emitted.written,
  });
  // A collector that holds the lock makes this run busy: what is new stays in the inbox.
  const store = join(world.root, 'empty-store');
  const stream = join(store, '.temrax', 'observation', 'operational');
  mkdirSync(stream, { recursive: true });
  const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.equal(held.status, 'acquired');
  try {
    assert.equal(await run(args({ ...project, store }), world.host), EXIT.domainBlocked);
    const busy = last(world);
    assert.equal(busy.collect, 'busy');
    const inbox = readdirSync(join(stream, 'inbox')).filter((name) => name.endsWith('.json'));
    assert.ok(inbox.length > 0);
    assert.equal(busy.staleness.pendingInbox, inbox.length);
  } finally {
    if (held.status === 'acquired') held.lease.release();
  }
});

test('a job record waiting for its result names the oldest record not yet stored', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const plain = [
    'observe',
    '--repository',
    project.repository,
    '--main',
    MAIN,
    '--root',
    project.store,
    '--delivery-pattern',
    PATTERN,
  ];
  assert.equal(await run(plain, world.host), EXIT.passed);
  assert.equal(last(world).staleness.oldestUnstored, null);
  const records = join(world.root, 'job-records');
  mkdirSync(join(records, 'job'), { recursive: true });
  writeFileSync(
    join(records, 'job', 'job-record.json'),
    readFileSync(
      new URL('../../telemetry/test/fixtures/router-job-record-v2.json', import.meta.url),
    ),
  );
  assert.equal(await run([...plain, '--router-job-records', records], world.host), EXIT.passed);
  const line = last(world);
  assert.equal(line.routerJobRecordsAwaiting, 1);
  assert.match(line.staleness.oldestUnstored, /^\d{4}-\d{2}-\d{2}T/u);
});

test('same-millisecond busy and collected observe runs write distinct reports without exit 4 or loss', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const fixed = new Date('2030-01-05T12:00:00.123Z');
  const stream = join(project.store, '.temrax', 'observation', 'operational');
  mkdirSync(stream, { recursive: true });
  const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.equal(held.status, 'acquired');
  const argv = args(project, ['--measurement-line', 'TOY.1']).slice(1);
  try {
    assert.equal(await observe(argv, world.host, { clock: () => fixed }), EXIT.domainBlocked);
  } finally {
    if (held.status === 'acquired') held.lease.release();
  }
  const busy = last(world);
  assert.equal(busy.collect, 'busy');
  assert.equal(busy.staleness.collectedAt, '2030-01-05T12:00:00.123Z');
  const busyOutput = world.output.stderr;
  assert.match(
    busyOutput,
    /still collecting results.*Run `temrax observe` again in a few minutes/u,
  );
  assert.doesNotMatch(busyOutput, /Cost per verified outcome|No session/u);
  const busyJsonBytes = readFileSync(busy.reportJson as string, 'utf8');
  const busyMdBytes = readFileSync(busy.report as string, 'utf8');

  // The collecting run starts in the exact same millisecond as the busy run; it must advance its
  // report stamp instead of throwing EEXIST (exit 4) and leave the earlier report untouched.
  assert.equal(await observe(argv, world.host, { clock: () => fixed }), EXIT.passed);
  const freshOutput = world.output.stderr.slice(busyOutput.length);
  assert.match(freshOutput, /Cost per verified outcome: .* USD/u);
  assert.doesNotMatch(freshOutput, /still collecting/u);
  const collected = last(world);
  assert.equal(collected.collect, 'collected');
  assert.notEqual(collected.reportJson, busy.reportJson);
  assert.notEqual(collected.report, busy.report);
  assert.equal(collected.staleness.collectedAt, '2030-01-05T12:00:00.124Z');
  assert.match(collected.measurementLine as string, /report 2030-01-05T12:00:00\.124Z$/u);
  assert.equal(readFileSync(busy.reportJson as string, 'utf8'), busyJsonBytes);
  assert.equal(readFileSync(busy.report as string, 'utf8'), busyMdBytes);
  const report = reportOf(project.store, collected);
  assert.equal(report.observedAt, '2030-01-05T12:00:00.124Z');
  assert.equal(report.deliveries[0]!.state, 'checked');
  assert.equal(report.deliveries[0]!.cost.valued, 3);
  assert.equal(collected.staleness.pendingInbox, 0);
});

test('two concurrent real temrax observe processes never exit 4 and lose no records', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const entry = fileURLToPath(import.meta.resolve('../src/main.ts'));
  // Sequential reference run for exact comparison of journal entries and delivery figures.
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const referenceLine = last(world);
  const referenceReport = reportOf(project.store, referenceLine);

  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith('GIT_') || key.toUpperCase().startsWith('TEMRAX_')) continue;
    if (value !== undefined) childEnv[key] = value;
  }
  childEnv.HOME = world.home;
  childEnv.USERPROFILE = world.home;
  if (world.host.environment.LOCALAPPDATA)
    childEnv.LOCALAPPDATA = world.host.environment.LOCALAPPDATA;

  const spawnObserve = (store: string) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...args({ ...project, store })], {
        cwd: project.repository,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    });

  for (let round = 0; round < 4; round++) {
    const store = join(world.root, `concurrent-store-${round}`);
    mkdirSync(store);
    const [first, second] = await Promise.all([spawnObserve(store), spawnObserve(store)]);
    for (const outcome of [first, second]) {
      assert.notEqual(outcome.code, EXIT.failed, `exit 4: ${outcome.stdout} ${outcome.stderr}`);
      assert.ok(
        outcome.code === EXIT.passed || outcome.code === EXIT.domainBlocked,
        `unexpected exit ${outcome.code}: ${outcome.stdout} ${outcome.stderr}`,
      );
    }
    const firstJson = JSON.parse(first.stdout) as Record<string, any>;
    const secondJson = JSON.parse(second.stdout) as Record<string, any>;
    for (const parsed of [firstJson, secondJson]) {
      assert.ok(
        parsed.collect === 'collected' || parsed.collect === 'busy',
        `unexpected collect status: ${JSON.stringify(parsed)}`,
      );
      assert.equal(existsSync(parsed.report as string), true);
      assert.equal(existsSync(parsed.reportJson as string), true);
      const written = reportOf(store, parsed);
      assert.equal(written.observedAt, parsed.staleness.collectedAt);
    }
    assert.notEqual(firstJson.reportJson, secondJson.reportJson);
    assert.ok(
      firstJson.collect === 'collected' || secondJson.collect === 'collected',
      'at least one concurrent observe must collect',
    );
    // Drain any inbox records written by a busy contender after the winner read the inbox.
    const followUp = await spawnObserve(store);
    assert.equal(followUp.code, EXIT.passed, `${followUp.stdout} ${followUp.stderr}`);
    const settled = JSON.parse(followUp.stdout) as Record<string, any>;
    assert.equal(settled.collect, 'collected');
    assert.equal(settled.staleness.pendingInbox, 0);
    assert.equal(settled.journalLines, referenceLine.journalLines);
    const settledReport = reportOf(store, settled);
    assert.deepEqual(settledReport.deliveries, referenceReport.deliveries);
    assert.deepEqual(settledReport.figures, referenceReport.figures);
  }
});
