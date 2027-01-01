// Plan-row assertions and product-cure regressions for PR #542 (BEFORE-THE-ROUND.md Item 2).
import assert from 'node:assert/strict';
import child, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readJUnit } from '@temrax/schema/junit';
import { parseConfig } from '@temrax/schema/config';
import type { Execution } from '@temrax/supervisor/execution';
import { environmentProfileDigest } from '@temrax/verify';
import { readPytestEvidence } from '@temrax/runner-pytest';
import { run } from '../src/cli.ts';
import { jestJson } from '../src/commands/formats/jest-json.ts';
import { rspecJson } from '../src/commands/formats/rspec-json.ts';
import { trx } from '../src/commands/formats/trx.ts';
import { UnreadableReport, type ReportReader } from '../src/commands/formats/types.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { MAXIMUM_COMMANDS } from '../src/commands/limits.ts';
import { commandProfile } from '../src/commands/profile.ts';
import { recognizedCommands } from '../src/commands/setup.ts';
import { init } from '../src/init.ts';
import { EXIT } from '../src/outcome.ts';
import { findProjects, presets, type FoundProject } from '../src/presets/index.ts';
import { MAX_COMMANDS } from '../src/presets/javascript-project.ts';
import type { PresetAnswer, PresetProject } from '../src/presets/types.ts';
import {
  checkedPathPython,
  checkedPythonEnvironment,
  resolveOptionalPythonEnvironment,
  resolvePythonEnvironment,
} from '../src/python-env.ts';
import { verify } from '../src/verify.ts';
import { checkedBase } from '../src/verify-plan.ts';
import { installFixturePytest } from './support/conda.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { command, configuration, makeRepository } from './support/test-command.ts';
import { CONTRACT, verifyWorld } from './support/verify.ts';
import { gitPath, makeHost, makeWorld } from './support/world.ts';
import { deliverProject } from './support/deliver-command.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { setup } from './support/delivery.ts';
import {
  pythonFixture,
  tool,
  numbered,
  nodeFiles,
  pyFiles,
  bytes,
  setupCase,
} from './support/plan-rows-542.ts';

function tempRoot(t: TestContext, prefix = 'temrax-plan-542-'): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function initGitRepo(root: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '--quiet', '--initial-branch=main']);
  git(root, ['config', 'user.name', 'Example']);
  git(root, ['config', 'user.email', 'example@users.noreply.github.com']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(root, ['add', '.']);
  git(root, ['commit', '--quiet', '-m', 'Initial commit']);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

function makeFakeProject(
  folder: string,
  title: string,
  markers: readonly string[],
  answer: PresetAnswer,
  refusedTestFiles?: (project: PresetProject) => number,
): FoundProject {
  return {
    folder,
    preset: {
      title,
      markers,
      ...(refusedTestFiles ? { refusedTestFiles } : {}),
      commands: () => answer,
    },
  };
}

function judgeSingle(reader: ReportReader, path: string, bytes: Uint8Array, exit = 0) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'tests',
      refusal: null,
      problems: [],
      exit,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: [expectedReports({ files: path }, [])],
      reports: [{ path, size: bytes.length, sha256 }],
    },
    reader,
    () => bytes,
  );
}

// ---------------------------------------------------------------------------
// 1. N02, N06, N07, N08 — Preset notes on repeat matching v10 & kept adapters
// ---------------------------------------------------------------------------

test('N02 + N07: repeat matching v10 init keeps config bytes and prints deduplicated preset notes in terminal only', async (t) => {
  const root = tempRoot(t, 'temrax-542-n07-');
  const repo = join(root, 'repo');
  initGitRepo(repo, {
    'go.mod': 'module example.com/app\ngo 1.22\n',
    'app_test.go': 'package app\nimport "testing"\nfunc TestOk(t *testing.T) {}\n',
  });

  // N02: trim, omit blanks, deduplicate in first-seen order without mutating commands/environment.
  const collected = recognizedCommands(
    repo,
    ['a/go.mod', 'a/a_test.go', 'b/go.mod', 'b/b_test.go', 'c/go.mod', 'c/c_test.go'],
    null,
    [
      makeFakeProject('a', 'Go', ['go.mod'], {
        commands: [
          {
            name: 'go-a',
            tool: 'go',
            args: ['test', '-json', './...'],
            format: 'go-json',
            reports: 'stdout',
          },
        ],
        environment: ['GOPATH'],
        notes: ['  First  ', '', '   ', 'Second'],
        testFiles: 1,
      }),
      makeFakeProject('b', 'Go', ['go.mod'], {
        commands: [
          {
            name: 'go-b',
            tool: 'go',
            args: ['test', '-json', './...'],
            format: 'go-json',
            reports: 'stdout',
          },
        ],
        environment: ['GOCACHE'],
        notes: ['First', ' Third ', 'Second'],
        testFiles: 1,
      }),
      makeFakeProject('c', 'Go', ['go.mod'], {
        commands: [
          {
            name: 'go-c',
            tool: 'go',
            args: ['test', '-json', './...'],
            format: 'go-json',
            reports: 'stdout',
          },
        ],
        environment: [],
        testFiles: 1,
      }),
    ],
  );
  assert.deepEqual(collected.notes, ['First', 'Second', 'Third']);
  assert.deepEqual(collected.setup?.environment, ['GOPATH', 'GOCACHE']);
  assert.equal(collected.setup?.commands.length, 3);
  assert.deepEqual(
    collected.setup?.commands.map((c) => c.cwd),
    ['a', 'b', 'c'],
  );

  // N07: repeat matching v10 preset-generated command setup forwards preset notes to terminal only.
  const recognizeStub = () => ({
    setup: {
      commands: [
        {
          name: 'go',
          tool: 'go',
          args: ['test', '-json', './...'],
          format: 'go-json' as const,
          reports: 'stdout' as const,
        },
      ],
      environment: [],
    },
    notCovered: [],
    notes: ['Install custom SDK before running.'],
    notRun: [],
  });
  const runInit = async (extra: readonly string[] = []) => {
    const shown: string[] = [];
    const { host, lines } = makeHost(t);
    const wrapped = {
      ...host,
      terminal: () => ({
        show(text: string) {
          shown.push(text);
        },
        ask: async () => '',
      }),
    };
    const exit = await init(['--repository', repo, ...extra], wrapped, recognizeStub);
    return {
      exit,
      answer: JSON.parse(lines.at(-1)!) as Record<string, unknown>,
      terminal: shown.join('\n'),
    };
  };

  const first = await runInit();
  assert.equal(first.exit, EXIT.passed);
  const savedBytes = readFileSync(join(repo, 'temrax.config.json'), 'utf8');
  assert.equal(first.terminal.split('Install custom SDK before running.').length - 1, 1);
  assert.equal('notes' in first.answer, false);

  const repeat = await runInit();
  assert.equal(repeat.exit, EXIT.passed);
  assert.deepEqual(repeat.answer['changed'], []);
  assert.equal(readFileSync(join(repo, 'temrax.config.json'), 'utf8'), savedBytes);
  assert.equal(repeat.terminal.split('Install custom SDK before running.').length - 1, 1);
  assert.equal('notes' in repeat.answer, false);

  const repeatJson = await runInit(['--json']);
  assert.equal(repeatJson.exit, EXIT.passed);
  assert.equal(repeatJson.terminal, '');
  assert.equal('notes' in repeatJson.answer, false);
});

// ---------------------------------------------------------------------------
// 2. R07, R05, R16, R23, L05, L06, L08 — Rule 1 examples/, intact reasons, limits
// ---------------------------------------------------------------------------

test('R07: examples/ test files are excluded on both covered and refused sides of Rule 1', (t) => {
  const root = tempRoot(t, 'temrax-542-r07-');
  // Covered side: 1 real Go test + 2 examples/ Go tests vs 2 refused Ruby tests -> 1 < 2 -> refuse.
  const coveredExamples = [
    makeFakeProject('go-app', 'Go', ['go.mod'], {
      commands: [
        {
          name: 'go',
          tool: 'go',
          args: ['test', '-json', './...'],
          format: 'go-json',
          reports: 'stdout',
        },
      ],
      environment: [],
    }),
    makeFakeProject('rb-app', 'Ruby', ['Gemfile'], 'Unsupported Ruby setup.'),
  ];
  assert.throws(
    () =>
      recognizedCommands(
        root,
        [
          'go-app/go.mod',
          'go-app/pkg/a_test.go',
          'go-app/examples/ex1_test.go',
          'go-app/examples/ex2_test.go',
          'rb-app/Gemfile',
          'rb-app/spec/a_spec.rb',
          'rb-app/spec/b_spec.rb',
        ],
        null,
        coveredExamples,
      ),
    { code: 'stack_unsupported' },
  );

  // Refused side: 1 real Go test vs 1 real Ruby test + 2 examples/ Ruby tests -> 1 == 1 -> succeed!
  const ok = recognizedCommands(
    root,
    [
      'go-app/go.mod',
      'go-app/pkg/a_test.go',
      'rb-app/Gemfile',
      'rb-app/spec/a_spec.rb',
      'rb-app/examples/ex1_spec.rb',
      'rb-app/examples/ex2_spec.rb',
    ],
    null,
    coveredExamples,
  );
  assert.equal(ok.setup?.commands.length, 1);
  assert.equal(ok.notRun?.length, 1);
  assert.equal(
    ok.notRun?.[0]?.reason,
    'could not be configured automatically: Unsupported Ruby setup.',
  );
});

test('R05 + R16: refusedTestFiles max with generic count, project-relative reader, and intact punctuation', (t) => {
  const root = tempRoot(t, 'temrax-542-r05-');
  mkdirSync(join(root, 'side'), { recursive: true });
  writeFileSync(join(root, 'side', 'pyproject.toml'), '[project]\nname="side"\n');
  const seenPaths: string[] = [];
  const seenReads: (string | null)[] = [];
  const makePair = (callbackCount: number, genericFiles: readonly string[], reason: string) =>
    recognizedCommands(root, ['app/go.mod', 'side/pyproject.toml', ...genericFiles], null, [
      makeFakeProject('app', 'Go', ['go.mod'], {
        commands: [
          {
            name: 'go',
            tool: 'go',
            args: ['test', '-json', './...'],
            format: 'go-json',
            reports: 'stdout',
          },
        ],
        environment: [],
        testFiles: 2,
      }),
      makeFakeProject('side', 'Python', ['pyproject.toml'], reason, (project) => {
        seenPaths.push(...project.paths);
        seenReads.push(project.read('pyproject.toml'));
        return callbackCount;
      }),
    ]);

  // generic=1, callback=3 -> max(1, 3) = 3 > 2 -> refuse!
  assert.throws(() => makePair(3, ['side/tests/test_a.py'], 'Reason.'), {
    code: 'stack_unsupported',
  });
  assert.ok(seenPaths.includes('pyproject.toml'));
  assert.equal(seenReads[0], '[project]\nname="side"\n');

  // generic=3, callback=1 -> max(3, 1) = 3 > 2 -> refuse!
  assert.throws(
    () =>
      makePair(
        1,
        ['side/tests/test_a.py', 'side/tests/test_b.py', 'side/tests/test_c.py'],
        'Reason.',
      ),
    { code: 'stack_unsupported' },
  );

  // generic=2, callback=2 -> max(2, 2) = 2 <= 2 -> succeed; preserve trailing '.', '..', '?', and plain.
  for (const reason of [
    'Unsupported runner.',
    'Check details..',
    'Missing runner?',
    'Plain refusal',
  ]) {
    const res = makePair(2, ['side/tests/test_a.py', 'side/tests/test_b.py'], reason);
    assert.equal(res.notRun?.[0]?.reason, `could not be configured automatically: ${reason}`);
  }
});

test('L05 + L06 + L08: 65 explicit CLI pairs return invalid_option, 64 32-char names stay valid, and opposing import orders succeed', async (t) => {
  assert.equal(MAXIMUM_COMMANDS, 64);
  assert.equal(MAX_COMMANDS, 64);

  // Check both exports after each fresh import order.
  for (const first of ['presets/javascript-scripts', 'commands/setup']) {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `await import('./src/${first}.ts');
      await import('./src/presets/javascript-scripts.ts');
      const project=await import('./src/presets/javascript-project.ts');
      const setup=await import('./src/commands/setup.ts');
      console.log(project.MAX_COMMANDS,setup.MAXIMUM_COMMANDS);`,
      ],
      { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' },
    );
    assert.equal(out.trim(), '64 64');
  }

  // L06: 64 colliding 32-char command names from folders sharing 28-char prefixes all parse in schema v10.
  const projects = Array.from({ length: 64 }, (_, i) => {
    const folder = `shared-long-prefix-folder-aa-${String(i + 1).padStart(2, '0')}`;
    return makeFakeProject(folder, 'Go', ['go.mod'], {
      commands: [
        {
          name: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          tool: 'go',
          args: ['test', '-json', './...'],
          format: 'go-json',
          reports: 'stdout',
        },
      ],
      environment: [],
      testFiles: 1,
    });
  });
  const l06Root = tempRoot(t, 'temrax-542-l06-');
  const res = recognizedCommands(
    l06Root,
    projects.map((p) => `${p.folder}/go.mod`),
    null,
    projects,
  );
  assert.equal(res.setup?.commands.length, 64);
  const names = res.setup!.commands.map((c) => c.name);
  assert.equal(new Set(names).size, 64);
  for (const name of names) assert.ok(name.length <= 32, name);
  assert.doesNotThrow(() =>
    parseConfig(
      JSON.stringify({
        schemaVersion: 10,
        evidence: {
          verify: { effectLevel: 'required' },
          stack: { adapter: 'command', commands: res.setup!.commands },
        },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      }),
    ),
  );

  // L05: 65 explicit CLI pairs return invalid_option and leave repository untouched.
  const root = tempRoot(t, 'temrax-542-l05-');
  const repo = join(root, 'repo');
  initGitRepo(repo, { 'README.md': 'hello\n' });
  const { host, lines } = makeHost(t);
  const beforeInit = readdirSync(repo).sort();
  const pairs65 = Array.from({ length: 65 }, (_, i) => [
    '--test-command',
    `tool run --out={reports}/r-${i + 1}.xml`,
    '--test-reports',
    `{reports}/r-${i + 1}.xml`,
  ]).flat();
  const exit = await run(['init', '--repository', repo, ...pairs65], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
  assert.equal(answer['refusal'], 'invalid_option');
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
  assert.deepEqual(readdirSync(repo).sort(), beforeInit);
});

// ---------------------------------------------------------------------------
// 3. T04, T03, T09, T10, T11, T12, T13, T14 — TRX edge cases & T04 cure
// ---------------------------------------------------------------------------

test('T04 + T03 + T09..T14: TRX refuses TestResultAggregation without outcome, counter mutations, and data-row faults', () => {
  const hostFailed = `<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <ResultSummary outcome="Failed">
    <Counters total="0" executed="0" passed="0" failed="0" error="0" timeout="0" aborted="0" inconclusive="0" notExecuted="0" />
    <Output><StdOut>PRIVATE_HOST_OUT</StdOut></Output>
    <RunInfos><RunInfo outcome="Error"><Text>PRIVATE_HOST_ERR</Text></RunInfo></RunInfos>
  </ResultSummary>
</TestRun>`;

  // T04: TestResultAggregation without an outcome attribute inside ResultSummary must refuse as unexpected, NOT host diagnosis.
  const withAggregation = hostFailed.replace(
    '</ResultSummary>',
    '<Output><TestResultAggregation /></Output></ResultSummary>',
  );
  assert.throws(
    () => trx(Buffer.from(withAggregation)),
    (error: unknown) =>
      error instanceof UnreadableReport &&
      /unexpected TestResultAggregation/u.test(error.message) &&
      !/test host and target runtime/u.test(error.message),
  );

  // T03: mutating passed, timeout, notExecuted, or removing a required counter refuses without host diagnosis.
  for (const mutated of [
    hostFailed.replace('passed="0"', 'passed="1"'),
    hostFailed.replace('timeout="0"', 'timeout="1"'),
    hostFailed.replace('notExecuted="0"', 'notExecuted="1"'),
    hostFailed.replace(' passed="0"', ''),
    hostFailed.replace('total="0"', 'total="abc"'),
  ]) {
    assert.throws(
      () => trx(Buffer.from(mutated)),
      (error: unknown) =>
        error instanceof UnreadableReport && !/test host and target runtime/u.test(error.message),
    );
  }

  // T09: ordinary sibling fails while both inner rows pass.
  const parentId = '11111111-1111-1111-1111-111111111111';
  const row1Id = '22222222-2222-2222-2222-222222222222';
  const row2Id = '33333333-3333-3333-3333-333333333333';
  const siblingId = '44444444-4444-4444-4444-444444444444';
  const testId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const siblingTestId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const makeRowsTrx = (
    opts: {
      parentOutcome?: string;
      siblingOutcome?: string;
      summaryOutcome?: string;
      row2Attrs?: string;
      leafChild?: string;
      executed?: number;
      passed?: number;
      failed?: number;
      notExecuted?: number;
    } = {},
  ) => `<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results>
    <UnitTestResult executionId="${parentId}" testId="${testId}" testName="Calc" resultType="DataDrivenTest" outcome="${opts.parentOutcome ?? 'Passed'}">
      <InnerResults>
        <UnitTestResult executionId="${row1Id}" parentExecutionId="${parentId}" testId="${testId}" testName="row one" resultType="DataDrivenDataRow" dataRowInfo="1" outcome="Passed">${opts.leafChild ?? ''}</UnitTestResult>
        <UnitTestResult ${opts.row2Attrs ?? `executionId="${row2Id}" parentExecutionId="${parentId}" testId="${testId}" testName="row two" resultType="DataDrivenDataRow" dataRowInfo="2" outcome="Passed"`} />
      </InnerResults>
    </UnitTestResult>
    <UnitTestResult executionId="${siblingId}" testId="${siblingTestId}" testName="sibling" outcome="${opts.siblingOutcome ?? 'Failed'}" />
  </Results>
  <ResultSummary outcome="${opts.summaryOutcome ?? 'Failed'}">
    <Counters total="3" executed="${opts.executed ?? 3}" passed="${opts.passed ?? 2}" failed="${opts.failed ?? 1}" notExecuted="${opts.notExecuted ?? 0}" />
  </ResultSummary>
</TestRun>`;

  const t09 = judgeSingle(trx, 'rows.trx', Buffer.from(makeRowsTrx()), 0);
  assert.equal(t09.passed, 2);
  assert.deepEqual(t09.failed, ['sibling']);
  assert.deepEqual(t09.problems, []);

  // T10: unfinished/unknown parent outcome refuses.
  for (const badParent of ['InProgress', 'Mystery']) {
    assert.throws(
      () => trx(Buffer.from(makeRowsTrx({ parentOutcome: badParent }))),
      UnreadableReport,
    );
  }
  // T11 + T12 + T13 + T14: missing child executionId, case-only collision, missing/bad dataRowInfo, hidden leaf result.
  for (const bad of [
    makeRowsTrx({
      row2Attrs: `parentExecutionId="${parentId}" testId="${testId}" testName="row two" resultType="DataDrivenDataRow" dataRowInfo="2" outcome="Passed"`,
    }),
    makeRowsTrx({
      row2Attrs: `executionId="${row1Id.toUpperCase()}" parentExecutionId="${parentId}" testId="${testId}" testName="row two" resultType="DataDrivenDataRow" dataRowInfo="2" outcome="Passed"`,
    }),
    makeRowsTrx({
      row2Attrs: `executionId="${row2Id}" parentExecutionId="${parentId}" testId="${testId}" testName="row two" resultType="DataDrivenDataRow" outcome="Passed"`,
    }),
    makeRowsTrx({
      row2Attrs: `executionId="${row2Id}" parentExecutionId="${parentId}" testId="${testId}" testName="row two" resultType="DataDrivenDataRow" dataRowInfo="-1" outcome="Passed"`,
    }),
    makeRowsTrx({
      row2Attrs: `executionId="${row2Id}" parentExecutionId="${parentId}" testId="${testId}" testName="row two" resultType="DataDrivenDataRow" dataRowInfo="1.5" outcome="Passed"`,
    }),
    makeRowsTrx({
      row2Attrs: `executionId="${row2Id}" parentExecutionId="${parentId}" testId="${testId}" testName="row two" resultType="DataDrivenDataRow" dataRowInfo="abc" outcome="Passed"`,
    }),
    makeRowsTrx({
      leafChild:
        '<Output><UnitTestResult executionId="99999999-9999-9999-9999-999999999999" testName="hidden" outcome="Failed" /></Output>',
    }),
  ]) {
    assert.throws(() => trx(Buffer.from(bad)), UnreadableReport);
  }
});

// ---------------------------------------------------------------------------
// 4. J01, J02, J06, J07 — Jest 30 exact two-suite & failure-signal matrix
// ---------------------------------------------------------------------------

test('J01 + J02 + J06 + J07: Jest 30 skipped-suite exact counts, mixed pending/skipped no_results, and failure signals', () => {
  const twoSuites = (
    numTotalTests: number,
    numPendingTests: number,
    extra: Record<string, unknown> = {},
  ) =>
    Buffer.from(
      JSON.stringify({
        success: true,
        numTotalTestSuites: 2,
        numPassedTestSuites: 1,
        numFailedTestSuites: 0,
        numPendingTestSuites: 1,
        numRuntimeErrorTestSuites: 0,
        numTotalTests,
        numPassedTests: 1,
        numFailedTests: 0,
        numPendingTests,
        numTodoTests: 0,
        wasInterrupted: false,
        testResults: [
          {
            name: 'suite-a.test.js',
            status: 'passed',
            assertionResults: [
              {
                ancestorTitles: [],
                title: 'works',
                status: 'passed',
                invocations: 1,
                retryReasons: [],
                failureMessages: [],
              },
              {
                ancestorTitles: [],
                title: 'later',
                status: 'pending',
                invocations: 0,
                retryReasons: [],
                failureMessages: [],
              },
            ],
          },
          {
            name: 'suite-b.test.js',
            status: 'skipped',
            assertionResults: [
              {
                ancestorTitles: [],
                title: 'a',
                status: 'pending',
                invocations: 0,
                retryReasons: [],
                failureMessages: [],
              },
              {
                ancestorTitles: [],
                title: 'b',
                status: 'skipped',
                invocations: 0,
                retryReasons: [],
                failureMessages: [],
              },
            ],
          },
        ],
        ...extra,
      }),
    );

  // J01: both (4, 3) and (2, 1) accept and produce identical outcomes.
  for (const [total, pending] of [
    [4, 3],
    [2, 1],
  ] as const) {
    const cases = jestJson(twoSuites(total, pending));
    assert.deepEqual(
      cases.map((c) => c.outcome),
      ['passed', 'skipped', 'skipped', 'skipped'],
    );
  }

  // J02: all-skipped with one pending and one skipped assertion at (0, 0) yields 0 passes + problems.
  const allSkipped = Buffer.from(
    JSON.stringify({
      success: true,
      numTotalTestSuites: 1,
      numPassedTestSuites: 0,
      numFailedTestSuites: 0,
      numPendingTestSuites: 1,
      numRuntimeErrorTestSuites: 0,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      wasInterrupted: false,
      testResults: [
        {
          name: 'only-skipped.test.js',
          status: 'skipped',
          assertionResults: [
            {
              ancestorTitles: [],
              title: 'p',
              status: 'pending',
              invocations: 0,
              retryReasons: [],
              failureMessages: [],
            },
            {
              ancestorTitles: [],
              title: 's',
              status: 'skipped',
              invocations: 0,
              retryReasons: [],
              failureMessages: [],
            },
          ],
        },
      ],
    }),
  );
  const judgedSkipped = judgeSingle(jestJson, 'j.json', allSkipped, 0);
  assert.equal(judgedSkipped.passed, 0);
  assert.equal(judgedSkipped.skipped, 2);
  assert.ok(judgedSkipped.problems.length > 0);

  // J06: failure signals on omitted-count skipped-suite baseline stay red even at exit 0.
  for (const signal of [
    { success: false },
    { wasInterrupted: true },
    { numRuntimeErrorTestSuites: 1 },
  ]) {
    const res = judgeSingle(jestJson, 'j.json', twoSuites(2, 1, signal), 0);
    assert.ok(res.failed.length > 0, JSON.stringify(signal));
  }
});

// ---------------------------------------------------------------------------
// 5. RS02, RS03, RS04, RS08, RS09, RS11 — RSpec JSON edge cases
// ---------------------------------------------------------------------------

test('RS02 + RS03 + RS04 + RS08 + RS09: RSpec JSON label priority, combined failure+mismatch refusal, and 0.5/null counts', () => {
  // RS02: 4-level label priority with competing populated fields.
  const labeled = rspecJson(
    Buffer.from(
      JSON.stringify({
        examples: [
          {
            full_description: 'Full',
            description: 'Desc',
            id: './a[1]',
            status: 'passed',
            pending_message: null,
            exception: null,
          },
          {
            description: 'DescOnly',
            id: './a[2]',
            status: 'passed',
            pending_message: null,
            exception: null,
          },
          { id: './a[3]', status: 'passed', pending_message: null, exception: null },
          { status: 'passed', pending_message: null, exception: null },
        ],
        summary: {
          example_count: 4,
          failure_count: 0,
          pending_count: 0,
          errors_outside_of_examples_count: 0,
        },
      }),
    ),
  );
  assert.deepEqual(
    labeled.map((c) => c.id),
    ['Full', 'DescOnly', './a[3]', '(no name)'],
  );

  // RS04 + Item 1 open minor: failed example combined with count disagreement MUST throw UnreadableReport.
  assert.throws(
    () =>
      rspecJson(
        Buffer.from(
          JSON.stringify({
            examples: [{ full_description: 'boom', status: 'failed' }],
            summary: {
              example_count: 1,
              failure_count: 0,
              pending_count: 0,
              errors_outside_of_examples_count: 0,
            },
          }),
        ),
      ),
    UnreadableReport,
  );

  // RS08: 0.5 and null on every count starting from a 1-pass baseline.
  for (const field of [
    'example_count',
    'failure_count',
    'pending_count',
    'errors_outside_of_examples_count',
  ] as const) {
    for (const badVal of [0.5, null]) {
      const summary: Record<string, unknown> = {
        example_count: 1,
        failure_count: 0,
        pending_count: 0,
        errors_outside_of_examples_count: 0,
      };
      summary[field] = badVal;
      assert.throws(
        () =>
          rspecJson(
            Buffer.from(
              JSON.stringify({
                examples: [{ full_description: 'ok', status: 'passed' }],
                summary,
              }),
            ),
          ),
        UnreadableReport,
        `${field}=${String(badVal)}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 6. Q01..Q07 + A01..A05 — JUnit allowExtraSuiteTests & pytest repr identity
// ---------------------------------------------------------------------------

test('Q01 + Q03 + Q05 + A01..A05: JUnit exact tests=1/3 matrix and pytest two-run repr stability vs literal distinctness', () => {
  const xml1 = Buffer.from(
    '<testsuites><testsuite name="pytest" tests="1" failures="0" errors="0" skipped="0"><testcase classname="tests.test_m" name="test_a" /></testsuite></testsuites>',
  );
  const xml3 = Buffer.from(
    '<testsuites><testsuite name="pytest" tests="3" failures="0" errors="0" skipped="0"><testcase classname="tests.test_m" name="test_a" /></testsuite></testsuites>',
  );
  assert.equal(readJUnit(xml1).cases.length, 1);
  assert.equal(readJUnit(xml1, { allowExtraSuiteTests: false }).cases.length, 1);
  assert.equal(readJUnit(xml1, { allowExtraSuiteTests: true }).cases.length, 1);
  assert.throws(() => readJUnit(xml3), /invalid_report|mismatch|count/iu);
  assert.throws(
    () => readJUnit(xml3, { allowExtraSuiteTests: false }),
    /invalid_report|mismatch|count/iu,
  );
  assert.equal(readJUnit(xml3, { allowExtraSuiteTests: true }).cases.length, 1);

  // Q05: swapped failures/errors counts with equal sum refuse as inconsistent_report.
  const listing = Buffer.from('tests/test_m.py::test_a\n\n1 test collected in 0.01s\n');
  const failXmlWithErrorCount = Buffer.from(
    '<testsuites><testsuite name="pytest" tests="1" failures="0" errors="1" skipped="0"><testcase classname="tests.test_m" name="test_a"><failure message="no">x</failure></testcase></testsuite></testsuites>',
  );
  const evSwap = readPytestEvidence({
    members: ['tests/test_m.py'],
    listing,
    report: failXmlWithErrorCount,
    exit: 1,
  });
  assert.equal(evSwap.outcome, 'refused');

  // A01 + A03: two-run object & dual-repr stability, and literal < / > / hex / at separation.
  const runEvidence = (listName: string, reportName: string) =>
    readPytestEvidence({
      members: ['tests/test_m.py'],
      listing: Buffer.from(`tests/test_m.py::${listName}\n\n1 test collected in 0.01s\n`),
      report: Buffer.from(
        `<testsuites><testsuite name="pytest" tests="1" failures="0" errors="0" skipped="0"><testcase classname="tests.test_m" name="${reportName.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}" /></testsuite></testsuites>`,
      ),
      exit: 0,
      exact: true,
    });

  const obj1 = runEvidence(
    'test_o[<object object at 0x1111>-<object object at 0x2222>]',
    'test_o[<object object at 0x3333>-<object object at 0x4444>]',
  );
  const obj2 = runEvidence(
    'test_o[<object object at 0x5555>-<object object at 0x6666>]',
    'test_o[<object object at 0x7777>-<object object at 0x8888>]',
  );
  assert.equal(obj1.outcome, 'read');
  assert.equal(obj2.outcome, 'read');
  const id1 = obj1.files[0]?.detail?.[0]?.id;
  const id2 = obj2.files[0]?.detail?.[0]?.id;
  assert.ok(typeof id1 === 'string' && id1.length > 0);
  assert.equal(id1, id2);

  // Changing literal text between two object reprs produces a distinct ID and foreign_case on cross-pair.
  const diffLit = runEvidence(
    'test_o[<object object at 0x1111>-<object object at 0x2222>]',
    'test_o[<object object at 0x1111>+<object object at 0x2222>]',
  );
  assert.equal(diffLit.outcome, 'refused');
  assert.equal(diffLit.reason, 'foreign_case');

  // Unmatched '>' stays literal and distinct across address changes.
  const unmatched = runEvidence('test_u[value at 0x1111>]', 'test_u[value at 0x2222>]');
  assert.equal(unmatched.outcome, 'refused');
  assert.equal(unmatched.reason, 'foreign_case');
});

// ---------------------------------------------------------------------------
// 7. EX09, G36, G39, G41, G31, Windows python3.exe & junction checks
// ---------------------------------------------------------------------------

test('EX09: intermediate directory link bouncing through checkout and back outside is refused (runs on Windows via junctions)', (t) => {
  const root = tempRoot(t, 'temrax-542-ex09-');
  const repo = join(root, 'repo');
  const ext = join(root, 'external');
  const outsideDir = join(ext, 'outside-bin');
  mkdirSync(join(repo, 'bounce'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const exe = join(outsideDir, process.platform === 'win32' ? 'python.exe' : 'python');
  writeFileSync(exe, '#!/bin/sh\necho ok\n', { mode: 0o755 });

  // ext/entry -> repo/bounce/jump -> ext/outside-bin (bounces into checkout and exits again!).
  const jump = join(repo, 'bounce', 'jump');
  const entry = join(ext, 'entry');
  const dirType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(outsideDir, jump, dirType);
  symlinkSync(jump, entry, dirType);

  assert.throws(
    () => checkedPythonEnvironment(repo, join(entry, basename(exe)), process.platform),
    { code: 'missing_python' },
  );

  // Control: direct external directory link NOT touching repo succeeds.
  const cleanEntry = join(ext, 'clean-entry');
  symlinkSync(outsideDir, cleanEntry, dirType);
  const ok = checkedPythonEnvironment(repo, join(cleanEntry, basename(exe)), process.platform);
  assert.equal(ok.executable, join(cleanEntry, basename(exe)));
});

test('G36: invalid UTF-8 bytes from git rev-parse --git-common-dir refuse PATH fallback with missing_python', async (t) => {
  const root = tempRoot(t, 'temrax-542-g36-');
  const repo = makeRepository(root, {
    'test_a.py': 'def test_a(): pass\n',
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'py',
              tool: 'python',
              args: ['-B', '-m', 'pytest', '--junitxml={reports}/p.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/p.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  });
  const candidate = { repository: repo, git: gitPath() };
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  const configuration = await checkedBase(candidate, base);
  const { host } = makeHost(t);
  const tools = join(root, 'tools');
  mkdirSync(tools);
  writeFileSync(join(tools, process.platform === 'win32' ? 'python.exe' : 'python'), 'x', {
    mode: 0o755,
  });

  const original = child.execFileSync;
  t.mock.method(
    child,
    'execFileSync',
    new Proxy(original, {
      apply(target, self, args) {
        if (args[1]?.includes('--git-common-dir')) {
          return Buffer.from([0xff, 0xfe, 0x0a, 0xff, 0xfe, 0x0a]);
        }
        return Reflect.apply(target, self, args);
      },
    }),
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  await assert.rejects(
    commandProfile({
      host: { ...host, environment: { PATH: tools } },
      candidate,
      configuration,
      base,
      tools: new Map(),
      state: join(root, 'state'),
    }),
    { code: 'missing_python', message: /Git.*worktree/u },
  );
});

test('G39 + Windows python3.exe: local venv and Conda honor toolName python3 on win32', (t) => {
  const root = tempRoot(t, 'temrax-542-win-py3-');
  const extHome = join(root, 'ext-home');
  mkdirSync(extHome, { recursive: true });
  const repo = join(root, 'app');
  const head = initGitRepo(repo, {
    '.gitignore': '.venv/\n',
    'tests/test_ok.py': 'def test_ok(): pass\n',
  });
  const candidate = { repository: repo, git: gitPath() };

  // Local venv with Scripts/python3.exe only -> toolName 'python3' finds python3.exe!
  const venv = join(repo, '.venv');
  const scripts = join(venv, 'Scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(venv, 'pyvenv.cfg'), `home = ${extHome}\n`);
  const py3 = join(scripts, 'python3.exe');
  writeFileSync(py3, 'py3');
  const onlyPy3 = resolvePythonEnvironment(candidate, {}, 'win32', { head, toolName: 'python3' });
  assert.equal(onlyPy3.executable, py3);
  assert.equal(onlyPy3.projectEnvironment, '.venv/');

  // Adding Scripts/python.exe alongside python3.exe: python3 still prefers python3.exe; python prefers python.exe.
  const py = join(scripts, 'python.exe');
  writeFileSync(py, 'py');
  assert.equal(
    resolvePythonEnvironment(candidate, {}, 'win32', { head, toolName: 'python3' }).executable,
    py3,
  );
  assert.equal(
    resolvePythonEnvironment(candidate, {}, 'win32', { head, toolName: 'python' }).executable,
    py,
  );

  // G39: Windows Conda honors python3.exe when toolName is 'python3'.
  const conda = join(root, 'conda-env');
  mkdirSync(conda, { recursive: true });
  const condaPy3 = join(conda, 'python3.exe');
  const condaPy = join(conda, 'python.exe');
  writeFileSync(condaPy3, 'conda-py3');
  writeFileSync(condaPy, 'conda-py');
  installFixturePytest(conda, 'win32');
  const environment = { CONDA_PREFIX: conda };
  const options = { head, toolName: 'python3' } as const;
  const local = resolveOptionalPythonEnvironment(candidate, environment, 'win32', options);
  assert.equal(local?.executable, py3);

  const repository = join(root, 'without-venv');
  const otherHead = initGitRepo(repository, { 'tests/test_ok.py': 'def test_ok(): pass\n' });
  const picked = resolveOptionalPythonEnvironment(
    { repository, git: gitPath() },
    environment,
    'win32',
    {
      head: otherHead,
      toolName: 'python3',
    },
  );
  assert.equal(picked?.executable, condaPy3);
});

test('G41 + G31: main-checkout PATH fallback validates/binds pyvenv.cfg and commandProfile binds python:<name> into profile digest', async (t) => {
  const root = tempRoot(t, 'temrax-542-g41-g31-');
  const extHome = join(root, 'ext-home');
  mkdirSync(extHome, { recursive: true });
  const repo = makeRepository(root, {
    'test_a.py': 'def test_a(): pass\n',
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'unit',
              tool: 'python',
              args: ['-B', '-m', 'pytest', '--junitxml={reports}/p.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/p.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  });
  const candidate = { repository: repo, git: gitPath() };
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  const configuration = await checkedBase(candidate, base);
  const { host } = makeHost(t);

  // External PATH venv with valid pyvenv.cfg -> accepted, cfg bound, python:unit registered in profile.tools.
  const pathVenv = join(root, 'path-venv');
  const pathBin = join(pathVenv, 'bin');
  mkdirSync(pathBin, { recursive: true });
  const pyExe = join(pathBin, process.platform === 'win32' ? 'python.exe' : 'python');
  const cfgPath = join(pathVenv, 'pyvenv.cfg');
  writeFileSync(pyExe, '#!/bin/sh\necho v1\n', { mode: 0o755 });
  writeFileSync(cfgPath, `home = ${extHome}\n`);

  const profile1 = await commandProfile({
    host: { ...host, environment: { PATH: pathBin } },
    candidate,
    configuration,
    base,
    tools: new Map(),
    state: join(root, 'state'),
  });
  assert.ok(profile1.tools.has('python:unit'));
  assert.deepEqual(profile1.tools.get('python:unit')?.files, [cfgPath]);
  const digestBefore = environmentProfileDigest(profile1.environment, profile1.tools);

  // Mutating pyvenv.cfg changes the digest (G31 / G41 binding).
  writeFileSync(cfgPath, `home = ${extHome}\n# mutated\n`);
  const digestAfterCfg = environmentProfileDigest(profile1.environment, profile1.tools);
  assert.notEqual(digestAfterCfg, digestBefore);

  // Mutating pyvenv.cfg to point inside checkout refuses main-checkout PATH fallback fail-closed (G41)!
  writeFileSync(cfgPath, `home = ${repo}\n`);
  assert.throws(() => checkedPathPython(repo, pyExe, process.platform), { code: 'missing_python' });
  await assert.rejects(
    commandProfile({
      host: { ...host, environment: { PATH: pathBin } },
      candidate,
      configuration,
      base,
      tools: new Map(),
      state: join(root, 'state'),
    }),
    { code: 'missing_python' },
  );
});

test('G04 + G06 + G11 + G13 + G14 + G16 + G20 + G23 + G25 + V03: in-project venv refusal matrix and verify plan counts', async (t) => {
  const root = tempRoot(t, 'temrax-542-stepb-');
  const extHome = join(root, 'ext-home');
  mkdirSync(extHome, { recursive: true });
  const repo = join(root, 'app');
  const head = initGitRepo(repo, {
    '.gitignore': '.venv/\n.venv2/\n',
    'temrax.config.json': JSON.stringify({
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    'tests/test_ok.py': 'def test_ok():\n    assert True\n',
  });
  const candidate = { repository: repo, git: gitPath() };
  const binName = process.platform === 'win32' ? 'Scripts' : 'bin';
  const exeName = process.platform === 'win32' ? 'python.exe' : 'python';

  const makeLocal = (name: string) => {
    const dir = join(repo, name);
    mkdirSync(join(dir, binName), { recursive: true });
    writeFileSync(join(dir, 'pyvenv.cfg'), `home = ${extHome}\n`);
    writeFileSync(join(dir, binName, exeName), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    return dir;
  };
  const venv1 = makeLocal('.venv');

  // G11 + G13: local pyvenv.cfg 65,536 accepted, 65,537 refused, invalid UTF-8, duplicate key, relative/file/empty home -> python_env_invalid.
  const baseLine = `home = ${extHome}\n`;
  writeFileSync(join(venv1, 'pyvenv.cfg'), baseLine + 'a'.repeat(65536 - baseLine.length));
  assert.equal(
    resolvePythonEnvironment(candidate, {}, process.platform, { head }).projectEnvironment,
    '.venv/',
  );
  writeFileSync(join(venv1, 'pyvenv.cfg'), baseLine + 'a'.repeat(65537 - baseLine.length));
  assert.throws(() => resolvePythonEnvironment(candidate, {}, process.platform, { head }), {
    code: 'python_env_invalid',
  });
  writeFileSync(join(venv1, 'pyvenv.cfg'), Buffer.from([0xff, 0xfe]));
  assert.throws(() => resolvePythonEnvironment(candidate, {}, process.platform, { head }), {
    code: 'python_env_invalid',
  });
  const extFile = join(extHome, 'not-a-dir.txt');
  writeFileSync(extFile, 'file');
  for (const badCfg of [
    `home = ${extHome}\nHOME = ${extHome}\n`,
    `home = \n`,
    `home = relative/path\n`,
    `home = ${extFile}\n`,
  ]) {
    writeFileSync(join(venv1, 'pyvenv.cfg'), badCfg);
    assert.throws(() => resolvePythonEnvironment(candidate, {}, process.platform, { head }), {
      code: 'python_env_invalid',
    });
  }
  writeFileSync(join(venv1, 'pyvenv.cfg'), baseLine);

  // G16: second VALID pyvenv.cfg beside interpreter still refuses python_env_unsafe_home.
  const shadow = join(venv1, binName, 'pyvenv.cfg');
  writeFileSync(shadow, `home = ${extHome}\n`);
  assert.throws(() => resolvePythonEnvironment(candidate, {}, process.platform, { head }), {
    code: 'python_env_unsafe_home',
  });
  rmSync(shadow);

  // G06: modified committed .gitignore still ignoring .venv/ refuses python_env_unignored.
  writeFileSync(join(repo, '.gitignore'), '.venv/\n.venv2/\n# dirty\n');
  assert.throws(() => resolvePythonEnvironment(candidate, {}, process.platform, { head }), {
    code: 'python_env_unignored',
  });
  writeFileSync(join(repo, '.gitignore'), '.venv/\n.venv2/\n');

  // G20 + G23: two valid root venvs refuse python_env_ambiguous; invalid VIRTUAL_ENV does not fall back to sole valid venv.
  const venv2 = makeLocal('.venv2');
  assert.throws(() => resolvePythonEnvironment(candidate, {}, process.platform, { head }), {
    code: 'python_env_ambiguous',
  });
  writeFileSync(join(venv2, 'pyvenv.cfg'), 'home = relative/bad\n');
  assert.throws(
    () => resolvePythonEnvironment(candidate, { VIRTUAL_ENV: venv2 }, process.platform, { head }),
    { code: 'python_env_invalid' },
  );
  rmSync(venv2, { recursive: true, force: true });

  // G25 + V03: CLI `verify plan` reports pythonEnvironment + inventory.total=1 + notListable=0;
  // explicit `--python` pointing inside in-project .venv refuses invalid_option.
  writeFileSync(join(repo, 'tests/test_ok.py'), 'def test_ok():\n    assert 2 == 2\n');
  git(repo, ['add', 'tests/test_ok.py']);
  git(repo, ['commit', '--quiet', '-m', 'Update test']);
  const contract = join(root, 'contract.json');
  writeFileSync(contract, JSON.stringify(CONTRACT));
  const { host: plain, lines } = makeHost(t);
  const { VIRTUAL_ENV: _v, CONDA_PREFIX: _c, ...cleanEnv } = plain.environment;
  const okList: Execution = async () => ({
    started: true,
    confirmedEnd: true,
    aborted: false,
    expired: false,
    code: 0,
    stdout: 'tests/test_ok.py::test_ok\n\n1 test collected in 0.01s\n',
    stderr: '',
  });
  const planExit = await verify(
    ['plan', '--repository', repo, '--git', gitPath(), '--base', head, '--contract', contract],
    {
      ...plain,
      environment: cleanEnv,
      execution: (slot) => (basename(slot) === 'adapter' ? adapter : okList),
    },
  );
  assert.equal(planExit, EXIT.passed);
  const planJson = JSON.parse(lines.at(-1)!) as {
    outcome: string;
    pythonEnvironment: string;
    inventory: { total: number; notListable: number };
  };
  assert.equal(planJson.outcome, 'planned');
  assert.equal(planJson.pythonEnvironment, '.venv/');
  assert.equal(planJson.inventory.total, 1);
  assert.equal(planJson.inventory.notListable, 0);

  // V03: explicit --python pointing inside in-project .venv must refuse invalid_option (never accept in-project --python).
  const { host: h2, lines: l2 } = makeHost(t);
  const badFlagExit = await run(
    [
      'verify',
      'plan',
      '--repository',
      repo,
      '--git',
      gitPath(),
      '--base',
      head,
      '--contract',
      contract,
      '--python',
      join(venv1, binName, exeName),
    ],
    {
      ...h2,
      environment: cleanEnv,
      execution: () => {
        assert.fail('must not start execution on invalid --python');
      },
    },
  );
  assert.equal(badFlagExit, EXIT.refused);
  assert.equal((JSON.parse(l2.at(-1)!) as { refusal: string }).refusal, 'invalid_option');

  // G04: nested tracked file inside .venv/lib/mod.py refuses python_env_tracked!
  mkdirSync(join(venv1, 'lib'), { recursive: true });
  writeFileSync(join(venv1, 'lib', 'mod.py'), 'x = 1\n');
  git(repo, ['add', '--force', '.venv/lib/mod.py']);
  assert.throws(() => resolvePythonEnvironment(candidate, {}, process.platform, { head }), {
    code: 'python_env_tracked',
  });
});

test('N08: a note cannot turn an empty or excessive preset into a successful setup', async (t) => {
  const preset = presets.find((p) => p.title === 'Bazel');
  assert.ok(preset);
  let count = 0;
  t.mock.method(preset, 'commands', () => ({
    commands: Array.from({ length: count }, (_, i) => ({ ...tool, name: 'suite' + i })),
    environment: [],
    notes: ['Only a hint.'],
  }));
  const w = setupCase(t, { 'service/WORKSPACE': '' });
  for (const n of [0, 65]) {
    count = n;
    const answer = await w.start();
    assert.equal(answer.refusal, n ? 'stack_unsupported' : 'stack_unknown');
    if (n) assert.match(answer.message, /65 .*64/u);
    assert.doesNotMatch(w.shown.join('\n') + JSON.stringify(answer), /Only a hint/u);
  }
});

test('RSpec trims labels, falls through blank fields and refuses an uncounted failure', () => {
  const read = (failure_count: number) =>
    rspecJson(
      Buffer.from(
        JSON.stringify({
          examples: [
            { status: 'failed', full_description: ' ', description: ' label ', id: 'one' },
            { status: 'passed', full_description: '', description: '\t', id: ' two ' },
            { status: 'pending', full_description: ' ', description: '', id: '  ' },
          ],
          summary: {
            example_count: 3,
            pending_count: 1,
            failure_count,
            errors_outside_of_examples_count: 0,
          },
        }),
      ),
    );
  assert.deepEqual(read(1), [
    { id: 'label', outcome: 'failed' },
    { id: 'two', outcome: 'passed' },
    { id: '(no name)', outcome: 'skipped' },
  ]);
  assert.throws(() => read(0), UnreadableReport);
});

test('approval names the relative Python environment and a POSIX run retains it', async (t) => {
  const w = verifyWorld(
    t,
    {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
    },
    { '.gitignore': '.venv/\n', 'tests/test_number.py': 'def test_rounding(): pass\n' },
  );
  const fixture = pythonFixture(w.repository, join(w.root, 'external'), '.venv');
  const host = { ...w.host, execution: fixture.execution };
  const approve = [
    'verify',
    'approve',
    ...w.shared(),
    '--approver-profile',
    'example-architect',
    '--evidence',
    'tests/test_number.py:1',
  ];
  assert.equal(await run(approve, host), EXIT.passed, w.lines.at(-1));
  assert.equal(w.line().outcome, 'approved');
  assert.equal(w.line().pythonEnvironment, '.venv/');
  if (process.platform === 'win32') return;
  assert.equal(await run(['verify', 'run', ...w.shared()], w.host), EXIT.passed, w.lines.at(-1));
  assert.equal(w.line().pythonEnvironment, '.venv/');
  assert.equal(readFileSync(fixture.log, 'utf8'), 'run\n');
  const caches = readFileSync(fixture.log.replace(/\.log$/u, '.cache'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(caches.length, 2);
  assert.equal(caches[0], caches[1]);
  assert.ok(!caches[0]!.includes(w.repository));
  writeFileSync(fixture.log + '.failure', 'red');
  assert.equal(
    await run(['verify', 'run', ...w.shared()], w.host),
    EXIT.domainBlocked,
    w.lines.at(-1),
  );
  assert.equal(w.line().pythonEnvironment, '.venv/');
  assert.equal(w.line().reason, 'red_evidence');
  assert.equal(w.line().green, null);
});

test(
  'delivery identifies the project Python environment again on reuse',
  { skip: process.platform === 'win32' ? 'POSIX Python stand-in' : false },
  async (t) => {
    const { world, row, target, hostFor } = await setup(t, 'python');
    // Use an already ignored directory in the committed delivery fixture.
    const fixture = pythonFixture(world.work, join(world.world.root, 'external'), '.pytest_cache');
    const host = hostFor([row]);
    const deliver = async () => {
      const exit = await deliverProject(host, target);
      const line = JSON.parse(world.world.lines.at(-1)!);
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.equal(line.outcome, 'merged');
      assert.equal(line.pythonEnvironment, '.pytest_cache/');
      assert.match(line.green, /^[a-f0-9]{64}$/u);
      assert.equal(readFileSync(fixture.log, 'utf8'), 'run\n');
      return line.green;
    };
    const first = await deliver();
    assert.equal(await deliver(), first);
  },
);

test('64 colliding 32-character names keep the notes separate and parse as version 10', (t) => {
  const w = makeWorld(t);
  const projects = Array.from({ length: 64 }, (_, i) => ({
    folder: 'a'.repeat(28) + '-' + i,
    preset: {
      title: 'Example',
      markers: ['marker'],
      commands: () => ({
        commands: [
          {
            name: 'b'.repeat(32),
            tool: 'tool',
            args: ['--out={reports}/r.xml'],
            reports: [{ files: '{reports}/r.xml' }],
            format: 'junit-xml',
          },
        ],
        environment: [],
        testFiles: 1,
        notes:
          i === 0
            ? ['  Install X first. ', '', '   ', 'Use Y.']
            : ['Use Y.', 'Install X first.', 'Third.'],
      }),
    },
  }));
  const { setup, notes } = recognizedCommands(w.repository, [], null, projects);
  assert.deepEqual(notes, ['Install X first.', 'Use Y.', 'Third.']);
  assert.ok(setup);
  assert.deepEqual(Object.keys(setup).sort(), ['commands', 'environment']);
  assert.equal(setup.commands.length, 64);
  assert.deepEqual(
    setup.commands.map((c) => c.cwd),
    projects.map((p) => p.folder),
  );
  assert.equal(new Set(setup.commands.map((command) => command.name)).size, 64);
  for (const command of setup.commands) {
    assert.ok(command.name.length <= 32);
    assert.ok(!('notes' in command || 'testFiles' in command));
  }
  parseConfig(
    JSON.stringify({ schemaVersion: 10, evidence: { stack: { adapter: 'command', ...setup } } }),
  );
});

test('a preset refusal keeps its complete reason at the tie and blocks above it', (t) => {
  const w = makeWorld(t);
  const accepted = {
    folder: 'a',
    preset: {
      title: 'Go',
      markers: ['go.mod'],
      commands: () => ({
        commands: [
          {
            name: 'go',
            tool: 'go',
            args: ['test', '-json'],
            format: 'go-json',
            reports: [{ files: '{reports}/go.json' }],
          },
        ],
        environment: [],
        testFiles: 1,
        notes: ['Note'],
      }),
    },
  };
  const refused = {
    folder: 'b',
    preset: { title: 'Python', markers: ['pytest.ini'], commands: () => 'Use another runner.' },
  };
  const answer = (count: number) =>
    recognizedCommands(
      w.repository,
      ['a/go.mod', 'b/pytest.ini', ...Array.from({ length: count }, (_, i) => `b/test_${i}.py`)],
      null,
      [accepted, refused],
    );
  assert.throws(() => answer(2), { code: 'stack_unsupported' });
  assert.deepEqual(answer(1).notes, ['Note']);
  assert.deepEqual(answer(1).notRun, [
    {
      technology: 'Python',
      folder: 'b',
      file: 'b/pytest.ini',
      reason: 'could not be configured automatically: Use another runner.',
    },
  ]);
});

test('every Bazel marker selects exactly one preset and names it once without rules', async (t) => {
  for (const marker of ['MODULE.bazel', 'WORKSPACE', 'WORKSPACE.bazel']) {
    assert.deepEqual(
      findProjects([marker]).map((p) => p.preset.title),
      ['Bazel'],
    );
    const w = makeWorld(t, {
      config: null,
      candidateFiles: { [marker]: '', 'BUILD.bazel': 'cc_library(name = "lib")\n' },
    });
    assert.equal(await run(['init', '--repository', w.repository], w.host), EXIT.refused);
    const answer = JSON.parse(w.lines.at(-1)!);
    assert.equal(answer.refusal, 'stack_unknown');
    assert.equal(answer.message.match(/\bBazel\b/gu)?.length, 1);
    assert.doesNotMatch(answer.message, /C or C\+\+/u);
  }
});

test('confirmation reports the environment of the predicted merge, never the source checkout', async (t) => {
  const w = verifyWorld(
    t,
    {
      schemaVersion: 7,
      ...teamProject,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
    },
    { '.gitignore': '.venv/\nsource/\n', 'tests/test_number.py': 'def test_rounding(): pass\n' },
  );
  git(w.repository, ['config', '--local', 'temrax.account', 'toy-owner']);
  const home = join(w.root, 'external');
  pythonFixture(w.repository, home, 'source');
  const parent = join(w.state, 'confirm');
  const args = [
    'verify',
    'confirm',
    ...w.shared(),
    '--head',
    w.candidate,
    '--approver-profile',
    'example-architect',
    '--evidence',
    'tests/test_number.py:1',
  ];
  assert.equal(await run(args, w.host), EXIT.refused, w.lines.at(-1));
  assert.equal(w.line().refusal, 'missing_python');
  // Prepare a local environment only when the fresh worktree exists.
  let local: ReturnType<typeof pythonFixture> | undefined;
  const host = {
    ...w.host,
    get environment() {
      const merge = existsSync(parent)
        ? readdirSync(parent).find((name) => name.startsWith('merge-'))
        : undefined;
      if (merge && existsSync(join(parent, merge, '.gitignore')))
        local ??= pythonFixture(join(parent, merge), home, '.venv');
      return w.host.environment;
    },
    execution: (slot: string) => local?.execution(slot) ?? w.host.execution(slot),
  };
  assert.equal(await run(args, host), EXIT.passed, w.lines.at(-1));
  assert.equal(w.line().outcome, 'confirmed');
  assert.equal(w.line().pythonEnvironment, '.venv/');
  assert.deepEqual(readdirSync(parent), []);
});

test('malformed RSpec examples reach the example checks with complete matching counts', () => {
  for (const examples of [null, [null], [{}]]) {
    const summary = {
      example_count: examples?.length ?? 0,
      failure_count: 0,
      pending_count: 0,
      errors_outside_of_examples_count: 0,
    };
    assert.throws(
      () => rspecJson(Buffer.from(JSON.stringify({ examples, summary }))),
      UnreadableReport,
    );
  }
});

test('init routes preset answers to distinct terminal lines on repeat Node and command setup', async (t) => {
  const preset = presets.find((p) => p.title === 'Bazel');
  assert.ok(preset);
  // Only the preset answer is supplied. Discovery, command selection and output are real.
  t.mock.method(preset, 'commands', () => ({
    commands: [
      {
        name: 'unit',
        tool: 'tool',
        args: ['--out={reports}/r.xml'],
        reports: [{ files: '{reports}/r.xml' }],
        format: 'junit-xml',
      },
    ],
    environment: [],
    notes: ['  Install X first. ', '', '   ', 'Use Y.', 'Install X first.', 'Third.'],
  }));
  const before =
    JSON.stringify(
      {
        schemaVersion: 7,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      },
      null,
      2,
    ) + '\n';
  for (const kept of [true, false]) {
    const { host, root, lines } = makeHost(t);
    const folder = makeRepository(root, {
      'service/WORKSPACE': '',
      ...(kept
        ? {
            'package.json': JSON.stringify({
              scripts: { test: 'node --test "test/**/*.test.js"' },
            }),
            'test/sum.test.js': '',
            'temrax.config.json': before,
          }
        : {}),
    });
    const shown: string[] = [];
    const terminal = () => ({
      show: (line: string) => void shown.push(line),
      ask: async () => assert.fail('unexpected prompt'),
    });
    assert.equal(
      await run(['init', '--repository', folder], { ...host, terminal }),
      EXIT.passed,
      lines.at(-1),
    );
    const output = shown.join('\n');
    const answer = JSON.parse(lines.at(-1)!);
    const config = readFileSync(join(folder, 'temrax.config.json'), 'utf8');
    const note = /Install X first|Use Y\.|Third\./u;
    assert.deepEqual(
      output.split('\n').filter((line) => note.test(line)),
      ['Install X first.', 'Use Y.', 'Third.'],
    );
    for (const text of [lines.join('\n'), config]) {
      assert.doesNotMatch(text, note);
      assert.doesNotMatch(text, /"notes"\s*:/u);
    }
    if (kept) {
      assert.equal(config, before);
      assert.deepEqual(answer.notCovered, [{ technology: 'Bazel', folder: 'service' }]);
      assert.match(output, /does not test Bazel in "service"/u);
    } else {
      assert.equal(JSON.parse(config).evidence.stack.adapter, 'command');
      shown.length = 0;
      assert.equal(
        await run(['init', '--repository', folder], { ...host, terminal }),
        EXIT.passed,
        lines.at(-1),
      );
      assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);
      assert.equal(readFileSync(join(folder, 'temrax.config.json'), 'utf8'), config);
      assert.deepEqual(
        shown
          .join('\n')
          .split('\n')
          .filter((line) => note.test(line)),
        ['Install X first.', 'Use Y.', 'Third.'],
      );
      assert.doesNotMatch(lines.at(-1)!, note);
      const custom = config.replace('"tool": "tool"', '"tool": "other"');
      assert.notEqual(custom, config);
      writeFileSync(join(folder, 'temrax.config.json'), custom);
      shown.length = 0;
      assert.equal(await run(['init', '--repository', folder], { ...host, terminal }), EXIT.passed);
      assert.doesNotMatch(shown.join('\n'), note);
      assert.equal(readFileSync(join(folder, 'temrax.config.json'), 'utf8'), custom);
    }
  }
});

function covered(folder: string, title: string, testFiles?: number, notes?: readonly string[]) {
  return {
    folder,
    preset: {
      title,
      markers: ['marker'],
      commands: () => ({
        commands: [tool],
        environment: [],
        ...(testFiles === undefined ? {} : { testFiles }),
        ...(notes ? { notes } : {}),
      }),
    },
  };
}
function blocked(folder: string, title = 'Python', reason = 'Unsupported runner.') {
  return { folder, preset: { title, markers: ['marker'], commands: () => reason } };
}

test('R01–R06 R11–R13: explicit counts, refused counts and sums across stacks', (t) => {
  const { root } = makeHost(t);
  const result = (paths: string[], ...projects: FoundProject[]) =>
    recognizedCommands(root, paths.sort(), null, projects);
  const js = covered('ui', 'JavaScript');
  const py = blocked('service');
  const ui = numbered(2, 'ui/a', '.test.js');
  const service = numbered(3, 'service/test_', '.py');
  const failure = { code: 'stack_unsupported' };
  for (const size of [2, 1]) {
    const answer = result([...ui.slice(0, size), service[0]!, 'service/marker'], js, py);
    assert.deepEqual(answer.notRun, [
      {
        technology: 'Python',
        folder: 'service',
        file: 'service/marker',
        reason: 'could not be configured automatically: Unsupported runner.',
      },
    ]);
  }
  assert.throws(() => result([ui[0]!, ...service.slice(0, 2)], js, py), failure);
  assert.throws(() => result(ui, covered('ui', 'JavaScript', 0, ['Note']), py), failure);
  const count = covered('ui', 'JavaScript', 2);
  assert.equal(result(service.slice(0, 2), count, py).notRun?.length, 1);
  assert.throws(() => result(service.slice(0, 2), js, py), failure);
  for (const [generic, given] of [
    [1, 3],
    [3, 1],
    [2, 2],
  ] as const) {
    const paths = service.slice(0, generic);
    const callback = (project: PresetProject) => {
      assert.deepEqual(
        project.paths,
        paths.map((p) => p.slice(8)),
      );
      assert.equal(project.read('missing'), null);
      return given;
    };
    const select = () =>
      result([...paths], count, { ...py, preset: { ...py.preset, refusedTestFiles: callback } });
    if (generic === 2) assert.equal(select().notRun?.length, 1);
    else assert.throws(select, failure);
  }
  const group = [js, covered('go', 'Go'), py, blocked('rb', 'Ruby')];
  const tied = [ui[0]!, 'go/x_test.go', service[0]!, 'rb/spec/x_spec.rb'];
  assert.equal(result(tied, ...group).notRun?.length, 2);
  assert.throws(() => result([...tied, service[1]!], ...group), failure);
  assert.equal(
    result(
      [ui[0]!, service[0]!, 'tests/helpers.py', 'tests/conftest.py', 'tests/__init__.py'],
      js,
      py,
    ).notRun?.length,
    1,
  );
  const django = [ui[0]!, 'service/app/tests.py'];
  assert.equal(result(django, js, py).notRun?.length, 1);
  assert.throws(() => result([...django, 'service/other/tests.py'], js, py), failure);
  const reversed = [covered('service', 'Python'), blocked('ui', 'JavaScript')];
  assert.throws(() => result(django, ...reversed), failure);
  assert.equal(result([...django, 'service/tests/test_real.py'], ...reversed).notRun?.length, 1);
});

test('R08–R10 R15–R16: group stray files, sort all refusals and preserve punctuation', (t) => {
  const { root } = makeHost(t);
  const paths = [
    'tests/test_a.py',
    'test/b_test.py',
    'tools/tests/test_c.py',
    'tools/test/d_test.py',
  ].sort();
  const select = (count: number) =>
    recognizedCommands(root, paths, null, [covered('ui', 'JavaScript', count)]);
  const pair = select(4).notRun!;
  assert.deepEqual(
    pair.map((x) => [x.technology, x.folder, x.file]),
    [
      ['Python', '.', 'test/b_test.py'],
      ['Python', 'tools', 'tools/test/d_test.py'],
    ],
  );
  for (const entry of pair) assert.match(entry.reason, /without a Python project file/u);
  assert.throws(
    () => select(3),
    (e: Error) => e.message.includes('repository root') && e.message.includes('"tools"'),
  );
  const owned = recognizedCommands(
    root,
    ['service/tests/test_a.py', 'tools/tests/test_b.py', 'ui/unit.test.js'],
    null,
    [covered('ui', 'JavaScript'), covered('service', 'Python')],
  );
  assert.deepEqual(
    owned.notRun?.map((x) => x.folder),
    ['tools'],
  );
  const reasons = ['One.', 'Two..', 'Three?', 'Four'];
  const children = ['A', 'B', 'C', 'D'].map((name, i) => blocked(name, 'Python', reasons[i]));
  const files = [
    ...[1, 3, 3, 2].flatMap((n, i) => numbered(n, children[i]!.folder + '/test_', '.py')),
    ...numbered(4, 'E/tests/test_', '.py'),
  ].sort();
  const many = (count: number) =>
    recognizedCommands(root, files, null, [covered('ui', 'JavaScript', count), ...children]);
  assert.throws(
    () => many(1),
    (e: Error) => {
      assert.deepEqual(e.message.match(/"[ABCDE]"/gu), ['"E"', '"B"', '"C"', '"D"', '"A"']);
      assert.doesNotMatch(e.message, /more projects/u);
      for (const reason of reasons) assert.ok(e.message.includes(reason));
      return 'code' in e && e.code === 'stack_unsupported';
    },
  );
  const answer = many(13);
  assert.equal(answer.notRun?.length, 5);
  assert.deepEqual(
    answer.notRun?.slice(0, 4).map((x) => x.reason),
    reasons.map((r) => 'could not be configured automatically: ' + r),
  );
});

test('N03–N06: fresh adapters, unchanged repeats, siblings, JSON and combined command notes', async (t) => {
  for (const stack of ['node', 'python', 'command'] as const) {
    const { root, host, lines } = makeHost(t);
    const folder = makeRepository(
      root,
      stack === 'node' ? nodeFiles : stack === 'python' ? pyFiles : { ...nodeFiles, ...pyFiles },
    );
    const path = join(folder, 'temrax.config.json');
    const shown: string[] = [];
    const terminal = () => ({
      show: (text: string) => void shown.push(text),
      ask: async () => assert.fail('prompt'),
    });
    const setup = async (json: boolean, sibling: boolean) => {
      shown.length = 0;
      if (sibling) {
        mkdirSync(join(folder, 'side'));
        writeFileSync(join(folder, 'side/go.mod'), 'module example\n');
        git(folder, ['add', 'side/go.mod']);
        git(folder, ['commit', '-qm', 'Add sibling']);
      }
      const exit = await init(
        ['--repository', folder, ...(json ? ['--json'] : [])],
        { ...host, terminal },
        (dir, paths, adapter) => {
          const projects = findProjects(paths).map(({ folder, preset }) => ({
            folder,
            preset: {
              ...preset,
              commands: () => ({
                commands: [tool],
                environment: [],
                notes: [' Note ' + preset.title + ' '],
                ...(folder === '.' ? { withoutTests: ['empty'] } : {}),
              }),
            },
          }));
          const result = recognizedCommands(dir, paths, adapter, projects);
          return { ...result, notRun: [...(result.notRun ?? [])] };
        },
      );
      assert.equal(exit, 0, lines.at(-1));
      const line = JSON.parse(lines.at(-1)!);
      assert.equal(line.stack, stack);
      const text = readFileSync(path, 'utf8');
      assert.equal(JSON.parse(text).schemaVersion, stack === 'command' ? 10 : 7);
      assert.doesNotMatch(lines.at(-1)! + text, /"notes"|Note (?:JavaScript|Go|Python)/u);
      if (json) assert.deepEqual(shown, []);
      else {
        const expected =
          stack === 'command'
            ? ['Note JavaScript', 'Note Python']
            : [
                stack === 'node' ? 'Note JavaScript' : 'Note Python',
                ...(sibling ? ['Note Go'] : []),
              ];
        assert.deepEqual(
          shown
            .join('\n')
            .split('\n')
            .filter((x) => x.startsWith('Note ')),
          expected,
        );
        assert.match(shown.join('\n'), /empty/u);
        if (sibling)
          assert.ok(line.notCovered.some((p: { folder: string }) => p.folder === 'side'));
      }
      return { text, line };
    };
    const first = await setup(false, false);
    if (stack === 'command') {
      assert.equal(JSON.parse(first.text).evidence.stack.commands.length, 2);
      assert.ok(first.line.notCovered.length > 0);
      continue;
    }
    for (const [json, sibling] of [
      [true, false],
      [false, false],
      [false, true],
    ] as const) {
      const again = await setup(json, sibling);
      assert.equal(again.text, first.text);
      if (!sibling) assert.deepEqual(again.line.changed, []);
    }
  }
});

test('L04: the 65th Maven project needs aggregation before setup writes files', async (t) => {
  for (const n of [64, 65]) {
    const files: Record<string, string> = {};
    for (let i = 0; i < n; i++) {
      files['app' + i + '/pom.xml'] = '<project/>';
      files['app' + i + '/src/test/java/InvoiceTest.java'] = '';
    }
    const w = makeWorld(t, { config: null, candidateFiles: files });
    const before = w.listing(w.repository);
    const exit = await run(['init', '--repository', w.repository], w.host);
    const answer = JSON.parse(w.lines.at(-1)!);
    if (n === 64) {
      assert.equal(exit, EXIT.passed, w.lines.at(-1));
      const text = readFileSync(join(w.repository, 'temrax.config.json'), 'utf8');
      parseConfig(text);
      assert.equal(JSON.parse(text).schemaVersion, 10);
      assert.equal(JSON.parse(text).evidence.stack.commands.length, 64);
    } else {
      assert.equal(exit, EXIT.refused);
      assert.equal(answer.refusal, 'stack_unsupported');
      assert.match(answer.message, /65 Java or Kotlin test commands.*64.*one command/u);
      assert.deepEqual(w.listing(w.repository), before);
    }
  }
});
