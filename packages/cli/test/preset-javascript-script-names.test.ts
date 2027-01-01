// V1.484: every script that runs a test tool either runs word for word or has its name under
// `notRun`. The cases are the ways in which a script fell out of the plan without a word.
import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/presets/javascript.ts';

type Scripts = Readonly<Record<string, string>>;
type Files = Readonly<Record<string, string>>;

/** The commands and the notes of a project. `packages` holds the scripts of workspace members. */
function plan(
  scripts: Scripts,
  files: Files = {},
  packages: Readonly<Record<string, Scripts>> = {},
  devDependencies: Readonly<Record<string, string>> = { vitest: '3.0.0' },
) {
  const folders = Object.keys(packages);
  const all: Files = {
    'package.json': JSON.stringify({
      name: 'sample',
      scripts,
      devDependencies,
      ...(folders.length > 0 ? { workspaces: folders } : {}),
    }),
    'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
    'test/a.test.ts': '',
    ...Object.fromEntries(
      folders.flatMap((folder) => [
        [`${folder}/package.json`, JSON.stringify({ name: folder, scripts: packages[folder] })],
        [`${folder}/b.test.ts`, ''],
      ]),
    ),
    ...files,
  };
  const answer = commands({ paths: Object.keys(all).sort(), read: (path) => all[path] ?? null });
  if (typeof answer === 'string') assert.fail(answer);
  return answer;
}

const empty = 'export default {};\n';
const cases: readonly {
  readonly name: string;
  readonly scripts: Scripts;
  readonly files?: Files;
  readonly packages?: Readonly<Record<string, Scripts>>;
  /** Written by hand from the findings: the folder and the scripts that have to be named. */
  readonly named: readonly (readonly [folder: string, ...keys: string[]])[];
}[] = [
  {
    name: '803c: a second configuration with a setup file',
    scripts: { test: 'vitest run', 'test:second': 'vitest run --config vitest.extra.config.ts' },
    files: {
      'vitest.config.ts': "export default { test: { include: ['test/*.test.ts'] } };\n",
      'vitest.extra.config.ts':
        "export default { test: { include: ['test/*.test.ts'], setupFiles: ['./setup.ts'] } };\n",
      'setup.ts': 'globalThis.extra = true;\n',
    },
    named: [['.', 'test:second']],
  },
  {
    name: '1.1: equal text of two configurations in two folders',
    scripts: {
      test: 'vitest run --config configs/a/vitest.config.ts',
      'test:b': 'vitest run --config configs/b/vitest.config.ts',
    },
    files: Object.fromEntries(
      ['a', 'b'].flatMap((folder) => [
        [
          `configs/${folder}/vitest.config.ts`,
          "import base from './base';\nexport default mergeConfig(base, {});\n",
        ],
        [`configs/${folder}/base.ts`, empty],
      ]),
    ),
    named: [['.', 'test:b']],
  },
  {
    name: '1.2: coverage with an equal selection',
    scripts: { test: 'vitest run src', 'test:coverage': 'vitest run src --coverage' },
    files: {
      'vitest.config.ts':
        "import shared from './shared';\nexport default mergeConfig(shared, {});\n",
      'shared.ts': 'export default { test: { coverage: { thresholds: { lines: 90 } } } };\n',
      'src/a.test.ts': '',
    },
    named: [['.', 'test:coverage']],
  },
  {
    name: '1.3: vite.config.ts beside vitest.config.ts',
    scripts: { test: 'vitest run', 'test:app': 'vitest run --config vite.config.ts' },
    files: { 'vite.config.ts': empty, 'vitest.config.ts': empty },
    named: [['.', 'test:app']],
  },
  {
    name: '1.4: the same words in another package',
    scripts: { test: 'vitest run', 'test:unit': 'vitest run --config vitest.unit.config.ts' },
    files: { 'vitest.unit.config.ts': empty, 'packages/a/vitest.unit.config.ts': empty },
    packages: { 'packages/a': { 'test:unit': 'vitest run --config vitest.unit.config.ts' } },
    named: [['packages/a', 'test:unit']],
  },
  {
    name: '2.1: a coverage wrapper with a threshold',
    scripts: {
      test: 'vitest run',
      'test:coverage': 'c8 --check-coverage --lines 90 vitest run',
    },
    named: [['.', 'test:coverage']],
  },
  {
    name: '2.2: another coverage provider',
    scripts: {
      test: 'vitest run --coverage',
      'test:istanbul': 'vitest run --coverage --coverage.provider=istanbul',
    },
    named: [['.', 'test:istanbul']],
  },
  {
    name: '2.3: a configuration that Vitest does not load by itself, without a test script',
    scripts: { 'test:js': 'vitest run --config vitest.config.js' },
    files: { 'vitest.config.js': empty, 'vitest.config.ts': empty },
    named: [['.', 'test:js']],
  },
  {
    name: '3.1: a coverage wrapper around a script call',
    scripts: { test: 'vitest run', 'test:coverage': 'c8 --check-coverage --lines 90 npm test' },
    named: [['.', 'test:coverage']],
  },
  {
    name: '3.2: a script that is only called for one shard',
    scripts: { test: 'npm run test:unit -- --shard=1/2', 'test:unit': 'vitest run' },
    named: [['.', 'test:unit']],
  },
  {
    name: '3.2: a script behind two calls with arguments',
    scripts: {
      test: 'npm run test:mid -- --shard=1/2',
      'test:mid': 'npm run test:base -- --coverage',
      'test:base': 'vitest run',
    },
    named: [['.', 'test:base', 'test:mid']],
  },
  {
    name: '3.3: a member that calls a root script for one project',
    scripts: { test: 'vitest run src', 'test:unit': 'vitest run --config unit.ts' },
    files: {
      'unit.ts': empty,
      'src/a.test.ts': '',
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    },
    packages: { 'packages/a': { test: 'pnpm -w test:unit --project a' } },
    named: [['.', 'test:unit']],
  },
  {
    name: '4.1: the root test replaced by a narrower test:unit',
    scripts: {
      test: 'vitest run --coverage --coverage.thresholds.lines=90',
      'test:unit': 'vitest run --project unit src/smoke',
    },
    files: {
      'vitest.config.ts':
        "export default { test: { projects: [{ test: { name: 'unit' } }, { test: { name: 'browser', browser: { enabled: true, provider: 'playwright' } } }] } };\n",
      'src/smoke/a.test.ts': '',
    },
    named: [['.', 'test']],
  },
  {
    name: '4.2: a note about a skipped lint step beside the full suite',
    scripts: {
      lint: 'eslint .',
      test: 'npm run test:unit -- --shard=1/2',
      'test:unit': 'npm run lint && npm run test:base -- --config unit.ts',
      'test:base': 'vitest run',
    },
    files: { 'unit.ts': empty },
    named: [['.', 'test:unit']],
  },
];

/** Planned or named. A script that is planned on its own, without added arguments, needs no name. */
for (const { name, scripts, files, packages, named } of cases)
  test(`V1.484: ${name}`, () => {
    const answer = plan(scripts, files, packages);
    for (const [folder, ...keys] of named)
      for (const key of keys) {
        const isPlanned = answer.commands.some(({ args = [], cwd = '.' }) => {
          const at = args.indexOf('run');
          const inFolder =
            folder === '.'
              ? cwd === '.' && !args.some((arg) => /^--(?:workspace|filter)/u.test(arg))
              : cwd === folder || args.some((arg) => arg.endsWith(folder));
          return (
            inFolder &&
            args[at + 1] === key &&
            !/--(?:shard|project|coverage)/u.test(args.join(' '))
          );
        });
        const isNamed = (answer.notRun ?? []).some(
          (entry) =>
            entry.folder === folder &&
            entry.reason.includes(`"${key}"`) &&
            !entry.reason.startsWith('skips check'),
        );
        assert.ok(isPlanned || isNamed, `${folder} ${key}: ${JSON.stringify(answer, null, 1)}`);
        assert.ok(!(answer.notRun ?? []).some(({ reason }) => reason.includes('--test-command')));
      }
  });

test('V1.484: a flag counts as the same words only for the tool to which Temrax adds it', () => {
  const inner = (tool: string, flag: string) =>
    plan(
      { test: `npm run test:unit -- ${flag}`, 'test:unit': tool },
      {},
      {},
      { [tool]: '3.0.0' },
    ).notRun?.map(({ reason }) => reason);
  const named = [
    'has a separate "test:unit" script without a configured command. What a configured command already calls is not missing',
  ];
  assert.deepEqual(inner('jest', '--run'), named);
  assert.deepEqual(inner('jest', '--runInBand'), named);
  assert.equal(inner('vitest', '--run'), undefined);
});

test('V1.484: a member that the root does not select keeps the names of its other scripts', () => {
  const { commands: run, notRun = [] } = plan(
    { test: 'npm test --workspace=a' },
    {
      'packages/a/package.json': JSON.stringify({ name: 'a', scripts: { test: 'vitest run' } }),
      'packages/b/package.json': JSON.stringify({
        name: 'b',
        scripts: {
          test: 'vitest run',
          'test:api': 'vitest run api',
          'test:other': 'node --test test/slow.js',
        },
      }),
    },
    { 'packages/a': {}, 'packages/b': {} },
  );
  assert.equal(run.length, 1);
  const [folder, scripts, ...rest] = notRun.map((note) => [note.folder, note.reason] as const);
  assert.equal(folder?.[0], 'packages/b');
  assert.match(folder[1], /^is a workspace member not selected by the root "test" script/u);
  assert.deepEqual(scripts, [
    'packages/b',
    'has separate "test:api", "test:other" scripts without a configured command. What a configured command already calls is not missing',
  ]);
  assert.deepEqual(rest, []);
});

const ordinary: readonly (readonly [string, Scripts, Readonly<Record<string, Scripts>>?])[] = [
  ['one script', { test: 'vitest run' }],
  ['pretest', { pretest: 'tsc --noEmit', test: 'vitest run' }],
  ['a chain with a check', { lint: 'eslint .', test: 'npm run lint && vitest run' }],
  [
    'a workspace with one script for each member',
    { test: 'npm test --workspaces' },
    { 'packages/a': { test: 'vitest run' }, 'packages/b': { test: 'vitest run' } },
  ],
];
for (const [name, scripts, packages] of ordinary)
  test(`V1.484: ${name} names nothing new`, () => {
    const { notRun = [] } = plan(scripts, {}, packages);
    assert.deepEqual(
      notRun.filter(({ reason }) => /separate/u.test(reason)),
      [],
    );
  });

test('V1.484: a watch script keeps its sentence, and two scripts share one', () => {
  const watch = plan({ test: 'vitest run', 'test:watch': 'vitest --watch' });
  assert.deepEqual(
    watch.notRun?.map(({ reason }) => reason),
    ['runs interactive or debug mode in its separate "test:watch" script, not in automated tests'],
  );
  const shared = plan({ test: 'vitest run', 'test:b': 'node b.js', 'test:a': 'node a.js' });
  assert.deepEqual(shared.notRun, [
    {
      folder: '.',
      file: 'package.json',
      reason:
        'has separate "test:a", "test:b" scripts without a configured command. What a configured command already calls is not missing',
    },
  ]);
  const settings = plan({
    test: 'vitest run',
    'test:client': 'cross-env CLIENT=true vitest run',
    'test:server': 'cross-env SERVER=true vitest run',
  });
  assert.deepEqual(
    settings.notRun?.map(({ reason }) => reason),
    [
      'runs the same tests with other settings in its separate "test:client", "test:server" scripts',
    ],
  );
});
