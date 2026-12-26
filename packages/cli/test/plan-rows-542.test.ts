// Plan-row assertions and product-cure regressions for PR #542 (BEFORE-THE-ROUND.md Item 2).
import assert from 'node:assert/strict';
import child, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  unlinkSync,
  existsSync,
  readdirSync,
  chmodSync,
  renameSync,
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
import { basename, delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readJUnit } from '@temrax/schema/junit';
import { parseConfig } from '@temrax/schema/config';
import type { Execution } from '@temrax/supervisor/execution';
import { environmentProfileDigest, executePlan } from '@temrax/verify';
import { readPytestEvidence } from '@temrax/runner-pytest';
import { run } from '../src/cli.ts';
import { commandTool } from '../src/commands/adapter.ts';
import { jestJson } from '../src/commands/formats/jest-json.ts';
import { rspecJson } from '../src/commands/formats/rspec-json.ts';
import { trx } from '../src/commands/formats/trx.ts';
import { UnreadableReport, type ReportReader } from '../src/commands/formats/types.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { MAXIMUM_COMMANDS } from '../src/commands/limits.ts';
import { commandProfile, programOnPath } from '../src/commands/profile.ts';
import { recognizedCommands } from '../src/commands/setup.ts';
import { init } from '../src/init.ts';
import { EXIT } from '../src/outcome.ts';
import { findProjects, presets, type FoundProject } from '../src/presets/index.ts';
import { MAX_COMMANDS } from '../src/presets/javascript-project.ts';
import type { Preset, PresetAnswer, PresetProject } from '../src/presets/types.ts';
import {
  checkedPathPython,
  checkedPythonEnvironment,
  resolveOptionalPythonEnvironment,
  resolvePythonEnvironment,
} from '../src/python-env.ts';
import { verify } from '../src/verify.ts';
import { checkedBase } from '../src/verify-plan.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import {
  command,
  commandWorld,
  configuration,
  runOnce,
  commitAll,
  makeRepository,
} from './support/test-command.ts';
import { CONTRACT, verifyWorld } from './support/verify.ts';
import { gitPath, makeHost, makeWorld } from './support/world.ts';

import { currentReceipts } from '../../verify/src/execution.ts';
import { indexJournals } from '../../verify/src/reuse.ts';
import {
  ends,
  executionWorld,
  toyEnvironment,
  toyReport,
  toyTools,
} from '../../verify/test/support/execution.ts';
import { allGreen } from '../../verify/test/support/execution-cases.ts';
import { inventoryAnswer, verificationWorld } from '../../verify/test/support/verification.ts';
import { temporaryFolder, toyGroups, toyContract } from '../../verify/test/support/world.ts';
import { failedCases } from '../src/red-steps.ts';
import { deliverProject } from '../src/deliver.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { setup } from './support/delivery.ts';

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
  const picked = resolveOptionalPythonEnvironment(candidate, { CONDA_PREFIX: conda }, 'win32', {
    allowConda: true,
    head,
    toolName: 'python3',
  });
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

function pythonFixture(repository: string, home: string, folder: string, builtIn = true) {
  const windows = process.platform === 'win32';
  const root = join(repository, folder);
  const bin = join(root, windows ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, 'pyvenv.cfg'), `home = ${home}\n`);
  const program = join(bin, windows ? 'python.exe' : 'python');
  const listing = 'tests/test_number.py::test_rounding\n\n1 test collected in 0.01s\n';
  const xml =
    '<testsuites><testsuite name="pytest" errors="0" failures="0" skipped="0" tests="1"><testcase classname="tests.test_number" name="test_rounding" time="0.01"/></testsuite></testsuites>';
  writeFileSync(
    program,
    [
      '#!/bin/sh',
      'set -eu',
      'test "$1" = -B',
      ...(builtIn
        ? [
            'test "$PYTHONDONTWRITEBYTECODE" = 1',
            'for arg in "$@"; do case "$arg" in cache_dir=*) echo "$arg" >> "$0.cache" ;; esac; done',
          ]
        : []),
      'for arg in "$@"; do',
      ' case "$arg" in',
      ` --collect-only) printf '%s' '${listing}'; exit 0 ;;`,
      ' --junitxml=*) out="${arg#--junitxml=}"; mkdir -p "$(dirname "$out")"',
      '   echo run >> "$0.log"',
      `   if test -f "$0.log.failure"; then printf '%s' '${xml.replace('failures="0"', 'failures="1"').replace('/>', '><failure message="red"/></testcase>')}' > "$out"; exit 1; fi`,
      `   printf '%s' '${xml}' > "$out"; exit 0 ;;`,
      ' esac',
      'done',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const list: Execution = async ({ executable, args, env }) => {
    assert.equal(executable, program);
    assert.equal(env['PYTHONDONTWRITEBYTECODE'], '1');
    assert.ok(args.includes('--collect-only'));
    return {
      started: true,
      confirmedEnd: true,
      aborted: false,
      expired: false,
      code: 0,
      stdout: listing,
      stderr: '',
    };
  };
  return {
    execution: (slot: string) => (basename(slot) === 'adapter' ? adapter : list),
    log: program + '.log',
  };
}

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
const tool = {
  name: 'run',
  tool: 'tool',
  args: ['--out={reports}/r.xml'],
  reports: [{ files: '{reports}/r.xml' }],
  format: 'junit-xml',
};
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
const numbered = (n: number, prefix: string, suffix: string) =>
  Array.from({ length: n }, (_, i) => prefix + i + suffix);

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

const nodeFiles = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
  'test/sum.test.js': '',
};
const pyFiles = {
  'pyproject.toml': '[project]\nname="demo"\n',
  'tests/test_sum.py': 'def test_sum(): pass\n',
};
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
const bytes = (data: unknown) => Buffer.from(JSON.stringify(data));
test('RS02–RS10: vary each example, required count and summary independently', () => {
  const passed = { status: 'passed', exception: null, pending_message: null };
  const summary = {
    example_count: 1,
    failure_count: 0,
    pending_count: 0,
    errors_outside_of_examples_count: 0,
  };
  const read = (examples: unknown[], counts: object = summary) =>
    rspecJson(bytes({ examples, summary: counts }));
  assert.deepEqual(read([passed]), [{ id: '(no name)', outcome: 'passed' }]);
  const labels = [
    { full_description: 'full', description: 'description', id: 'id' },
    { description: 'description', id: 'id' },
    { id: 'id' },
    {},
  ];
  assert.deepEqual(
    read(
      labels.map((l) => ({ ...passed, ...l })),
      { ...summary, example_count: 4 },
    ),
    ['full', 'description', 'id', '(no name)'].map((id) => ({ id, outcome: 'passed' })),
  );
  for (const input of [
    Buffer.from([255]),
    Buffer.from('{'),
    ...[null, [], 4, 'invalid'].map(bytes),
  ])
    assert.throws(() => rspecJson(input), UnreadableReport);
  for (const record of [
    { summary },
    { examples: [passed] },
    { examples: [passed], summary: false },
    { examples: {}, summary },
  ])
    assert.throws(() => rspecJson(bytes(record)), UnreadableReport);
  for (const field of Object.keys(summary))
    for (const value of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
      assert.throws(() => read([passed], { ...summary, [field]: value }), UnreadableReport, field);
    }
  for (const update of [
    { status: undefined },
    { status: 'other' },
    { exception: {} },
    { pending_message: 'unexpected' },
  ])
    assert.throws(() => read([{ ...passed, ...update }]), UnreadableReport);
  for (const update of [
    { example_count: 0 },
    { example_count: 2 },
    { failure_count: 1 },
    { pending_count: 1 },
  ])
    assert.throws(() => read([passed], { ...summary, ...update }), UnreadableReport);
  for (const [status, key] of [
    ['failed', 'failure_count'],
    ['pending', 'pending_count'],
  ] as const) {
    const input = [{ status, id: 'example' }];
    assert.deepEqual(read(input, { ...summary, [key]: 1 }), [
      { id: 'example', outcome: status === 'failed' ? 'failed' : 'skipped' },
    ]);
    assert.throws(() => read(input), UnreadableReport);
  }
});

test('J01–J07: Jest skipped-suite deltas retain every case and every failure signal', async (t) => {
  const assertion = (title: string, status: string) => ({ title, status, ancestorTitles: [] });
  const normal = {
    name: 'suite',
    status: 'passed',
    assertionResults: [assertion('works', 'passed'), assertion('later', 'pending')],
  };
  const skipped = {
    name: 'idle',
    status: 'skipped',
    assertionResults: [assertion('a', 'pending'), assertion('b', 'skipped')],
  };
  const base = {
    success: true,
    numTotalTestSuites: 2,
    numPassedTestSuites: 1,
    numFailedTestSuites: 0,
    numPendingTestSuites: 1,
    numTotalTests: 2,
    numPassedTests: 1,
    numPendingTests: 1,
    numFailedTests: 0,
    numTodoTests: 0,
    testResults: [normal, skipped],
  };
  const read = (change: object) => jestJson(bytes({ ...base, ...change }));
  const expected = ['works', 'later', 'a', 'b'].map((id) => ({
    id,
    outcome: id === 'works' ? 'passed' : 'skipped',
  }));
  assert.deepEqual(read({}), expected);
  assert.deepEqual(read({ numTotalTests: 4, numPendingTests: 3 }), expected);
  const only = {
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numTotalTests: 0,
    numPassedTests: 0,
    numPendingTests: 0,
    testResults: [skipped],
  };
  assert.deepEqual(read(only), expected.slice(2));
  const path = '{reports}/test.json';
  const result = await runOnce(t, command({ format: 'jest-json', reports: [{ files: path }] }), {
    'plan.json': JSON.stringify({ write: { [path]: JSON.stringify({ ...base, ...only }) } }),
  });
  assert.equal(result.evidence, 'tool_failed');
  for (const [numTotalTests, numPendingTests] of [
    [2, 3],
    [4, 1],
    [3, 2],
    [1, 0],
  ])
    assert.throws(() => read({ numTotalTests, numPendingTests }), UnreadableReport);
  const one = { testResults: [normal], numTotalTestSuites: 1, numPendingTestSuites: 0 };
  assert.deepEqual(read(one), expected.slice(0, 2));
  assert.throws(() => read({ ...one, numTotalTests: 1, numPendingTests: 0 }), UnreadableReport);
  assert.throws(
    () =>
      read({
        testResults: [normal, { ...skipped, assertionResults: [assertion('bad', 'passed')] }],
        numTotalTests: 3,
        numPassedTests: 2,
      }),
    UnreadableReport,
  );
  const todo = {
    testResults: [
      { ...normal, assertionResults: [...normal.assertionResults, assertion('todo', 'todo')] },
      skipped,
    ],
    numTodoTests: 1,
    numTotalTests: 3,
  };
  assert.equal(read(todo)[2]?.outcome, 'skipped');
  for (const mismatch of [{ numTodoTests: 0 }, { numTotalTests: 2 }])
    assert.throws(() => read({ ...todo, ...mismatch }), UnreadableReport);
  for (const change of [
    { success: false },
    { wasInterrupted: true },
    { numFailedTestSuites: 1 },
    { numRuntimeErrorTestSuites: 1 },
    { numFailedTests: 1 },
    { snapshot: { failure: true } },
    { snapshot: { unmatched: 1 } },
    { snapshot: { unchecked: 1 } },
  ]) {
    assert.ok(
      read(change).some((x) => x.outcome === 'failed'),
      JSON.stringify(change),
    );
  }
  for (const named of [true, false]) {
    const failed = {
      name: 'broken',
      status: 'failed',
      assertionResults: named ? [assertion('fault', 'failed')] : [],
    };
    const extra = Number(named);
    const red = read({
      numTotalTestSuites: 3,
      numFailedTestSuites: 1,
      numFailedTests: extra,
      numTotalTests: 2 + extra,
      testResults: [normal, skipped, failed],
    });
    assert.deepEqual(
      red.filter((x) => x.outcome === 'failed'),
      [{ id: named ? 'fault' : 'broken', outcome: 'failed' }],
    );
  }
});

const dotnet = (name: string) =>
  readFileSync(new URL('./fixtures/reports/dotnet/' + name + '.trx', import.meta.url), 'utf8');
const readTrx = (xml: string) => trx(Buffer.from(xml));
function rejectedTrx(xml: string) {
  assert.throws(
    () => readTrx(xml),
    (e: Error) => e instanceof UnreadableReport && !/test host|target runtime/iu.test(e.message),
  );
}
test('T02–T04: only a consistent empty failed run gives the host diagnosis', () => {
  const original = dotnet('host-failed')
    .replace('Test Run Aborted.', 'private-output')
    .replace('Example host could not start', 'private-info');
  for (const xml of [original, original.replace('<ResultSummary', '<Results/><ResultSummary')]) {
    assert.throws(
      () => readTrx(xml),
      (e: Error) =>
        e instanceof UnreadableReport &&
        /test host.*target runtime/iu.test(e.message) &&
        !/private-|RunInfo|Output|missing/iu.test(e.message),
    );
  }
  for (const name of [
    'total',
    'executed',
    'passed',
    'failed',
    'error',
    'timeout',
    'aborted',
    'notExecuted',
  ]) {
    const attr = name + '="0"';
    for (const value of ['total', 'executed', 'passed', 'failed'].includes(name)
      ? ['1', 'bad', null]
      : ['1']) {
      const changed = original.replace(attr, value === null ? '' : name + '="' + value + '"');
      assert.notEqual(changed, original);
      rejectedTrx(changed);
    }
  }
  for (const marker of ['</Output>', '</ResultSummary>', '</TestRun>'])
    for (const item of ['UnitTestResult', 'InnerResults', 'Results', 'OtherResult']) {
      rejectedTrx(original.replace(marker, '<Details><' + item + '/></Details>' + marker));
    }
});

test('T07–T15: distinct rows, the ordinary result and both skip conventions', async (t) => {
  const source = dotnet('mstest-rows-green');
  assert.deepEqual(
    readTrx(source).map((c) => c.outcome),
    ['passed', 'passed', 'passed'],
  );
  const ordinary = source
    .replace('testName="Zero" outcome="Passed"', 'testName="Zero" outcome="Failed"')
    .replace('outcome="Completed"', 'outcome="Failed"')
    .replace('passed="3" failed="0"', 'passed="2" failed="1"');
  assert.deepEqual(
    readTrx(ordinary).filter((c) => c.outcome === 'failed'),
    [{ id: 'Zero', outcome: 'failed' }],
  );
  const xml = source
    .replace('Total (2,3,5)', 'row one')
    .replace('Total (3,4,7)', 'row two')
    .replace('testName="Zero" outcome="Passed"', 'testName="later" outcome="NotExecuted"')
    .replace('executed="3" passed="3"', 'executed="2" passed="2"');
  const rows = [
    { id: 'row one', outcome: 'passed' },
    { id: 'row two', outcome: 'passed' },
    { id: 'later', outcome: 'skipped' },
  ];
  const counted = xml.replace('notExecuted="0"', 'notExecuted="1"');
  for (const variant of [xml, counted]) assert.deepEqual(readTrx(variant), rows);
  const red = counted
    .replace('outcome="Passed"', 'outcome="Failed"')
    .replace('"row two" outcome="Passed"', '"row two" outcome="Failed"')
    .replace('outcome="Completed"', 'outcome="Failed"')
    .replace('passed="2" failed="0"', 'passed="1" failed="1"');
  assert.deepEqual(readTrx(red), [rows[0], { id: 'row two', outcome: 'failed' }, rows[2]]);
  const result = await runOnce(
    t,
    command({ name: 'dotnet', format: 'trx', reports: [{ files: '{reports}/tests.trx' }] }),
    { 'plan.json': JSON.stringify({ write: { '{reports}/tests.trx': red }, exit: 0 }) },
  );
  assert.deepEqual(result.evidence, { total: 3, passed: 1, failed: 1, skipped: 1 });
  const ids = [...xml.matchAll(/executionId="([^"]+)"/gu)].map((m) => m[1]!);
  assert.equal(ids.length, 4);
  for (const i of [0, 1, 3])
    for (const replacement of [ids[i]!, ids[i]!.toUpperCase()])
      rejectedTrx(xml.replace(ids[2]!, replacement));
  assert.deepEqual(readTrx(xml.replace('row two', 'row one')), [rows[0], rows[0], rows[2]]);
  for (const replacement of [
    '',
    'dataRowInfo="1"',
    'dataRowInfo="-1"',
    'dataRowInfo="1.5"',
    'dataRowInfo="bad"',
  ])
    rejectedTrx(xml.replace('dataRowInfo="2"', replacement));
  for (const changed of [
    'total="4"',
    'total="2"',
    'executed="3"',
    'passed="1"',
    'failed="1"',
    'notExecuted="2"',
  ]) {
    const value = xml.replace(new RegExp(changed.split('=')[0] + '="[0-9]+"', 'u'), changed);
    assert.notEqual(value, xml);
    rejectedTrx(value);
  }
  for (const value of ['Failed', 'InProgress', 'Other'])
    rejectedTrx(xml.replace('outcome="Passed"', 'outcome="' + value + '"'));
  rejectedTrx(red.replace('outcome="Failed"', 'outcome="Passed"'));
  rejectedTrx(xml.replace(ids[0]!, 'bad'));
  rejectedTrx(
    xml.replace(
      'resultType="DataDrivenDataRow" />',
      'resultType="DataDrivenDataRow"><Output><UnitTestResult/></Output></UnitTestResult>',
    ),
  );
});

const xmlCase = (name: string, child = '') =>
  '<testcase classname="tests.test_math" name="' +
  name.replaceAll('<', '&lt;').replaceAll('>', '&gt;') +
  '" time="0.01">' +
  child +
  '</testcase>';
const sum = xmlCase('test_sum');
function report(cases = sum, counts = 'tests="3" failures="0" errors="0" skipped="0"') {
  return Buffer.from(
    '<testsuites><testsuite name="pytest" ' + counts + '>' + cases + '</testsuite></testsuites>',
  );
}
function evidence(report: Buffer, names: string[] | null = ['test_sum'], exit = 0) {
  const listing =
    names === null
      ? null
      : Buffer.from(
          names.map((name) => 'tests/test_math.py::' + name).join('\n') +
            '\n\n' +
            names.length +
            ' test' +
            (names.length === 1 ? '' : 's') +
            ' collected in 0.01s\n',
        );
  return readPytestEvidence({
    members: ['tests/test_math.py'],
    report,
    listing,
    exit,
    exact: true,
  });
}
function why(result: ReturnType<typeof evidence>) {
  return result.outcome === 'refused' ? result.reason : result.outcome;
}

test('Q01–Q07: surplus tests relax only the number of emitted cases', () => {
  const counts = 'tests="3" failures="0" errors="0" skipped="0"';
  const exact = report(sum, counts.replace('3', '1'));
  const extra = report();
  for (const options of [{}, { allowExtraSuiteTests: false }, { allowExtraSuiteTests: true }]) {
    assert.equal(readJUnit(exact, options).cases.length, 1);
    if (options.allowExtraSuiteTests) assert.equal(readJUnit(extra, options).cases.length, 1);
    else assert.throws(() => readJUnit(extra, options), { code: 'invalid_report' });
  }
  const passed = evidence(extra);
  assert.equal(passed.outcome, 'read');
  assert.deepEqual(passed.cases, { total: 1, passed: 1, failed: 0, skipped: 0 });
  for (const attr of ['tests="0"', 'failures="1"', 'errors="1"', 'skipped="2"', 'disabled="1"']) {
    const changed = report(
      sum,
      (counts + ' disabled="0"').replace(new RegExp(attr.split('=')[0] + '="[0-9]+"', 'u'), attr),
    );
    assert.throws(() => readJUnit(changed, { allowExtraSuiteTests: true }), {
      code: 'invalid_report',
    });
    assert.equal(why(evidence(changed)), 'unreadable_report', attr);
  }
  for (const attr of counts.split(' '))
    assert.equal(why(evidence(report(sum, counts.replace(attr, '')))), 'inconsistent_report', attr);
  assert.equal(
    why(evidence(report(sum, counts.replace('skipped="0"', 'skipped="1"')))),
    'inconsistent_report',
  );
  for (const [tag, key, wrong] of [
    ['failure', 'failures', 'errors'],
    ['error', 'errors', 'failures'],
  ] as const) {
    const item = xmlCase('test_sum', '<' + tag + ' message="stop"/>');
    const marked = (field: string) => report(item, counts.replace(field + '="0"', field + '="1"'));
    const red = evidence(marked(key), ['test_sum'], 1);
    assert.equal(red.outcome, 'read');
    assert.deepEqual(red.cases, { total: 1, passed: 0, failed: 1, skipped: 0 });
    assert.deepEqual(failedCases('pytest', marked(key)), ['tests.test_math test_sum']);
    assert.throws(() => readJUnit(marked(key)), { code: 'invalid_report' });
    assert.equal(why(evidence(marked(wrong), ['test_sum'], 1)), 'inconsistent_report');
  }
  assert.equal(why(evidence(extra, ['test_sum', 'test_other'])), 'missing_case');
  assert.equal(why(evidence(report(sum + xmlCase('test_other')))), 'foreign_case');
  assert.equal(why(evidence(report(sum + sum))), 'repeated_case');
  assert.equal(why(evidence(extra, null)), 'missing_listing');
});

test('A01–A06: address changes preserve exact identities while literal changes stay distinct', () => {
  const name = (value: string) => 'test_sum[' + value + ']';
  function id(listed: string, actual = listed) {
    const result = evidence(report(xmlCase(name(actual))), [name(listed)]);
    assert.equal(result.outcome, 'read', listed);
    assert.equal(result.cases.passed, 1);
    const value = result.files[0]?.detail?.[0]?.id;
    assert.ok(value);
    return value;
  }
  for (const form of [
    '<Sample object at 0x1111>',
    '<generator object Factory.rows at 0x1111>',
    'left <First object at 0x1111> and <Second object at 0x2222> right',
  ]) {
    const changed = form.replace('11', '33').replace('22', '44');
    assert.equal(
      id(form, changed),
      id(
        form.replace('11', '55').replace('22', '66'),
        form.replace('11', '77').replace('22', '88'),
      ),
    );
    assert.notEqual(id(form), id(form + 'x'));
  }
  for (const left of [
    'n < 1 > 0',
    '0x1',
    'value at 1',
    '<X object at 0x1',
    'X object at 0x1>',
    '<X object at 0x1z>',
    'value 1>',
  ]) {
    const right = left.replace('1', '2');
    assert.notEqual(id(left), id(right));
    assert.equal(why(evidence(report(xmlCase(name(right))), [name(left)])), 'foreign_case');
  }
  for (const pair of [
    ['<A object at 0x1111>', '<B object at 0x1111>'],
    ['<generator object first at 0x2222>', '<generator object second at 0x2222>'],
    ['literal1', 'literal2'],
  ]) {
    const names = pair.map(name);
    const result = evidence(report(names.map((n) => xmlCase(n)).join('')), names);
    assert.equal(result.outcome, 'read');
    assert.equal(new Set(result.files[0]?.detail?.map((x) => x.id)).size, 2);
  }
});

function setupCase(t: TestContext, files: Record<string, string>) {
  const w = makeWorld(t, { config: null, candidateFiles: files });
  const shown: string[] = [];
  const terminal = () => ({
    show: (line: string) => void shown.push(line),
    ask: async () => assert.fail('unexpected prompt'),
  });
  const path = join(w.repository, 'temrax.config.json');
  return {
    ...w,
    config: () => readFileSync(path, 'utf8'),
    shown,
    async start(...args: string[]) {
      const before = w.listing(w.repository);
      shown.length = 0;
      const exit = await run(['init', '--repository', w.repository, ...args], {
        ...w.host,
        terminal,
        execution: () => assert.fail('setup executed a program'),
      });
      const answer = JSON.parse(w.lines.at(-1)!);
      if (exit === EXIT.refused) assert.deepEqual(w.listing(w.repository), before);
      else assert.equal(exit, EXIT.passed, w.lines.at(-1));
      return answer;
    },
  };
}
test('R07: irrelevant files leave a real one-to-one decision unchanged', async (t) => {
  const dirs = [
    'node_modules',
    'vendor',
    'fixtures',
    'testdata',
    'examples',
    'build',
    'dist',
    'target',
  ];
  const files = {
    ...nodeFiles,
    'ios/Gemfile': '',
    'ios/spec/a_spec.rb': '',
    ...Object.fromEntries(
      dirs.flatMap((dir) => [
        ['ios/' + dir + '/extra_spec.rb', ''],
        [dir + '/test_other.py', ''],
      ]),
    ),
  };
  const w = setupCase(t, files);
  writeFileSync(join(w.repository, 'test_untracked.py'), '');
  const line = await w.start();
  assert.deepEqual(
    line.notRun?.map((x: { folder: string }) => x.folder),
    ['ios'],
    JSON.stringify(line),
  );
});
test('R17: build omissions, refusals and stray suites share the same output', async (t) => {
  const w = setupCase(t, {
    ...nodeFiles,
    'e2e/pom.xml': '<project><properties><skipTests>true</skipTests></properties></project>',
    'e2e/src/test/java/InvoiceTest.java': '',
    'ios/Gemfile': '',
    'ios/spec/a_spec.rb': '',
    'tools/tests/test_b.py': '',
    'test/another.test.js': '',
  });
  const line = await w.start();
  assert.equal(line.notRun?.length, 3, JSON.stringify(line));
  assert.deepEqual(
    line.notRun.find((x: { folder: string }) => x.folder === 'e2e'),
    {
      technology: 'Java or Kotlin',
      folder: 'e2e',
      file: 'e2e/pom.xml',
      reason: 'sets <skipTests>true</skipTests>',
    },
  );
  for (const folder of ['ios', 'tools', 'e2e']) {
    assert.equal(line.notRun.filter((x: { folder: string }) => x.folder === folder).length, 1);
    assert.ok(w.shown.join('\n').includes(folder));
  }
});
test('R19–R21: only actual Node commands beside markerless Python keep the adapter', async (t) => {
  for (const name of ['sum-test.js', 'sum_test.js', 'spec/SumSpec.js']) {
    const w = setupCase(t, {
      'package.json': JSON.stringify({ scripts: { test: 'node --test ' + name } }),
      [name]: '',
      'test_extra.py': '',
    });
    const answer = await w.start();
    assert.equal(answer.stack, 'node', JSON.stringify(answer));
    assert.deepEqual(
      answer.notRun.map((x: { file: string }) => x.file),
      ['test_extra.py'],
    );
    assert.doesNotMatch(w.shown.join('\n'), /--test-command "python/u);
  }
});
test('R23: 21 distinct omissions have a complete JSON listing and a bounded display', async (t) => {
  const w = setupCase(t, {
    ...nodeFiles,
    ...Object.fromEntries(numbered(21, 'test/m', '.test.js').map((name) => [name, ''])),
    ...Object.fromEntries(numbered(21, 'tool', '/test_a.py').map((name) => [name, ''])),
  });
  const first = await w.start();
  assert.equal(first.notRun?.length, 20, JSON.stringify(first));
  assert.equal(first.omitted, 1);
  assert.match(w.shown.join('\n'), /1 more/u);
  const all = await w.start('--json');
  assert.equal(all.notRun?.length, 21);
  assert.equal(new Set(all.notRun.map((item: { folder: string }) => item.folder)).size, 21);
  assert.equal(all.omitted, undefined);
  assert.deepEqual(w.shown, []);
});

test('B02–B05: rule and example directories, nested CMake and a one-file tie', async (t) => {
  for (const [path, kind] of [
    ['BUILD', 'cc'],
    ['BUILD.bazel', 'py'],
    ['BUILD.bazel', 'java'],
    ['tests/BUILD', 'cc'],
    ['test/BUILD.bazel', 'cc'],
    ['examples/BUILD', 'cc'],
    ['examples/sub/BUILD.bazel', 'cc'],
  ] as const) {
    const fixture = setupCase(t, { WORKSPACE: '', [path]: kind + '_test(name="unit")\n' });
    const result = await fixture.start();
    const example = path.startsWith('examples/');
    assert.equal(result.refusal, example ? 'stack_unknown' : 'stack_unsupported', path);
    assert.match(result.message, /Bazel/u);
    assert.doesNotMatch(result.message, /C or C\+\+/u);
    assert.equal(result.message.includes('bazel-testlogs'), !example);
  }
  for (const n of [1, 2]) {
    const files = {
      'MODULE.bazel': '',
      'cpp/CMakeLists.txt':
        'cmake_minimum_required(VERSION 3.21)\nproject(app CXX)\nenable_testing()\nadd_test(NAME a COMMAND a)\n',
      'cpp/a_test.cpp': '',
      ...Object.fromEntries(
        numbered(n, 'sub', '').flatMap((dir) => [
          [dir + '/BUILD', 'cc_test(name="test")\n'],
          [dir + '/x_test.cpp', ''],
        ]),
      ),
    };
    assert.deepEqual(
      findProjects(Object.keys(files).sort())
        .map((p) => p.preset.title)
        .sort(),
      ['Bazel', 'C or C++'],
    );
    const w = setupCase(t, files);
    const line = await w.start();
    if (n === 1) {
      assert.equal(line.notRun?.length, 1, JSON.stringify(line));
      assert.equal(line.notRun[0].technology, 'Bazel');
      assert.equal(JSON.parse(w.config()).evidence.stack.commands[0].cwd, 'cpp');
    } else assert.equal(line.refusal, 'stack_unsupported');
  }
});

async function commandPython(
  t: TestContext,
  tools: string[],
  files: Record<string, string> = {},
  cwd = '.',
) {
  const commands = tools.map((program, index) => ({
    ...tool,
    tool: program,
    name: 'case' + index,
    cwd,
    args: ['-m', 'pytest', '--junitxml={reports}/r.xml'],
  }));
  const config = {
    schemaVersion: 10,
    evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'command', commands } },
    mergeGovernance: { gate: { effectLevel: 'required' } },
  };
  const { host, root } = makeHost(t);
  const repository = makeRepository(root, {
    'temrax.config.json': JSON.stringify(config),
    '.gitignore': '.venv/\nruntime/\n',
    'service/test_sum.py': 'def test_sum(): pass\n',
    ...files,
  });
  const candidate = { repository, git: gitPath() };
  const base = git(repository, ['rev-parse', 'HEAD']).trim();
  const configuration = await checkedBase(candidate, base);
  const home = join(root, 'external');
  const bin = join(home, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['python', 'python3'])
    writeFileSync(join(bin, process.platform === 'win32' ? name + '.exe' : name), 'fixture', {
      mode: 0o755,
    });
  const select = (environment: Record<string, string> = {}, checkout = repository) =>
    commandProfile({
      host: { ...host, environment: { PATH: bin, ...environment } },
      candidate: { ...candidate, repository: checkout },
      base,
      configuration,
      tools: new Map(),
      state: join(root, 'state'),
    });
  return { root, repository, home, bin, select };
}

test('G37 G41: PATH Python binds the nearest configuration and rejects an invalid one', async (t) => {
  for (const name of ['python', 'python3']) {
    const { home, bin, select } = await commandPython(t, [name]);
    const parent = join(home, 'pyvenv.cfg');
    const near = join(bin, 'pyvenv.cfg');
    const selected = await select();
    const start = JSON.parse(selected.tools.get(commandTool('case0'))!.args[1]!).start;
    assert.equal(start, join(bin, process.platform === 'win32' ? name + '.exe' : name));
    writeFileSync(parent, 'home = ' + home + '\n');
    writeFileSync(near, 'home = relative\n');
    await assert.rejects(select(), { code: 'missing_python' });
    unlinkSync(near);
    const valid = await select();
    assert.ok(valid.tools.get(commandTool('case0'))?.files?.includes(parent));
  }
});

test('G01–G06 G08: the adapter and both command names require Git to exclude the whole environment', async (t) => {
  const routes = ['python', 'python3'];
  const { repository, home, select } = await commandPython(t, routes);
  const dir = join(repository, '.venv');
  pythonFixture(repository, home, '.venv');
  const cfg = join(dir, 'pyvenv.cfg');
  const repo = { repository, git: gitPath() };
  const active = { VIRTUAL_ENV: dir };
  const valid = async () => {
    for (const env of [{}, active]) {
      assert.equal(
        resolvePythonEnvironment(repo, env, process.platform).projectEnvironment,
        '.venv/',
      );
      const profile = await select(env);
      assert.deepEqual(profile.pythonEnvironments, ['.venv/']);
      for (const index of [0, 1])
        assert.ok(profile.tools.get(commandTool('case' + index))?.files?.includes(cfg));
    }
  };
  const reject = async (code: string) => {
    assert.throws(() => resolvePythonEnvironment(repo, active, process.platform), { code });
    await assert.rejects(select(active), { code });
  };
  await valid();
  writeFileSync(join(dir, '.gitignore'), '*\n');
  await valid();
  const ignore = join(repository, '.gitignore');
  const prior = readFileSync(ignore, 'utf8');
  writeFileSync(ignore, prior + '# changed\n');
  await reject('python_env_unignored');
  writeFileSync(ignore, prior);
  const item = '.venv/lib/package.py';
  mkdirSync(join(dir, 'lib'));
  writeFileSync(join(repository, item), '');
  git(repository, ['add', '-f', item]);
  await reject('python_env_tracked');
  git(repository, ['commit', '-qm', 'Track a package file']);
  await reject('python_env_tracked');
  git(repository, ['rm', '--cached', '--', item]);
  await reject('python_env_tracked');
  git(repository, ['commit', '-qm', 'Remove tracked package']);
  await valid();
});

test('G10–G13 G15–G16: configuration byte limits, unique keys, allowed home and shadowing', (t) => {
  const w = makeWorld(t, { candidateFiles: { '.gitignore': '.venv/\n' } });
  const home = join(w.root, 'external');
  const dir = join(w.repository, '.venv');
  pythonFixture(w.repository, home, '.venv');
  const cfg = join(dir, 'pyvenv.cfg');
  const data = 'home = ' + home + '\n';
  const read = () =>
    resolvePythonEnvironment(
      { repository: w.repository, git: gitPath() },
      { VIRTUAL_ENV: dir },
      process.platform,
    );
  const valid = () => assert.equal(read().projectEnvironment, '.venv/');
  const invalid = (code = 'python_env_invalid') => assert.throws(read, { code });
  const exact = Buffer.concat([
    Buffer.from(data),
    Buffer.alloc(65536 - Buffer.byteLength(data), 32),
  ]);
  writeFileSync(cfg, exact);
  valid();
  for (const candidate of [
    Buffer.concat([exact, Buffer.from(' ')]),
    Buffer.from([255]),
    data + 'HOME = ' + home + '\n',
    data + 'key = one\nKEY = two\n',
    '',
    'home = \n',
    'home = relative\n',
    'home = ' + join(w.root, 'absent') + '\n',
    'home = ' + w.file('regular', 'example') + '\n',
  ]) {
    writeFileSync(cfg, candidate);
    invalid();
  }
  for (const unsafe of [w.repository, dir, w.root]) {
    writeFileSync(cfg, 'home = ' + unsafe + '\n');
    invalid('python_env_unsafe_home');
  }
  unlinkSync(cfg);
  invalid();
  writeFileSync(cfg, data);
  const near = join(dir, process.platform === 'win32' ? 'Scripts' : 'bin', 'pyvenv.cfg');
  for (const shadow of [
    'home = relative\n',
    'home = ' + w.repository + '\n',
    data + 'version = 3\n',
  ]) {
    writeFileSync(near, shadow);
    invalid('python_env_unsafe_home');
  }
  unlinkSync(near);
  valid();
});

test('G07 G18–G24: local selection examines root through cwd and honors activation', async (t) => {
  const { repository, select, home } = await commandPython(
    t,
    ['python', 'python3'],
    { '.gitignore': 'runtime/\n', 'service/.gitignore': '.venv/\n' },
    'service',
  );
  pythonFixture(repository, home, 'service/.venv');
  assert.deepEqual((await select()).pythonEnvironments, ['service/.venv/']);
  pythonFixture(repository, home, 'runtime');
  await assert.rejects(select(), { code: 'python_env_ambiguous' });
  const active = (name: string) => select({ VIRTUAL_ENV: join(repository, name) });
  for (const dir of ['service/.venv', 'runtime']) {
    const profile = await active(dir);
    assert.deepEqual(profile.pythonEnvironments, [dir + '/']);
    for (const index of [0, 1])
      assert.ok(
        profile.tools
          .get(commandTool('case' + index))
          ?.files?.includes(join(repository, dir, 'pyvenv.cfg')),
      );
  }
  const candidate = { repository, git: gitPath() };
  assert.equal(
    resolvePythonEnvironment(candidate, {}, process.platform).projectEnvironment,
    'runtime/',
  );
  writeFileSync(join(repository, 'service/.venv/pyvenv.cfg'), 'home = relative\n');
  await assert.rejects(active('service/.venv'), { code: 'python_env_invalid' });
  assert.deepEqual((await active('runtime')).pythonEnvironments, ['runtime/']);
});

test('G25 G26 G33: both inventory answers report the selected project environment', async (t) => {
  for (const dir of ['.venv', 'service/.venv']) {
    const w = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      },
      { '.gitignore': '.venv/\n', 'tests/test_number.py': 'def test_rounding(): pass\n' },
    );
    const fixture = pythonFixture(w.repository, join(w.root, 'external'), dir);
    const env = { ...w.host.environment, VIRTUAL_ENV: join(w.repository, dir) };
    for (const fail of [true, false]) {
      const execution = (slot: string): Execution =>
        basename(slot) === 'adapter'
          ? adapter
          : async (request) => {
              const answer = await fixture.execution(slot)(request);
              return fail ? { ...answer, stdout: '', code: 1 } : answer;
            };
      const exit = await run(['verify', 'plan', ...w.shared()], {
        ...w.host,
        execution,
        environment: env,
      });
      const answer = w.line();
      assert.equal(exit, fail ? EXIT.domainBlocked : EXIT.passed, w.lines.at(-1));
      assert.equal(answer.pythonEnvironment, dir + '/');
      assert.equal(answer.outcome, fail ? 'blocked' : 'planned');
      if (fail) {
        assert.equal(answer.stage, 'inventory');
        assert.equal(answer.reason, 'inventory_missing');
        assert.equal(answer.green, undefined);
        assert.equal(answer.scaffold, undefined);
      } else {
        assert.equal(answer.inventory.total, 1, JSON.stringify(answer.inventory));
        assert.equal(answer.inventory.notListable, 0);
      }
    }
  }
});

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX Python stand-in' : false };
test(
  'G29: a blocked delivery preserves the local environment and the execution reason',
  posixOnly,
  async (t) => {
    const { world, row, target, hostFor, service } = await setup(t, 'python');
    const fixture = pythonFixture(world.work, join(world.world.root, 'external'), '.pytest_cache');
    writeFileSync(fixture.log + '.failure', 'red');
    assert.equal(await deliverProject(hostFor([row]), target), EXIT.domainBlocked);
    const line = world.last();
    assert.equal(line.outcome, 'blocked');
    assert.equal(line.reason, 'red_evidence');
    assert.equal(line.pythonEnvironment, '.pytest_cache/');
    assert.equal(line.green, undefined);
    assert.deepEqual(service.advances(), []);
  },
);

test(
  'G28: fresh command runs report their environment on both green and red',
  posixOnly,
  async (t) => {
    for (const name of ['python', 'python3']) {
      const cmd = {
        name: 'check',
        tool: name,
        args: ['-B', '-m', 'pytest', '--junitxml={reports}/r.xml'],
        reports: [{ files: '{reports}/r.xml' }],
        format: 'junit-xml',
      };
      const w = verifyWorld(
        t,
        {
          schemaVersion: 10,
          evidence: {
            verify: { effectLevel: 'required' },
            stack: { adapter: 'command', commands: [cmd] },
          },
        },
        { '.gitignore': '.venv/\n', 'tests/test_number.py': 'def test_rounding(): pass\n' },
      );
      const fixture = pythonFixture(w.repository, join(w.root, 'external'), '.venv', false);
      for (const fail of [false, true]) {
        if (fail) writeFileSync(fixture.log + '.failure', 'red');
        const exit = await run(['verify', 'run', ...w.shared()], w.host);
        assert.equal(exit, fail ? EXIT.domainBlocked : EXIT.passed, w.lines.at(-1));
        const answer = w.line();
        assert.equal(answer.pythonEnvironment, '.venv/');
        assert.equal(answer.outcome, fail ? 'failed' : 'passed');
        if (fail) {
          assert.equal(answer.reason, 'red_evidence');
          assert.equal(answer.green, null);
        }
        assert.equal(git(w.repository, ['ls-files', '--', '.venv']), '');
      }
    }
  },
);

function pythonGroups(count: number) {
  return toyGroups()
    .slice(1, 1 + count)
    .map((group) => ({
      ...group,
      steps: group.steps.map((step) => ({ ...step, command: { ...step.command, tool: 'python' } })),
    }));
}
function boundTools(t: TestContext) {
  const folder = temporaryFolder(t, 'interpreter');
  const config = join(folder, 'pyvenv.cfg');
  const executable = join(folder, 'python');
  writeFileSync(config, 'home = ' + folder + '\n');
  writeFileSync(executable, 'initial');
  const tools = new Map(toyTools(folder));
  tools.set('python', { executable, args: [], files: [config] });
  return { config, executable, tools, profile: environmentProfileDigest(toyEnvironment, tools) };
}
test('D05–D08 D10: exact dispatch counts on a completed step, last step and retry', async (t) => {
  for (const [count, change, attempt] of [
    [1, 'none', 0],
    [2, 'none', 0],
    [1, 'config', 1],
    [2, 'binary', 2],
    [2, 'config', 1],
    [2, 'retry', 1],
    [2, 'retry', 2],
  ] as const) {
    const { tools, config, executable, profile } = boundTools(t);
    const groups = pythonGroups(count).map((g) => ({
      ...g,
      steps: g.steps.map((step) => ({ ...step, risks: [] })),
    }));
    const w = await verificationWorld(t, { groups, profile, contract: toyContract({ risks: [] }) });
    const inventory = inventoryAnswer(w.world.plan);
    const { digest } = await w.approveCounted(inventory);
    const pass = ends(0, toyReport({ passed: 3, failed: 0 }));
    const fail = ends(1, toyReport({ passed: 2, failed: 1 }));
    const mutate = () => writeFileSync(change === 'binary' ? executable : config, 'changed');
    const changed =
      change === 'retry'
        ? ends(1, toyReport({ passed: 2, failed: 1 }), mutate)
        : ends(0, toyReport({ passed: 3, failed: 0 }), mutate);
    const first = count === 1 || w.stepOf('alpha').id < w.stepOf('beta').id ? 'alpha' : 'beta';
    const second = first === 'beta' ? 'alpha' : 'beta';
    const scripts = {
      [first]:
        change === 'retry' && attempt === 2 ? [fail, changed] : attempt === 1 ? changed : pass,
      [second]: change === 'binary' ? changed : pass,
    };
    const result = await w.verify(inventory, digest, scripts, undefined, undefined, { tools });
    const calls = w.witnessed.map((c) => c.member);
    assert.equal(
      calls.length,
      attempt || count,
      JSON.stringify({ count, change, attempt, calls, result: result.result.reason }),
    );
    if (change === 'none') {
      assert.ok(result.green);
      assert.equal(result.result.verdict, 'passed');
    } else {
      assert.equal(result.green, null);
      assert.equal(result.result.verdict, 'blocked');
      assert.equal(result.result.reason, 'stale_plan');
      assert.equal(result.execution?.outcome, 'executed');
      const stop = result.execution.obligations.find((o) => o.outcome === 'blocked');
      assert.ok(stop?.outcome === 'blocked');
      assert.equal(stop.reason, 'profile_changed');
    }
  }
});
test('D04 D05 D09 D10: profile changes refuse before dispatch and invalidate current receipts', async (t) => {
  for (const count of [1, 2]) {
    const { tools, config, executable, profile } = boundTools(t);
    const world = await executionWorld(t, {
      groups: pythonGroups(count),
      externalReports: true,
      profile,
    });
    const input = world.input(allGreen, { tools });
    const completed = await executePlan(input);
    assert.equal(completed.outcome, 'executed');
    assert.equal(completed.verdict, 'passed');
    assert.equal(world.witnessed.length, count);
    const originals = completed.obligations.map((o) => ({
      step: o.step,
      record: o.outcome === 'passed' ? o.attempts.at(-1)!.record! : '',
    }));
    const index = await indexJournals(input.journal, '', input.store, world.world.store);
    assert.ok(index);
    const current = () => currentReceipts(input, input.admission, originals, index);
    for (const file of [config, executable]) {
      const original = readFileSync(file);
      assert.equal(await current(), true);
      writeFileSync(file, 'different bytes');
      assert.notEqual(environmentProfileDigest(toyEnvironment, tools), profile);
      assert.equal(await current(), false);
      assert.deepEqual(await executePlan(world.input(allGreen, { tools })), {
        outcome: 'refused',
        reason: 'profile_mismatch',
      });
      assert.equal(world.witnessed.length, count);
      writeFileSync(file, original);
      assert.equal(environmentProfileDigest(toyEnvironment, tools), profile);
      assert.equal(await current(), true);
    }
    unlinkSync(config);
    assert.throws(() => environmentProfileDigest(toyEnvironment, tools));
    await assert.rejects(current(), { code: 'ENOENT' });
    mkdirSync(config);
    assert.throws(() => environmentProfileDigest(toyEnvironment, tools));
  }
});

test('L01–L03: command and state directory boundaries are independent', () => {
  const stack = (n: number, version = 10) =>
    JSON.stringify({
      schemaVersion: version,
      evidence: {
        stack: {
          adapter: 'command',
          commands: Array.from({ length: n }, (_, i) => ({ ...tool, name: 'run' + i })),
        },
      },
    });
  for (const n of [32, 33, 64]) assert.doesNotThrow(() => parseConfig(stack(n)));
  assert.throws(() => parseConfig(stack(65)), { code: 'invalid_document' });
  assert.throws(() => parseConfig(stack(1, 9)), { code: 'invalid_document' });
  for (const schemaVersion of [9, 10]) {
    const parse = (len: number) =>
      parseConfig(
        JSON.stringify({ schemaVersion, evidence: { verify: { stateDir: 'd'.repeat(len) } } }),
      );
    assert.doesNotThrow(() => parse(32));
    assert.throws(() => parse(33), { code: 'invalid_document' });
  }
});
test('L05: 64 explicit pairs preserve supplied report order', async (t) => {
  const w = setupCase(t, { 'README.md': 'example' });
  const places = numbered(64, '{reports}/unit-', '.xml');
  const answer = await w.start(
    ...places.flatMap((path) => ['--test-command', 'tool --out=' + path, '--test-reports', path]),
  );
  assert.equal(answer.exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(
    JSON.parse(w.config()).evidence.stack.commands.map(
      (c: { reports: { files: string }[] }) => c.reports[0]?.files,
    ),
    places,
  );
});
test('R18 R21: retained adapters keep configuration bytes when an uncovered sibling appears', async (t) => {
  for (const files of [nodeFiles, pyFiles]) {
    const w = setupCase(t, files);
    const original = await w.start();
    assert.equal(original.exit, 0);
    const before = w.config();
    const extra = { 'ios/Gemfile': '', 'ios/spec/suite_spec.rb': '' };
    commitAll(w.repository, extra);
    const next = await w.start();
    assert.equal(next.stack, original.stack);
    assert.equal(w.config(), before);
    assert.equal(next.notRun.length, 1);
    assert.equal(next.notRun[0].file, 'ios/Gemfile');
    assert.match(w.shown.join('\n'), /ios/u);
  }
  const w = setupCase(t, nodeFiles);
  assert.equal((await w.start()).stack, 'node');
  const config = w.config();
  commitAll(w.repository, {
    'service/go.mod': 'module example\n',
    'service/a_test.go': 'package a\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'test_extra.py': '',
  });
  const answer = await w.start();
  assert.equal(answer.stack, 'node', JSON.stringify(answer));
  assert.equal(w.config(), config);
  assert.deepEqual(answer.notCovered, [{ technology: 'Go', folder: 'service' }]);
  assert.deepEqual(
    answer.notRun.map((x: { file: string }) => x.file),
    ['test_extra.py'],
  );
  assert.match(w.shown.join('\n'), /service/u);
  assert.doesNotMatch(w.shown.join('\n'), /--test-command "python/u);
});

test('G34 G35 G38–G40: second worktree selects only its own environment or an explicit external choice', async (t) => {
  for (const tool of ['python', 'python3']) {
    const { root, repository, select, bin, home } = await commandPython(t, [tool]);
    const second = join(root, 'second');
    git(repository, ['worktree', 'add', '--quiet', '--detach', second]);
    const missing = { code: 'missing_python' };
    for (const checkout of [repository, second]) {
      const repo = { repository: checkout, git: gitPath() };
      for (const platform of ['win32', 'linux'] as const) {
        assert.throws(
          () => resolvePythonEnvironment(repo, { PATH: bin }, platform, { allowFlagHint: false }),
          (e: Error) => {
            assert.ok('code' in e && e.code === 'missing_python');
            assert.match(
              e.message,
              platform === 'win32' ? /python -m venv \.venv/u : /python3 -m venv \.venv/u,
            );
            assert.doesNotMatch(e.message, /--python|--copies/u);
            return !e.message.includes(root);
          },
        );
      }
    }
    pythonFixture(repository, home, '.venv');
    await assert.rejects(select({}, second), missing);
    const selected = async (env: Record<string, string>) => {
      const profile = await select(env, second);
      const spec = profile.tools.get(commandTool('case0'))!;
      return JSON.parse(spec.args[1]!).start;
    };
    const windows = process.platform === 'win32';
    const activated = join(bin, windows ? tool + '.exe' : tool);
    assert.equal(await selected({ VIRTUAL_ENV: home }), activated);
    assert.equal(await selected({ CONDA_PREFIX: home }), activated);
    if (tool === 'python3') {
      unlinkSync(join(bin, windows ? 'python.exe' : 'python'));
      assert.equal(await selected({ VIRTUAL_ENV: home }), activated);
    }
    pythonFixture(second, home, '.venv');
    assert.deepEqual((await select({}, second)).pythonEnvironments, ['.venv/']);
    assert.equal(
      await selected({}),
      join(second, '.venv', windows ? 'Scripts/python.exe' : 'bin/python'),
    );
  }
});

test('G05–G08: personal, partial, staged and self-excluding ignore rules do not count', (t) => {
  for (const rule of [
    'none',
    'partial',
    'sibling',
    'untracked',
    'staged',
    'personal',
    'info',
    'self',
    'nested',
  ]) {
    const committed =
      rule === 'partial'
        ? '.venv/bin/\n.venv/Scripts/\n'
        : rule === 'sibling'
          ? '.venv-other/\n'
          : rule === 'nested'
            ? '.venv/\n'
            : '';
    const w = makeWorld(t, {
      candidateFiles: {
        'service/test.py': '',
        ...(committed ? { 'service/.gitignore': committed } : {}),
      },
    });
    const dir = join(w.repository, 'service/.venv');
    pythonFixture(w.repository, join(w.root, 'external'), 'service/.venv');
    const ignore = join(w.repository, 'service/.gitignore');
    if (rule === 'untracked' || rule === 'staged') writeFileSync(ignore, '.venv/\n');
    if (rule === 'staged') git(w.repository, ['add', 'service/.gitignore']);
    if (rule === 'personal')
      git(w.repository, ['config', '--local', 'core.excludesFile', w.file('ignores', '.venv/\n')]);
    if (rule === 'info') writeFileSync(join(w.repository, '.git/info/exclude'), '.venv/\n');
    if (rule === 'self' || rule === 'nested') writeFileSync(join(dir, '.gitignore'), '*\n');
    const read = () =>
      resolvePythonEnvironment(
        { repository: w.repository, git: gitPath() },
        { VIRTUAL_ENV: dir },
        process.platform,
      );
    if (rule === 'nested') assert.equal(read().projectEnvironment, 'service/.venv/');
    else assert.throws(read, { code: 'python_env_unignored' }, rule);
  }
});

test(
  'G09 G10 G14 G17: require ordinary folders and configuration and a working external launcher target',
  posixOnly,
  (t) => {
    const w = makeWorld(t, { candidateFiles: { '.gitignore': '.venv/\nservice/\n' } });
    const dir = join(w.repository, '.venv');
    const home = join(w.root, 'external');
    pythonFixture(w.repository, home, '.venv');
    const cfg = join(dir, 'pyvenv.cfg');
    const bin = join(dir, 'bin');
    const program = join(bin, 'python');
    const interpreter = join(home, 'python');
    const read = (folder = dir) =>
      resolvePythonEnvironment(
        { repository: w.repository, git: gitPath() },
        { VIRTUAL_ENV: folder },
        process.platform,
      );
    const invalid = { code: 'python_env_invalid' };
    const valid = () => assert.equal(read().projectEnvironment, '.venv/');
    valid();
    for (const path of [dir, bin, cfg]) {
      const original = path + '.original';
      renameSync(path, original);
      symlinkSync(original, path);
      assert.throws(() => read(), invalid);
      unlinkSync(path);
      renameSync(original, path);
      valid();
    }
    symlinkSync(w.repository, join(w.repository, 'service'), 'dir');
    assert.throws(() => read(join(w.repository, 'service/.venv')), invalid);
    renameSync(cfg, cfg + '.saved');
    symlinkSync(cfg + '.missing', cfg);
    assert.throws(() => read(), invalid);
    unlinkSync(cfg);
    renameSync(cfg + '.saved', cfg);
    unlinkSync(program);
    symlinkSync(interpreter, program);
    assert.throws(() => read(), invalid);
    writeFileSync(interpreter, 'test', { mode: 0o644 });
    assert.throws(() => read(), invalid);
    chmodSync(interpreter, 0o755);
    valid();
    unlinkSync(program);
    symlinkSync(program, program);
    assert.throws(() => read(), invalid);
    unlinkSync(program);
    const internal = join(w.repository, 'other-python');
    writeFileSync(internal, 'test', { mode: 0o755 });
    symlinkSync(internal, program);
    assert.throws(() => read(), { code: 'python_env_unsafe_home' });
  },
);

test('G42: select only an external path for Python, Node and ordinary programs', async (t) => {
  for (const toolName of ['python', 'python3', 'node', 'ordinary']) {
    const { root, repository, select } = await commandPython(t, [toolName]);
    const folder = join(repository, 'bin');
    const outside = join(root, 'outside');
    const name = process.platform === 'win32' ? toolName + '.exe' : toolName;
    for (const dir of [folder, outside]) {
      mkdirSync(dir);
      writeFileSync(join(dir, name), 'test', { mode: 0o755 });
    }
    const mixed = [folder, outside].join(delimiter);
    assert.equal(programOnPath(process.platform, folder, toolName, repository), null);
    assert.equal(
      programOnPath(process.platform, mixed, toolName, repository)?.found,
      join(outside, name),
    );
    const profile = await select({ PATH: mixed });
    assert.equal(
      JSON.parse(profile.tools.get(commandTool('case0'))!.args[1]!).start,
      join(outside, name),
    );
    if (toolName === 'ordinary')
      await assert.rejects(select({ PATH: folder }), { stop: 'tool_missing' });
  }
});

test('N01: the three optional preset fields have their declared types', () => {
  type Answer = Exclude<PresetAnswer, string>;
  const exact = <A, B>(ok: [A, B] extends [B, A] ? true : false) => assert.equal(ok, true);
  exact<Pick<Answer, 'notes' | 'testFiles'>, { notes?: readonly string[]; testFiles?: number }>(
    true,
  );
  exact<
    Pick<Preset, 'refusedTestFiles'>,
    { refusedTestFiles?: (project: PresetProject) => number }
  >(true);
  const bare: Preset = {
    title: 'plain',
    markers: [],
    commands: () => ({ commands: [], environment: [] }),
  };
  const extra: Preset = {
    ...bare,
    commands: () => ({ commands: [], environment: [], notes: ['note'] as const, testFiles: 0 }),
    refusedTestFiles: (p) => p.paths.length,
  };
  assert.equal(extra.refusedTestFiles?.({ paths: [], read: () => null }), 0);
});

test('RS01 RS03–RS05: exact small report counts through the adapter at exit zero', async (t) => {
  const sample = (file: string) =>
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures', 'reports', 'ruby', 'rspec-' + file + '.json'),
        'utf8',
      ),
    ).examples;
  const [first, second] = sample('green');
  const [pending, other] = sample('all-pending');
  const failure = sample('red-failure').find((x: { status: string }) => x.status === 'failed');
  const [fixed] = sample('fixed-pending');
  const path = '{reports}/rspec.json';
  for (const [examples, passed, failed, skipped, outside] of [
    [[first, second], 2, 0, 0, 0],
    [[first, pending], 1, 0, 1, 0],
    [[failure], 0, 1, 0, 0],
    [[fixed], 0, 1, 0, 0],
    [[], 0, 0, 0, 1],
    [[first], 1, 0, 0, 1],
    [[], 0, 0, 0, 0],
    [[pending, other], 0, 0, 2, 0],
  ] as const) {
    const report = bytes({
      examples,
      summary: {
        example_count: examples.length,
        failure_count: failed,
        pending_count: skipped,
        errors_outside_of_examples_count: outside,
      },
    });
    assert.deepEqual(
      rspecJson(report).map((c) => c.id),
      [
        ...examples.map((e) => e.full_description),
        ...(outside ? ['(errors outside of examples)'] : []),
      ],
    );
    const result = await runOnce(t, command({ format: 'rspec-json', reports: [{ files: path }] }), {
      'plan.json': JSON.stringify({ write: { [path]: report.toString() } }),
    });
    assert.equal(result.exit, 0);
    assert.deepEqual(
      result.evidence,
      passed + failed + outside
        ? { total: examples.length + outside, passed, failed: failed + outside, skipped }
        : 'tool_failed',
    );
  }
});

test('RS11: initialize a reader and verify the resulting command configuration', async (t) => {
  const path = '{reports}/rspec.json';
  const w = setupCase(t, { 'README.md': 'example' });
  const start = (format: string) =>
    w.start(
      '--test-command',
      'node tool.mjs plan.json {reports}',
      '--test-reports',
      path,
      '--test-format',
      format,
    );
  for (const invalid of ['__proto__', 'constructor', 'toString', 'unknown'])
    assert.equal((await start(invalid)).refusal, 'invalid_option');
  assert.equal((await start('rspec-json')).exit, EXIT.passed);
  const report = readFileSync(
    join(import.meta.dirname, 'fixtures', 'reports', 'ruby', 'rspec-green.json'),
    'utf8',
  );
  const result = await commandWorld(
    t,
    { 'plan.json': JSON.stringify({ write: { [path]: report } }) },
    JSON.parse(w.config()),
  ).verify();
  assert.equal(result.exit, EXIT.passed, JSON.stringify(result.line));
  assert.ok(result.line.green);
});

test('G43: local Python refusals retain their code in verification and delivery', async (t) => {
  const { world, row, target, hostFor, service } = await setup(t, 'python');
  const root = world.work;
  const host = hostFor([row]);
  const check = async (code: string, folder?: string) => {
    const h = {
      ...host,
      environment: {
        ...host.environment,
        TEMRAX_PYTHON: undefined,
        VIRTUAL_ENV: folder ? join(root, folder) : undefined,
      },
    };
    const exit = await run(
      ['verify', 'plan', '--repository', root, '--base', row.base, '--git', gitPath()],
      h,
    );
    const result = world.last();
    assert.equal(exit, EXIT.refused, JSON.stringify(result));
    assert.equal(result.refusal, code, JSON.stringify(result));
    assert.ok(!result.message.includes(root));
    await assert.rejects(deliverProject(h, target), (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error);
      assert.equal(error.code, code, error.message);
      assert.doesNotMatch(error.message, /--python|--copies/u);
      assert.ok(!error.message.includes(root));
      return true;
    });
    assert.deepEqual(service.advances(), []);
  };
  await check('missing_python');
  await check('python_env_tracked', 'tests');
  const dir = '.pytest_cache';
  const home = join(world.world.root, 'external');
  pythonFixture(root, home, dir);
  const cfg = join(root, dir, 'pyvenv.cfg');
  writeFileSync(cfg, 'home = relative\n');
  await check('python_env_invalid');
  writeFileSync(cfg, 'home = ' + root + '\n');
  await check('python_env_unsafe_home');
  writeFileSync(cfg, 'home = ' + home + '\n');
  pythonFixture(root, home, '__pycache__');
  await check('python_env_ambiguous');
  pythonFixture(root, home, '.venv');
  await check('python_env_unignored', '.venv');
});
test('RS05: empty and pending-only reports block verification with no results', async (t) => {
  const path = '{reports}/rspec.json';
  for (const n of [0, 2]) {
    const report = JSON.stringify({
      examples: Array.from({ length: n }, (_, i) => ({ id: 'pending' + i, status: 'pending' })),
      summary: {
        example_count: n,
        failure_count: 0,
        pending_count: n,
        errors_outside_of_examples_count: 0,
      },
    });
    const cfg = configuration([command({ format: 'rspec-json', reports: [{ files: path }] })]);
    const result = await commandWorld(
      t,
      { 'plan.json': JSON.stringify({ write: { [path]: report } }) },
      cfg,
    ).verify();
    assert.equal(result.exit, EXIT.domainBlocked, JSON.stringify(result.line));
    assert.equal(result.line.reason, 'no_results');
    assert.equal(result.line.green, null);
  }
});
test(
  'G31: project launcher, configuration and resolved bytes bind both local profiles',
  posixOnly,
  async (t) => {
    const { repository, home, select, bin } = await commandPython(t, ['python', 'python3']);
    pythonFixture(repository, home, '.venv');
    const cfg = join(repository, '.venv', 'pyvenv.cfg');
    const program = join(repository, '.venv', 'bin', 'python');
    const external = join(bin, 'python');
    const alternate = join(bin, 'python3');
    unlinkSync(program);
    symlinkSync(external, program);
    const chosen = resolvePythonEnvironment({ repository, git: gitPath() }, {}, process.platform);
    const built = new Map([
      ['python', { executable: chosen.executable, args: [], files: chosen.files }],
    ]);
    const commands = (await select()).tools;
    for (const tools of [built, commands]) {
      const digest = () => environmentProfileDigest({}, tools);
      const original = digest();
      for (const file of [cfg, external]) {
        const initial = readFileSync(file);
        writeFileSync(file, Buffer.concat([initial, Buffer.from('\n')]));
        assert.notEqual(digest(), original);
        writeFileSync(file, initial);
        assert.equal(digest(), original);
      }
      unlinkSync(program);
      symlinkSync(alternate, program);
      assert.notEqual(digest(), original);
      unlinkSync(program);
      symlinkSync(external, program);
      assert.equal(digest(), original);
    }
  },
);

const realPython =
  process.env['TEMRAX_PYTHON'] && existsSync(process.env['TEMRAX_PYTHON'])
    ? process.env['TEMRAX_PYTHON']
    : undefined;
test(
  'G32: a fresh verification imports changed code from an ignored environment',
  { skip: !realPython ? 'needs a Python installation' : false },
  async (t) => {
    const runner = command({
      tool: 'python',
      args: ['-B', 'check.py', '{reports}'],
      reports: [{ files: '{reports}/r.xml' }],
    });
    const w = commandWorld(
      t,
      {
        '.gitignore': '.venv/\n.temrax/\n',
        'check.py': [
          'from pathlib import Path',
          'import sys, local_example',
          'error = "" if local_example.value == 1 else "<failure/>"',
          'report = f\'<testsuite name="sum"><testcase name="one">{error}</testcase></testsuite>\'',
          '(Path(sys.argv[1]) / "r.xml").write_text(report)',
        ].join('\n'),
      },
      configuration([runner]),
    );
    const root = join(w.repository, '.venv');
    execFileSync(realPython!, ['-I', '-m', 'venv', '--without-pip', '--copies', root]);
    const program = join(root, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const site = execFileSync(
      program,
      ['-I', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'],
      { encoding: 'utf8' },
    ).trim();
    assert.ok(site.startsWith(root + (process.platform === 'win32' ? '\\' : '/')));
    const file = join(site, 'local_example.py');
    const before = [readFileSync(program), readFileSync(join(root, 'pyvenv.cfg'))];
    for (const value of [1, 2]) {
      writeFileSync(file, 'value = ' + value + '\n');
      const result = await w.verify({ TEMRAX_PYTHON: '', VIRTUAL_ENV: '', CONDA_PREFIX: '' });
      assert.equal(
        result.exit,
        value === 1 ? EXIT.passed : EXIT.domainBlocked,
        JSON.stringify(result.line),
      );
      assert.equal(result.line.reason, value === 1 ? null : 'red_evidence');
      assert.equal(result.line.pythonEnvironment, '.venv/');
      assert.deepEqual([readFileSync(program), readFileSync(join(root, 'pyvenv.cfg'))], before);
      assert.equal(git(w.repository, ['ls-files', '--', '.venv']), '');
    }
  },
);

function resolveHostPython(repository: string): string | null {
  const pathEnv = process.env['PATH'] ?? '';
  const names =
    process.platform === 'win32' ? ['python3.exe', 'python.exe'] : ['python3', 'python'];
  const raw: string[] = [];
  if (process.env['TEMRAX_PYTHON']) raw.push(process.env['TEMRAX_PYTHON']);
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) raw.push(candidate);
    }
  }
  const tried = new Set<string>();
  for (const entry of raw) {
    if (process.platform === 'win32' && /\\WindowsApps\\/iu.test(entry)) continue;
    const forms = [entry];
    try {
      const real = realpathSync.native(entry);
      if (real !== entry) forms.push(real);
    } catch {
      continue;
    }
    for (const candidate of forms) {
      if (tried.has(candidate)) continue;
      tried.add(candidate);
      try {
        checkedPythonEnvironment(repository, candidate, process.platform);
        const probe = execFileSync(candidate, ['-B', '-c', 'print("ok")'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        if (probe.trim() === 'ok') return candidate;
      } catch {
        // Try next interpreter candidate.
      }
    }
  }
  return null;
}

test('A07: verify run emits cures.foreignCase hint on unlisted pytest case and passes on matching twin', async (t) => {
  const makeFakePytest = (xml: string) =>
    [
      'import pathlib, sys',
      'if "--collect-only" in sys.argv:',
      '    print("tests/test_a.py::test_listed\\n\\n1 test collected in 0.01s")',
      '    sys.exit(0)',
      'for arg in sys.argv[1:]:',
      '    if arg.startswith("--junitxml="):',
      '        out = pathlib.Path(arg.split("=", 1)[1])',
      '        out.parent.mkdir(parents=True, exist_ok=True)',
      `        out.write_text(${JSON.stringify(xml)}, encoding="utf-8")`,
      '        sys.exit(0)',
      'sys.exit(1)',
      '',
    ].join('\n');

  const foreignXml =
    '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="2" errors="0" failures="0" skipped="0">' +
    '<testcase classname="tests.test_a" name="test_unexpected[&lt;object object at 0x7f123456&gt;]" time="0.001" />' +
    '<testcase classname="tests.test_a" name="test_second" time="0.001" />' +
    '</testsuite></testsuites>';
  const matchingXml =
    '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="1" errors="0" failures="0" skipped="0">' +
    '<testcase classname="tests.test_a" name="test_listed" time="0.001" />' +
    '</testsuite></testsuites>';

  const runCase = async (xml: string) => {
    const w = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      },
      {
        'tests/test_a.py': 'def test_listed():\n    assert True\n',
        'pytest/__init__.py': '',
        'pytest/__main__.py': makeFakePytest(xml),
      },
    );
    const pythonExe = resolveHostPython(w.repository);
    assert.ok(pythonExe !== null, 'A07 requires an external Python 3 executable');
    const host = {
      ...w.host,
      environment: {
        ...w.host.environment,
        TEMRAX_PYTHON: pythonExe,
        VIRTUAL_ENV: undefined,
        CONDA_PREFIX: undefined,
      },
    };
    const exit = await run(['verify', 'run', ...w.shared()], host);
    return { exit, line: w.line(), root: w.root, repository: w.repository };
  };

  // Refusal: pytest reports cases absent from the listing -> blocked with no_results and cures.foreignCase hint.
  const foreign = await runCase(foreignXml);
  assert.equal(foreign.exit, EXIT.domainBlocked, JSON.stringify(foreign.line));
  assert.equal(foreign.line.outcome, 'blocked');
  assert.equal(foreign.line.reason, 'no_results');
  assert.equal(foreign.line.green, null);
  assert.equal(
    foreign.line.hint,
    'Tests ran, but their names were not in the listing, starting with "tests.test_a test_unexpected[<object object>]".',
  );
  assert.equal(foreign.line.hint.includes(foreign.root), false);
  assert.equal(foreign.line.hint.includes(foreign.repository), false);

  // Matching valid twin: listed case passes with green digest and no foreignCase hint.
  const valid = await runCase(matchingXml);
  assert.equal(valid.exit, EXIT.passed, JSON.stringify(valid.line));
  assert.equal(valid.line.outcome, 'passed');
  assert.equal(valid.line.reason, null);
  assert.match(valid.line.green, /^[a-f0-9]{64}$/u);
  assert.equal(valid.line.hint, undefined);
});

test('VE-3: local venv symlink chain wholly inside bin passes while a hop through another checkout folder refuses', (t) => {
  const w = makeWorld(t, { candidateFiles: { '.gitignore': '.venv/\nother/\n' } });
  const home = join(w.root, 'external-python-home');
  mkdirSync(home, { recursive: true });
  const baseExe = join(home, process.platform === 'win32' ? 'python.exe' : 'python3');
  writeFileSync(baseExe, '#!/bin/sh\necho base\n', { mode: 0o755 });

  const venvDir = join(w.repository, '.venv');
  const binDir = join(venvDir, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(venvDir, 'pyvenv.cfg'), `home = ${home}\n`);

  const linkMid = join(binDir, process.platform === 'win32' ? 'python3.exe' : 'python3');
  const linkEntry = join(binDir, process.platform === 'win32' ? 'python.exe' : 'python');
  try {
    symlinkSync(baseExe, linkMid, 'file');
    symlinkSync(linkMid, linkEntry, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('host does not allow creating file symlinks');
      return;
    }
    throw error;
  }

  // Valid twin: two-link chain wholly inside .venv/bin ending strictly outside the checkout passes.
  const ok = resolvePythonEnvironment(
    { repository: w.repository, git: gitPath() },
    { VIRTUAL_ENV: venvDir },
    process.platform,
  );
  assert.equal(ok.projectEnvironment, '.venv/');
  assert.equal(ok.executable, linkEntry);

  // Refusal: intermediate link hop leaves .venv/bin into another checkout folder before ending outside.
  const otherDir = join(w.repository, 'other');
  mkdirSync(otherDir, { recursive: true });
  const checkoutHop = join(otherDir, 'shim');
  symlinkSync(baseExe, checkoutHop, 'file');
  unlinkSync(linkEntry);
  symlinkSync(checkoutHop, linkEntry, 'file');
  assert.throws(
    () =>
      resolvePythonEnvironment(
        { repository: w.repository, git: gitPath() },
        { VIRTUAL_ENV: venvDir },
        process.platform,
      ),
    { code: 'python_env_unsafe_home' },
  );
});

test('PY-5: automatic verify run with a bad external Python link refuses missing_python and starts nothing', async (t) => {
  const w = verifyWorld(
    t,
    {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    },
    { 'tests/test_a.py': 'def test_ok():\n    assert True\n' },
  );
  const extVenv = join(w.root, 'bad-ext-venv');
  const extBin = join(extVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  const extHome = join(w.root, 'ext-home');
  mkdirSync(extBin, { recursive: true });
  mkdirSync(extHome, { recursive: true });
  const extTarget = join(extHome, process.platform === 'win32' ? 'python.exe' : 'python3');
  writeFileSync(extTarget, '#!/bin/sh\necho base\n', { mode: 0o755 });
  const extLauncher = join(extBin, process.platform === 'win32' ? 'python.exe' : 'python');
  try {
    symlinkSync(extTarget, extLauncher, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      writeFileSync(extLauncher, 'regular-launcher\n', { mode: 0o755 });
    } else {
      throw error;
    }
  }
  // Point pyvenv.cfg home inside the checkout so automatic selection must refuse fail-closed.
  writeFileSync(join(extVenv, 'pyvenv.cfg'), `home = ${w.repository}\n`);

  let dispatches = 0;
  const host = {
    ...w.host,
    environment: {
      ...w.host.environment,
      VIRTUAL_ENV: extVenv,
      TEMRAX_PYTHON: undefined,
      CONDA_PREFIX: undefined,
    },
    execution: (slot: string): Execution => {
      if (basename(slot) === 'adapter') return adapter;
      return async () => {
        dispatches += 1;
        assert.fail('automatic verify must not dispatch any command on a bad external Python');
      };
    },
  };
  const exit = await run(['verify', 'run', ...w.shared()], host);
  const line = w.line();
  assert.equal(dispatches, 0);
  assert.equal(exit, EXIT.refused, JSON.stringify(line));
  assert.equal(line.refusal, 'missing_python');
  assert.match(
    line.message,
    process.platform === 'win32' ? /python -m venv \.venv/u : /python3 -m venv \.venv/u,
  );
  assert.equal(line.message.includes(w.root), false);
  assert.equal(line.message.includes(w.repository), false);
});

test('TRX-5 + J-2: completed empty TRX and all-skipped Jest 30 reports block verify with no_results, never green', async (t) => {
  const emptyTrx =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">' +
    '<ResultSummary outcome="Completed">' +
    '<Counters total="0" executed="0" passed="0" failed="0" error="0" timeout="0" aborted="0" inconclusive="0" notExecuted="0" />' +
    '</ResultSummary></TestRun>';
  const trxPath = '{reports}/empty.trx';
  const trxCfg = configuration([command({ format: 'trx', reports: [{ files: trxPath }] })]);
  const trxResult = await commandWorld(
    t,
    { 'plan.json': JSON.stringify({ write: { [trxPath]: emptyTrx } }) },
    trxCfg,
  ).verify();
  assert.equal(trxResult.exit, EXIT.domainBlocked, JSON.stringify(trxResult.line));
  assert.equal(trxResult.line.reason, 'no_results');
  assert.equal(trxResult.line.green, null);

  const allSkippedJest = JSON.stringify({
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
            title: 'pending-case',
            status: 'pending',
            invocations: 0,
            retryReasons: [],
            failureMessages: [],
          },
          {
            ancestorTitles: [],
            title: 'skipped-case',
            status: 'skipped',
            invocations: 0,
            retryReasons: [],
            failureMessages: [],
          },
        ],
      },
    ],
  });
  const jestPath = '{reports}/jest.json';
  const jestCfg = configuration([command({ format: 'jest-json', reports: [{ files: jestPath }] })]);
  const jestResult = await commandWorld(
    t,
    { 'plan.json': JSON.stringify({ write: { [jestPath]: allSkippedJest } }) },
    jestCfg,
  ).verify();
  assert.equal(jestResult.exit, EXIT.domainBlocked, JSON.stringify(jestResult.line));
  assert.equal(jestResult.line.reason, 'no_results');
  assert.equal(jestResult.line.green, null);
});

test('EA-5: real RSpec failed report refuses when any summary count disagrees with examples', () => {
  const realFailed = JSON.parse(
    readFileSync(
      join(import.meta.dirname, 'fixtures', 'reports', 'ruby', 'rspec-red-failure.json'),
      'utf8',
    ),
  ) as {
    examples: unknown[];
    summary: {
      example_count: number;
      failure_count: number;
      pending_count: number;
      errors_outside_of_examples_count: number;
    };
  };
  // Control: untouched real failed fixture parses 4 passed + 1 failed.
  const intact = rspecJson(Buffer.from(JSON.stringify(realFailed)));
  assert.equal(intact.filter((entry) => entry.outcome === 'passed').length, 4);
  assert.equal(intact.filter((entry) => entry.outcome === 'failed').length, 1);

  for (const patch of [
    { example_count: realFailed.summary.example_count + 1 },
    { example_count: realFailed.summary.example_count - 1 },
    { failure_count: 0 },
    { failure_count: 2 },
    { pending_count: 1 },
  ]) {
    const mutated = { ...realFailed, summary: { ...realFailed.summary, ...patch } };
    assert.throws(
      () => rspecJson(Buffer.from(JSON.stringify(mutated))),
      UnreadableReport,
      JSON.stringify(patch),
    );
  }
});
