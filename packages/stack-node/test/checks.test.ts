// The build and static parts of `stack-node` (REQ-STACK-001, -004, -007) and the provenance of
// their checkers (claim 11, REQ-PROD-013, REQ-STACK-005): case pairs for every step kind, each
// refusal and the unknown workspace answer. Invented projects in the test's own folder; the
// compiler, formatter and linter packages here are stand-ins with empty launchers, except in the
// one case that asks the installed TypeScript compiler what a build step writes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  parseStackResponse,
  stackRequestText,
  type StackRefusalReason,
} from '@temrax/schema/stack-protocol';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import {
  checkSteps,
  launcherIdentity,
  nodeStack,
  projectLockfile,
  projectTools,
  readBuildConfiguration,
  serveStackRequest,
  type CheckKind,
  type CheckSteps,
  type WorkspaceFolders,
} from '@temrax/stack-node';
import { lockfileOf } from './support/lockfile.ts';

const tree = 'c'.repeat(40);
const noWorkspaces: WorkspaceFolders = { outcome: 'found', folders: [] };

/**
 * An invented project; its `pnpm-lock.yaml` declares the stand-in packages it holds (row M7.6n),
 * unless the files name their own.
 */
function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-stack-checks-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const all = 'pnpm-lock.yaml' in files ? files : { ...files, 'pnpm-lock.yaml': lockfileOf(files) };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const tool = (name: string, bin: Record<string, string> | string, launcher: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: '1.0.0', bin }),
  [`node_modules/${name}/${launcher}`]: '',
});
const compiler = tool('typescript', { tsc: './bin/tsc' }, 'bin/tsc');
const prettier = tool('prettier', './bin/prettier.cjs', 'bin/prettier.cjs');
const eslint = tool('eslint', { eslint: './bin/eslint.js' }, 'bin/eslint.js');
const json = (value: unknown) => JSON.stringify(value);
const emitting = (options: Record<string, unknown> = {}) =>
  json({ compilerOptions: { outDir: 'dist', ...options }, include: ['src'] });

function steps(
  root: string,
  required: readonly CheckKind[] = [],
  workspaces: WorkspaceFolders = noWorkspaces,
): CheckSteps {
  return checkSteps({ root, required, workspaces });
}
/** Label, class, arguments and outputs of each step, or the refusal. */
function shape(answer: CheckSteps) {
  if (answer.outcome !== 'found') return answer;
  for (const step of answer.steps) {
    assert.equal(stepDraftIsCanonical(step), true);
    assert.equal(step.fixed, true);
    // The tool by its identity, never a launcher path (row M7.6n).
    assert.match(step.command.tool, /^pkg-[0-9a-f]{48}$/u);
    assert.equal(step.command.cwd, '.');
  }
  return answer.steps.map((step) => [step.label, step.class, step.command.args, step.outputs]);
}
/** The last step's shape. */
function last(answer: CheckSteps) {
  const shaped = shape(answer);
  assert.ok(Array.isArray(shaped), JSON.stringify(shaped));
  return shaped.at(-1);
}
/** The step tool of `tool` as `importer` declares it in the project's lockfile. */
function toolOf(
  root: string,
  importer: string,
  tool: { readonly package: string; readonly bin: string } = projectTools.compiler,
): string {
  const lockfile = projectLockfile(root);
  assert.equal(lockfile.outcome, 'read');
  if (lockfile.outcome !== 'read') return '';
  const read = launcherIdentity(lockfile.lockfile, importer, tool);
  assert.equal(read.outcome, 'found');
  return read.outcome === 'found' ? read.tool : '';
}
const refusal = (reason: string, target: string | null = null, gap: string | null = null) => ({
  outcome: 'refused',
  reason,
  target,
  gap,
});
const typecheckArgs = (config: string) => [
  '--noEmit',
  '--incremental',
  'false',
  '--composite',
  'false',
  '--pretty',
  'false',
  '-p',
  config,
];
const buildArgs = (config: string) => [
  '--incremental',
  'false',
  '--composite',
  'false',
  '--pretty',
  'false',
  '--noEmitOnError',
  '-p',
  config,
];

test('typecheck: the root step stays as it was; each workspace configuration adds its own', (t) => {
  const root = project(t, {
    'package.json': '{}',
    'tsconfig.json': '{}',
    'packages/a/tsconfig.json': '{}',
    'packages/b/package.json': '{}',
    ...compiler,
  });
  assert.deepEqual(shape(steps(root)), [
    ['typecheck', 'static', typecheckArgs('tsconfig.json'), []],
  ]);
  const workspaces: WorkspaceFolders = { outcome: 'found', folders: ['packages/a', 'packages/b'] };
  assert.deepEqual(shape(steps(root, [], workspaces)), [
    ['typecheck', 'static', typecheckArgs('tsconfig.json'), []],
    ['typecheck-packages-a', 'static', typecheckArgs('packages/a/tsconfig.json'), []],
  ]);
});

test('typecheck: a workspace declaration not read completely refuses, never a narrower check', (t) => {
  const root = project(t, { 'tsconfig.json': '{}', ...compiler });
  assert.deepEqual(steps(root, [], { outcome: 'unknown' }), refusal('workspaces_unknown'));
  assert.equal(steps(root, [], noWorkspaces).outcome, 'found');
});

test('typecheck: required without any configuration refuses; not required it is simply absent', (t) => {
  const root = project(t, { 'package.json': '{}', ...compiler });
  assert.deepEqual(steps(root, ['typecheck']), refusal('typecheck_missing'));
  assert.deepEqual(shape(steps(root, [])), []);
  const configured = project(t, { 'packages/a/tsconfig.json': '{}', ...compiler });
  assert.deepEqual(
    shape(steps(configured, ['typecheck'], { outcome: 'found', folders: ['packages/a'] })),
    [['typecheck-packages-a', 'static', typecheckArgs('packages/a/tsconfig.json'), []]],
  );
});

test('typecheck: required, a workspace with TypeScript files and no configuration refuses', (t) => {
  const files = {
    'packages/a/tsconfig.json': '{}',
    'packages/a/src/a.ts': '',
    'packages/b/src/deep/b.mts': '',
    'packages/c/index.mjs': '',
    'packages/c/node_modules/x/x.d.ts': '',
    'packages/c/.cache/y.ts': '',
    ...compiler,
  };
  const all: WorkspaceFolders = {
    outcome: 'found',
    folders: ['packages/a', 'packages/b', 'packages/c'],
  };
  const root = project(t, files);
  assert.deepEqual(steps(root, ['typecheck'], all), refusal('typecheck_incomplete', 'packages/b'));
  // Not required, nothing was promised: the configured workspaces are checked.
  assert.equal(steps(root, [], all).outcome, 'found');
  // Its twin with a configuration of its own plans; a workspace without TypeScript files needs none.
  const twin = project(t, { ...files, 'packages/b/tsconfig.json': '{}' });
  assert.deepEqual(shape(steps(twin, ['typecheck'], all)), [
    ['typecheck-packages-a', 'static', typecheckArgs('packages/a/tsconfig.json'), []],
    ['typecheck-packages-b', 'static', typecheckArgs('packages/b/tsconfig.json'), []],
  ]);
  // A root configuration is taken to cover the workspaces without their own.
  const covered = project(t, { ...files, 'tsconfig.json': '{}' });
  assert.equal(steps(covered, ['typecheck'], all).outcome, 'found');
});

test('typecheck: without the project compiler or with an unreadable configuration it refuses', (t) => {
  const bare = project(t, { 'tsconfig.json': '{}' });
  assert.deepEqual(steps(bare), refusal('compiler_unavailable'));
  const folder = project(t, { 'tsconfig.json/x': '', ...compiler });
  assert.deepEqual(steps(folder), refusal('configuration_unreadable', 'tsconfig.json'));
  const linked = project(t, { 'real.json': '{}', ...compiler });
  try {
    symlinkSync(join(linked, 'real.json'), join(linked, 'tsconfig.json'), 'file');
  } catch {
    return t.skip('links need rights this host does not grant');
  }
  assert.deepEqual(steps(linked), refusal('configuration_unreadable', 'tsconfig.json'));
});

test('a target the argument grammar cannot carry refuses; its plain twin plans', (t) => {
  const root = project(t, {
    'packages/@toy/a/tsconfig.json': '{}',
    'packages/toy-a/tsconfig.json': '{}',
    ...compiler,
  });
  assert.deepEqual(
    steps(root, [], { outcome: 'found', folders: ['packages/@toy/a'] }),
    refusal('target_not_carried', 'packages/@toy/a'),
  );
  assert.equal(steps(root, [], { outcome: 'found', folders: ['packages/toy-a'] }).outcome, 'found');
});

test('build: only when required; per workspace, the build configuration first, its outputs declared', (t) => {
  const root = project(t, {
    'tsconfig.json': json({ compilerOptions: { noEmit: true } }),
    'configs/base.json': json({ compilerOptions: { declaration: true, strict: true } }),
    'packages/a/tsconfig.json': json({
      extends: '../../configs/base.json',
      compilerOptions: { rootDir: 'src', declarationDir: 'types' },
    }),
    'packages/a/tsconfig.build.json': json({
      extends: './tsconfig.json',
      compilerOptions: { outDir: 'dist' },
      exclude: ['src/**/*.test.ts'],
    }),
    'packages/b/tsconfig.json': emitting({ sourceMap: true }),
    'packages/c/tsconfig.json': json({ compilerOptions: { noEmit: true } }),
    'packages/d/package.json': '{}',
    ...compiler,
  });
  const workspaces: WorkspaceFolders = {
    outcome: 'found',
    folders: ['packages/a', 'packages/b', 'packages/c', 'packages/d'],
  };
  const typecheck = [
    ['typecheck', 'static', typecheckArgs('tsconfig.json'), []],
    ['typecheck-packages-a', 'static', typecheckArgs('packages/a/tsconfig.json'), []],
    ['typecheck-packages-b', 'static', typecheckArgs('packages/b/tsconfig.json'), []],
    ['typecheck-packages-c', 'static', typecheckArgs('packages/c/tsconfig.json'), []],
  ];
  assert.deepEqual(shape(steps(root, [], workspaces)), typecheck);
  assert.deepEqual(shape(steps(root, ['build'], workspaces)), [
    ...typecheck,
    [
      'build-packages-a',
      'build',
      buildArgs('packages/a/tsconfig.build.json'),
      ['packages/a/dist/', 'packages/a/types/'],
    ],
    ['build-packages-b', 'build', buildArgs('packages/b/tsconfig.json'), ['packages/b/dist/']],
  ]);
});

test('build: a path in an extended file is relative to that file, as TypeScript reads it', (t) => {
  const root = project(t, {
    'configs/emit.json': json({ compilerOptions: { outDir: '../out/shared' } }),
    'packages/a/tsconfig.json': json({ extends: '../../configs/emit.json' }),
    ...compiler,
  });
  assert.deepEqual(last(steps(root, ['build'], { outcome: 'found', folders: ['packages/a'] })), [
    'build-packages-a',
    'build',
    buildArgs('packages/a/tsconfig.json'),
    ['out/shared/'],
  ]);
});

test('build: a project without workspaces builds its root; with workspaces the root is no target', (t) => {
  const root = project(t, {
    'tsconfig.json': emitting(),
    'packages/a/tsconfig.json': emitting(),
    ...compiler,
  });
  assert.deepEqual(last(steps(root, ['build'])), [
    'build',
    'build',
    buildArgs('tsconfig.json'),
    ['dist/'],
  ]);
  const built = shape(steps(root, ['build'], { outcome: 'found', folders: ['packages/a'] }));
  assert.deepEqual(
    Array.isArray(built) && built.filter((step) => step[1] === 'build').map((step) => step[0]),
    ['build-packages-a'],
  );
});

test('build: required with nothing that emits refuses; one emitting target plans', (t) => {
  const root = project(t, {
    'tsconfig.json': json({ compilerOptions: { noEmit: true } }),
    ...compiler,
  });
  assert.deepEqual(steps(root, ['build']), refusal('build_missing'));
  const plain = project(t, { 'package.json': '{}' });
  assert.deepEqual(steps(plain, ['build']), refusal('build_missing'));
  const emits = project(t, { 'tsconfig.json': emitting(), ...compiler });
  assert.equal(steps(emits, ['build']).outcome, 'found');
});

test('build: an emitting configuration without an output folder refuses', (t) => {
  const root = project(t, {
    'tsconfig.json': json({ compilerOptions: { strict: true } }),
    ...compiler,
  });
  assert.deepEqual(steps(root, ['build']), refusal('build_output_missing', 'tsconfig.json'));
  // Not required, the build is not planned and its configuration not judged.
  assert.equal(steps(root, []).outcome, 'found');
});

test('build: an output folder outside, at the root, around its configuration or in a reserved folder refuses', (t) => {
  // From `packages/a`: out of the checkout, the workspace itself, the folder holding it, reserved
  // folders in any case and with trailing dots, and paths the fixed form does not read.
  const unsafe = [
    '../A',
    '../b',
    '../../../out',
    '../../..',
    '.',
    '..',
    './',
    'node_modules/cache',
    'NODE_MODULES/x',
    '.git',
    '.Git./x',
    '.temrax/build',
    'a\\b',
    '/abs',
    'C:/abs',
    'x/${configDir}',
  ];
  for (const outDir of unsafe) {
    const root = project(t, {
      'packages/a/tsconfig.json': emitting({ outDir }),
      'packages/b/package.json': '{}',
      ...compiler,
    });
    const answer = steps(root, ['build'], {
      outcome: 'found',
      folders: ['packages/a', 'packages/b'],
    });
    assert.equal(answer.outcome, 'refused', outDir);
    assert.ok(
      answer.outcome === 'refused' &&
        ['build_output_unsafe', 'build_configuration_unread'].includes(answer.reason),
      outDir,
    );
  }
  const twin = project(t, {
    'packages/a/tsconfig.json': emitting({ outDir: 'build/js' }),
    ...compiler,
  });
  assert.deepEqual(last(steps(twin, ['build'], { outcome: 'found', folders: ['packages/a'] })), [
    'build-packages-a',
    'build',
    buildArgs('packages/a/tsconfig.json'),
    ['packages/a/build/js/'],
  ]);
  // An output folder that holds the file it extends from is refused too.
  const holding = project(t, {
    'packages/a/base/emit.json': json({ compilerOptions: { outDir: '.' } }),
    'packages/a/tsconfig.json': json({ extends: './base/emit.json' }),
    ...compiler,
  });
  assert.deepEqual(
    steps(holding, ['build'], { outcome: 'found', folders: ['packages/a'] }),
    refusal('build_output_unsafe', 'packages/a/tsconfig.json'),
  );
});

test('build: two steps never share or nest an output folder', (t) => {
  const files = {
    'packages/a/tsconfig.json': emitting({ outDir: '../../dist' }),
    'packages/b/tsconfig.json': emitting({ outDir: '../../dist/b' }),
    'packages/c/tsconfig.json': emitting({ outDir: '../../lib/c' }),
    'packages/d/tsconfig.json': emitting({ outDir: '../../DIST' }),
    ...compiler,
  };
  const root = project(t, files);
  assert.deepEqual(
    steps(root, ['build'], { outcome: 'found', folders: ['packages/a', 'packages/b'] }),
    refusal('build_output_shared', 'packages/b/tsconfig.json'),
  );
  assert.equal(
    steps(root, ['build'], { outcome: 'found', folders: ['packages/a', 'packages/c'] }).outcome,
    'found',
  );
  // Names that differ only in case are one folder on a case-insensitive file system.
  assert.deepEqual(
    steps(root, ['build'], { outcome: 'found', folders: ['packages/a', 'packages/d'] }),
    refusal('build_output_shared', 'packages/d/tsconfig.json'),
  );
  // One configuration may name one folder for both outputs.
  const same = project(t, { 'tsconfig.json': emitting({ declarationDir: 'dist' }), ...compiler });
  assert.deepEqual(last(steps(same, ['build'])), [
    'build',
    'build',
    buildArgs('tsconfig.json'),
    ['dist/'],
  ]);
});

test('build: every configuration form outside the fixed one is unread, its twin read', (t) => {
  const cases: [string, Record<string, string>, string][] = [
    [
      'comments',
      { 'tsconfig.json': '{ // emit\n "compilerOptions": { "outDir": "dist" } }' },
      'not_json',
    ],
    [
      'trailing comma',
      { 'tsconfig.json': '{ "compilerOptions": { "outDir": "dist", } }' },
      'not_json',
    ],
    ['array', { 'tsconfig.json': '[]' }, 'not_json'],
    [
      'unknown key',
      { 'tsconfig.json': json({ compilerOptions: { outDir: 'dist' }, 'ts-node': {} }) },
      'unknown_key',
    ],
    [
      'own prototype key',
      { 'tsconfig.json': '{"compilerOptions":{"outDir":"dist","__proto__":{}}}' },
      'unknown_option',
    ],
    ['unknown option', { 'tsconfig.json': emitting({ emitEverywhere: true }) }, 'unknown_option'],
    ['outFile', { 'tsconfig.json': emitting({ outFile: 'all.js' }) }, 'writes_elsewhere'],
    [
      'generateTrace',
      { 'tsconfig.json': emitting({ generateTrace: 'trace' }) },
      'writes_elsewhere',
    ],
    [
      'generateCpuProfile',
      { 'tsconfig.json': emitting({ generateCpuProfile: 'p.cpuprofile' }) },
      'writes_elsewhere',
    ],
    ['out', { 'tsconfig.json': emitting({ out: 'all.js' }) }, 'writes_elsewhere'],
    ['outDir number', { 'tsconfig.json': emitting({ outDir: 1 }) }, 'invalid_value'],
    ['outDir empty', { 'tsconfig.json': emitting({ outDir: '' }) }, 'invalid_value'],
    ['noEmit text', { 'tsconfig.json': emitting({ noEmit: 'yes' }) }, 'invalid_value'],
    ['compilerOptions array', { 'tsconfig.json': json({ compilerOptions: [] }) }, 'invalid_value'],
    // Every value as TypeScript's table allows it, not only the ones that decide the outputs.
    [
      'include number',
      { 'tsconfig.json': json({ ...JSON.parse(emitting()), include: 42 }) },
      'invalid_value',
    ],
    [
      'exclude object',
      { 'tsconfig.json': json({ ...JSON.parse(emitting()), exclude: {} }) },
      'invalid_value',
    ],
    [
      'files of numbers',
      { 'tsconfig.json': json({ ...JSON.parse(emitting()), files: [1] }) },
      'invalid_value',
    ],
    [
      'reference without path',
      { 'tsconfig.json': json({ ...JSON.parse(emitting()), references: [{ prepend: true }] }) },
      'invalid_value',
    ],
    [
      'reference with another key',
      { 'tsconfig.json': json({ ...JSON.parse(emitting()), references: [{ path: '.', x: 1 }] }) },
      'invalid_value',
    ],
    ['strict text', { 'tsconfig.json': emitting({ strict: 'true' }) }, 'invalid_value'],
    ['target unknown', { 'tsconfig.json': emitting({ target: 'es1999' }) }, 'invalid_value'],
    ['module number', { 'tsconfig.json': emitting({ module: 1 }) }, 'invalid_value'],
    ['lib unknown', { 'tsconfig.json': emitting({ lib: ['es2023', 'toy'] }) }, 'invalid_value'],
    ['lib text', { 'tsconfig.json': emitting({ lib: 'es2023' }) }, 'invalid_value'],
    ['types of numbers', { 'tsconfig.json': emitting({ types: [1] }) }, 'invalid_value'],
    [
      'paths to text',
      { 'tsconfig.json': emitting({ paths: { '@/*': './src/*' } }) },
      'invalid_value',
    ],
    ['plugin without name', { 'tsconfig.json': emitting({ plugins: [{}] }) }, 'invalid_value'],
    [
      'depth negative',
      { 'tsconfig.json': emitting({ maxNodeModuleJsDepth: -1 }) },
      'invalid_value',
    ],
    ['rootDir null', { 'tsconfig.json': emitting({ rootDir: null }) }, 'invalid_value'],
    ['noCheck', { 'tsconfig.json': emitting({ noCheck: true }) }, 'unknown_option'],
    [
      'extends package',
      { 'tsconfig.json': json({ extends: '@toy/tsconfig/base.json' }) },
      'extends_unsupported',
    ],
    ['extends array', { 'tsconfig.json': json({ extends: ['./a.json'] }) }, 'extends_unsupported'],
    [
      'extends without extension',
      { 'tsconfig.json': json({ extends: './base' }) },
      'extends_unsupported',
    ],
    [
      'extends outside',
      { 'tsconfig.json': json({ extends: '../base.json' }) },
      'extends_unsupported',
    ],
    ['extends missing', { 'tsconfig.json': json({ extends: './base.json' }) }, 'unreadable'],
    [
      'extends cycle',
      {
        'tsconfig.json': json({ extends: './a.json' }),
        'a.json': json({ extends: './tsconfig.json' }),
      },
      'extends_cycle',
    ],
    ['not UTF-8', { 'tsconfig.json': '\u00ff' }, 'not_json'],
  ];
  for (const [name, files, gap] of cases) {
    const root = project(t, { ...files, ...compiler });
    const target =
      gap === 'unreadable'
        ? 'base.json'
        : gap === 'extends_cycle'
          ? 'tsconfig.json'
          : 'tsconfig.json';
    const answer = steps(root, ['build']);
    assert.equal(answer.outcome, 'refused', name);
    if (answer.outcome !== 'refused') continue;
    assert.equal(answer.reason, 'build_configuration_unread', name);
    assert.equal(answer.gap, gap, name);
    assert.equal(answer.target, target, name);
  }
  // A chain at the depth limit reads; one file more does not.
  const chain = (length: number) => {
    const files: Record<string, string> = { [`c${length}.json`]: emitting() };
    for (let index = 1; index < length; index += 1)
      files[`c${index}.json`] = json({ extends: `./c${index + 1}.json` });
    files['tsconfig.json'] = json({ extends: './c1.json' });
    return files;
  };
  assert.equal(readBuildConfiguration(project(t, chain(7)), 'tsconfig.json').outcome, 'read');
  const deep = readBuildConfiguration(project(t, chain(8)), 'tsconfig.json');
  assert.deepEqual(deep.outcome === 'unread' && deep.gap, 'extends_unsupported');
});

test('build: an extends value of two hundred segments is read in one pass; doubled slashes read as before', (t) => {
  const answerOf = (value: string, files: Readonly<Record<string, string>> = {}) => {
    const root = project(t, { 'tsconfig.json': json({ extends: value }), ...files, ...compiler });
    // In a process of its own with a limit: a pattern that tries every division of the segments
    // would not come back, and the limit turns that into a failure instead of a run without end.
    const run = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { readBuildConfiguration } from ${JSON.stringify(new URL('../src/build-configuration.ts', import.meta.url).href)};
const answer = readBuildConfiguration(process.argv[1], 'tsconfig.json');
process.stdout.write(answer.outcome === 'unread' ? answer.gap : answer.outcome);`,
        root,
      ],
      { encoding: 'utf8', timeout: 30_000, windowsHide: true },
    );
    assert.equal(run.error, undefined, value.slice(0, 40));
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  const twoHundred = './' + 'a/'.repeat(200);
  // Without `.json` at the end the value is refused; with it the pattern accepts and the file is missing.
  assert.equal(answerOf(twoHundred + 'x'), 'extends_unsupported');
  assert.equal(answerOf(twoHundred + 'x.json'), 'unreadable');
  // The values with a doubled slash keep their answers.
  assert.equal(answerOf('./base//emit.json', { 'base/emit.json': emitting() }), 'read');
  assert.equal(answerOf('.//base/emit.json', { 'base/emit.json': emitting() }), 'read');
  assert.equal(answerOf('.//emit.json', { 'emit.json': emitting() }), 'extends_unsupported');
});

test('build: the forms TypeScript writes and the private trees use read; a non-emitting target with an invalid value refuses', (t) => {
  const root = project(t, {
    'base.json': json({
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2023', 'DOM', 'DOM.Iterable'],
        jsx: 'react-jsx',
        moduleDetection: 'force',
        types: ['node', 'vitest/globals'],
        paths: { '@/*': ['./src/*'] },
        plugins: [{ name: 'toy-plugin', option: 1 }],
        maxNodeModuleJsDepth: 0,
        strict: true,
      },
    }),
    'tsconfig.json': json({
      extends: './base.json',
      compilerOptions: { outDir: 'dist' },
      include: ['src'],
      exclude: ['src/**/*.test.ts'],
      references: [{ path: './other', prepend: false }],
    }),
    ...compiler,
  });
  assert.equal(readBuildConfiguration(root, 'tsconfig.json').outcome, 'read');
  // A separate build configuration TypeScript would refuse is never skipped as "not emitting",
  // even beside a workspace that builds.
  const two = project(t, {
    'packages/a/tsconfig.json': emitting(),
    'packages/b/tsconfig.json': emitting(),
    'packages/b/tsconfig.build.json': json({ compilerOptions: { noEmit: true }, include: 42 }),
    ...compiler,
  });
  assert.deepEqual(
    steps(two, ['build'], { outcome: 'found', folders: ['packages/a', 'packages/b'] }),
    refusal('build_configuration_unread', 'packages/b/tsconfig.build.json', 'invalid_value'),
  );
});

test('build: the nearest file decides an option, and a later noEmit: false emits again', (t) => {
  const root = project(t, {
    'base.json': json({ compilerOptions: { noEmit: true, outDir: 'base-out' } }),
    'tsconfig.json': json({
      extends: './base.json',
      compilerOptions: { noEmit: false, outDir: 'own' },
    }),
    ...compiler,
  });
  assert.deepEqual(readBuildConfiguration(root, 'tsconfig.json'), {
    outcome: 'read',
    emits: true,
    outDir: 'own',
    declarationDir: null,
    files: ['tsconfig.json', 'base.json'],
  });
});

test('format and lint: only when required, with fixed arguments and the project tool', (t) => {
  const root = project(t, {
    'package.json': json({
      scripts: { format: 'prettier --write src', lint: 'eslint --fix --max-warnings 100 src' },
    }),
    '.prettierrc.json': json({ semi: false }),
    'eslint.config.mjs': 'export default [];\n',
    ...prettier,
    ...eslint,
  });
  // Installed tools and configuration files select nothing: the trusted configuration does.
  assert.deepEqual(shape(steps(root, [])), []);
  assert.deepEqual(shape(steps(root, ['format', 'lint'])), [
    ['format', 'static', ['--check', '.'], []],
    ['lint', 'static', ['--max-warnings', '0', '.'], []],
  ]);
  const found = steps(root, ['format', 'lint']);
  assert.deepEqual(found.outcome === 'found' && found.steps.map((step) => step.command.tool), [
    toolOf(root, '.', projectTools.format),
    toolOf(root, '.', projectTools.lint),
  ]);
});

test('format and lint: required without the project tool refuses', (t) => {
  const root = project(t, { 'package.json': '{}', ...prettier });
  assert.deepEqual(steps(root, ['lint']), refusal('lint_tool_unavailable'));
  assert.equal(steps(root, ['format']).outcome, 'found');
  const other = project(t, { 'package.json': '{}', ...eslint });
  assert.deepEqual(steps(other, ['format']), refusal('format_tool_unavailable'));
  assert.equal(steps(other, ['lint']).outcome, 'found');
});

test('describe answers the steps as fixed steps, and a refusal as unavailable', (t) => {
  const ask = (root: string, checks: readonly CheckKind[], workspaces: WorkspaceFolders) => {
    const request = stackRequestText('describe', tree, {});
    const stack = nodeStack({ root, runners: [], checks, workspaces: () => workspaces });
    return parseStackResponse<'describe'>(serveStackRequest(request, stack), request);
  };
  const root = project(t, { 'tsconfig.json': emitting(), ...compiler, ...prettier });
  const answered = ask(root, ['build', 'format'], noWorkspaces);
  assert.equal(answered.outcome, 'answered');
  assert.deepEqual(
    answered.outcome === 'answered' && answered.output.fixed.map((step) => step.label),
    ['typecheck', 'build', 'format'],
  );
  const reason = (answer: { outcome: string; reason?: StackRefusalReason }) => [
    answer.outcome,
    answer.reason,
  ];
  assert.deepEqual(reason(ask(root, ['lint'], noWorkspaces)), ['refused', 'unavailable']);
  assert.deepEqual(reason(ask(root, [], { outcome: 'unknown' })), ['refused', 'unavailable']);
});

test('a workspace runs its own compiler where it has one, else the hoisted one of the root', (t) => {
  const root = project(t, {
    'package.json': '{}',
    'packages/a/package.json': '{}',
    'packages/a/tsconfig.json': emitting(),
    ...Object.fromEntries(
      Object.entries(compiler).map(([path, text]) => [`packages/a/${path}`, text]),
    ),
    'packages/b/package.json': '{}',
    'packages/b/tsconfig.json': emitting(),
    ...compiler,
  });
  const answer = steps(root, ['build', 'typecheck'], {
    outcome: 'found',
    folders: ['packages/a', 'packages/b'],
  });
  assert.equal(answer.outcome, 'found');
  assert.deepEqual(
    answer.outcome === 'found' && answer.steps.map((step) => [step.label, step.command.tool]),
    [
      ['typecheck-packages-a', toolOf(root, 'packages/a')],
      ['typecheck-packages-b', toolOf(root, '.')],
      ['build-packages-a', toolOf(root, 'packages/a')],
      ['build-packages-b', toolOf(root, '.')],
    ],
  );
  // The workspace's own compiler and the root's are two tools, even of one version.
  assert.notEqual(toolOf(root, 'packages/a'), toolOf(root, '.'));
  // A workspace that resolves no compiler at all has none, even when the root has one somewhere
  // the workspace's resolver does not reach.
  const apart = project(t, {
    'package.json': '{}',
    'tools/node_modules/typescript/package.json': compiler['node_modules/typescript/package.json']!,
    'tools/node_modules/typescript/bin/tsc': '',
    'packages/a/package.json': '{}',
    'packages/a/tsconfig.json': '{}',
  });
  assert.deepEqual(
    steps(apart, [], { outcome: 'found', folders: ['packages/a'] }),
    refusal('compiler_unavailable', 'packages/a'),
  );
});

test('without an injected answer the adapter reads the workspace declaration itself', (t) => {
  const ask = (root: string) => {
    const request = stackRequestText('describe', tree, {});
    const stack = nodeStack({ root, runners: [], checks: ['typecheck'] });
    return parseStackResponse<'describe'>(serveStackRequest(request, stack), request);
  };
  const files = {
    'package.json': '{}',
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/a/package.json': '{}',
    'packages/a/tsconfig.json': '{}',
    'packages/a/src/a.ts': '',
    'packages/b/package.json': '{}',
    'packages/b/tsconfig.json': '{}',
    ...compiler,
  };
  const answered = ask(project(t, files));
  assert.deepEqual(
    answered.outcome === 'answered' && answered.output.fixed.map((step) => step.label),
    ['typecheck-packages-a', 'typecheck-packages-b'],
  );
  // A declaration outside the fixed form is unknown: no check without its workspaces.
  const unread = ask(project(t, { ...files, 'pnpm-workspace.yaml': 'packages: [packages/*]\n' }));
  assert.deepEqual(
    [unread.outcome, unread.outcome === 'refused' && unread.reason],
    ['refused', 'unavailable'],
  );
});

test('the installed compiler writes a build step only below its declared outputs', (t) => {
  const typescript = createRequire(import.meta.url).resolve('typescript/package.json');
  const launcher = join(dirname(typescript), 'bin', 'tsc');
  const root = project(t, {
    'packages/a/tsconfig.json': json({
      compilerOptions: {
        outDir: 'dist',
        declaration: true,
        incremental: true,
        composite: true,
        sourceMap: true,
        rootDir: 'src',
        module: 'nodenext',
        target: 'esnext',
        types: [],
      },
      include: ['src/**/*.ts'],
    }),
    'packages/a/src/index.ts': 'export const one: number = 1;\n',
    ...compiler,
  });
  const answer = steps(root, ['build'], { outcome: 'found', folders: ['packages/a'] });
  assert.equal(answer.outcome, 'found');
  if (answer.outcome !== 'found') return;
  const build = answer.steps.find((step) => step.class === 'build')!;
  assert.deepEqual(build.outputs, ['packages/a/dist/']);
  const before = new Set(readdirSync(root, { recursive: true }).map(String));
  const result = spawnSync(process.execPath, [launcher, ...build.command.args], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const written = readdirSync(root, { recursive: true })
    .map((entry) => String(entry).split('\\').join('/'))
    .filter(
      (entry) => !before.has(entry.split('/').join(process.platform === 'win32' ? '\\' : '/')),
    );
  assert.ok(written.length > 0);
  for (const entry of written) assert.ok(entry.startsWith('packages/a/dist'), entry);
});

test('the installed compilers write nothing outside the outputs when an input lies outside rootDir', (t) => {
  // Without --noEmitOnError TypeScript reports the input outside rootDir and still emits it next to
  // its source, over a tracked file; the build step's flags keep that from happening.
  const resolve = createRequire(import.meta.url).resolve;
  for (const name of ['typescript', 'typescript-5.9']) {
    const launcher = join(dirname(resolve(`${name}/package.json`)), 'bin', 'tsc');
    const root = project(t, {
      'packages/a/tsconfig.json': json({
        compilerOptions: {
          outDir: 'dist',
          rootDir: 'src',
          noEmitOnError: false,
          module: 'nodenext',
          target: 'esnext',
          types: [],
        },
        include: ['src/**/*.ts', 'shared/**/*.ts'],
      }),
      'packages/a/src/index.ts': 'export const one = 1;\n',
      'packages/a/shared/x.ts': 'export const two = 2;\n',
      'packages/a/shared/x.js': 'tracked\n',
      ...compiler,
    });
    const answer = steps(root, ['build'], { outcome: 'found', folders: ['packages/a'] });
    assert.equal(answer.outcome, 'found', name);
    if (answer.outcome !== 'found') continue;
    const build = answer.steps.find((step) => step.class === 'build')!;
    const before = readdirSync(root, { recursive: true }).map(String).sort();
    const result = spawnSync(process.execPath, [launcher, ...build.command.args], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0, name);
    assert.equal(readFileSync(join(root, 'packages/a/shared/x.js'), 'utf8'), 'tracked\n', name);
    assert.deepEqual(readdirSync(root, { recursive: true }).map(String).sort(), before, name);
  }
});
