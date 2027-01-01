// `temrax observe` end to end on an invented project (REQ-CORE-005, REQ-PROD-002): standalone, no
// router and no network; telemetry, Git records, journal, analysis and report wired in the entry
// layer; writes only below the observation namespace; version 1 and 2 configurations; claim 8 at
// the command's input boundary; evaluation runs kept out of the operational report (REQ-OBS-012).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import { observationDefaults } from '@temrax/core/observation';
import {
  fileDestination,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import {
  readTelemetryRecord,
  routerProbeGateSource,
  routerResultSource,
  verifyResultSource,
} from '@temrax/telemetry';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { eventsOf } from '../../telemetry/test/support.ts';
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

function args(project: Observed, extra: readonly string[] = []): string[] {
  return [
    'observe',
    '--repository',
    project.repository,
    '--main',
    MAIN,
    ...(extra.includes('--root') ? [] : ['--root', project.store]),
    '--delivery-pattern',
    PATTERN,
    '--router-results',
    project.runs,
    '--expect',
    'claude-transcript',
    '--expect',
    'router-result',
    ...extra,
  ];
}

const last = (world: World) => JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
const reportOf = (_root: string, line: Record<string, unknown>): ObservationReport =>
  JSON.parse(readFileSync(line.reportJson as string, 'utf8'));

function namespaceFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (folder: string) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else found.push(path);
    }
  };
  walk(join(root, '.temrax'));
  return found;
}

test('collection records all changed groups once per landing, including an unregistered one', async (t) => {
  const world = makeWorld(t, { config: V2 });
  const root = world.repository;
  const observe = async () => {
    assert.equal(
      await run(
        [
          'observe',
          '--repository',
          root,
          '--main',
          MAIN,
          '--root',
          world.root,
          '--delivery-pattern',
          PATTERN,
        ],
        world.host,
      ),
      EXIT.passed,
    );
    const line = last(world);
    return { appended: line.appended, report: reportOf(world.root, line) };
  };
  function land(n: number, title: string, files: string[]) {
    for (const file of files) writeFileSync(join(root, file), `example ${n}\n`);
    git(root, null, 'add', '--', ...files);
    git(root, `2030-01-0${n}T10:00:00Z`, 'commit', '-m', title);
    return git(root, null, 'rev-parse', MAIN);
  }
  const subject = (name: string, n: number) => `${name} Example (#${n})`;
  land(1, subject('TOY.1', 1), ['first.txt']);
  land(2, 'ordinary commit', ['AGENTS.md']);
  land(3, subject('TOY.2', 2), ['second.txt']);
  const change = land(4, subject('TOY.3', 3), ['AGENTS.md', 'temrax.pin.json']);
  land(5, subject('TOY.4', 4), ['last.txt']);
  const emit = async (...args: string[]) => {
    assert.equal(
      await run(
        ['observe', 'emit', '--repository', root, '--main', MAIN, '--root', world.root, ...args],
        world.host,
      ),
      EXIT.passed,
    );
  };
  await emit('--kind', 'mark', '--name', 'trial', '--at', '2030-01-03T12:00:00Z');
  for (const delivery of ['TOY.1', 'TOY.2', 'TOY.3', 'TOY.4'])
    await emit('--kind', 'size', '--size', 'S', '--delivery', delivery);
  const first = await observe();
  assert.equal(first.appended, 6);
  const { windows } = first.report.processComparisons;
  assert.equal(windows.length, 2);
  assert.deepEqual(windows[0]!.boundary, {
    kind: 'change',
    commit: change,
    groups: ['pin', 'rules'],
    at: '2030-01-04T10:00:00.000Z',
  });
  assert.deepEqual(windows[0]!.before.deliveries, ['TOY.1', 'TOY.2']);
  assert.deepEqual(windows[0]!.after.deliveries, ['TOY.4']);
  assert.deepEqual(windows[1]!.after.deliveries, ['TOY.3', 'TOY.4']);
  const again = await observe();
  assert.equal(again.appended, 0);
  assert.deepEqual(again.report.processComparisons, first.report.processComparisons);
  const unregistered = land(6, subject('other', 5), ['AGENTS.md']);
  const next = await observe();
  assert.equal(next.appended, 1);
  assert.deepEqual(next.report.processComparisons.windows[1]!.boundary, {
    kind: 'change',
    commit: unregistered,
    groups: ['rules'],
    at: '2030-01-06T10:00:00.000Z',
  });
  assert.equal(next.report.run!.merges.unregistered, 1);
  const destination = fileDestination(streamLayout(world.root, observationDefaults, 'operational'));
  const journal = await readJournal(destination);
  const changes = journal.entries.filter(({ event }) => event.source.adapter === 'process-change');
  assert.equal(changes.length, 2);
  assert.doesNotMatch(JSON.stringify(changes), /AGENTS|temrax\.pin|Example/u);
});

test('a long unregistered history cannot consume the budget for the reported deliveries', async (t) => {
  const world = makeWorld(t, { config: V2 });
  const root = world.repository;
  const target = ['--repository', root, '--root', world.root, '--main', MAIN];
  const observe = async () => {
    const args = ['observe', ...target, '--delivery-pattern', PATTERN];
    assert.equal(await run(args, world.host), EXIT.passed);
    return reportOf(world.root, last(world));
  };

  // Build a real first-parent line in one Git call per batch. Each unregistered pull
  // changes rules, so even reading just the last one before adoption would be visible.
  let number = 0;
  const start = Date.parse('2030-01-01T00:00:00Z') / 1000;
  function land(names: string[]) {
    const parent = git(root, null, 'rev-parse', MAIN);
    const input = names.map((name, index) => {
      const id = ++number;
      const subject = `${name} Example (#${id})`;
      const path = name === 'other' ? 'AGENTS.md' : 'work.txt';
      return [
        `commit ${MAIN}`,
        `committer Toy <toy@example.invalid> ${start + id} +0000`,
        `data ${subject.length}`,
        subject,
        ...(index === 0 ? [`from ${parent}`] : []),
        `M 100644 inline ${path}`,
        `data ${String(id).length}`,
        String(id),
        '',
      ].join('\n');
    });
    execFileSync(testGit, ['fast-import', '--quiet'], {
      cwd: root,
      input: input.join('\n'),
      env: {
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      windowsHide: true,
    });
  }
  const older = Array<string>(1000).fill('other');
  const before = ['TOY.1', 'TOY.2', 'TOY.3', 'TOY.4', 'TOY.5'];
  const after = ['TOY.6', 'TOY.7', 'TOY.8', 'TOY.9', 'TOY.10'];
  land([...older, ...before, 'other', ...after]);
  const change = git(root, null, 'rev-parse', `${MAIN}~5`);
  const at = new Date((start + older.length + before.length + 1) * 1000).toISOString();
  async function emit(...args: string[]) {
    assert.equal(await run(['observe', 'emit', ...target, ...args], world.host), EXIT.passed);
  }
  await emit('--kind', 'mark', '--name', 'trial', '--at', at);
  for (const delivery of [...before, ...after])
    await emit('--kind', 'size', '--size', 'M', '--delivery', delivery);

  // Each revision costs at least one clock check. A thousand would exceed five seconds.
  let elapsed = 0;
  t.mock.method(performance, 'now', () => (elapsed += 10));
  const report = await observe();
  assert.ok(elapsed < 5000);
  assert.equal(report.run!.merges.unregistered, older.length + 1);
  const { windows } = report.processComparisons;
  assert.deepEqual(
    windows.map((window) => window.boundary),
    [
      { kind: 'change', commit: change, groups: ['rules'], at },
      { kind: 'mark', name: 'trial', at },
    ],
  );
  for (const window of windows) {
    assert.deepEqual(window.before.deliveries, before);
    assert.deepEqual(window.after.deliveries, after);
  }
  assert.deepEqual(report.deliveries[0]!.process.size, { files: 1, additions: 1, deletions: 0 });
  assert.ok(report.deliveries.every((item) => item.process.atMerge !== null));

  // The same cost after the last delivery can exhaust the remaining time, without
  // discarding any of the delivery facts or the comparison already established.
  land(older);
  const slow = await observe();
  assert.equal(slow.run!.sources.find((source) => source.adapter === 'process-change')!.refused, 1);
  assert.deepEqual(slow.deliveries, report.deliveries);
  assert.deepEqual(slow.processComparisons, report.processComparisons);
});

test('observe journals the project and writes its report below the namespace only', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const before = {
    repository: project.files(project.repository),
    home: world.listing(world.home),
    runs: world.listing(project.runs),
  };
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const line = last(world);
  assert.deepEqual(
    [line.command, line.exit, line.stream, line.collect],
    ['observe', 0, 'operational', 'collected'],
  );
  assert.ok(isAbsolute(line.report as string), String(line.report));
  assert.ok(isAbsolute(line.reportJson as string), String(line.reportJson));
  assert.ok(existsSync(line.report as string), String(line.report));
  const relativeJson = relative(project.store, line.reportJson as string).replaceAll('\\', '/');
  assert.match(relativeJson, /^\.temrax\/observation\/operational\/reports\/\d{8}T\d{9}Z\.json$/u);
  assert.equal(line.report, join(project.store, relativeJson.replace(/\.json$/u, '.md')));
  const report = reportOf(project.store, line);
  assert.equal(report.stream, 'operational');
  assert.deepEqual(report.run!.sources, [
    { adapter: 'claude-transcript', read: 1, refused: 0, lines: 3, outside: 0, outsideMembers: [] },
    { adapter: 'codex-rollout', read: 1, refused: 0, lines: 8, outside: 0, outsideMembers: [] },
    { adapter: 'router-result', read: 3, refused: 0, lines: 0, outside: 0, outsideMembers: [] },
  ]);
  assert.deepEqual(report.run!.sessions, { placed: 2, unplaced: 0 });
  assert.deepEqual(report.run!.merges, { delivered: 1, unregistered: 0 });
  assert.equal(report.run!.routerResultsAwaitingBinding, 1);
  // TOY.1 is checked by the interim predicate the version 2 configuration names: merged, and the
  // approval of its reviewed head is bound to it through Git.
  const [toy] = report.deliveries;
  assert.deepEqual([toy!.delivery, toy!.state, toy!.origin.link], ['TOY.1', 'checked', 'unknown']);
  assert.deepEqual(toy!.coverage.sources, { 'claude-transcript': true, 'router-result': true });
  // The two transcript messages and the router attempt are valued; the rollout's model is unlisted.
  assert.equal(toy!.cost.valued, 3);
  assert.deepEqual(toy!.cost.gaps, { model_not_in_catalog: 2 });
  assert.equal(report.figures.costPerCheckedDelivery.deliveries, 1);
  assert.equal(report.figures.costPerCheckedDelivery.state, 'partial');
  const gaps = report.gaps.map((gap) => [gap.id, gap.adapter ?? null, gap.key ?? null]);
  for (const expected of [
    ['probe_gate_cost', 'router-probe-gate', 'cost/missing_cost'],
    ['source_gap', 'router-result', 'source/unknown_format_version'],
    ['model_not_in_catalog', null, 'example-model-b'],
    ['router_results_awaiting_binding', null, null],
  ])
    assert.ok(
      gaps.some((gap) => JSON.stringify(gap) === JSON.stringify(expected)),
      JSON.stringify(expected),
    );
  // One probe gate (the approval's Codex CLI attempt); the approval's Agents API attempt has no
  // usage and no cost; the Codex CLI attempt's amount paid is unknown on the subscription; the
  // result of another format is one gap of the result source only; the result awaiting its binding
  // is not journaled.
  const router = (key: string, records: number) => ({
    id: 'source_gap',
    adapter: 'router-result',
    key,
    records,
  });
  assert.deepEqual(
    report.gaps.filter((gap) => gap.adapter !== undefined && gap.adapter.startsWith('router-')),
    [
      router('usage/missing_usage', 1),
      router('cost/missing_cost', 2),
      { id: 'probe_gate_cost', adapter: 'router-probe-gate', key: 'cost/missing_cost', records: 1 },
      router('source/unknown_format_version', 1),
    ],
  );
  // Nothing outside the namespace changed: the project, the home with its telemetry, the results.
  assert.deepEqual(project.files(project.repository), before.repository);
  assert.deepEqual(world.listing(world.home), before.home);
  assert.deepEqual(world.listing(project.runs), before.runs);
  // No raw session id, prompt, folder or other path in any written byte.
  for (const file of namespaceFiles(project.store)) {
    const text = readFileSync(file, 'utf8');
    for (const canary of [
      SESSION_CANARY,
      PROMPT_CANARY,
      'example-thread-1',
      '/work/example-project',
      world.root,
      JSON.stringify(world.root).slice(1, -1),
      project.worktree,
    ])
      assert.ok(!text.includes(canary), `${canary} in ${file}`);
  }
});

test('a second run appends nothing new and reports the same figures', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  await run(args(project), world.host);
  const first = reportOf(project.store, last(world));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const line = last(world);
  assert.equal(line.appended, 0);
  const second = reportOf(project.store, line);
  assert.deepEqual(second.figures, first.figures);
  assert.deepEqual(second.deliveries, first.deliveries);
});

test('a version 1 configuration works with the documented defaults and stays unchanged', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 1 });
  const config = readFileSync(join(project.repository, 'temrax.config.json'));
  assert.equal(await run(args(project), world.host), EXIT.passed);
  assert.deepEqual(readFileSync(join(project.repository, 'temrax.config.json')), config);
  const report = reportOf(project.store, last(world));
  // The default predicate asks for a verification record the project does not have.
  assert.deepEqual(
    [report.deliveries[0]!.state, report.deliveries[0]!.reasons],
    ['not_checked', ['verification_missing']],
  );
  assert.equal(report.figures.costPerCheckedDelivery.state, 'unknown');
  assert.ok(existsSync(join(project.store, '.temrax', 'observation', 'operational', 'journal')));
});

test('a version 2 configuration names the namespace and the destination', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, {
    schemaVersion: 2,
    observation: { namespace: 'toy-watch', destination: 'git-ref', predicate: 'default' },
  });
  assert.equal(await run(args(project), world.host), EXIT.passed);
  assert.ok(isAbsolute(last(world).report as string));
  assert.ok(isAbsolute(last(world).reportJson as string));
  const relativeJson = relative(project.store, last(world).reportJson as string).replaceAll(
    '\\',
    '/',
  );
  assert.match(relativeJson, /^\.temrax\/toy-watch\/operational\/reports\/\d{8}T\d{9}Z\.json$/u);
  assert.equal(last(world).report, join(project.store, relativeJson.replace(/\.json$/u, '.md')));
  const refs = execFileSync(testGit, ['for-each-ref', '--format=%(refname)', 'refs/temrax'], {
    cwd: project.repository,
    encoding: 'utf8',
  });
  assert.deepEqual(refs.split('\n'), ['refs/temrax/toy-watch/operational/journal', '']);
  assert.ok(!existsSync(join(project.store, '.temrax', 'toy-watch', 'operational', 'journal')));
});

test('an evaluation run is absent from the operational report', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  assert.equal(await run(args(project, ['--stream', 'evaluation']), world.host), EXIT.passed);
  const evaluation = reportOf(project.store, last(world));
  assert.equal(evaluation.stream, 'evaluation');
  assert.equal(evaluation.deliveries[0]!.state, 'checked');
  // The operational run reads no router results: no approval reaches it from the evaluation run.
  const operational = args(project).filter(
    (value, index, all) => value !== '--router-results' && all[index - 1] !== '--router-results',
  );
  assert.equal(await run(operational, world.host), EXIT.passed);
  const report = reportOf(project.store, last(world));
  assert.equal(report.stream, 'operational');
  assert.equal(report.journal.otherStreamEntries, 0);
  assert.deepEqual(
    [report.deliveries[0]!.state, report.deliveries[0]!.reasons],
    ['not_checked', ['pinned_approval_missing']],
  );
  assert.ok(!report.gaps.some((gap) => gap.id === 'probe_gate_cost'));
});

test('claim 8 at the input boundary: each invalid line or configuration is refused, nothing written', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const refusals: [readonly string[], string][] = [
    [['observe', '--repository', project.repository, 'extra'], 'invalid_option'],
    [['observe', '--repository', project.repository, '--shell', 'x'], 'invalid_option'],
    [['observe', `--repository=${project.repository}`], 'invalid_option'],
    [
      [
        'observe',
        '--repository',
        project.repository,
        '--root',
        project.repository,
        '--root',
        project.repository,
      ],
      'invalid_option',
    ],
    [['observe', '--repository', 'relative/folder'], 'invalid_option'],
    [args(project, ['--stream', 'bench']), 'invalid_option'],
    [[...args(project).slice(0, 3), '--main', 'HEAD'], 'invalid_option'],
    // The package list is no longer read: the option it had is unknown.
    [[...args(project), '--registry', 'docs/delivery/packages.md'], 'invalid_option'],
    [[...args(project).slice(0, 5), '--delivery-pattern', '(unclosed'], 'invalid_option'],
    [[...args(project), '--expect', 'Not_An_Adapter'], 'invalid_option'],
    [[...args(project), '--expect', 'router-result'], 'invalid_option'],
    [[...args(project), '--router-results', join(world.root, 'missing')], 'source_missing'],
    [[...args(project), '--config-dir', join(world.root, 'missing')], 'config_refused'],
  ];
  for (const [argv, code] of refusals) {
    assert.equal(await run(argv, world.host), EXIT.refused, argv.join(' '));
    assert.equal(last(world).refusal, code, argv.join(' '));
    if (argv.includes('--config-dir')) {
      assert.match(
        String(last(world).message),
        /^Could not find temrax\.config\.json in --config-dir \(source_unavailable(?:, project)?\)\. Check the folder path, or omit --config-dir to use the default branch\.$/u,
      );
    }
    assert.ok(!existsSync(join(project.repository, '.temrax')), argv.join(' '));
  }
  const configs: [unknown, string, string?][] = [
    [
      { schemaVersion: 2, observation: { freeText: 'yes' } },
      'config_refused',
      'observation.freeText must have type boolean (got string of length 3).',
    ],
    [
      { schemaVersion: 2, observation: { tracking: true } },
      'config_refused',
      'observation.tracking is an unknown key.',
    ],
    [{ schemaVersion: 12 }, 'config_refused'],
    [{ schemaVersion: 2, observation: { predicate: 'invented-predicate' } }, 'predicate_unknown'],
  ];
  for (const [index, [config, code, explanation]] of configs.entries()) {
    const directory = join(world.root, `config-${index}`);
    mkdirSync(directory);
    writeFileSync(join(directory, 'temrax.config.json'), JSON.stringify(config));
    assert.equal(
      await run([...args(project), '--config-dir', directory], world.host),
      EXIT.refused,
    );
    assert.equal(last(world).refusal, code, JSON.stringify(config));
    if (explanation) {
      assert.equal(
        last(world).message,
        'Could not read temrax.config.json from --config-dir (invalid_document, project). Check the file syntax and settings, or omit --config-dir to use the default branch. ' +
          explanation,
      );
    } else if (code === 'config_refused') {
      assert.match(
        String(last(world).message),
        /^Could not read temrax\.config\.json from --config-dir: unsupported_version(?: \([^)]+\))?\. Upgrade Temrax to the version this configuration uses, or check the configuration in --config-dir\.$/u,
      );
    }
    assert.ok(!existsSync(join(project.repository, '.temrax')));
  }
  // Without --config-dir, missing or malformed default-branch configuration points to the branch.
  const noConfigRepo = join(world.root, 'no-config-branch');
  mkdirSync(noConfigRepo);
  git(noConfigRepo, null, 'init', '--quiet', '--initial-branch', 'main');
  writeFileSync(join(noConfigRepo, 'README.md'), 'hello\n');
  git(noConfigRepo, null, 'add', 'README.md');
  git(noConfigRepo, null, 'commit', '--quiet', '-m', 'init');
  assert.equal(
    await run(
      ['observe', '--repository', noConfigRepo, '--main', 'refs/heads/main', '--root', world.root],
      world.host,
    ),
    EXIT.refused,
  );
  assert.equal(last(world).refusal, 'config_refused');
  assert.match(
    String(last(world).message),
    /^Could not find temrax\.config\.json on the default branch \(source_unavailable(?:, project)?\)\. Run "temrax init" and commit it, or pass --config-dir with a valid configuration folder\.$/u,
  );
  writeFileSync(join(noConfigRepo, 'temrax.config.json'), '{not-json');
  git(noConfigRepo, null, 'add', 'temrax.config.json');
  git(noConfigRepo, null, 'commit', '--quiet', '-m', 'bad config');
  assert.equal(
    await run(
      ['observe', '--repository', noConfigRepo, '--main', 'refs/heads/main', '--root', world.root],
      world.host,
    ),
    EXIT.refused,
  );
  assert.equal(last(world).refusal, 'config_refused');
  assert.equal(
    last(world).message,
    'Could not read temrax.config.json on the default branch (invalid_json, project). Check the file syntax and settings, or pass --config-dir with a valid configuration folder. Invalid JSON at line 1, column 2.',
  );
  // `temrax ui --config-dir <missing>` gives a next step on source_missing.
  assert.equal(
    await run(
      ['ui', '--repository', project.repository, '--config-dir', join(world.root, 'missing')],
      world.host,
    ),
    EXIT.refused,
  );
  assert.equal(last(world).refusal, 'source_missing');
  assert.match(
    String(last(world).message),
    /^The folder of option --config-dir holds no configuration\. Check the folder path, or omit --config-dir to use the default branch\.$/u,
  );
  // The valid twin of the same command line runs.
  assert.equal(await run(args(project), world.host), EXIT.passed);
  // A refusal never repeats an input value.
  await run(
    ['observe', '--repository', project.repository, 'TEMRAX_EXAMPLE_SECRET_VALUE'],
    world.host,
  );
  assert.ok(!world.lines.at(-1)!.includes('TEMRAX_EXAMPLE_SECRET_VALUE'));
});

// The toy pattern, then one alternative of padding up to the length.
const patternOf = (length: number): string => {
  const head = `${PATTERN}|`;
  return `${head}${'Z'.repeat(length - head.length)}`;
};

function withPattern(project: Observed, pattern: string): string[] {
  const argv = args(project);
  argv[argv.indexOf('--delivery-pattern') + 1] = pattern;
  return argv;
}

test('--delivery-pattern takes 200 characters and finds the delivery; 201 are refused, nothing written', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  assert.deepEqual([patternOf(200).length, patternOf(201).length], [200, 201]);
  assert.equal(await run(withPattern(project, patternOf(201)), world.host), EXIT.refused);
  assert.equal(last(world).refusal, 'invalid_option');
  assert.ok(!existsSync(join(project.repository, '.temrax')));
  assert.equal(await run(withPattern(project, patternOf(200)), world.host), EXIT.passed);
  const report = reportOf(project.store, last(world));
  assert.deepEqual(report.run!.merges, { delivered: 1, unregistered: 0 });
  assert.equal(report.deliveries[0]!.delivery, 'TOY.1');
});

test('a root outside the repository receives the namespace; the repository stays untouched', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const root = join(world.root, 'scratch');
  mkdirSync(root);
  assert.equal(await run(args(project, ['--root', root]), world.host), EXIT.passed);
  assert.ok(isAbsolute(last(world).report as string));
  assert.ok((last(world).report as string).startsWith(root));
  assert.ok(existsSync(last(world).report as string));
  assert.ok(!existsSync(join(project.repository, '.temrax')));
  assert.deepEqual(readdirSync(root), ['.temrax']);
});

test('a Claude project folder two worktrees could name: the recorded folder of each transcript decides', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  // `wt_toy_one` and `wt-toy-one` give Claude Code's project folder the same name.
  git(
    project.repository,
    '2030-01-03T02:00:00Z',
    'worktree',
    'add',
    '--quiet',
    '-b',
    'toy/three',
    join(world.root, 'wt_toy_one'),
    'main',
  );
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const report = reportOf(project.store, last(world));
  assert.deepEqual(report.run!.sources[0], {
    adapter: 'claude-transcript',
    read: 1,
    refused: 0,
    lines: 3,
    outside: 0,
    outsideMembers: [],
  });
  assert.deepEqual(report.run!.sources[1], {
    adapter: 'codex-rollout',
    read: 1,
    refused: 0,
    lines: 8,
    outside: 0,
    outsideMembers: [],
  });
  // The transcript records the merged worktree's folder, so its usage stays with TOY.1.
  assert.equal(report.deliveries[0]!.cost.valued, 3);
});

test('a newer journal line calls for an update while damaged input does not', async (t) => {
  for (const future of [false, true]) {
    const world = makeWorld(t);
    const project = observed(world, V2);
    const journal = join(project.store, '.temrax', 'observation', 'operational', 'journal');
    mkdirSync(journal, { recursive: true });
    const text = JSON.stringify({ schemaVersion: future ? 999 : 1, data: 'PRIVATE_INPUT' });
    writeFileSync(join(journal, '0000000000000000.jsonl'), text + '\n');
    assert.equal(await run(args(project), world.host), EXIT.passed);
    const { stderr } = world.output;
    assert.equal(/newer Temrax wrote .*update Temrax/u.test(stderr), future, stderr);
    assert.doesNotMatch(stderr, /PRIVATE_INPUT/u);
  }
});

test('a journal the collector cannot continue exits 1 and still reports what it can read', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  // A segment numbered 1 without segment 0: the journal is broken, and nothing is appended to it.
  const journalFolder = join(project.store, '.temrax', 'observation', 'operational', 'journal');
  mkdirSync(journalFolder, { recursive: true });
  writeFileSync(join(journalFolder, '0000000000000001.jsonl'), '{}\n');
  assert.equal(await run(args(project), world.host), EXIT.domainBlocked);
  const line = last(world);
  assert.deepEqual([line.exit, line.collect, line.appended], [1, 'journal_broken', 0]);
  const report = reportOf(project.store, line);
  assert.equal(report.run!.collect, 'journal_broken');
  assert.equal(report.journal.lines, 0);
  assert.deepEqual(readdirSync(journalFolder), ['0000000000000001.jsonl']);
});

test('a transcript is read only when the folder it records is a worktree; a link is counted, never followed', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const projects = join(world.home, '.claude', 'projects');
  const [folder] = readdirSync(projects).filter((name) => name.endsWith('wt-toy-one'));
  const original = readFileSync(join(projects, folder!, `${SESSION_CANARY}.jsonl`), 'utf8');
  // The same project folder name, but a transcript recorded in a folder that is no worktree.
  const elsewhere = original.replaceAll(
    JSON.stringify(project.worktree),
    JSON.stringify(join(world.root, 'wt', 'toy-one')),
  );
  writeFileSync(
    join(projects, folder!, 'other-session.jsonl'),
    elsewhere.replaceAll(SESSION_CANARY, 'other-session'),
  );
  // A folder link inside the project folder and a link named like a rollout.
  const target = join(world.root, 'link-target');
  mkdirSync(target);
  writeFileSync(join(target, 'hidden.jsonl'), original);
  symlinkSync(target, join(projects, folder!, 'linked'), 'junction');
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const report = reportOf(project.store, last(world));
  assert.deepEqual(report.run!.sources[0], {
    adapter: 'claude-transcript',
    read: 1,
    refused: 1,
    lines: 3,
    outside: 0,
    outsideMembers: [],
  });
  assert.ok(
    report.gaps.some(
      (gap) =>
        gap.id === 'source_refused' && gap.adapter === 'claude-transcript' && gap.records === 1,
    ),
  );
  assert.equal(report.deliveries[0]!.cost.valued, 3);
});

test('a default telemetry root that is a link is refused and counted; a given one is refused', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  // Move the real Codex sessions aside and put a link where the default root is.
  const sessions = join(world.home, '.codex', 'sessions');
  const moved = join(world.root, 'sessions-elsewhere');
  renameSync(sessions, moved);
  symlinkSync(moved, sessions, 'junction');
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const report = reportOf(project.store, last(world));
  assert.deepEqual(report.run!.sources[1], {
    adapter: 'codex-rollout',
    read: 0,
    refused: 1,
    lines: 0,
    outside: 0,
    outsideMembers: [],
  });
  // The same for the Claude projects root.
  const projects = join(world.home, '.claude', 'projects');
  renameSync(projects, join(world.root, 'projects-elsewhere'));
  symlinkSync(join(world.root, 'projects-elsewhere'), projects, 'junction');
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const again = reportOf(project.store, last(world));
  assert.deepEqual(again.run!.sources[0], {
    adapter: 'claude-transcript',
    read: 0,
    refused: 1,
    lines: 0,
    outside: 0,
    outsideMembers: [],
  });
  assert.ok(
    report.gaps.some((gap) => gap.id === 'source_refused' && gap.adapter === 'codex-rollout'),
  );
  // The same link given by option refuses the command line before anything is written.
  const linkedRuns = join(world.root, 'runs-link');
  symlinkSync(project.runs, linkedRuns, 'junction');
  const refused = args(project).map((value) => (value === project.runs ? linkedRuns : value));
  rmSync(join(project.store, '.temrax'), { recursive: true, force: true });
  assert.equal(await run(refused, world.host), EXIT.refused);
  assert.equal(last(world).refusal, 'source_refused');
  assert.ok(!existsSync(join(project.store, '.temrax')));
  // Every spelling of a linked folder is refused: a trailing separator, `.`, and as another option.
  for (const spelling of [`${linkedRuns}/`, `${linkedRuns}/.`, `${linkedRuns}${sep}`]) {
    const argv = args(project).map((value) => (value === project.runs ? spelling : value));
    assert.equal(await run(argv, world.host), EXIT.refused, spelling);
    assert.equal(last(world).refusal, 'source_refused', spelling);
    assert.equal(
      await run([...args(project), '--codex-sessions', `${sessions}/`], world.host),
      EXIT.refused,
    );
    assert.equal(last(world).refusal, 'source_refused');
    assert.ok(!existsSync(join(project.store, '.temrax')), spelling);
  }
});

test('a leading UTF-8 mark permits candidate lookup but leaves the version 1 readers the original bytes', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const fixture = readFileSync(
    new URL('../../telemetry/test/fixtures/verify-result-v1.json', import.meta.url),
    'utf8',
  );
  const results = ['approve', 'open'].flatMap((name) => {
    const router = join(project.runs, name, 'result.json');
    const verify = join(project.runs, name, 'verify-result.json');
    const head = name === 'approve' ? project.merged : project.open;
    return [
      { file: router, text: readFileSync(router, 'utf8') },
      { file: verify, text: fixture.replace('1'.repeat(40), head) },
    ];
  });
  const destination = fileDestination(
    streamLayout(project.store, { namespace: 'observation' }, 'operational'),
  );
  const collect = async (prefix: string) => {
    for (const { file, text } of results) writeFileSync(file, prefix + text);
    assert.equal(
      await run(args(project, ['--verify-results', project.runs]), world.host),
      EXIT.passed,
    );
    const line = last(world);
    const report = reportOf(project.store, line);
    assert.equal(line.verifyResultsAwaitingBinding, 1);
    assert.equal(report.run!.routerResultsAwaitingBinding, 1);
    return { report, entries: (await readJournal(destination)).entries, appended: line.appended };
  };
  const marked = await collect('\uFEFF');
  // The original CLI looked up the candidate from decoded text and handed
  // the untouched files to these three readers, including the probe reader.
  const caller = {
    stream: 'operational' as const,
    observedAt: marked.report.observedAt,
    context: { delivery: 'TOY.1' },
  };
  const sources = [routerResultSource, routerProbeGateSource, verifyResultSource];
  const expected = sources.flatMap((source) => {
    const name = source === verifyResultSource ? 'verify-result.json' : 'result.json';
    const bytes = readFileSync(join(project.runs, 'approve', name));
    return eventsOf(readTelemetryRecord(source, { bytes }, caller));
  });
  const bound = (entries: typeof marked.entries) =>
    entries
      .map(({ event }) => event)
      .filter(
        (event) =>
          event.context.delivery === 'TOY.1' &&
          sources.some((source) => event.source.adapter === source.adapter),
      );
  const byId = (a: { eventId: string }, b: { eventId: string }) =>
    a.eventId.localeCompare(b.eventId);
  assert.deepEqual(bound(marked.entries).sort(byId), expected.sort(byId));
  assert.equal(expected.length, 3);
  for (const event of expected) {
    assert.equal(event.kind, 'gap');
    assert.deepEqual(event.payload, { dimension: 'source', reason: 'invalid_record', records: 1 });
  }
  assert.equal(marked.report.deliveries[0]!.state, 'not_checked');
  assert.equal((await collect('\uFEFF')).appended, 0);
  const plain = await collect('');
  const added = bound(plain.entries.slice(marked.entries.length));
  for (const kind of ['review_outcome', 'verification_outcome', 'usage', 'cost'])
    assert.ok(
      added.some((event) => event.kind === kind),
      kind,
    );
  assert.equal(plain.report.deliveries[0]!.state, 'checked');
  assert.ok(plain.report.gaps.some((gap) => gap.id === 'probe_gate_cost'));
  assert.equal((await collect('')).appended, 0);
});

test('verify results are read, bound to their delivery, and a foreign or partial file is a gap', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const fixture = readFileSync(
    new URL('../../telemetry/test/fixtures/verify-result-v1.json', import.meta.url),
    'utf8',
  );
  const result = (candidate: string) => fixture.replace('1'.repeat(40), candidate);
  const results = join(world.root, 'verify-results');
  const put = (folder: string, text: string) => {
    mkdirSync(join(results, folder), { recursive: true });
    writeFileSync(join(results, folder, 'verify-result.json'), text);
  };
  put('merged', result(project.merged));
  put('open', result(project.open));
  put('partial', result(project.merged).slice(0, 120));
  put('later', result(project.merged).replace('"schemaVersion": 1', '"schemaVersion": 3'));
  const blocked = {
    ...JSON.parse(result(project.merged)),
    schemaVersion: 2,
    run: 'e'.repeat(64),
    reason: 'dirty_tree',
    verdict: 'blocked',
    gateValid: false,
    counts: { obligations: 0, fresh: 0, reused: 0, passed: 0, failed: 0, blocked: 0, cases: null },
    plan: { basePlan: null, scaffold: null, approval: null, bound: false },
  };
  put('checkout', JSON.stringify(blocked));
  // A record of the earlier recorded format naming the open line: among live results it is no
  // result of `temrax verify`, so it is a gap, never an outcome and never bound.
  const recorded = readFileSync(
    new URL('../../telemetry/test/fixtures/verify-result-recorded.json', import.meta.url),
    'utf8',
  ).replace('6'.repeat(40), project.open);
  put('recorded', recorded);
  // Another name below the folder is not a verify result and is not read.
  writeFileSync(join(results, 'merged', 'result.json'), result(project.merged));
  const before = world.listing(results);
  assert.equal(
    await run(
      args(project, ['--verify-results', results, '--expect', 'verify-result']),
      world.host,
    ),
    EXIT.passed,
  );
  const line = last(world);
  // The result of the line that is not merged waits for its binding.
  assert.equal(line.verifyResultsAwaitingBinding, 1);
  const report = reportOf(project.store, line);
  assert.deepEqual(
    report.run!.sources.find((source) => source.adapter === 'verify-result'),
    { adapter: 'verify-result', read: 6, refused: 0, lines: 0, outside: 0, outsideMembers: [] },
  );
  const [toy] = report.deliveries;
  assert.equal(toy!.delivery, 'TOY.1');
  const journal = await readJournal(
    fileDestination(streamLayout(project.store, { namespace: 'observation' }, 'operational')),
  );
  const checkout = journal.entries
    .map(({ event }) => event)
    .filter(
      (event) => event.source.adapter === 'verify-result' && event.source.formatVersion === '2',
    );
  assert.equal(checkout.length, 1);
  const event = checkout[0]!;
  assert.equal(event.schemaVersion, 1);
  assert.ok(event.kind === 'verification_outcome');
  assert.deepEqual(
    [event.context.delivery, event.payload.candidate, event.payload.complete, event.payload.status],
    ['TOY.1', project.merged, false, 'blocked'],
  );
  const timing = journal.entries
    .map(({ event }) => event)
    .filter(
      (event) => event.source.adapter === 'verify-timing' && event.source.formatVersion === '2',
    );
  assert.deepEqual(timing.map((event) => event.kind === 'time_span' && event.payload.edge).sort(), [
    'end',
    'start',
  ]);
  assert.ok(timing.every((edge) => edge.context.delivery === 'TOY.1'));
  assert.ok(
    journal.entries.some(
      ({ event }) =>
        event.kind === 'verification_outcome' &&
        event.source.formatVersion === '1' &&
        event.payload.status === 'passed' &&
        event.context.delivery === 'TOY.1',
    ),
  );
  // The passed result of its merged head is journaled with TOY.1.
  assert.equal((toy!.coverage.sources as Record<string, boolean>)['verify-result'], true);
  const verifyGaps = report.gaps.filter((gap) => gap.adapter === 'verify-result');
  assert.deepEqual(verifyGaps.map((gap) => [gap.key, gap.records]).sort(), [
    ['source/invalid_record', 1],
    ['source/unknown_format_version', 2],
  ]);
  // The results folder is only read.
  assert.deepEqual(world.listing(results), before);
});

test('gap 1 closed: under the default predicate a live verify result makes a delivery checked', async (t) => {
  // The default predicate needs a green, bound, gate-valid verification before the merge and an
  // approving review; the router approval of the merged head is there in both twins.
  const fixture = readFileSync(
    new URL('../../telemetry/test/fixtures/verify-result-v1.json', import.meta.url),
    'utf8',
  );
  const deliveryOf = async (withResult: boolean) => {
    const world = makeWorld(t);
    const project = observed(world, { schemaVersion: 2 });
    const results = join(world.root, 'verify-results');
    mkdirSync(join(results, 'merged'), { recursive: true });
    if (withResult)
      writeFileSync(
        join(results, 'merged', 'verify-result.json'),
        fixture.replace('1'.repeat(40), project.merged),
      );
    assert.equal(await run(args(project, ['--verify-results', results]), world.host), EXIT.passed);
    const [toy] = reportOf(project.store, last(world)).deliveries;
    return [toy!.delivery, toy!.state, toy!.reasons];
  };
  assert.deepEqual(await deliveryOf(false), ['TOY.1', 'not_checked', ['verification_missing']]);
  assert.deepEqual(await deliveryOf(true), ['TOY.1', 'checked', []]);
});

test('REQ-OBS-018: a transcript of any client version is read; the run facts name lines outside the reading', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const transcript = join(
    world.home,
    '.claude',
    'projects',
    project.worktree.replace(/[^A-Za-z0-9]/gu, '-'),
    `${SESSION_CANARY}.jsonl`,
  );
  const recorded = readFileSync(transcript, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  const write = (lines: Record<string, any>[]) =>
    writeFileSync(transcript, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  // A newer client wrote every line, and its last model call carries a member the reading does
  // not name.
  const newer = recorded.map((line) => ({ ...line, version: '9.8.7' }));
  newer[4] = { ...newer[4], exampleMember: true };
  write(newer);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const report = reportOf(project.store, last(world));
  assert.deepEqual(report.run!.sources[0], {
    adapter: 'claude-transcript',
    read: 1,
    refused: 0,
    lines: 3,
    outside: 1,
    outsideMembers: ['exampleMember'],
  });
  assert.equal(report.run!.olderReadingKept, 0);
  // The first model call is measured under the newer client; the second is a gap, never zero.
  assert.equal(report.deliveries[0]!.cost.valued, 2);
  // Read again with a changed count, the journal keeps the older reading and the run says so.
  const changed = structuredClone(newer);
  for (const index of [1, 2]) changed[index].message.usage.output_tokens += 1;
  for (const index of [1, 2]) changed[index].message.usage.iterations[0].output_tokens += 1;
  write(changed);
  assert.equal(await run(args(project), world.host), EXIT.passed);
  const again = reportOf(project.store, last(world));
  assert.equal(again.run!.olderReadingKept, 1);
  assert.equal(again.deliveries[0]!.cost.valued, 2);
});

test('observe joins selected Codex activity across folders and replays it once', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const home = join(world.root, 'rollouts');
  const active = join(home, 'sessions', 'turn-one');
  const archived = join(home, 'archived_sessions', 'turn-two');
  for (const folder of [active, archived]) mkdirSync(folder, { recursive: true });
  const put = (folder: string, name: string, ...rows: object[]) =>
    writeFileSync(
      join(folder, `rollout-${name}.jsonl`),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
  const parent = 'canary-origin';
  const child = 'canary-linked';
  const foreign = 'canary-elsewhere';
  const header = (id: string, fields: object = {}) => ({
    type: 'session_meta',
    payload: { id, cwd: project.worktree, ...fields },
  });
  const link = { source: { subagent: { thread_spawn: { parent_thread_id: parent } } } };
  const marker = (kind: string, second: number, agent = child, extra = {}) => ({
    type: 'event_msg',
    timestamp: `2030-01-02T01:00:0${second}Z`,
    payload: {
      type: 'item_completed',
      thread_id: parent,
      turn_id: 'canary-turn',
      item: {
        type: 'SubAgentActivity',
        kind,
        id: `canary-item-${second}`,
        agent_thread_id: agent,
        ...extra,
      },
    },
  });
  const start = marker('started', 1);
  const end = marker('completed', 2);
  const others = [
    marker('started', 3, foreign),
    marker('completed', 4, foreign),
    marker('started', 5, 'canary-refused', { additional: PROMPT_CANARY }),
  ];
  put(active, 'one', header(parent, { cli_version: '4.2.1' }), start);
  put(archived, 'two', header(parent), end, ...others);
  put(archived, 'child', header(child, link));
  put(archived, 'foreign', header(foreign, { ...link, cwd: world.temporary }));
  const collect = async () => {
    assert.equal(await run(args(project, ['--codex-home', home]), world.host), EXIT.passed);
    return reportOf(project.store, last(world));
  };
  const report = await collect();
  const source = report.run!.sources.find((source) => source.adapter === 'codex-rollout');
  assert.deepEqual(source, {
    adapter: 'codex-rollout',
    read: 3,
    refused: 0,
    lines: 8,
    outside: 1,
    outsideMembers: ['item_completed.item.additional'],
  });
  assert.deepEqual(
    report.gaps
      .filter((gap) => gap.adapter === 'codex-rollout')
      .map((gap) => [gap.key, gap.records])
      .sort(),
    [
      ['time/invalid_record', 1],
      ['time/missing_time', 1],
    ],
  );
  const journal = await readJournal(
    fileDestination(streamLayout(project.store, observationDefaults, 'operational')),
  );
  const edges = journal.entries
    .map((entry) => entry.event)
    .filter((event) => event.kind === 'time_span' && event.payload.phase === 'subagent');
  assert.deepEqual(
    edges
      .map((event) => [event.occurredAt, event.schemaVersion === 2 && event.source.clientVersion])
      .sort(),
    [
      ['2030-01-02T01:00:01Z', '4.2.1'],
      ['2030-01-02T01:00:02Z', null],
    ],
  );

  assert.deepEqual((await collect()).figures, report.figures);
  assert.equal(last(world).appended, 0);
  put(active, 'one', header(parent, { cli_version: '5.0.1' }), start, end, ...others);
  rmSync(join(archived, 'rollout-two.jsonl'));
  assert.deepEqual((await collect()).deliveries, report.deliveries);
  assert.equal(last(world).appended, 0);
  for (const text of [
    ...world.lines,
    world.output.stdout,
    world.output.stderr,
    ...namespaceFiles(project.store).flatMap((path) => [path, readFileSync(path, 'utf8')]),
  ]) {
    assert.doesNotMatch(text, /canary-/u);
    assert.ok(!text.includes(PROMPT_CANARY));
  }
});

test('tied Codex markers leave the journal byte identical under both folder and file orders', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const home = join(world.root, 'activity');
  const folders = ['sessions', 'archived_sessions'].map((name) => join(home, name));
  for (const folder of folders) mkdirSync(folder, { recursive: true });
  const parent = 'example-owner';
  const header = (id: string, fields: object = {}) => ({
    type: 'session_meta',
    payload: { id, cwd: project.worktree, ...fields },
  });
  const write = (folder: string, name: string, rows: object[]) =>
    writeFileSync(
      join(folder, `rollout-${name}.jsonl`),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
  const marker = (kind: string, child: string, second: number) => ({
    type: 'event_msg',
    timestamp: `2030-01-02T01:00:0${second}Z`,
    payload: {
      type: 'item_completed',
      thread_id: parent,
      turn_id: 'example-turn',
      item: { type: 'SubAgentActivity', kind, id: `${kind}-${child}`, agent_thread_id: child },
    },
  });
  const first = [marker('started', 'first', 1), marker('completed', 'first', 3)];
  const sibling = [marker('interacted', 'second', 3)];
  const later = [marker('started', 'later', 4)];
  const finish = [marker('completed', 'later', 6)];
  for (const child of ['first', 'later'])
    write(folders[0]!, child, [header(child, { parent_thread_id: parent })]);
  // A local child still needs the parent's own record in this project.
  write(folders[0]!, 'alone', [header('alone', { parent_thread_id: 'elsewhere' })]);
  write(folders[0]!, 'elsewhere', [
    header('elsewhere', { cwd: world.temporary }),
    ...['started', 'completed'].map((kind, index) => {
      const row = marker(kind, 'alone', index + 1);
      row.payload.thread_id = 'elsewhere';
      return row;
    }),
  ]);
  const destination = fileDestination(
    streamLayout(project.store, observationDefaults, 'operational'),
  );
  const argv = args(project, ['--codex-home', home]);
  let baseline: string[] | undefined;
  const orders = <T>(a: T, b: T) =>
    [
      [a, b],
      [b, a],
    ] as const;
  for (const [one, two] of orders(folders[0]!, folders[1]!)) {
    for (const [a, b] of orders(first, later)) {
      for (const [c, d] of orders(sibling, finish)) {
        for (const [folder, name, rows] of [
          [one, 'a', a],
          [one, 'b', b],
          [two, 'a', c],
          [two, 'b', d],
        ] as const)
          write(folder, name, [header(parent), ...rows]);
        assert.equal(await run(argv, world.host), EXIT.passed);
        const lines = await Array.fromAsync(destination.lines());
        if (baseline === undefined) {
          baseline = lines;
          const journal = await readJournal(destination);
          const events = journal.entries
            .map((entry) => entry.event)
            .filter((event) => event.source.adapter === 'codex-rollout');
          assert.deepEqual(
            events
              .filter((event) => event.kind === 'time_span')
              .map((event) => event.occurredAt)
              .sort(),
            ['2030-01-02T01:00:04Z', '2030-01-02T01:00:06Z'],
          );
          assert.equal(
            events.filter(
              (event) => event.kind === 'gap' && event.payload.reason === 'missing_time',
            ).length,
            3,
          );
        } else {
          assert.equal(last(world).appended, 0);
          assert.deepEqual(lines, baseline);
        }
      }
    }
  }
});
