// V1.164 JavaScript Mocha compiled-output refusal, `--grep` deduplication, and tsconfig outDir
// coverage accounting (`fast-glob` and `chevrotain` shapes, plus Node `--test`, Jest, and AVA).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { mochaCovers } from '../src/presets/javascript-scripts.ts';
import { commands as jsCommands } from '../src/presets/javascript.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const NPM_LOCK_V3 = JSON.stringify({ lockfileVersion: 3, packages: {} }) + '\n';
const PNPM_LOCK_V9 = "lockfileVersion: '9.0'\n";

function tempRepo(t: TestContext, files: Files) {
  const shown: string[] = [];
  const { root, host, lines } = makeHost(t);
  const terminalHost = {
    ...host,
    terminal: () => ({
      show: (text: string) => {
        shown.push(text);
      },
      ask: async () => '',
    }),
  };
  const dir = join(root, 'project');
  mkdirSync(dir);
  git(dir, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(dir, files);

  return {
    dir,
    async runInit() {
      const exit = await run(['init', '--repository', dir], terminalHost);
      const answer = JSON.parse(lines.at(-1)!) as {
        exit: number;
        message?: string;
        commands?: { name: string; tool: string; args?: string[]; cwd?: string }[];
        notRun?: { technology: string; folder: string; file: string; reason: string }[];
      };
      const config =
        exit === EXIT.passed
          ? (JSON.parse(readFileSync(join(dir, 'temrax.config.json'), 'utf8')) as {
              evidence?: { stack?: { commands?: { name: string; args?: string[] }[] } };
            })
          : null;
      return { exit, answer, shown: shown.join('\n'), config };
    },
  };
}

function fastGlobFiles(extraScripts: Record<string, string> = {}): Files {
  return {
    'package.json': JSON.stringify({
      name: 'fast-glob-like',
      scripts: {
        clean: 'rimraf out',
        compile: 'tsc',
        test: 'mocha "out/**/*.spec.js" -s 0',
        'test:e2e': 'mocha "out/**/*.e2e.js" -s 0',
        'test:e2e:sync': 'mocha "out/**/*.e2e.js" -s 0 --grep "(sync)"',
        'test:e2e:async': 'mocha "out/**/*.e2e.js" -s 0 --grep "(async)"',
        'test:e2e:stream': 'mocha "out/**/*.e2e.js" -s 0 --grep "(stream)"',
        build: 'npm run compile && npm test',
        ...extraScripts,
      },
      devDependencies: { mocha: '12.0.0', typescript: '6.0.3' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        rootDir: 'src',
        outDir: 'out',
        strict: true,
      },
    }),
    'src/index.spec.ts': 'describe("index", () => {});\n',
    'src/providers/async.spec.ts': 'describe("async", () => {});\n',
    'src/providers/sync.spec.ts': 'describe("sync", () => {});\n',
    'src/tests/e2e/regular.e2e.ts': 'describe("e2e", () => {});\n',
  };
}

test('fast-glob shape: unbuilt compiled out/ refuses printing compile and test commands; twin with pretest passes without duplicate --grep or false notRun', async (t) => {
  // 1. Without pretest or inline compile: init refuses and prints both commands.
  const unbuilt = tempRepo(t, fastGlobFiles());
  const refused = await unbuilt.runInit();
  assert.equal(refused.exit, EXIT.refused);
  const msg = refused.answer.message ?? '';
  assert.match(msg, /run compiled files in "out"/u);
  assert.match(msg, /"npm run compile"/u);
  assert.match(msg, /--test-command "/u);
  assert.match(msg, /--test-reports "/u);

  // 2. Twin with `pretest: "npm run compile"`: sets up cleanly, deduplicates `--grep` scripts,
  //    and accounts for compiled `src/**/*.spec.ts` without false `notRun`.
  const withPretest = tempRepo(t, fastGlobFiles({ pretest: 'npm run compile' }));
  const ok = await withPretest.runInit();
  assert.equal(ok.exit, EXIT.passed, JSON.stringify(ok.answer));
  const cmds = ok.answer.commands ?? [];
  assert.equal(
    cmds.length,
    2,
    `expected 2 commands (test + test:e2e), got ${JSON.stringify(cmds)}`,
  );
  assert.deepEqual(
    cmds.map((c) => c.args?.[2]),
    ['test', 'test:e2e'],
  );
  const falseSpecNotRun = (ok.answer.notRun ?? []).filter((n) =>
    /src\/.*(?:\.spec|\.e2e)\.ts$/u.test(n.file),
  );
  assert.deepEqual(
    falseSpecNotRun,
    [],
    `unexpected false notRun: ${JSON.stringify(falseSpecNotRun)}`,
  );

  // 3. An unrun TypeScript test file outside Mocha's compiled glob is STILL flagged in `notRun`.
  const withExtraUnrun = tempRepo(t, {
    ...fastGlobFiles({ pretest: 'npm run compile' }),
    'src/other/manual.integration.test.ts': 'describe("manual", () => {});\n',
  });
  const extraRes = await withExtraUnrun.runInit();
  assert.equal(extraRes.exit, EXIT.passed, JSON.stringify(extraRes.answer));
  assert.ok(
    (extraRes.answer.notRun ?? []).some((n) => n.file === 'src/other/manual.integration.test.ts'),
    `expected unrun integration test in notRun: ${JSON.stringify(extraRes.answer.notRun)}`,
  );

  // 4. Twin with inline compile before Mocha inside `test` also passes.
  const inlineBuild = tempRepo(
    t,
    fastGlobFiles({ test: 'npm run compile && mocha "out/**/*.spec.js" -s 0' }),
  );
  const inlineRes = await inlineBuild.runInit();
  assert.equal(inlineRes.exit, EXIT.passed, JSON.stringify(inlineRes.answer));

  // 5. Codex 2 edge cases: `tsc --noEmit` (hook or inline) emits nothing and must still refuse;
  //    a lone untracked-spec helper `out/tools/helper.js` must still refuse; tracking `out/a.spec.js` passes;
  //    unrelated `outDir: build/types` must NOT refuse tracked `build/tests/**/*.spec.js`.
  for (const [label, extra] of [
    ['pretest tsc --noEmit', { pretest: 'tsc --noEmit' }],
    ['inline tsc --noEmit && mocha', { test: 'tsc --noEmit && mocha "out/**/*.spec.js" -s 0' }],
  ] as const) {
    const noEmitFiles = fastGlobFiles(extra);
    const ans = jsCommands({
      paths: Object.keys(noEmitFiles),
      read: (p) => noEmitFiles[p] ?? null,
    });
    assert.equal(typeof ans, 'string', `${label}: expected refusal, got ${JSON.stringify(ans)}`);
    assert.match(ans as string, /run compiled files in "out"/u, label);
  }

  const helperOnlyFiles: Files = {
    ...fastGlobFiles(),
    'out/tools/helper.js': 'export const ok = true;\n',
  };
  const helperOnlyAns = jsCommands({
    paths: Object.keys(helperOnlyFiles),
    read: (p) => helperOnlyFiles[p] ?? null,
  });
  assert.equal(typeof helperOnlyAns, 'string', 'lone out/tools/helper.js must still refuse');

  const trackedSpecFiles: Files = {
    ...fastGlobFiles(),
    'out/a.spec.js': 'describe("a", () => {});\n',
    'out/a.e2e.js': 'describe("e2e", () => {});\n',
  };
  const trackedSpecAns = jsCommands({
    paths: Object.keys(trackedSpecFiles),
    read: (p) => trackedSpecFiles[p] ?? null,
  });
  assert.notEqual(
    typeof trackedSpecAns,
    'string',
    `tracked out/*.spec.js should pass: ${String(trackedSpecAns)}`,
  );

  const siblingBuildDirFiles: Files = {
    'package.json': JSON.stringify({
      scripts: { compile: 'tsc', test: 'mocha "build/tests/**/*.spec.js"' },
      devDependencies: { mocha: '12.0.0', typescript: '6.0.3' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tsconfig.json': JSON.stringify({ compilerOptions: { rootDir: 'src', outDir: 'build/types' } }),
    'src/index.ts': 'export const x = 1;\n',
    'build/tests/a.spec.js': 'describe("a", () => {});\n',
  };
  const siblingAns = jsCommands({
    paths: Object.keys(siblingBuildDirFiles),
    read: (p) => siblingBuildDirFiles[p] ?? null,
  });
  assert.notEqual(
    typeof siblingAns,
    'string',
    `tracked build/tests/a.spec.js beside outDir build/types must pass: ${String(siblingAns)}`,
  );

  // 6. Codex 2 follow-up controls (20:08Z):
  //    (a) explicit tracked literal `mocha lib/checks.js` passes, while only `lib/other.js` refuses;
  //    (b) `pretest: "tsc"` with tsconfig `noEmit: true` or `emitDeclarationOnly: true` refuses.
  const literalTrackedFiles: Files = {
    'package.json': JSON.stringify({
      scripts: { compile: 'tsc', test: 'mocha lib/checks.js' },
      devDependencies: { mocha: '12.0.0', typescript: '6.0.3' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tsconfig.json': JSON.stringify({ compilerOptions: { rootDir: 'src', outDir: 'lib' } }),
    'src/index.ts': 'export const ok = true;\n',
    'lib/checks.js': 'it("smoke", () => {});\n',
  };
  const literalOk = jsCommands({
    paths: Object.keys(literalTrackedFiles),
    read: (p) => literalTrackedFiles[p] ?? null,
  });
  assert.notEqual(
    typeof literalOk,
    'string',
    `tracked literal lib/checks.js must pass: ${String(literalOk)}`,
  );

  const literalMissingFiles: Files = {
    'package.json': literalTrackedFiles['package.json']!,
    'package-lock.json': NPM_LOCK_V3,
    'tsconfig.json': literalTrackedFiles['tsconfig.json']!,
    'src/index.ts': 'export const ok = true;\n',
    'lib/other.js': 'export const other = true;\n',
  };
  const literalRefused = jsCommands({
    paths: Object.keys(literalMissingFiles),
    read: (p) => literalMissingFiles[p] ?? null,
  });
  assert.equal(
    typeof literalRefused,
    'string',
    'only lib/other.js tracked must still refuse mocha lib/checks.js',
  );

  for (const [label, compilerOptions, settingName] of [
    ['tsconfig noEmit: true', { rootDir: 'src', outDir: 'out', noEmit: true }, 'noEmit'],
    [
      'tsconfig emitDeclarationOnly: true',
      { rootDir: 'src', outDir: 'out', declaration: true, emitDeclarationOnly: true },
      'emitDeclarationOnly',
    ],
  ] as const) {
    const noEmitTsFiles: Files = {
      ...fastGlobFiles({ pretest: 'npm run compile' }),
      'tsconfig.json': JSON.stringify({ compilerOptions }),
    };
    const noEmitAns = jsCommands({
      paths: Object.keys(noEmitTsFiles),
      read: (p) => noEmitTsFiles[p] ?? null,
    });
    assert.equal(typeof noEmitAns, 'string', `${label}: plain pretest compile must still refuse`);
    assert.match(
      noEmitAns as string,
      new RegExp(`"${settingName}" is enabled in "tsconfig\\.json"`, 'u'),
    );
    assert.doesNotMatch(
      noEmitAns as string,
      /Run "npm run compile" in "pretest"/u,
      `${label}: refusal must name the non-emitting setting rather than recommending the same compile script`,
    );
  }

  // 7. Codex 2 compiler-flag controls (20:17Z):
  //    (a) `tsc --noEmit false` overrides `noEmit: true` and passes;
  //    (b) `tsc --emitDeclarationOnly false` overrides `emitDeclarationOnly: true` and passes;
  //    (c) `tsc -p .` with `noEmit: true` resolves to the same tsconfig.json and refuses;
  //    (d) `tsc -p tsconfig.build.json` (which sets `noEmit: false`) passes;
  //    (e) `noEmit: true` + `emitDeclarationOnly: true` with only `--noEmit false` still refuses.
  const noEmitOverrideFiles: Files = {
    ...fastGlobFiles({ compile: 'tsc --noEmit false', pretest: 'npm run compile' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { rootDir: 'src', outDir: 'out', noEmit: true },
    }),
  };
  assert.notEqual(
    typeof jsCommands({
      paths: Object.keys(noEmitOverrideFiles),
      read: (p) => noEmitOverrideFiles[p] ?? null,
    }),
    'string',
    'tsc --noEmit false must override tsconfig noEmit: true',
  );

  const declOverrideFiles: Files = {
    ...fastGlobFiles({ compile: 'tsc --emitDeclarationOnly false', pretest: 'npm run compile' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        rootDir: 'src',
        outDir: 'out',
        declaration: true,
        emitDeclarationOnly: true,
      },
    }),
  };
  assert.notEqual(
    typeof jsCommands({
      paths: Object.keys(declOverrideFiles),
      read: (p) => declOverrideFiles[p] ?? null,
    }),
    'string',
    'tsc --emitDeclarationOnly false must override tsconfig emitDeclarationOnly: true',
  );

  const pDotFiles: Files = {
    ...fastGlobFiles({ compile: 'tsc -p .', pretest: 'npm run compile' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { rootDir: 'src', outDir: 'out', noEmit: true },
    }),
  };
  const pDotAns = jsCommands({
    paths: Object.keys(pDotFiles),
    read: (p) => pDotFiles[p] ?? null,
  });
  assert.equal(typeof pDotAns, 'string', 'tsc -p . with root noEmit: true must refuse');
  assert.match(pDotAns as string, /"noEmit" is enabled in "tsconfig\.json"/u);

  const pBuildFiles: Files = {
    ...fastGlobFiles({ compile: 'tsc -p tsconfig.build.json', pretest: 'npm run compile' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { rootDir: 'src', outDir: 'out', noEmit: true },
    }),
    'tsconfig.build.json': JSON.stringify({
      extends: './tsconfig.json',
      compilerOptions: { noEmit: false },
    }),
  };
  assert.notEqual(
    typeof jsCommands({
      paths: Object.keys(pBuildFiles),
      read: (p) => pBuildFiles[p] ?? null,
    }),
    'string',
    'tsc -p tsconfig.build.json overriding noEmit: false must pass',
  );

  const bothFlagsOneOverrideFiles: Files = {
    ...fastGlobFiles({ compile: 'tsc --noEmit false', pretest: 'npm run compile' }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        rootDir: 'src',
        outDir: 'out',
        noEmit: true,
        declaration: true,
        emitDeclarationOnly: true,
      },
    }),
  };
  const bothAns = jsCommands({
    paths: Object.keys(bothFlagsOneOverrideFiles),
    read: (p) => bothFlagsOneOverrideFiles[p] ?? null,
  });
  assert.equal(
    typeof bothAns,
    'string',
    'noEmit: true + emitDeclarationOnly: true with only --noEmit false must still refuse',
  );
  assert.match(bothAns as string, /"emitDeclarationOnly" is enabled in "tsconfig\.json"/u);
});

test('chevrotain shape: workspace members running compiled lib/ via .mocharc.cjs refuse without build hook and pass with precoverage', async (t) => {
  const makeChevrotain = (withPrecoverage: boolean): Files => ({
    'package.json': JSON.stringify({
      name: 'root',
      private: true,
      scripts: {
        compile: 'pnpm -r run clean && tsc --build',
      },
      devDependencies: { mocha: '11.0.0', typescript: '5.9.3' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'tsconfig.base.json': JSON.stringify({
      compilerOptions: { target: 'ES2020', module: 'ES2020' },
    }),
    'packages/utils/package.json': JSON.stringify({
      name: '@chevrotain/utils',
      scripts: {
        build: 'npm-run-all clean compile',
        clean: 'rimraf lib',
        compile: 'tsc',
        test: 'npm-run-all coverage',
        ...(withPrecoverage ? { precoverage: 'pnpm run build' } : {}),
        coverage: 'c8 mocha',
      },
    }),
    'packages/utils/.mocharc.cjs':
      'module.exports = { recursive: true, reporter: "spec", spec: "./lib/test/**/*spec.js" };\n',
    'packages/utils/tsconfig.json': JSON.stringify({
      extends: '../../tsconfig.base.json',
      compilerOptions: { rootDir: '.', outDir: 'lib' },
    }),
    'packages/utils/test/utils_spec.ts': 'describe("utils", () => {});\n',
  });

  // Unbuilt workspace member refuses and prints pnpm run compile + --test-command.
  const unbuilt = tempRepo(t, makeChevrotain(false));
  const refused = await unbuilt.runInit();
  assert.equal(refused.exit, EXIT.refused);
  const msg = refused.answer.message ?? '';
  assert.match(msg, /packages\/utils\/lib/u);
  assert.match(msg, /"pnpm run compile"/u);
  assert.match(msg, /--test-command "/u);

  // Twin with precoverage passes and accounts for compiled packages/utils/test/utils_spec.ts.
  const built = tempRepo(t, makeChevrotain(true));
  const ok = await built.runInit();
  assert.equal(ok.exit, EXIT.passed, JSON.stringify(ok.answer));
  assert.equal((ok.answer.commands ?? []).length, 1);
  assert.equal(
    (ok.answer.notRun ?? []).some((n) => n.file === 'packages/utils/test/utils_spec.ts'),
    false,
    `compiled TS test should be covered: ${JSON.stringify(ok.answer.notRun)}`,
  );
});

test('Node --test, Jest, and AVA: compiled untracked dist/ refuses while tracked TS/JS files and pretest builds pass', () => {
  // 1. Node --test targeting untracked dist/**/*.test.js refuses and prints both commands.
  const nodeUnbuilt: Files = {
    'package.json': JSON.stringify({
      scripts: { compile: 'tsc', test: 'node --test dist/**/*.test.js' },
      devDependencies: { typescript: '5.9.3' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist' } }),
    'src/sum.test.ts': 'test("sum", () => {});\n',
  };
  const nodeRefused = jsCommands({
    paths: Object.keys(nodeUnbuilt),
    read: (p) => nodeUnbuilt[p] ?? null,
  });
  assert.equal(
    typeof nodeRefused,
    'string',
    `expected refusal, got ${JSON.stringify(nodeRefused)}`,
  );
  assert.match(nodeRefused as string, /run compiled files in "dist"/u);
  assert.match(nodeRefused as string, /"npm run compile"/u);
  assert.equal(
    nodeRefused,
    'Tests in "package.json" run compiled files in "dist" ("dist/**/*.test.js"), which are not tracked in Git and have no build step in "test" or "pretest", so a fresh checkout fails before running tests. Run "npm run compile" in "pretest" (or before the runner in "test") and run "temrax init" again, or wrap "npm run compile" and the test command in a script and specify the command and reports for "node --test-reporter=junit --test-reporter-destination={reports}/node.xml --test dist/**/*.test.js" in the project settings.',
  );
  assert.doesNotMatch(nodeRefused as string, /--test-command/u);

  // 2. Node --test targeting tracked .ts files inside a `lib/` folder stays allowed.
  const nodeTrackedTs: Files = {
    'package.json': JSON.stringify({
      scripts: { test: 'node --test lib/*.test.ts' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'lib/app.test.ts': 'test("ok", () => {});\n',
  };
  const nodeTrackedAns = jsCommands({
    paths: Object.keys(nodeTrackedTs),
    read: (p) => nodeTrackedTs[p] ?? null,
  });
  assert.notEqual(typeof nodeTrackedAns, 'string', String(nodeTrackedAns));

  // 3. Jest targeting untracked dist/ via roots in jest.config.js refuses without pretest.
  const jestUnbuilt: Files = {
    'package.json': JSON.stringify({
      scripts: { compile: 'tsc', test: 'jest' },
      devDependencies: { jest: '29.7.0', typescript: '5.9.3' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist' } }),
    'jest.config.js': 'module.exports = { roots: ["<rootDir>/dist"] };\n',
    'src/sum.test.ts': 'test("sum", () => {});\n',
  };
  const jestRefused = jsCommands({
    paths: Object.keys(jestUnbuilt),
    read: (p) => jestUnbuilt[p] ?? null,
  });
  assert.equal(
    typeof jestRefused,
    'string',
    `expected refusal, got ${JSON.stringify(jestRefused)}`,
  );
  assert.match(jestRefused as string, /run compiled files in "dist"/u);
  assert.match(jestRefused as string, /"npm run compile"/u);

  // 4. Jest twin with pretest: "npm run compile" passes.
  const jestBuilt: Files = {
    ...jestUnbuilt,
    'package.json': JSON.stringify({
      scripts: { compile: 'tsc', pretest: 'npm run compile', test: 'jest' },
      devDependencies: { jest: '29.7.0', typescript: '5.9.3' },
    }),
  };
  const jestOk = jsCommands({
    paths: Object.keys(jestBuilt),
    read: (p) => jestBuilt[p] ?? null,
  });
  assert.notEqual(typeof jestOk, 'string', String(jestOk));

  // 5. AVA is already refused unconditionally.
  const avaFiles: Files = {
    'package.json': JSON.stringify({
      scripts: { test: 'ava' },
      devDependencies: { ava: '6.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  };
  const avaRefused = jsCommands({
    paths: Object.keys(avaFiles),
    read: (p) => avaFiles[p] ?? null,
  });
  assert.equal(typeof avaRefused, 'string');
  assert.match(avaRefused as string, /no preset for ava yet/u);
});

test('mochaCovers: unfiltered Mocha covers --grep/--fgrep/--invert/--exclude subsets regardless of script order, but filtered never covers broader or sibling filters', () => {
  assert.equal(
    mochaCovers(['out/**/*.e2e.js', '-s', '0'], undefined, [
      'out/**/*.e2e.js',
      '-s',
      '0',
      '--grep',
      '(sync)',
    ]),
    true,
  );
  assert.equal(
    mochaCovers(['out/**/*.e2e.js'], undefined, ['out/**/*.e2e.js', '--fgrep', 'stream']),
    true,
  );
  assert.equal(
    mochaCovers(['out/**/*.e2e.js'], undefined, ['out/**/*.e2e.js', '--invert', '--grep', 'slow']),
    true,
  );
  assert.equal(
    mochaCovers(['out/**/*.e2e.js'], undefined, [
      'out/**/*.e2e.js',
      '--exclude',
      'out/slow.e2e.js',
    ]),
    true,
  );
  // Default (no positional) unfiltered mocha covers default mocha --grep.
  assert.equal(mochaCovers([], undefined, ['--grep', 'unit']), true);

  // Protective boundaries: filtered existing NEVER covers unfiltered or sibling filter; --spec adds files.
  assert.equal(
    mochaCovers(['out/**/*.e2e.js', '--grep', '(sync)'], undefined, ['out/**/*.e2e.js']),
    false,
  );
  assert.equal(
    mochaCovers(['out/**/*.e2e.js', '--grep', '(sync)'], undefined, [
      'out/**/*.e2e.js',
      '--grep',
      '(async)',
    ]),
    false,
  );
  assert.equal(mochaCovers(['out/**/*.e2e.js'], undefined, ['--spec', 'out/other.e2e.js']), false);
  // Codex 2 edge case: different `--extension` is NOT a subset; matching `--extension` plus `--grep` IS.
  assert.equal(
    mochaCovers(['--extension', 'js'], undefined, ['--extension', 'cjs', '--grep', 'slow']),
    false,
  );
  assert.equal(
    mochaCovers(['--extension', 'js'], undefined, ['--extension', 'js', '--grep', 'slow']),
    true,
  );

  // Full preset check: different `--extension` keeps both commands; matching `--extension` folds.
  const diffExtFiles: Files = {
    'package.json': JSON.stringify({
      scripts: {
        test: 'mocha --extension js',
        'test:other': 'mocha --extension cjs --grep slow',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/a.js': 'it("a", () => {});\n',
    'test/b.cjs': 'it("slow", () => {});\n',
  };
  const diffExtAns = jsCommands({
    paths: Object.keys(diffExtFiles),
    read: (p) => diffExtFiles[p] ?? null,
  });
  assert.notEqual(typeof diffExtAns, 'string', String(diffExtAns));
  assert.equal(
    (diffExtAns as Exclude<typeof diffExtAns, string>).commands.length,
    2,
    'different --extension with --grep must keep both commands',
  );

  const sameExtFiles: Files = {
    'package.json': JSON.stringify({
      scripts: {
        test: 'mocha --extension js',
        'test:other': 'mocha --extension js --grep slow',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/a.js': 'it("a", () => {});\n',
  };
  const sameExtAns = jsCommands({
    paths: Object.keys(sameExtFiles),
    read: (p) => sameExtFiles[p] ?? null,
  });
  assert.notEqual(typeof sameExtAns, 'string', String(sameExtAns));
  assert.equal(
    (sameExtAns as Exclude<typeof sameExtAns, string>).commands.length,
    1,
    'matching --extension with --grep should fold',
  );

  // Codex 2 follow-up control (20:08Z): `--no-config --grep slow` disables `.mocharc.json` and must NOT fold.
  const noConfigFiles: Files = {
    'package.json': JSON.stringify({
      scripts: {
        test: 'mocha',
        'test:other': 'mocha --no-config --grep slow',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    '.mocharc.json': JSON.stringify({ spec: 'unit/*.js' }),
    'unit/a.js': 'it("smoke", () => {});\n',
    'test/b.js': 'it("slow", () => {});\n',
  };
  const noConfigAns = jsCommands({
    paths: Object.keys(noConfigFiles),
    read: (p) => noConfigFiles[p] ?? null,
  });
  assert.notEqual(typeof noConfigAns, 'string', String(noConfigAns));
  assert.equal(
    (noConfigAns as Exclude<typeof noConfigAns, string>).commands.length,
    2,
    '--no-config --grep must not fold into default config-backed mocha',
  );

  const sameConfigGrepFiles: Files = {
    ...noConfigFiles,
    'package.json': JSON.stringify({
      scripts: {
        test: 'mocha',
        'test:other': 'mocha --grep slow',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
  };
  const sameConfigGrepAns = jsCommands({
    paths: Object.keys(sameConfigGrepFiles),
    read: (p) => sameConfigGrepFiles[p] ?? null,
  });
  assert.notEqual(typeof sameConfigGrepAns, 'string', String(sameConfigGrepAns));
  assert.equal(
    (sameConfigGrepAns as Exclude<typeof sameConfigGrepAns, string>).commands.length,
    1,
    'same config with only --grep should still fold',
  );

  // Alphabetically earlier --grep script is still planned after its unfiltered sibling and deduplicated.
  const orderedFiles: Files = {
    'package.json': JSON.stringify({
      scripts: {
        test: 'mocha test/unit.js',
        'test:alpha': 'mocha test/e2e.js --grep alpha',
        'test:zeta': 'mocha test/e2e.js',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/unit.js': 'it("u", () => {});\n',
    'test/e2e.js': 'it("e", () => {});\n',
  };
  const ans = jsCommands({
    paths: Object.keys(orderedFiles),
    read: (p) => orderedFiles[p] ?? null,
  });
  assert.notEqual(typeof ans, 'string', String(ans));
  const ok = ans as Exclude<typeof ans, string>;
  assert.equal(
    ok.commands.length,
    2,
    `expected test + test:zeta only, got ${JSON.stringify(ok.commands)}`,
  );
  assert.deepEqual(
    ok.commands.map((c) => c.args?.[2]),
    ['test', 'test:zeta'],
  );
});
