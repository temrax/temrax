import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { run } from '../src/cli.ts';
import { watchCommands } from '../src/commands/answer.ts';
import { copyPath, indexPath, type ReportIndex } from '../src/commands/judge.ts';
import { hasActiveVitestCase, vitestFilesTracker } from '../src/vitest-files.ts';
import { git } from './support/gate-world.ts';
import { configuration } from './support/test-command.ts';
import { gitPath, makeWorld } from './support/world.ts';

function vitestCommand(
  name = 'vitest',
  extraArgs: readonly string[] = [],
  cwd?: string,
): TestCommandConfig {
  return {
    name,
    ...(cwd ? { cwd } : {}),
    tool: 'npx',
    format: 'junit-xml',
    args: [
      '--no-install',
      'vitest',
      'run',
      ...extraArgs,
      '--reporter=junit',
      '--outputFile={reports}/vitest.xml',
    ],
    reports: [{ files: '{reports}/vitest.xml' }],
  };
}

function vitestXml(
  suites: readonly {
    readonly file: string;
    readonly cases: readonly { readonly name: string; readonly skipped?: boolean }[];
  }[],
): string {
  const total = suites.reduce((sum, s) => sum + s.cases.length, 0);
  const body = suites
    .map((suite) => {
      const skipped = suite.cases.filter((c) => c.skipped).length;
      const cases = suite.cases
        .map(
          (c) =>
            `<testcase classname="${suite.file}" name="${c.name}" time="0.001">${c.skipped ? '<skipped/>' : ''}</testcase>`,
        )
        .join('');
      return `<testsuite name="${suite.file}" tests="${suite.cases.length}" failures="0" errors="0" skipped="${skipped}">${cases}</testsuite>`;
    })
    .join('');
  return `<testsuites name="vitest tests" tests="${total}" failures="0" errors="0">${body}</testsuites>`;
}

function runTracker(
  t: TestContext,
  files: Readonly<Record<string, string>>,
  commands: readonly TestCommandConfig[],
  reportsByCommand: Readonly<Record<string, readonly string[]>>,
  options?: { readonly onlyPaths?: ReadonlySet<string> },
): string | undefined {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vitest-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = Object.keys(files).sort();
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const tracker = vitestFilesTracker(root, commands, paths, options);
  if (!tracker) return undefined;

  const reportRoot = join(root, '.reports');
  mkdirSync(reportRoot, { recursive: true });
  const counts = new Map<string, number>();

  for (const command of commands) {
    const xmls = reportsByCommand[command.name] ?? [];
    const index: ReportIndex = {
      schemaVersion: 1,
      kind: 'command-reports',
      command: command.name,
      process: { runner: 1, parent: 2, command: 3, startedAt: 4, endedAt: 5 },
      exit: 0,
      refusal: null,
      problems: [],
      expected: [{ files: '*.xml', optional: false, modules: [] }],
      reports: xmls.map((xml, i) => {
        const bytes = Buffer.from(xml);
        const file = join(reportRoot, copyPath(command.name, i));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, bytes);
        return {
          path: `${i}.xml`,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      }),
    };
    const indexFile = join(reportRoot, indexPath(command.name));
    mkdirSync(dirname(indexFile), { recursive: true });
    writeFileSync(indexFile, JSON.stringify(index));
    const caseCount = (xmls.join('').match(/<testcase\b/gu) ?? []).length;
    counts.set(command.name, caseCount);
  }

  using watch = watchCommands(
    reportRoot,
    commands,
    () => {},
    () => null,
  );
  const answer = watch.answer({
    folder: reportRoot,
    passed: new Set(commands.map((c) => c.name)),
    onCaseFile: tracker.record,
  });
  for (const entry of answer.commands ?? []) assert.deepEqual(entry.problems, []);
  return tracker.notice(counts);
}

const activeTest =
  'import { test, expect } from "vitest";\ntest("works", () => expect(1).toBe(1));\n';

test('R1: setup check names a mismatched _test.ts file and stays silent when all run', (t) => {
  const cmd = vitestCommand();
  const files = {
    'package.json': '{"devDependencies":{"vitest":"^3.0.0"}}',
    'tests/math.test.ts': activeTest,
    'tests/discount_test.ts': activeTest,
  };
  const missing = runTracker(t, files, [cmd], {
    vitest: [vitestXml([{ file: 'tests/math.test.ts', cases: [{ name: 'works' }] }])],
  });
  assert.equal(
    missing,
    'The Vitest reports for this run do not mention tests/discount_test.ts. Is it left out on purpose?',
  );
  const healthy = runTracker(t, files, [cmd], {
    vitest: [
      vitestXml([
        { file: 'tests/math.test.ts', cases: [{ name: 'works' }] },
        { file: 'tests/discount_test.ts', cases: [{ name: 'works' }] },
      ]),
    ],
  });
  assert.equal(healthy, undefined);
});

test('R2: narrowed include flags absent file, while explicit exclude or dir in vitest.config stays silent', (t) => {
  const cmd = vitestCommand();
  const includeOnly = runTracker(
    t,
    {
      'vitest.config.ts': 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
      'src/calc.test.ts': activeTest,
      'tests/refund.test.ts': activeTest,
    },
    [cmd],
    { vitest: [vitestXml([{ file: 'src/calc.test.ts', cases: [{ name: 'works' }] }])] },
  );
  assert.equal(
    includeOnly,
    'The Vitest reports for this run do not mention tests/refund.test.ts. Is it left out on purpose?',
  );

  const explicitExclude = runTracker(
    t,
    {
      'vitest.config.ts':
        'import { configDefaults } from "vitest/config";\nexport default { test: { exclude: [...configDefaults.exclude, "tests/slow/**"] } };\n',
      'src/calc.test.ts': activeTest,
      'tests/slow/heavy.test.ts': activeTest,
    },
    [cmd],
    { vitest: [vitestXml([{ file: 'src/calc.test.ts', cases: [{ name: 'works' }] }])] },
  );
  assert.equal(explicitExclude, undefined);

  const explicitDir = runTracker(
    t,
    {
      'vitest.config.ts': 'export default { test: { dir: "src/unit" } };\n',
      'src/unit/calc.test.ts': activeTest,
      'tests/other.test.ts': activeTest,
    },
    [cmd],
    { vitest: [vitestXml([{ file: 'src/unit/calc.test.ts', cases: [{ name: 'works' }] }])] },
  );
  assert.equal(explicitDir, undefined);
});

test('R3 & R4: delivery mode checks only new or changed files and stays silent on unchanged or deleted files', (t) => {
  const cmd = vitestCommand();
  const files = {
    'tests/math.test.ts': activeTest,
    'tests/legacy_test.ts': activeTest,
    'tests/refund_test.ts': activeTest,
    'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n',
  };
  const report = {
    vitest: [vitestXml([{ file: 'tests/math.test.ts', cases: [{ name: 'works' }] }])],
  };

  // New or changed test file in delivery -> hint names only the changed file, not legacy_test.ts.
  const changed = runTracker(t, files, [cmd], report, {
    onlyPaths: new Set(['tests/refund_test.ts', 'src/math.ts']),
  });
  assert.equal(
    changed,
    'The Vitest reports for this run do not mention tests/refund_test.ts. Is it left out on purpose?',
  );

  // Unchanged absent test file while editing src/math.ts -> silence.
  const unchanged = runTracker(t, files, [cmd], report, {
    onlyPaths: new Set(['src/math.ts']),
  });
  assert.equal(unchanged, undefined);

  // Deleted test file in onlyPaths (absent from HEAD files) -> silence.
  const deleted = runTracker(t, files, [cmd], report, {
    onlyPaths: new Set(['tests/deleted_test.ts']),
  });
  assert.equal(deleted, undefined);
});

test('R5, R6, R7: helpers without tests, .test-d.ts, and describe.skip-only files stay silent', (t) => {
  assert.equal(hasActiveVitestCase('export const ok = (s: string) => /^a/.test(s);\n'), false);
  assert.equal(
    hasActiveVitestCase('describe.skip("pending", () => { it("later", () => {}); });\n'),
    false,
  );
  assert.equal(
    hasActiveVitestCase(
      'describe.skip("a", () => { test("x", () => {}); });\ntest("real", () => {});\n',
    ),
    true,
  );
  assert.equal(hasActiveVitestCase('// test("commented", () => {})\n'), false);
  assert.equal(hasActiveVitestCase('export function test(x: number) { return x; }\n'), false);

  const cmd = vitestCommand();
  const res = runTracker(
    t,
    {
      'tests/math.test.ts': activeTest,
      'tests/helpers.ts': 'export const helper = (s: string) => /^ok/.test(s);\n',
      'tests/setup.test.ts': 'export function makeCart() { return []; }\n',
      'tests/price.test-d.ts':
        'import { expectTypeOf, test } from "vitest";\ntest("type", () => expectTypeOf<number>().toBeNumber());\n',
      'tests/price.spec-d.mts': 'test("type", () => {});\n',
      'tests/pending-empty.test.ts':
        'import { describe, it } from "vitest";\ndescribe.skip("pending", () => { it("later", () => {}); });\n',
      'tests/pending-reported.test.ts':
        'import { describe, it } from "vitest";\ndescribe.skip("reported", () => { it("later", () => {}); });\n',
    },
    [cmd],
    {
      vitest: [
        vitestXml([
          { file: 'tests/math.test.ts', cases: [{ name: 'works' }] },
          { file: 'tests/pending-reported.test.ts', cases: [{ name: 'later', skipped: true }] },
        ]),
      ],
    },
  );
  assert.equal(res, undefined);
});

test('R8: e2e folder with Playwright beside Vitest stays silent', (t) => {
  const cmd = vitestCommand();
  const withPlaywrightConfig = runTracker(
    t,
    {
      'playwright.config.ts': 'export default { testDir: "./browser-e2e" };\n',
      'tests/math.test.ts': activeTest,
      'e2e/checkout.spec.ts': activeTest,
      'browser-e2e/login.spec.ts': activeTest,
    },
    [cmd],
    { vitest: [vitestXml([{ file: 'tests/math.test.ts', cases: [{ name: 'works' }] }])] },
  );
  assert.equal(withPlaywrightConfig, undefined);

  const withoutPlaywright = runTracker(
    t,
    {
      'tests/math.test.ts': activeTest,
      'e2e/checkout.spec.ts': activeTest,
    },
    [cmd],
    { vitest: [vitestXml([{ file: 'tests/math.test.ts', cases: [{ name: 'works' }] }])] },
  );
  assert.equal(
    withoutPlaywright,
    'The Vitest reports for this run do not mention e2e/checkout.spec.ts. Is it left out on purpose?',
  );
});

test('R9: two Vitest commands sharing files use their union per scope', (t) => {
  const unit = vitestCommand('unit', ['--config', 'vitest.unit.config.ts']);
  const int = vitestCommand('int', ['--config', 'vitest.int.config.ts']);
  const baseFiles = {
    'vitest.unit.config.ts': 'export default { test: { include: ["tests/unit/**/*.test.ts"] } };\n',
    'vitest.int.config.ts': 'export default { test: { include: ["tests/int/**/*.test.ts"] } };\n',
    'tests/unit/a.test.ts': activeTest,
    'tests/int/b.test.ts': activeTest,
  };
  const shared = runTracker(t, baseFiles, [unit, int], {
    unit: [vitestXml([{ file: 'tests/unit/a.test.ts', cases: [{ name: 'a' }] }])],
    int: [vitestXml([{ file: 'tests/int/b.test.ts', cases: [{ name: 'b' }] }])],
  });
  assert.equal(shared, undefined);

  const missingThird = runTracker(
    t,
    { ...baseFiles, 'tests/extra_test.ts': activeTest },
    [unit, int],
    {
      unit: [vitestXml([{ file: 'tests/unit/a.test.ts', cases: [{ name: 'a' }] }])],
      int: [vitestXml([{ file: 'tests/int/b.test.ts', cases: [{ name: 'b' }] }])],
    },
  );
  assert.equal(
    missingThird,
    'The Vitest reports for this run do not mention tests/extra_test.ts. Is it left out on purpose?',
  );
});

test('R10 & R12: filtered commands, dynamic configs, non-Vitest, and unknown report paths stay silent; multiple missing files are bounded', (t) => {
  const baseFiles = {
    'tests/math.test.ts': activeTest,
    'tests/missed_test.ts': activeTest,
  };
  const report = {
    vitest: [vitestXml([{ file: 'tests/math.test.ts', cases: [{ name: 'works' }] }])],
  };

  // Filtered CLI flags (-t, --project, positional path) -> silence
  assert.equal(
    runTracker(t, baseFiles, [vitestCommand('vitest', ['-t', 'math'])], report),
    undefined,
  );
  assert.equal(
    runTracker(t, baseFiles, [vitestCommand('vitest', ['--project', 'unit'])], report),
    undefined,
  );
  assert.equal(
    runTracker(t, baseFiles, [vitestCommand('vitest', ['tests/math.test.ts'])], report),
    undefined,
  );

  // Dynamic vitest.config.ts -> silence
  assert.equal(
    runTracker(
      t,
      {
        ...baseFiles,
        'vitest.config.ts': 'export default { test: { exclude: getExcludes() } };\n',
      },
      [vitestCommand()],
      report,
    ),
    undefined,
  );
  assert.equal(
    runTracker(
      t,
      { ...baseFiles, 'vitest.config.ts': 'export default mergeConfig(base, { test: {} });\n' },
      [vitestCommand()],
      report,
    ),
    undefined,
  );
  assert.equal(
    runTracker(
      t,
      {
        ...baseFiles,
        'vitest.config.ts': 'export default { test: { projects: ["packages/*"] } };\n',
      },
      [vitestCommand()],
      report,
    ),
    undefined,
  );

  // Report case without a resolvable file path -> silence
  assert.equal(
    runTracker(t, baseFiles, [vitestCommand()], {
      vitest: [
        '<testsuite name="suite" tests="1"><testcase classname="other" name="works"/></testsuite>',
      ],
    }),
    undefined,
  );

  // Non-Vitest command (e.g. Jest) -> silence
  assert.equal(
    runTracker(
      t,
      baseFiles,
      [
        {
          name: 'jest',
          tool: 'npx',
          args: ['jest'],
          format: 'jest-json',
          reports: [{ files: '{reports}/j.json' }],
        },
      ],
      {},
    ),
    undefined,
  );

  // Multiple missing files collapse cleanly into bounded sentence
  const many = runTracker(
    t,
    {
      'tests/math.test.ts': activeTest,
      'tests/a_test.ts': activeTest,
      'tests/b_test.ts': activeTest,
      'tests/c_test.ts': activeTest,
    },
    [vitestCommand()],
    report,
  );
  assert.equal(
    many,
    'The Vitest reports for this run do not mention tests/a_test.ts and 2 more. Are they left out on purpose?',
  );
});

test('R11: nested cwd scope flags only its own files and ignores sibling packages and fixtures', (t) => {
  const cmd = vitestCommand('web', [], 'packages/web');
  const notice = runTracker(
    t,
    {
      'packages/web/tests/a.test.ts': activeTest,
      'packages/web/tests/b_test.ts': activeTest,
      'packages/web/fixtures/fake.test.ts': activeTest,
      'packages/api/tests/c_test.ts': activeTest,
    },
    [cmd],
    { web: [vitestXml([{ file: 'tests/a.test.ts', cases: [{ name: 'a' }] }])] },
  );
  assert.equal(
    notice,
    'The Vitest reports for this run do not mention packages/web/tests/b_test.ts. Is it left out on purpose?',
  );
});

test('recognizes npm script wrappers, pnpm exec, yarn vitest, and dot-notated --outputFile', (t) => {
  const files = {
    'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
    'tests/math.test.ts': activeTest,
    'tests/discount_test.ts': activeTest,
  };
  const report = {
    vitest: [vitestXml([{ file: 'tests/math.test.ts', cases: [{ name: 'works' }] }])],
  };
  const commands: TestCommandConfig[] = [
    {
      name: 'vitest',
      tool: 'npm',
      format: 'junit-xml',
      args: ['run', 'test', '--', '--reporter=junit', '--outputFile.junit', '{reports}/vitest.xml'],
      reports: [{ files: '{reports}/vitest.xml' }],
    },
    {
      name: 'vitest',
      tool: 'pnpm',
      format: 'junit-xml',
      args: ['exec', 'vitest', 'run', '--reporter=junit', '--outputFile={reports}/vitest.xml'],
      reports: [{ files: '{reports}/vitest.xml' }],
    },
    {
      name: 'vitest',
      tool: 'yarn',
      format: 'junit-xml',
      args: ['vitest', 'run', '--reporter=junit', '--outputFile={reports}/vitest.xml'],
      reports: [{ files: '{reports}/vitest.xml' }],
    },
  ];
  for (const cmd of commands) {
    assert.equal(
      runTracker(t, files, [cmd], report),
      'The Vitest reports for this run do not mention tests/discount_test.ts. Is it left out on purpose?',
    );
  }
});

test('end-to-end verify check and verify run surface Vitest missing-file hints without changing verdict or counts', async (t) => {
  const runnerScript = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const outArg = process.argv.find((a) => a.startsWith('--outputFile='));
const out = outArg.slice('--outputFile='.length);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, ${JSON.stringify(vitestXml([{ file: 'tests/math.test.ts', cases: [{ name: 'adds' }] }]))});
`;
  const config = configuration([
    {
      name: 'vitest',
      tool: 'node',
      args: ['bin/vitest.mjs', 'run', '--reporter=junit', '--outputFile={reports}/vitest.xml'],
      format: 'junit-xml',
      reports: [{ files: '{reports}/vitest.xml' }],
    },
  ]);
  const world = makeWorld(t, { config });
  const writeBase = (rel: string, content: string) => {
    const full = join(world.repository, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  writeBase('package.json', '{"type":"module"}');
  writeBase('bin/vitest.mjs', runnerScript);
  writeBase('src/math.ts', 'export const add = (a: number, b: number) => a + b;\n');
  writeBase('tests/math.test.ts', activeTest);
  writeBase('tests/legacy_test.ts', activeTest);
  git(world.repository, ['add', '.']);
  git(world.repository, ['commit', '-qm', 'base project']);
  const baseCommit = git(world.repository, ['rev-parse', 'HEAD']).trim();

  writeBase('src/math.ts', 'export const add = (a: number, b: number) => a + b + 0;\n');
  git(world.repository, ['commit', '-qam', 'edit math']);

  // 1. Complete unselected verify check notices tests/legacy_test.ts, keeps exit 0 & passed.
  const checkExit = await run(
    ['verify', 'check', '--repository', world.repository, '--git', gitPath()],
    world.host,
  );
  assert.equal(checkExit, 0, world.lines.at(-1));
  const checkJson = JSON.parse(world.lines.at(-1)!);
  assert.equal(checkJson.outcome, 'passed');
  assert.equal(checkJson.counts.cases.passed, 1);
  assert.match(
    checkJson.message,
    /The Vitest reports for this run do not mention tests\/legacy_test\.ts\. Is it left out on purpose\?/u,
  );

  // 2. Selected verify check (--command vitest) stays silent.
  const selExit = await run(
    [
      'verify',
      'check',
      '--repository',
      world.repository,
      '--command',
      'vitest',
      '--git',
      gitPath(),
    ],
    world.host,
  );
  assert.equal(selExit, 0);
  const selJson = JSON.parse(world.lines.at(-1)!);
  assert.doesNotMatch(selJson.message, /do not mention/u);

  // 3. Delivery verify run with ONLY src/math.ts changed stays SILENT about unchanged legacy_test.ts!
  const unchangedExit = await run(
    ['verify', 'run', '--repository', world.repository, '--base', baseCommit, '--git', gitPath()],
    world.host,
  );
  assert.equal(unchangedExit, 0);
  const unchangedJson = JSON.parse(world.lines.at(-1)!);
  assert.equal(unchangedJson.verdict, 'passed');
  assert.ok(unchangedJson.green);
  assert.equal(unchangedJson.hint, undefined);

  // 4. Delivery verify run adding a NEW test file tests/refund_test.ts notices it while staying passed & green!
  writeFileSync(join(world.repository, 'tests/refund_test.ts'), activeTest);
  git(world.repository, ['add', 'tests/refund_test.ts']);
  git(world.repository, ['commit', '-qm', 'add refund test']);
  const addedExit = await run(
    ['verify', 'run', '--repository', world.repository, '--base', baseCommit, '--git', gitPath()],
    world.host,
  );
  assert.equal(addedExit, 0);
  const addedJson = JSON.parse(world.lines.at(-1)!);
  assert.equal(addedJson.verdict, 'passed');
  assert.ok(addedJson.green);
  assert.equal(
    addedJson.hint,
    'The Vitest reports for this run do not mention tests/refund_test.ts. Is it left out on purpose?',
  );

  // 5. Delivery verify run modifying an existing absent test file (legacy_test.ts) notices it too.
  writeFileSync(
    join(world.repository, 'tests/legacy_test.ts'),
    `${activeTest}test("second", () => expect(2).toBe(2));\n`,
  );
  git(world.repository, ['add', 'tests/legacy_test.ts']);
  git(world.repository, ['commit', '-qm', 'edit legacy test']);
  const editedExit = await run(
    ['verify', 'run', '--repository', world.repository, '--base', baseCommit, '--git', gitPath()],
    world.host,
  );
  assert.equal(editedExit, 0);
  const editedJson = JSON.parse(world.lines.at(-1)!);
  assert.equal(editedJson.verdict, 'passed');
  assert.ok(editedJson.green);
  assert.equal(
    editedJson.hint,
    'The Vitest reports for this run do not mention tests/legacy_test.ts and 1 more. Are they left out on purpose?',
  );
});
