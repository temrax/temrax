// `temrax init` for projects with test commands (`docs/design/test-commands.md`, "Setup"): what the
// presets and the options write, what is refused before a file is written, and that a project with
// only Node or only Python keeps its configuration byte for byte.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { parseConfig } from '@temrax/schema/config';
import { run } from '../src/cli.ts';
import { init } from '../src/init.ts';
import {
  checkCommands,
  COMMAND_OPTIONS,
  MAXIMUM_COMMANDS,
  namedCommands,
  recognizedCommands,
} from '../src/commands/setup.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import * as cppPreset from '../src/presets/cpp.ts';
import { presets as registeredPresets } from '../src/presets/index.ts';
import { MAX_COMMANDS as JS_MAX_COMMANDS } from '../src/presets/javascript-project.ts';
import { noPreset, type Preset, type PresetAnswer } from '../src/presets/types.ts';
import { git } from './support/gate-world.ts';
import { decideProject } from './support/setup-decision.ts';
import { commandWorld, commitAll, writeFiles, type Files } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

function project(t: TestContext, files: Files) {
  const shown: string[] = [];
  const notes: string[] = [];
  const { root, host: plain, lines } = makeHost(t);
  const terminal = () => ({
    show: (text: string) => {
      shown.push(text);
      notes.push(...text.split('\n'));
    },
    ask: async () => assert.fail('setup never prompts'),
  });
  const host = { ...plain, terminal };
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const read = () => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
  return {
    folder,
    notes,
    read,
    shown,
    stack: () => evidenceSettings(resolveConfig({ project: read() })).stack,
    async init(...options: string[]) {
      // Setup looks at the files and starts nothing.
      const execution = () => assert.fail('setup started a job');
      const exit = await run(['init', '--repository', folder, ...options], { ...host, execution });
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
    /** Commits what setup wrote and verifies a change on top of it. */
    async verify(operation: 'run' | 'plan') {
      const base = commitAll(folder, {});
      commitAll(folder, { 'src/change.txt': operation });
      const argv = ['--repository', folder, '--base', base, '--git', gitPath()];
      const exit = await run(['verify', operation, ...argv], host);
      return { exit, line: JSON.parse(lines.at(-1)!) };
    },
    untouched: () =>
      ['AGENTS.md', 'CLAUDE.md', '.claude'].every((name) => !existsSync(join(folder, name))),
  };
}

const NODE: Files = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
  'test/sum.test.js': '',
};
const PYTHON: Files = { 'pyproject.toml': '[project]\nname = "toy"\n', 'tests/test_sum.py': '' };
const moved = (folder: string, files: Files) =>
  Object.fromEntries(Object.entries(files).map(([name, text]) => [`${folder}/${name}`, text]));

const nodeCommand = {
  name: 'javascript',
  tool: 'node',
  args: [
    '--test-reporter=junit',
    '--test-reporter-destination={reports}/node.xml',
    '--test',
    'test/**/*.test.js',
  ],
  format: 'junit-xml',
  reports: [{ files: '{reports}/node.xml' }],
};
const pythonCommand = {
  name: 'python',
  tool: 'python',
  args: [
    '-B',
    '-m',
    'pytest',
    '-o',
    'cache_dir={reports}/pytest-cache',
    '--junitxml={reports}/pytest.xml',
  ],
  format: 'junit-xml',
  reports: [{ files: '{reports}/pytest.xml' }],
};

test('a repository with Node and Python tests gets a command for each', async (t) => {
  for (const [files, commands] of [
    [{ ...NODE, ...PYTHON }, [nodeCommand, pythonCommand]],
    [
      { ...moved('web', NODE), ...moved('service', PYTHON) },
      [
        { ...nodeCommand, cwd: 'web' },
        { ...pythonCommand, cwd: 'service' },
      ],
    ],
  ] as const) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(JSON.parse(world.read()).schemaVersion, 10);
    assert.deepEqual(world.stack(), { adapter: 'command', commands });
    assert.equal(answer.stack, 'command');
    assert.deepEqual(answer.commands, commands);
    assert.equal(world.notes.filter((line) => line.includes('"paths"')).length, 1);
    // Setup again only checks the installation.
    assert.deepEqual((await world.init()).answer.changed, []);
  }
});

test('setup names what keeps the project from being verified and still sets it up', async (t) => {
  const locked = {
    version: '4.1.10',
    resolved: 'https://registry.npmjs.org/vitest/-/tool-4.1.10.tgz',
    integrity: `sha512-${Buffer.alloc(64, 17).toString('base64')}`,
    bin: { vitest: 'vitest.mjs' },
  };
  const manifest = { scripts: { test: 'vitest run' }, devDependencies: { vitest: '4.1.10' } };
  const packages = { '': manifest, 'node_modules/vitest': locked };
  const typed = { scripts: { test: 'node --test' }, devDependencies: { typescript: '6.0.2' } };
  const compiler = {
    ...{ ...locked, version: '6.0.2', bin: { tsc: 'bin/tsc' } },
    resolved: 'https://registry.npmjs.org/typescript/-/typescript-6.0.2.tgz',
  };
  const script = (test: string) => ({ 'package.json': JSON.stringify({ scripts: { test } }) });
  const make = (tool: string) => ['--test-command', tool, '--test-reports', 'out/*.xml'];
  // Version 1.0.0 set up a project with Vitest like one with Node's own runner. It stays as it is.
  const before = project(t, NODE);
  await before.init();
  const rows: [string, Files, string[], string | undefined][] = [
    ['a readable script with a test', NODE, [], undefined],
    [
      'the script that npm init writes',
      script('echo "Error: no test specified" && exit 1'),
      [],
      cures.scriptUnread,
    ],
    ['no test file', script('node --test'), [], cures.noNodeTest],
    [
      'a test tool that is not installed',
      {
        'temrax.config.json': before.read(),
        'package.json': JSON.stringify(manifest),
        'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages }),
        'src/sum.test.js': '',
      },
      [],
      cures.notInstalled(['vitest']),
    ],
    [
      'a test tool without a lockfile that nobody installed',
      {
        'temrax.config.json': before.read(),
        'package.json': JSON.stringify(manifest),
        'src/sum.test.js': '',
      },
      [],
      cures.notFound(['vitest']),
    ],
    [
      'a type check whose compiler no lockfile names',
      { ...NODE, 'tsconfig.json': '{}' },
      [],
      cures.checksUnread('launcher_unknown', 'pnpm-lock.yaml'),
    ],
    [
      'a type check whose compiler is not installed',
      {
        ...NODE,
        'package.json': JSON.stringify(typed),
        'package-lock.json': JSON.stringify({
          lockfileVersion: 3,
          packages: { '': typed, 'node_modules/typescript': compiler },
        }),
        'tsconfig.json': '{}',
      },
      [],
      cures.notInstalled(['typescript']),
    ],
    ['a Python test', PYTHON, [], undefined],
    ['no Python test', { 'pyproject.toml': '' }, [], cures.noPythonTest],
    ['a command on PATH', {}, make('git version'), undefined],
    ['a command that is not', {}, make('invented-tool'), cures.notOnPath('invented-tool')],
  ];
  const said: Record<string, readonly [string, string]> = {};
  for (const [label, files, options, hint] of rows) {
    const world = project(t, files);
    const { exit, answer } = await world.init(...options);
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(answer.hint, hint, label);
    const kept = files['temrax.config.json'] !== undefined;
    assert.equal(answer.changed.includes('temrax.config.json'), !kept, label);
    assert.ok(!world.untouched(), label);
    // Run again it finds its own files and says the same.
    assert.equal((await world.init()).answer.hint, hint, label);
    if (hint === undefined || options.length > 0) continue;
    // So does a first verification.
    const first = await world.verify('run');
    assert.equal(first.exit, EXIT.domainBlocked, label);
    // The type check stops after the Node tests ran, so something they started may still run.
    const ran = label === 'a type check whose compiler is not installed';
    assert.equal(
      first.line.hint ?? first.line.detail?.hint,
      ran ? withLeftRunning(hint) : hint,
      JSON.stringify(first.line),
    );
    said[label] = [first.line.reason, first.line.hint === undefined ? 'detail.hint' : 'hint'];
    if (label !== 'a test tool that is not installed') continue;
    // Planning alone cannot list the tests of such a tool, either.
    const { line } = await world.verify('plan');
    assert.deepEqual([line.stage, line.hint], ['inventory', cures.notListed]);
  }
  // A plan that cannot be made stops before the run. A tool that is missing stops the run itself.
  assert.deepEqual(said, {
    ...Object.fromEntries(
      Object.keys(said).map((label) => [label, ['adapter_refused', 'detail.hint']]),
    ),
    'a test tool that is not installed': ['inventory_missing', 'hint'],
    'a type check whose compiler is not installed': ['runner_unqualified', 'hint'],
  });
  // A runner without a preset is refused before anything is written, so the project can be set up
  // at once with the command that the message asks for.
  const other = project(t, { ...NODE, ...script('ava') });
  const { exit, answer } = await other.init();
  assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'stack_unsupported']);
  assert.match(String(answer.message), /Name its test command.*--test-command .*--test-reports/u);
  assert.ok(other.untouched() && !existsSync(join(other.folder, 'temrax.config.json')));
  assert.equal((await other.init(...make('git version'))).exit, EXIT.passed);
});

test('the configuration for Node and Python can be planned', async (t) => {
  const files = { ...NODE, ...PYTHON };
  const set = project(t, files);
  assert.equal((await set.init()).exit, EXIT.passed);
  const world = commandWorld(t, files, JSON.parse(set.read()));
  // Planning needs the program and does not start it.
  const tools = join(world.root, 'tools');
  mkdirSync(tools);
  for (const name of ['python', 'python.cmd'])
    writeFileSync(join(tools, name), '', { mode: 0o755 });
  const PATH = [tools, process.env['PATH']].join(delimiter);
  const { exit, line } = await world.verify({ PATH }, {}, 'plan');
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line['outcome'], 'planned');
});

test('setup names untested folders once, relative to the project that owns them', () => {
  const project = (folder: string, names: string[], withoutTests: string[], title = 'Example') => ({
    folder,
    preset: {
      title,
      markers: [],
      commands: () => ({
        commands: names.map((name) => ({
          name,
          tool: 'test',
          format: 'go-json',
          reports: 'stdout' as const,
        })),
        environment: [],
        withoutTests,
      }),
    } satisfies Preset,
  });
  const api = project('services/api', ['unit', 'integration'], ['internal/db', 'cmd/tool']);
  const root = project('.', ['root'], ['scripts']);
  const empty = project('libs/old', [], ['pkg']);
  const all = recognizedCommands('.', [], null, [api, root, empty]);
  assert.deepEqual(
    all.setup?.commands.map(({ name, cwd }) => [name, cwd]),
    [
      ['unit', 'services/api'],
      ['integration', 'services/api'],
      ['root', undefined],
    ],
  );
  assert.deepEqual(all.setup?.withoutTests?.map(({ folder }) => folder).sort(), [
    'libs/old/pkg',
    'scripts',
    'services/api/cmd/tool',
    'services/api/internal/db',
  ]);
  assert.deepEqual(all.notCovered, all.setup?.withoutTests);

  const node = project('.', [], [], 'JavaScript');
  const service = project('service', ['check'], ['legacy', 'old']);
  const mixed = recognizedCommands('.', [], 'node', [node, service]);
  assert.deepEqual(mixed.setup?.withoutTests, [
    { technology: 'Example', folder: 'service/legacy' },
    { technology: 'Example', folder: 'service/old' },
  ]);
  assert.deepEqual(mixed.notCovered, [{ technology: 'Example', folder: 'service' }]);
  assert.deepEqual(recognizedCommands('.', [], 'node', [node, empty]), {
    setup: null,
    notCovered: [{ technology: 'Example', folder: 'libs/old/pkg' }],
    notes: [],
  });
  assert.throws(() => recognizedCommands('.', [], null, [project('svc/api', [], ['pkg'])]), {
    code: 'stack_unknown',
    message: /no test in "svc\/api\/pkg"/u,
  });

  const declined = {
    folder: 'b',
    preset: { title: 'Third', markers: [], commands: () => 'Name its test command.' },
  };
  assert.throws(() => recognizedCommands('.', [], 'node', [node, api, declined]), {
    code: 'stack_unsupported',
    message: 'Found Third in "b". Name its test command.',
  });
});

test('setup places the commands of each preset and joins their variables', () => {
  const preset = (title: string, answer: PresetAnswer): Preset => ({
    ...{ title, markers: [] },
    commands: () => answer,
  });
  const toy = (name: string, environment: string[]) =>
    preset(name, {
      environment,
      commands: [
        {
          ...{ name, tool: './run', wrapper: ['run', 'lib/'], args: [], format: 'junit-xml' },
          reports: [{ files: 'out/*.xml' }],
        },
      ],
    });
  const own = { folder: 'services/a', preset: toy('first', ['X', 'Y']) };
  const root = { folder: '.', preset: toy('second', ['Y', 'Z']) };
  const { setup } = recognizedCommands('.', [], null, [own, root]);
  assert.equal(Object.hasOwn(setup!, 'withoutTests'), false);
  assert.deepEqual(setup!.environment, ['X', 'Y', 'Z']);
  assert.deepEqual(
    setup!.commands.map(({ name, cwd, wrapper }) => [name, cwd, wrapper]),
    [
      ['first', 'services/a', ['services/a/run', 'services/a/lib/']],
      ['second', undefined, ['run', 'lib/']],
    ],
  );
  // A preset that cannot answer says why, and nothing is set up for the others either.
  const declined = { folder: 'b', preset: preset('Third', 'Name its test command.') };
  assert.throws(() => recognizedCommands('.', [], null, [own, declined]), {
    code: 'stack_unsupported',
    message: 'Found Third in "b". Name its test command.',
  });
});

test('init leaves a single command unscoped without a path hint and gives one hint for three commands', async (t) => {
  const world = project(t, { Makefile: 'test:\n' });
  const { exit, answer } = await world.init(
    '--test-command',
    'make test',
    '--test-reports',
    'target/*.xml',
  );
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal('paths' in world.stack().commands![0]!, false);
  assert.ok(!world.notes.some((line) => line.includes('"paths"')));

  const three = project(t, { Makefile: 'test:\n' });
  const multi = await three.init(
    '--test-command',
    'node -e "process.exit(0)"',
    '--test-reports',
    'target/a.xml',
    '--test-command',
    'node -e "process.exit(0)"',
    '--test-reports',
    'target/b.xml',
    '--test-command',
    'node -e "process.exit(0)"',
    '--test-reports',
    'target/c.xml',
  );
  assert.equal(multi.exit, EXIT.passed, JSON.stringify(multi.answer));
  assert.equal(three.stack().commands!.length, 3);
  for (const cmd of three.stack().commands!) assert.equal('paths' in cmd, false);
  assert.equal(three.notes.filter((line) => line.includes('"paths"')).length, 1);
  assert.ok(!three.notes.some((line) => line.includes('The tests cannot run yet:')));
});

test('the caller names commands, folders, reports and variables', async (t) => {
  const world = project(t, {
    Makefile: 'test:\n',
    'api/mvnw': '',
    'api/.mvn/wrapper/a.properties': '',
  });
  const { exit, answer } = await world.init(
    ...['--test-command', 'make "test all" OUT={reports}', '--test-reports', '{reports}/*.xml'],
    ...['--test-folder', '.', '--test-environment', 'JAVA_HOME'],
    ...['--test-command', "./mvnw --batch-mode 'verify'", '--test-reports', 'target/*.xml'],
    ...['--test-folder', 'api', '--test-environment', 'MAVEN_OPTS'],
  );
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(world.stack(), {
    adapter: 'command',
    commands: [
      {
        name: 'make',
        tool: 'make',
        args: ['test all', 'OUT={reports}'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/*.xml' }],
      },
      {
        name: 'mvnw',
        cwd: 'api',
        tool: './mvnw',
        wrapper: ['api/mvnw', 'api/.mvn/wrapper/'],
        args: ['--batch-mode', 'verify'],
        format: 'junit-xml',
        reports: [{ files: 'target/*.xml' }],
      },
    ],
    environment: ['JAVA_HOME', 'MAVEN_OPTS'],
  });
  const settings = world.read();
  assert.equal((await world.init()).exit, EXIT.passed);
  assert.equal(world.read(), settings);
});

test('setup finds the files of a known wrapper and says when it knows only the script', async (t) => {
  const files = {
    ...{ mvnw: '', 'mvnw.cmd': '', '.mvn/wrapper/a.properties': '', '.mvn/extensions.xml': '' },
    ...{ gradlew: '', 'gradlew.bat': '', 'gradle/wrapper/a.jar': '', 'gradle/other.txt': '' },
    ...{ 'ci/check': '', 'ci/check.cmd': '', 'ci/lib.sh': '' },
  };
  for (const [tool, folder, wrapper, scriptOnly] of [
    ['./mvnw', '.', ['mvnw', 'mvnw.cmd', '.mvn/wrapper/'], undefined],
    ['./mvnw.cmd', '.', ['mvnw', 'mvnw.cmd', '.mvn/wrapper/'], undefined],
    ['./gradlew', '.', ['gradlew', 'gradlew.bat', 'gradle/wrapper/'], undefined],
    ['./check', 'ci', ['ci/check', 'ci/check.cmd'], ['ci/check']],
  ] as const) {
    const world = project(t, files);
    const options = ['--test-command', `${tool} verify`, '--test-reports', 'out/*.xml'];
    const { exit, answer } = await world.init(...options, '--test-folder', folder);
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.deepEqual(world.stack().commands![0]!.wrapper, wrapper);
    assert.deepEqual(answer.scriptOnly, scriptOnly);
  }
});

test('setup lists the wrapper files of the commit, whatever the case of their names', async (t) => {
  const options = (tool: string) => ['--test-command', tool, '--test-reports', 'out/*.xml'];
  const wrapperOf = async (files: Files, tool: string, left: Files = {}) => {
    const world = project(t, files);
    writeFiles(world.folder, left);
    const { exit, answer } = await world.init(...options(tool));
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(answer.scriptOnly, undefined);
    return world.stack().commands![0]!.wrapper;
  };
  const folder = { '.mvn/wrapper/a.properties': '' };
  for (const tool of ['./mvnw', './mvnw.CMD'])
    assert.deepEqual(await wrapperOf({ mvnw: '', 'mvnw.CMD': '', ...folder }, tool), [
      ...['mvnw', 'mvnw.CMD', '.mvn/wrapper/'],
    ]);
  assert.deepEqual(await wrapperOf({ gradlew: '', 'GRADLEW.Bat': '' }, './gradlew'), [
    ...['GRADLEW.Bat', 'gradlew'],
  ]);
  // A file that only lies in the folder is not of the commit.
  const left = { 'mvnw.cmd': '', ...folder };
  assert.deepEqual(await wrapperOf({ mvnw: '' }, './mvnw', left), ['mvnw']);
  assert.deepEqual(await wrapperOf({ mvnw: '', ...left }, './mvnw'), [
    ...['mvnw', 'mvnw.cmd', '.mvn/wrapper/'],
  ]);
});

test('setup takes the script and the folder only as Git spells them', async (t) => {
  type Place = { cwd?: string; tool: string; wrapper?: string[] };
  const at = (tool: string, cwd?: string, wrapper?: string[]): Place => ({
    ...(cwd === undefined ? {} : { cwd }),
    tool,
    ...(wrapper === undefined ? {} : { wrapper }),
  });
  const held = (...names: string[]) =>
    `Git tracks "${names.join('" and "')}". Write ${names.length === 1 ? 'it' : 'one of them'} exactly like that.`;
  const none = (name: string, option: string) => `Git tracks no "${name}" for ${option}`;
  const one = ['Api/Web/mvnw', 'Api/Web/mvnw.cmd', 'Api/Web/src/a.txt', 'run.sh'];
  const wrapper = ['Api/Web/mvnw', 'Api/Web/mvnw.cmd'];
  const both = ['API/mvnw', 'api/mvnw'];
  const other = ['API/readme.txt', 'api/mvnw'];
  const twins = ['Mvnw', 'mvnw'];
  // Each refusal stands beside its valid counterpart. A text is the whole refusal.
  const rows: [string, readonly string[], string, string, Place | string][] = [
    ['exact script', one, './mvnw.cmd', 'Api/Web', at('./mvnw.cmd', 'Api/Web', wrapper)],
    ['its ending in capitals', one, './mvnw.CMD', 'Api/Web', held('Api/Web/mvnw.cmd')],
    ['its name in capitals', one, './MVNW', 'Api/Web', held('Api/Web/mvnw')],
    ['script in the root', one, './run.sh', '.', at('./run.sh', undefined, ['run.sh'])],
    ['the same in another case', one, './Run.sh', '.', held('run.sh')],
    ['exact folder', one, 'mvn', './Api/Web/', at('mvn', 'Api/Web')],
    ['folder in another case', one, 'mvn', 'api/WEB', held('Api/Web')],
    ['script and folder in another case', one, './Mvnw', 'API/web', held('Api/Web')],
    ['exact folder with a sibling', both, './mvnw', 'api', at('./mvnw', 'api', both)],
    ['the sibling itself', both, './mvnw', 'API', at('./mvnw', 'API', both)],
    ['script in another case beside a sibling', both, './MVNW', 'api', held(...both)],
    ['a third spelling of the folder', both, './mvnw', 'Api', held('API', 'api')],
    ['the script lies here', other, './mvnw', 'api', at('./mvnw', 'api', ['api/mvnw'])],
    ['the script lies only in the sibling', other, './mvnw', 'API', held('api/mvnw')],
    ['one of two scripts', twins, './mvnw', '.', at('./mvnw', undefined, twins)],
    ['a third spelling of the script', twins, './MVNW', '.', held(...twins)],
    ['a program on PATH stays as typed', one, 'Mvn', '.', at('Mvn')],
    ['no such script', one, './mvn', 'Api/Web', none('Api/Web/mvn', '--test-command')],
    ['no such folder', one, './mvnw', 'Api/We', none('Api/We', '--test-folder')],
    ['a file for a folder', one, 'mvn', 'run.sh', none('run.sh', '--test-folder')],
    [
      'the files of a wrapper under two spellings',
      ['API/Gradle/wrapper/a.jar', 'API/gradlew.BAT', 'api/gradlew'],
      ...(['./gradlew', 'api'] as const),
      at('./gradlew', 'api', ['API/gradlew.BAT', 'api/gradlew', 'API/Gradle/wrapper/']),
    ],
  ];
  for (const [label, paths, tool, folder, expected] of rows) {
    const argv = ['--test-command', tool, '--test-reports', '{reports}/*.xml'];
    const options = parseOptions([...argv, '--test-folder', folder], COMMAND_OPTIONS);
    const setup = () => namedCommands(options, { committed: true, paths })!.commands[0]!;
    if (typeof expected === 'string') {
      assert.throws(setup, { message: expected }, label);
      continue;
    }
    const { cwd, tool: written, wrapper: files } = setup();
    assert.deepEqual(at(written, cwd, files && [...files]), expected, label);
  }

  // The same through the command, with the names of a real commit.
  const world = project(t, { 'Api/mvnw': '', 'Api/mvnw.cmd': '', 'Api/.mvn/wrapper/a.jar': '' });
  const init = (tool: string, folder: string) =>
    world.init('--test-command', tool, '--test-reports', 'out/*.xml', '--test-folder', folder);
  for (const [tool, folder, message] of [
    ['./mvnw.CMD', 'Api', held('Api/mvnw.cmd')],
    ['./mvnw.cmd', 'api', held('Api')],
  ] as const) {
    const { exit, answer } = await init(tool, folder);
    assert.equal(exit, EXIT.refused);
    assert.equal(answer.message, message);
    assert.ok(world.untouched() && !existsSync(join(world.folder, 'temrax.config.json')));
  }
  const { exit, answer } = await init('./mvnw.cmd', 'Api');
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  const { cwd, tool, wrapper: files } = world.stack().commands![0]!;
  const expected = ['Api/mvnw', 'Api/mvnw.cmd', 'Api/.mvn/wrapper/'];
  assert.deepEqual({ cwd, tool, files }, { cwd: 'Api', tool: './mvnw.cmd', files: expected });
});

test('a script or a folder is refused before the first commit, a program on PATH is not', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  writeFiles(folder, { mvnw: '', 'mvnw.cmd': '', '.mvn/wrapper/a.properties': '' });
  const init = (tool: string, ...more: string[]) =>
    run(
      [
        ...['init', '--repository', folder],
        ...['--test-command', tool, '--test-reports', 'out/*.xml', ...more],
      ],
      host,
    );
  for (const [tool, ...more] of [['./mvnw'], ['mvn', '--test-folder', '.mvn']]) {
    assert.equal(await init(tool!, ...more), EXIT.refused);
    assert.match(JSON.parse(lines.at(-1)!).message, /^Commit the project first/u);
  }
  assert.ok(!existsSync(join(folder, 'temrax.config.json')));
  assert.equal(await init('mvn'), EXIT.passed, lines.at(-1));
});

const JAVA: Files = { 'pom.xml': '<project/>' };
const MAVEN = ['--test-command', 'mvn verify', '--test-reports', 'target/surefire-reports/*.xml'];

test('a technology without a preset is refused with the options that set it up', async (t) => {
  // An invented technology, so the test stays when a real one gets its preset.
  const answer = noPreset('tool test', 'out/*.xml');
  const invented: Preset = { title: 'Invented', markers: [], commands: answer };
  assert.throws(() => recognizedCommands('.', [], null, [{ folder: '.', preset: invented }]), {
    code: 'stack_unsupported',
    message: /^Found Invented in .*--test-command "tool test" --test-reports "out\/\*\.xml"/u,
  });
  // The named command wins over what setup recognizes.
  const world = project(t, JAVA);
  assert.equal((await world.init(...MAVEN)).exit, EXIT.passed);
  assert.equal(world.stack().commands![0]!.tool, 'mvn');
});

test('setup refuses what verification would refuse, before it writes a file', async (t) => {
  const world = project(t, JAVA);
  const rows: [string[], RegExp][] = [
    [['--test-command', 'mvn verify'], /--test-reports once/u],
    [['--test-reports', 'target/*.xml'], /needs --test-command/u],
    [
      ['--test-command', 'mvn verify && rm x', '--test-reports', 'target/*.xml'],
      /without a shell/u,
    ],
    [['--test-command', 'tools/mvn verify', '--test-reports', 'target/*.xml'], /on PATH/u],
    [['--test-command', './mvnw verify', '--test-reports', 'target/*.xml'], /tracks no "mvnw"/u],
    [['--test-command', 'mvn verify', '--test-reports', '../*.xml'], /below that folder/u],
    [[...MAVEN, '--test-format', 'other'], /no reader/u],
    [[...MAVEN, '--test-environment', 'NPM_TOKEN'], /credential/u],
  ];
  for (const [options, message] of rows) {
    const { exit, answer } = await world.init(...options);
    assert.equal(exit, EXIT.refused, JSON.stringify(options));
    assert.match(answer.message, message);
    assert.ok(world.untouched() && !existsSync(join(world.folder, 'temrax.config.json')));
  }
});

test('a checkout with nothing to recognize or nothing to test is refused', async (t) => {
  for (const files of [{ 'main.zig': '' }, moved('web', { 'package.json': '{}' })]) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.refused);
    assert.equal(answer.refusal, 'stack_unknown');
    assert.match(answer.message, /--test-command/u);
    assert.ok(world.untouched());
  }
});

test('too many Java test commands need one aggregate task, not an instruction to enable tests', async (t) => {
  const files = Object.assign(
    {},
    ...Array.from({ length: 65 }, (_, i) =>
      moved('app' + i, { 'pom.xml': '<project/>', 'src/test/java/InvoiceTest.java': '' }),
    ),
  );
  const { exit, answer } = await project(t, files).init();
  assert.equal(exit, EXIT.refused);
  assert.match(
    answer.message,
    /65 Java or Kotlin test commands.*one command.*--test-command.*JUnit XML.*--test-reports/u,
  );
  assert.doesNotMatch(answer.message, /skips tests/u);
});

test('setup names the tests a build leaves out, and stops only when no other test is left', async (t) => {
  const off = '<project><properties><skipTests>true</skipTests></properties></project>';
  const java = (pom: string) => ({ 'pom.xml': pom, 'src/test/java/InvoiceTest.java': '' });
  const notRun = {
    ...{ technology: 'Java or Kotlin', folder: 'e2e', file: 'e2e/pom.xml' },
    reason: 'sets <skipTests>true</skipTests>',
  };
  const text =
    'Java or Kotlin tests in "e2e" do not run: "e2e/pom.xml" sets <skipTests>true</skipTests>.';
  // Below a build that runs, and beside another technology.
  for (const files of [java('<project/>'), { ...NODE, ...PYTHON }]) {
    const world = project(t, { ...files, ...moved('e2e', java(off)) });
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.deepEqual(answer.notRun, [notRun]);
    assert.ok(world.shown.join('\n').split('\n').includes(text), world.shown.join('\n'));
  }
  const alone = project(t, moved('e2e', java(off)));
  const refused = await alone.init();
  assert.equal(refused.exit, EXIT.refused);
  assert.equal(refused.answer.refusal, 'stack_unknown');
  assert.ok(refused.answer.message.endsWith(text), refused.answer.message);
  assert.match(refused.answer.message, /build skips tests, enable them.*temrax init/u);
  assert.doesNotMatch(refused.answer.message, /mvn --batch-mode verify/u);
  assert.ok(alone.untouched());
  const running = project(t, java('<project/>'));
  assert.equal((await running.init()).answer.notRun, undefined);
  assert.ok(!running.shown.join('\n').includes('do not run'));
});

// The exact files `temrax init` wrote before test commands existed.
const before = (stack: string) => `{
  "schemaVersion": 7,
  "operation": {
    "mode": "single-user"
  },
  "evidence": {
    "verify": {
      "effectLevel": "required"
    }${stack}
  },
  "mergeGovernance": {
    "gate": {
      "effectLevel": "required"
    }
  }
}
`;
const NODE_BEFORE = before('');
const PYTHON_BEFORE = before(',\n    "stack": {\n      "adapter": "python"\n    }');

test('a project with only Node or only Python is set up as before', async (t) => {
  for (const [files, settings, stack] of [
    [NODE, NODE_BEFORE, 'node'],
    [PYTHON, PYTHON_BEFORE, 'python'],
  ] as const) {
    const world = project(t, files);
    assert.equal((await world.init()).exit, EXIT.passed);
    assert.equal(world.read(), settings);
    const again = await world.init();
    assert.equal(again.exit, EXIT.passed);
    assert.equal(again.answer.stack, stack);
    assert.deepEqual(again.answer.changed, []);
  }
});

test('a project set up earlier keeps its adapter, and setup names what it leaves out', async (t) => {
  const world = project(t, { ...NODE, ...moved('service', PYTHON) });
  writeFiles(world.folder, { 'temrax.config.json': NODE_BEFORE });
  const { exit, answer } = await world.init();
  assert.equal(exit, EXIT.passed);
  assert.equal(world.read(), NODE_BEFORE);
  assert.deepEqual(answer.notCovered, [{ technology: 'Python', folder: 'service' }]);
  // Setup refuses while the file is there, so the way out begins with it.
  assert.match(
    world.shown.join('\n'),
    /does not test Python .* delete temrax\.config\.json and run/u,
  );
  const name = ['--test-command', 'git version', '--test-reports', 'out/*.xml'];
  assert.equal((await world.init(...name)).answer.refusal, 'init_conflict');
  rmSync(join(world.folder, 'temrax.config.json'));
  assert.equal((await world.init(...name)).answer.stack, 'command');
  // A refused second technology that holds more test files than the root still refuses.
  for (const [label, rootFiles] of [
    ['Node plus larger refused second technology', NODE],
    ['Python plus larger refused second technology', PYTHON],
  ] as const) {
    const blocked = project(t, {
      ...rootFiles,
      'ios/Gemfile': '',
      'ios/test/a_test.rb': 'class ATest < Minitest::Test; end\n',
      'ios/test/b_test.rb': 'class BTest < Minitest::Test; end\n',
    });
    const res = await blocked.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), /Found Ruby in "ios"\./u, label);
    assert.ok(
      blocked.untouched() && !existsSync(join(blocked.folder, 'temrax.config.json')),
      label,
    );
  }
});

test('recognizedCommands honors keepAdapter and lets root presets replace or refuse standard adapters', (t) => {
  const { root } = makeHost(t);
  const presetOf = (title: string, answer: PresetAnswer): Preset => ({
    title,
    markers: ['marker'],
    commands: () => answer,
  });
  const sampleCommand = {
    name: 'jest',
    tool: 'npx',
    args: ['--no-install', 'jest'],
    format: 'jest-json',
    reports: [{ files: '{reports}/jest.json' }],
  };

  // Explicit keepAdapter: true and omitted keepAdapter keep the root adapter.
  for (const answer of [
    { commands: [sampleCommand], environment: [], keepAdapter: true },
    { commands: [sampleCommand], environment: [] },
  ] as const) {
    assert.deepEqual(
      recognizedCommands(root, [], 'node', [
        { folder: '.', preset: presetOf('JavaScript', answer) },
      ]),
      { setup: null, notCovered: [], notes: [] },
    );
  }

  // keepAdapter: false hands over to the preset's commands without cwd for both Node and Python.
  for (const [adapter, rootTitle] of [
    ['node', 'JavaScript'],
    ['python', 'Python'],
  ] as const) {
    const handedOver = recognizedCommands(root, [], adapter, [
      {
        folder: '.',
        preset: presetOf(rootTitle, {
          commands: [sampleCommand],
          environment: ['PLAYWRIGHT_BROWSERS_PATH'],
          keepAdapter: false,
        }),
      },
    ]);
    assert.deepEqual(
      handedOver,
      {
        setup: { commands: [sampleCommand], environment: ['PLAYWRIGHT_BROWSERS_PATH'] },
        notCovered: [],
        notes: [],
      },
      `${adapter} keepAdapter: false hands over commands`,
    );

    // keepAdapter: false with empty commands refuses with stack_unknown instead of keeping the adapter.
    assert.throws(
      () =>
        recognizedCommands(root, [], adapter, [
          {
            folder: '.',
            preset: presetOf(rootTitle, { commands: [], environment: [], keepAdapter: false }),
          },
        ]),
      { code: 'stack_unknown' },
      `${adapter} keepAdapter: false with empty commands throws stack_unknown`,
    );
  }

  // Preset notes are preserved, trimmed/filtered, and deduplicated both when keeping an adapter and when emitting commands.
  assert.deepEqual(
    recognizedCommands(root, [], 'python', [
      {
        folder: '.',
        preset: presetOf('Python', {
          commands: [sampleCommand],
          environment: [],
          keepAdapter: true,
          notes: ['', '   ', '\t\n', 'Install pytest.', '  Install pytest.  ', '\r\n'],
        }),
      },
    ]),
    { setup: null, notCovered: [], notes: ['Install pytest.'] },
  );
  assert.deepEqual(
    recognizedCommands(root, [], 'python', [
      {
        folder: '.',
        preset: presetOf('Python', {
          commands: [sampleCommand],
          environment: [],
          keepAdapter: true,
          notes: ['', '   '],
        }),
      },
    ]),
    { setup: null, notCovered: [], notes: [] },
  );
  assert.deepEqual(
    recognizedCommands(root, [], 'python', [
      {
        folder: '.',
        preset: presetOf('Python', {
          commands: [sampleCommand],
          environment: [],
          keepAdapter: false,
          notes: ['Handed over.'],
        }),
      },
    ]),
    {
      setup: { commands: [sampleCommand], environment: [] },
      notCovered: [],
      notes: ['Handed over.'],
    },
  );
  assert.deepEqual(
    recognizedCommands(root, [], null, [
      {
        folder: 'a',
        preset: presetOf('Python', {
          commands: [sampleCommand],
          environment: [],
          notes: ['Install pytest.', 'Second note.'],
        }),
      },
      {
        folder: 'b',
        preset: presetOf('Python', {
          commands: [sampleCommand],
          environment: [],
          notes: ['Second note.', 'Third note.', '  Install pytest.  '],
        }),
      },
    ]).notes,
    ['Install pytest.', 'Second note.', 'Third note.'],
  );

  // A kept adapter's notes are preserved even when another project runs alongside it (whether the kept adapter emits commands or stays empty).
  assert.deepEqual(
    recognizedCommands(root, [], 'python', [
      {
        folder: '.',
        preset: presetOf('Python', {
          commands: [],
          environment: [],
          keepAdapter: true,
          notes: ['Kept Python note.'],
        }),
      },
      {
        folder: 'service',
        preset: presetOf('Go', {
          commands: [sampleCommand],
          environment: [],
          notes: ['Sibling Go note.'],
        }),
      },
    ]).notes,
    ['Kept Python note.', 'Sibling Go note.'],
  );

  // Notes never mask empty-command refusals or over-limit refusals.
  assert.throws(
    () =>
      recognizedCommands(root, [], 'python', [
        {
          folder: '.',
          preset: presetOf('Python', {
            commands: [],
            environment: [],
            keepAdapter: false,
            notes: ['Only a hint.'],
          }),
        },
      ]),
    { code: 'stack_unknown' },
  );
  const validCommand = {
    ...sampleCommand,
    args: ['--no-install', 'jest', '--outputFile={reports}/jest.json'],
  };
  const sixtyFour = recognizedCommands(
    root,
    [],
    null,
    Array.from({ length: 64 }, (_, index) => ({
      folder: `pkg-${index}`,
      preset: presetOf('Python', {
        commands: [validCommand],
        environment: [],
        notes: ['Note'],
      }),
    })),
  );
  assert.equal(sixtyFour.setup?.commands.length, 64);
  assert.doesNotThrow(() =>
    checkCommands(
      JSON.stringify({
        schemaVersion: 10,
        evidence: { stack: { adapter: 'command', commands: sixtyFour.setup!.commands } },
      }),
    ),
  );
  assert.throws(
    () =>
      recognizedCommands(
        root,
        [],
        null,
        Array.from({ length: 65 }, (_, index) => ({
          folder: `pkg-${index}`,
          preset: presetOf('Python', {
            commands: [sampleCommand],
            environment: [],
            notes: ['Note'],
          }),
        })),
      ),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'stack_unsupported' &&
      /Found 65 projects, and Temrax runs at most 64 test commands\./u.test(error.message),
  );

  // Notes never mask Rule 1 refusals (refusedTestFiles > coveredTestFiles) or zero-covered refusals.
  assert.throws(
    () =>
      recognizedCommands(root, ['bad/Gemfile', 'bad/test/a_test.rb', 'bad/test/b_test.rb'], null, [
        {
          folder: 'ok',
          preset: presetOf('Go', {
            commands: [sampleCommand],
            environment: [],
            testFiles: 1,
            notes: ['Must not hide Rule 1 refusal.'],
          }),
        },
        {
          folder: 'bad',
          preset: presetOf('Ruby', 'Found Minitest tests.'),
        },
      ]),
    { code: 'stack_unsupported' },
  );

  // V1.78: MAXIMUM_COMMANDS === MAX_COMMANDS === 64; 64 colliding long base names all stay <= 32 chars and pass parseConfig.
  assert.equal(MAXIMUM_COMMANDS, 64);
  assert.equal(JS_MAX_COMMANDS, 64);
  const collidingLong = recognizedCommands(
    root,
    [],
    null,
    Array.from({ length: 64 }, (_, index) => ({
      folder: `very-long-workspace-package-name-${index}`,
      preset: presetOf('Python', {
        commands: [{ ...validCommand, name: 'very-long-command-base-names' }],
        environment: [],
      }),
    })),
  );
  assert.equal(collidingLong.setup?.commands.length, 64);
  const uniqueNames = new Set(collidingLong.setup!.commands.map((c) => c.name));
  assert.equal(uniqueNames.size, 64);
  assert.ok(collidingLong.setup!.commands.every((c) => c.name.length <= 32));
  assert.doesNotThrow(() =>
    parseConfig(
      JSON.stringify({
        schemaVersion: 10,
        evidence: { stack: { adapter: 'command', commands: collidingLong.setup!.commands } },
      }),
    ),
  );

  // A refusal string from the root preset overrides the standard adapter and refuses directly.
  assert.throws(
    () =>
      recognizedCommands(root, [], 'node', [
        { folder: '.', preset: presetOf('JavaScript', 'Yarn PnP is not supported.') },
      ]),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'stack_unsupported' &&
      /Yarn PnP is not supported/u.test(error.message),
  );

  // Refusals are always surfaced before checking whether a root adapter stays, for keepAdapter
  // true, false, or omitted, and every refused technology is named.
  for (const [adapter, rootTitle, keepAdapter] of [
    ['node', 'JavaScript', true],
    ['node', 'JavaScript', false],
    ['node', 'JavaScript', undefined],
    ['python', 'Python', true],
    ['python', 'Python', false],
  ] as const) {
    assert.throws(
      () =>
        recognizedCommands(root, [], adapter, [
          {
            folder: '.',
            preset: presetOf(rootTitle, {
              commands: [sampleCommand],
              environment: [],
              notes: ['Must never swallow refusal.'],
              ...(keepAdapter === undefined ? {} : { keepAdapter }),
            }),
          },
          { folder: 'api', preset: presetOf('PHP', 'Found unstartable PHP tests.') },
          { folder: 'core', preset: presetOf('.NET', 'Cannot resolve TargetFrameworks.') },
        ]),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        error.code === 'stack_unsupported' &&
        /Found PHP in "api"\. Found unstartable PHP tests\./u.test(error.message) &&
        /Found \.NET in "core"\. Cannot resolve TargetFrameworks\./u.test(error.message),
      `${adapter} root (keepAdapter=${String(keepAdapter)}) does not swallow refusals`,
    );
  }
});

test('the CMake project of a library of headers is found in its test folder', async (t) => {
  const TESTS = 'project(shop_tests CXX)\nenable_testing()\nadd_test(NAME sum COMMAND sum)\n';
  const library = { 'include/shop.hpp': '', 'test/CMakeLists.txt': TESTS };
  const commandsOf = async (files: Files) => {
    const { exit, answer } = await decideProject(t, files).init();
    assert.equal(exit, EXIT.passed);
    return answer.commands?.map(({ name, cwd }: { name: string; cwd?: string }) => [name, cwd]);
  };
  assert.deepEqual(await commandsOf(library), [['ctest', 'test']]);
  const plural = { 'include/shop.hpp': '', 'tests/CMakeLists.txt': TESTS };
  assert.deepEqual(await commandsOf(plural), [['ctest', 'tests']]);
  const both = [
    ['ctest', 'test'],
    ['javascript', undefined],
  ];
  assert.deepEqual(await commandsOf({ ...NODE, ...library }), both);
  assert.deepEqual(await commandsOf({ ...NODE, ...plural }), [['ctest', 'tests'], both[1]]);
  // With a project above it the folder belongs to that one.
  const above = 'project(shop CXX)\nenable_testing()\nadd_subdirectory(test)\n';
  assert.deepEqual(await commandsOf({ ...library, 'CMakeLists.txt': above }), [
    ['ctest', undefined],
  ]);
  // One in an example is a project elsewhere as well.
  const example = { ...NODE, ...library, 'examples/CMakeLists.txt': TESTS };
  assert.equal(await commandsOf(example), undefined);
  // A file without a test there changes nothing.
  const sample = { 'test/CMakeLists.txt': 'project(sample CXX)\n' };
  assert.equal(await commandsOf({ ...NODE, ...sample }), undefined);
});

test('V1.114 Rule 1: a smaller refused side technology goes to notRun while larger refused parts refuse with all projects listed largest-first', async (t) => {
  // fzf shape: Go main suite (2 test files) beside a smaller refused Ruby side suite (1 test file) -> exit 0 + Ruby in notRun.
  const fzfWorld = project(t, {
    'go.mod': 'module example.com/fzf\n',
    'pkg/a_test.go': 'package pkg\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'pkg/b_test.go': 'package pkg\nimport "testing"\nfunc TestB(t *testing.T) {}\n',
    Gemfile: 'source "https://rubygems.org"\n',
    'test/test_go.rb': 'require "minitest/autorun"\n',
  });
  const fzfRes = await fzfWorld.init();
  assert.equal(fzfRes.exit, EXIT.passed, JSON.stringify(fzfRes.answer));
  assert.equal(fzfRes.answer.stack, 'command');
  assert.deepEqual(
    fzfRes.answer.commands.map((c: { tool: string }) => c.tool),
    ['go'],
  );
  assert.equal(fzfRes.answer.notRun?.length, 1);
  assert.equal(fzfRes.answer.notRun[0].technology, 'Ruby');
  assert.equal(fzfRes.answer.notRun[0].folder, '.');
  assert.equal(fzfRes.answer.notRun[0].file, 'Gemfile');
  assert.match(fzfRes.answer.notRun[0].reason, /could not be configured automatically:/u);
  assert.match(fzfWorld.shown.join('\n'), /Ruby tests in "\." do not run: "Gemfile"/u);

  // Kept root Node adapter (2 tests) + smaller refused Ruby side folder (1 test) -> keeps Node adapter & names Ruby in notRun.
  const keptNodeWorld = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/one.test.js': '',
    'test/two.test.js': '',
    'apps/ruby-sdk/Gemfile': 'source "https://rubygems.org"\n',
    'apps/ruby-sdk/test/sdk_test.rb': 'require "minitest/autorun"\n',
  });
  const keptRes = await keptNodeWorld.init();
  assert.equal(keptRes.exit, EXIT.passed, JSON.stringify(keptRes.answer));
  assert.equal(keptRes.answer.stack, 'node');
  assert.equal(keptRes.answer.notRun?.length, 1);
  assert.equal(keptRes.answer.notRun[0].folder, 'apps/ruby-sdk');
  assert.equal(keptRes.answer.notRun[0].file, 'apps/ruby-sdk/Gemfile');

  // Equal test file count (1 covered == 1 refused): Rule 1 ("at least as many") continues with exit 0 + notRun.
  const equalWorld = decideProject(t, {
    'go.mod': 'module example.com/eq\n',
    'a_test.go': 'package eq\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'side/Gemfile': 'source "https://rubygems.org"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
  });
  const equalRes = await equalWorld.init();
  assert.equal(equalRes.exit, EXIT.passed, JSON.stringify(equalRes.answer));
  assert.equal(equalRes.answer.notRun?.length, 1);

  // Refused part holds MORE test files than covered part (1 covered < 2 refused): refuses cleanly naming the refused part.
  const biggerRefused = project(t, {
    'go.mod': 'module example.com/small\n',
    'a_test.go': 'package small\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'main-ruby/Gemfile': 'source "https://rubygems.org"\n',
    'main-ruby/test/one_test.rb': 'require "minitest/autorun"\n',
    'main-ruby/test/two_test.rb': 'require "minitest/autorun"\n',
  });
  const biggerRes = await biggerRefused.init();
  assert.equal(biggerRes.exit, EXIT.refused);
  assert.equal(biggerRes.answer.refusal, 'stack_unsupported');
  assert.match(biggerRes.answer.message, /Found Ruby in "main-ruby"\./u);
  assert.ok(biggerRefused.untouched());

  // Five refused C/C++ projects + N3 Python: EVERY refusal is shown (no 3-project cap),
  // ordered largest-first (4, 4, 3, 2, 1, 1) preserving discovery order on ties (`b` before `d`, `a` before `e`).
  const refusedFiles: Record<string, string> = {};
  const counts: readonly [string, number][] = [
    ['a', 1],
    ['b', 4],
    ['c', 2],
    ['d', 4],
    ['e', 1],
  ];
  for (const [name, count] of counts) {
    refusedFiles[`${name}/CMakeLists.txt`] = 'cmake_minimum_required(VERSION 3.21)\nproject(x)\n';
    for (let i = 1; i <= count; i++) refusedFiles[`${name}/t${i}_test.cpp`] = 'int main() {}\n';
  }
  for (let i = 1; i <= 3; i++)
    refusedFiles[`py-untracked/tests/test_u${i}.py`] = 'def test_u(): pass\n';
  const refusedWorld = project(t, refusedFiles);
  const refused = await refusedWorld.init();
  assert.equal(refused.exit, EXIT.refused);
  assert.equal(refused.answer.refusal, 'stack_unsupported');
  assert.ok(refusedWorld.untouched());
  const expectedOrder = [
    'Found C or C++ in "b".',
    'Found C or C++ in "d".',
    'Found Python tests without a project file in "py-untracked"',
    'Found C or C++ in "c".',
    'Found C or C++ in "a".',
    'Found C or C++ in "e".',
  ];
  let lastIndex = -1;
  for (const marker of expectedOrder) {
    const idx = refused.answer.message.indexOf(marker);
    assert.ok(idx > lastIndex, `expected "${marker}" in order: ${refused.answer.message}`);
    lastIndex = idx;
  }
  assert.doesNotMatch(refused.answer.message, /more projects? could not be configured/u);

  // Covered project with 0 test files alongside a refused project still refuses without writing files.
  const zeroCovered = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'side/Gemfile': 'source "https://rubygems.org"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
  });
  const zeroCovRes = await zeroCovered.init();
  assert.equal(zeroCovRes.exit, EXIT.refused);
  assert.equal(zeroCovRes.answer.refusal, 'stack_unsupported');
  assert.ok(zeroCovered.untouched());

  // Exact tie: 2 covered Go tests == 1 refused Ruby preset test + 1 markerless N3 Python test -> exit 0 + both in notRun without duplicates.
  const combinedTie = project(t, {
    'go.mod': 'module example.com/tie\n',
    'pkg/a_test.go': 'package pkg\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'pkg/b_test.go': 'package pkg\nimport "testing"\nfunc TestB(t *testing.T) {}\n',
    'side-rb/Gemfile': 'source "https://rubygems.org"\n',
    'side-rb/test/rb_test.rb': 'require "minitest/autorun"\n',
    'py-side/tests/test_py.py': 'def test_py(): pass\n',
    'py-side/tests/helpers.py': 'X = 1\n',
    'py-side/tests/conftest.py': 'Y = 2\n',
    'py-side/tests/__init__.py': '',
  });
  const combinedTieRes = await combinedTie.init();
  assert.equal(combinedTieRes.exit, EXIT.passed, JSON.stringify(combinedTieRes.answer));
  assert.equal(combinedTieRes.answer.notRun?.length, 2);
  assert.deepEqual(
    combinedTieRes.answer.notRun.map((entry: { technology: string; folder: string }) => [
      entry.technology,
      entry.folder,
    ]),
    [
      ['Ruby', 'side-rb'],
      ['Python', 'py-side'],
    ],
  );
  // Adding one more real markerless Python test tips the balance (2 covered < 3 refused) -> refuses.
  const combinedTip = decideProject(t, {
    'go.mod': 'module example.com/tie\n',
    'pkg/a_test.go': 'package pkg\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'pkg/b_test.go': 'package pkg\nimport "testing"\nfunc TestB(t *testing.T) {}\n',
    'side-rb/Gemfile': 'source "https://rubygems.org"\n',
    'side-rb/test/rb_test.rb': 'require "minitest/autorun"\n',
    'py-side/tests/test_py1.py': 'def test_1(): pass\n',
    'py-side/tests/test_py2.py': 'def test_2(): pass\n',
  });
  const combinedTipRes = await combinedTip.init();
  assert.equal(combinedTipRes.exit, EXIT.refused);
  assert.equal(combinedTipRes.answer.refusal, 'stack_unsupported');

  // V1.114 N3 (FradSer/dotclaude shape): Python test folders without a project manifest are counted
  // under Rule 1 — refusing largest-first when they outnumber configured tests, or listed in notRun
  // when a larger main suite dominates.
  const dotclaude = project(t, {
    'git/requirements.txt': 'pytest==9.0.0\n',
    'git/tests/test_git.py': 'def test_git():\n    assert True\n',
    'plugin-a/tests/test_a1.py': 'def test_a1():\n    assert True\n',
    'plugin-b/tests/test_b1.py': 'def test_b1():\n    assert True\n',
    'plugin-b/tests/test_b2.py': 'def test_b2():\n    assert True\n',
  });
  const dotRes = await dotclaude.init();
  assert.equal(dotRes.exit, EXIT.refused);
  assert.equal(dotRes.answer.refusal, 'stack_unsupported');
  assert.match(dotRes.answer.message, /Found Python tests without a project file in "plugin-b"/u);
  assert.match(dotRes.answer.message, /Found Python tests without a project file in "plugin-a"/u);
  assert.ok(
    dotRes.answer.message.indexOf('"plugin-b"') < dotRes.answer.message.indexOf('"plugin-a"'),
    `expected larger markerless folder plugin-b first: ${dotRes.answer.message}`,
  );

  const sideMarkerlessPy = project(t, {
    'go.mod': 'module example.com/app\n',
    'pkg/a_test.go': 'package pkg\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'pkg/b_test.go': 'package pkg\nimport "testing"\nfunc TestB(t *testing.T) {}\n',
    'scripts/test_release.py': 'def test_rel():\n    assert True\n',
  });
  const sidePyRes = await sideMarkerlessPy.init();
  assert.equal(sidePyRes.exit, EXIT.passed, JSON.stringify(sidePyRes.answer));
  assert.equal(sidePyRes.answer.notRun?.length, 1);
  assert.equal(sidePyRes.answer.notRun[0].technology, 'Python');
  assert.equal(sidePyRes.answer.notRun[0].folder, 'scripts');
  assert.equal(sidePyRes.answer.notRun[0].file, 'scripts/test_release.py');

  // V1.114a: deps/ is passed over like vendor/, and Bazel has its own entry rather than "C or C++".
  const depsPassedOver = decideProject(t, {
    'go.mod': 'module example.com/node-like\n',
    'pkg/a_test.go': 'package pkg\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'deps/v8/CMakeLists.txt': 'project(v8)\n',
    'deps/v8/test_v8.cc': 'int main() { return 0; }\n',
  });
  const depsRes = await depsPassedOver.init();
  assert.equal(depsRes.exit, EXIT.passed, JSON.stringify(depsRes.answer));
  assert.equal(depsRes.answer.notRun, undefined);

  const bazelOnly = decideProject(t, {
    'MODULE.bazel': 'module(name = "demo")\n',
    'java/BUILD': 'java_test(name = "smoke")\n',
  });
  const bazelRes = await bazelOnly.init();
  assert.equal(bazelRes.exit, EXIT.refused);
  assert.equal(bazelRes.answer.refusal, 'stack_unsupported');
  assert.match(bazelRes.answer.message, /^Found Bazel in the repository root\./u);
  assert.doesNotMatch(bazelRes.answer.message, /C or C\+\+/u);
  assert.match(bazelRes.answer.message, /bazel-testlogs/u);
  assert.match(bazelRes.answer.message, /\.\/test\.sh \{reports\}/u);

  const bazelBuildBazel = decideProject(t, {
    'WORKSPACE.bazel': '',
    'shop/BUILD.bazel': 'shop_cc_test(name = "calc")\n',
  });
  const bazelBuildRes = await bazelBuildBazel.init();
  assert.equal(bazelBuildRes.exit, EXIT.refused);
  assert.equal(bazelBuildRes.answer.refusal, 'stack_unsupported');
  assert.match(bazelBuildRes.answer.message, /^Found Bazel in the repository root\./u);
  assert.match(bazelBuildRes.answer.message, /bazel-testlogs/u);
  assert.match(bazelBuildRes.answer.message, /\.\/test\.sh \{reports\}/u);

  // Dart or Flutter title matches Rule 1 test counting (`*_test.dart` only, ignoring `test/helper.dart`).
  const dartRefusingPreset: Preset = {
    title: 'Dart or Flutter',
    markers: ['pubspec.yaml'],
    commands: () => 'Use a junitreport wrapper.',
  };
  const goSinglePreset: Preset = {
    title: 'Go',
    markers: ['go.mod'],
    commands: () => ({
      commands: [
        {
          name: 'go-test',
          tool: 'go',
          args: ['test', './...'],
          format: 'junit-xml',
          reports: [{ files: '{reports}/go.xml' }],
        },
      ],
      environment: [],
    }),
  };
  const dartHelperRepo = project(t, {
    'go.mod': 'module example.com/small\n',
    'a_test.go': 'package small\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'mobile/pubspec.yaml': 'name: mobile\n',
    'mobile/test/a_test.dart': 'void main() {}\n',
    'mobile/test/helper.dart': 'String helper() => "x";\n',
  });
  const dartTiePaths = [
    'go.mod',
    'a_test.go',
    'mobile/pubspec.yaml',
    'mobile/test/a_test.dart',
    'mobile/test/helper.dart',
  ];
  const dartTie = recognizedCommands(dartHelperRepo.folder, dartTiePaths, null, [
    { folder: '.', preset: goSinglePreset },
    { folder: 'mobile', preset: dartRefusingPreset },
  ]);
  assert.equal(dartTie.setup?.commands.length, 1);
  assert.equal(dartTie.notRun?.length, 1);
  assert.equal(dartTie.notRun?.[0]?.technology, 'Dart or Flutter');
  assert.throws(
    () =>
      recognizedCommands(
        dartHelperRepo.folder,
        [...dartTiePaths, 'mobile/test/b_test.dart'],
        null,
        [
          { folder: '.', preset: goSinglePreset },
          { folder: 'mobile', preset: dartRefusingPreset },
        ],
      ),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'stack_unsupported' &&
      /Found Dart or Flutter in "mobile"\./u.test(error.message),
  );

  // Bazel markers belong ONLY to the Bazel preset entry, never to C or C++.
  const bazelPreset = registeredPresets.find((entry) => entry.title === 'Bazel');
  assert.ok(bazelPreset);
  assert.deepEqual([...bazelPreset.markers].sort(), [
    'MODULE.bazel',
    'WORKSPACE',
    'WORKSPACE.bazel',
  ]);
  for (const marker of ['MODULE.bazel', 'WORKSPACE', 'WORKSPACE.bazel']) {
    assert.equal(
      cppPreset.markers.includes(marker),
      false,
      `cpp.markers must not include ${marker}`,
    );
  }

  for (const marker of ['MODULE.bazel', 'WORKSPACE', 'WORKSPACE.bazel'] as const) {
    const bazelEmpty = project(t, {
      [marker]: '',
      'BUILD.bazel': 'cc_library(name = "lib")\n',
    });
    const bazelEmptyRes = await bazelEmpty.init();
    assert.equal(bazelEmptyRes.exit, EXIT.refused, marker);
    assert.equal(bazelEmptyRes.answer.refusal, 'stack_unknown', marker);
    assert.match(
      bazelEmptyRes.answer.message,
      /Found Bazel in the repository root, but no test/u,
      marker,
    );
    assert.doesNotMatch(bazelEmptyRes.answer.message, /C or C\+\+/u, marker);
  }

  // Mixed Bazel + nested CMake resolves through separate presets and Rule 1.
  const cmakeLarger = decideProject(t, {
    'MODULE.bazel': 'module(name = "demo")\n',
    'java/BUILD': 'java_test(name = "smoke")\n',
    'cpp/CMakeLists.txt':
      'cmake_minimum_required(VERSION 3.21)\nproject(app CXX)\nenable_testing()\nadd_test(NAME a COMMAND a)\n',
    'cpp/a_test.cpp': 'int main() {}\n',
    'cpp/b_test.cpp': 'int main() {}\n',
  });
  const cmakeLargerRes = await cmakeLarger.init();
  assert.equal(cmakeLargerRes.exit, EXIT.passed, JSON.stringify(cmakeLargerRes.answer));
  assert.deepEqual(
    cmakeLarger.stack().commands!.map((c) => c.cwd),
    ['cpp'],
  );
  assert.equal(cmakeLargerRes.answer.notRun?.[0]?.technology, 'Bazel');

  const bazelLarger = decideProject(t, {
    'MODULE.bazel': 'module(name = "demo")\n',
    'a/BUILD': 'cc_test(name = "t1")\n',
    'b/BUILD': 'cc_test(name = "t2")\n',
    'cpp/CMakeLists.txt':
      'cmake_minimum_required(VERSION 3.21)\nproject(app CXX)\nenable_testing()\nadd_test(NAME a COMMAND a)\n',
    'cpp/a_test.cpp': 'int main() {}\n',
  });
  const bazelLargerRes = await bazelLarger.init();
  assert.equal(bazelLargerRes.exit, EXIT.refused);
  assert.equal(bazelLargerRes.answer.refusal, 'stack_unsupported');
  assert.match(bazelLargerRes.answer.message, /Found Bazel in the repository root\./u);

  // Codex 2 Major 1: helper modules inside tests/ never tip Rule 1 (1 real test + helper vs 2 Ruby
  // tests still refuses), while a second real test file (2 vs 2) passes; preset-reported testFiles
  // wins over generic filename heuristics.
  const helperNotATest = decideProject(t, {
    'pytest.ini': '[pytest]\n',
    'tests/test_x.py': 'def test_x():\n    assert True\n',
    'tests/helpers.py': 'import unittest.mock\n',
    'side/Gemfile': 'gem "minitest"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
    'side/test/b_test.rb': 'require "minitest/autorun"\n',
  });
  const helperRes = await helperNotATest.init();
  assert.equal(helperRes.exit, EXIT.refused, JSON.stringify(helperRes.answer));
  assert.equal(helperRes.answer.refusal, 'stack_unsupported');
  assert.match(helperRes.answer.message, /Found Ruby in "side"\./u);

  const twoRealTests = decideProject(t, {
    'pytest.ini': '[pytest]\n',
    'tests/test_x.py': 'def test_x():\n    assert True\n',
    'tests/test_y.py': 'def test_y():\n    assert True\n',
    'tests/helpers.py': 'import unittest.mock\n',
    'side/Gemfile': 'gem "minitest"\n',
    'side/test/a_test.rb': 'require "minitest/autorun"\n',
    'side/test/b_test.rb': 'require "minitest/autorun"\n',
  });
  const twoRealRes = await twoRealTests.init();
  assert.equal(twoRealRes.exit, EXIT.passed, JSON.stringify(twoRealRes.answer));
  assert.equal(twoRealRes.answer.notRun?.length, 1);

  const customPreset = (count: number) => ({
    title: 'Python',
    markers: ['pytest.ini'],
    commands: () => ({ commands: [pythonCommand], environment: [], testFiles: count }),
  });
  const rubyRefused = {
    title: 'Ruby',
    markers: ['Gemfile'],
    commands: () => 'Found Minitest tests.',
  };
  const customPaths = [
    'pytest.ini',
    'check_a.py',
    'check_b.py',
    'side/Gemfile',
    'side/test/a_test.rb',
    'side/test/b_test.rb',
  ];
  const presetTied = recognizedCommands('.', customPaths, null, [
    { preset: customPreset(2), folder: '.' },
    { preset: rubyRefused, folder: 'side' },
  ]);
  assert.equal(presetTied.setup?.commands.length, 1);
  assert.equal(presetTied.notRun?.length, 1);
  assert.throws(
    () =>
      recognizedCommands('.', customPaths, null, [
        { preset: customPreset(1), folder: '.' },
        { preset: rubyRefused, folder: 'side' },
      ]),
    /Found Ruby in "side"\./u,
  );
  // Explicit testFiles: 0 overrides filename heuristics even when test_*.py files are present.
  assert.throws(
    () =>
      recognizedCommands(
        '.',
        ['pytest.ini', 'tests/test_a.py', 'tests/test_b.py', 'side/Gemfile', 'side/test/a_test.rb'],
        null,
        [
          { preset: customPreset(0), folder: '.' },
          { preset: rubyRefused, folder: 'side' },
        ],
      ),
    /Found Ruby in "side"\./u,
  );

  // R6: refused project file fallback picks first sorted direct marker, or folder when no direct marker exists.
  const multiMarkerRefused = {
    title: 'Ruby',
    markers: ['z.cfg', 'a.cfg'],
    commands: () => 'Found unsupported suite.',
  };
  const twoMarkers = recognizedCommands(
    '.',
    ['pytest.ini', 'side/z.cfg', 'side/a.cfg', 'side/test/a_test.rb'],
    null,
    [
      { preset: customPreset(2), folder: '.' },
      { preset: multiMarkerRefused, folder: 'side' },
    ],
  );
  assert.equal(twoMarkers.notRun?.[0]?.file, 'side/a.cfg');
  const noDirectMarker = recognizedCommands('.', ['pytest.ini', 'side/test/a_test.rb'], null, [
    { preset: customPreset(2), folder: '.' },
    { preset: multiMarkerRefused, folder: 'side' },
  ]);
  assert.equal(noDirectMarker.notRun?.[0]?.file, 'side');
});

test('init tailors the 64-command hint to the technology', async (t) => {
  // 64 Go modules succeed with valid schema-v10 configuration; 65 refuse naming Go and 65/64.
  const go64Files: Record<string, string> = {};
  for (let i = 1; i <= 64; i++) {
    const mod = `mod-${String(i).padStart(2, '0')}`;
    go64Files[`${mod}/go.mod`] = `module example.com/${mod}\ngo 1.22\n`;
    go64Files[`${mod}/a_test.go`] = 'package a\nimport "testing"\nfunc TestA(t *testing.T) {}\n';
  }
  const go64World = project(t, go64Files);
  const ok64 = await go64World.init();
  assert.equal(ok64.exit, EXIT.passed, JSON.stringify(ok64.answer));
  assert.equal(go64World.stack().commands!.length, 64);
  assert.doesNotThrow(() => parseConfig(go64World.read()));

  // Explicit CLI --test-command/--test-reports pairs also accept 64 and refuse 65 without writing files.
  const cliArgs = (count: number) =>
    Array.from({ length: count }, (_, i) => [
      '--test-command',
      `tool run --out={reports}/r-${i + 1}.xml`,
      '--test-reports',
      `{reports}/r-${i + 1}.xml`,
    ]).flat();
  const cli64 = project(t, { 'README.md': 'demo\n' });
  assert.equal((await cli64.init(...cliArgs(64))).exit, EXIT.passed);
  assert.equal(cli64.stack().commands!.length, 64);
  const cli65 = project(t, { 'README.md': 'demo\n' });
  const cli65Res = await cli65.init(...cliArgs(65));
  assert.equal(cli65Res.exit, EXIT.refused);
  assert.ok(cli65.untouched());

  // 65 Go modules: refusal names Go and shows a go test example rather than Maven.
  const goFiles: Record<string, string> = {};
  for (let i = 1; i <= 65; i++) {
    const mod = `mod-${String(i).padStart(2, '0')}`;
    goFiles[`${mod}/go.mod`] = `module example.com/${mod}\ngo 1.22\n`;
    goFiles[`${mod}/a_test.go`] = 'package a\nimport "testing"\nfunc TestA(t *testing.T) {}\n';
  }
  const goWorld = project(t, goFiles);
  const tooMany = await goWorld.init();
  assert.equal(tooMany.exit, EXIT.refused);
  assert.equal(tooMany.answer.refusal, 'stack_unsupported');
  assert.match(tooMany.answer.message, /Found 65 Go test commands, and Temrax runs at most 64/u);
  assert.match(tooMany.answer.message, /go test -json/u);
  assert.doesNotMatch(tooMany.answer.message, /\bmvn\b/u);

  // 65 .NET test projects: refusal uses default TRX filenames so multi-project solutions do not overwrite one file.
  const csproj =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" /><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>\n';
  const dotnetFiles: Record<string, string> = {};
  for (let i = 1; i <= 65; i++) {
    const proj = `Proj${String(i).padStart(2, '0')}`;
    dotnetFiles[`${proj}/${proj}.csproj`] = csproj;
    dotnetFiles[`${proj}/UnitTest1.cs`] = 'public class UnitTest1 {}\n';
  }
  const dotnetWorld = project(t, dotnetFiles);
  const tooManyDotnet = await dotnetWorld.init();
  assert.equal(tooManyDotnet.exit, EXIT.refused);
  assert.equal(tooManyDotnet.answer.refusal, 'stack_unsupported');
  assert.match(tooManyDotnet.answer.message, /--logger trx"/u);
  assert.match(tooManyDotnet.answer.message, /\{reports\}\/\*\*\/\*\.trx/u);
  assert.doesNotMatch(tooManyDotnet.answer.message, /LogFileName=tests\.trx/u);
});

test('Enterprise init preserves a reformatted command configuration on the default branch', async (t) => {
  const world = project(t, NODE);
  const server = 'code.example.org';
  git(world.folder, ['remote', 'add', 'origin', 'https://' + server + '/toy/app.git']);
  const first = await world.init(
    '--github-host',
    server,
    '--test-command',
    'make test',
    '--test-reports',
    'out/*.xml',
  );
  assert.equal(first.exit, EXIT.passed, first.answer.message);
  const compact =
    JSON.stringify(JSON.parse(world.read()), null, 4).replaceAll('\n', '\r\n') + '\r\n';
  commitAll(world.folder, { 'temrax.config.json': compact });
  const second = await world.init();
  assert.equal(second.exit, EXIT.passed, second.answer.message);
  assert.equal(world.read(), compact);
});

test('init upgrades untouched 1.0.0 config on LF/CRLF without conflict and keeps user-edited config refused', async (t) => {
  // 1. Java project previously initialized with 1.0.0 default v7 config (both LF and CRLF) upgrades to v10.
  for (const eol of ['\n', '\r\n'] as const) {
    const world = project(t, {
      'pom.xml': '<project/>',
      'src/test/java/AppTest.java': 'class AppTest {}\n',
      'temrax.config.json': NODE_BEFORE.replaceAll('\n', eol),
    });
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(answer.stack, 'command');
    assert.equal(JSON.parse(world.read()).schemaVersion, 10);
    assert.ok(answer.changed.includes('temrax.config.json'));
    assert.ok(answer.extended.includes('temrax.config.json'));
    const again = await world.init();
    assert.equal(again.exit, EXIT.passed);
    assert.deepEqual(again.answer.changed, []);
    assert.equal(again.answer.message, 'Already set up.');
  }

  // 2. Node+Jest project previously initialized with 1.0.0 default v7 config in CRLF keeps v7 without conflict.
  const nodeJest = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'app.test.js': 'test("ok", () => expect(1).toBe(1));\n',
    'temrax.config.json': NODE_BEFORE.replaceAll('\n', '\r\n'),
  });
  const kept = await nodeJest.init();
  assert.equal(kept.exit, EXIT.passed, JSON.stringify(kept.answer));
  assert.equal(kept.answer.stack, 'node');
  assert.equal(nodeJest.read(), NODE_BEFORE.replaceAll('\n', '\r\n'));

  // 3. Hand-edited temrax.config.json is still refused with init_conflict.
  const custom =
    JSON.stringify(
      { ...JSON.parse(NODE_BEFORE), observation: { collectAfterDelivery: false } },
      null,
      2,
    ) + '\n';
  const edited = project(t, {
    'pom.xml': '<project/>',
    'src/test/java/AppTest.java': 'class AppTest {}\n',
    'temrax.config.json': custom,
  });
  const refused = await edited.init();
  assert.equal(refused.exit, EXIT.refused);
  assert.equal(refused.answer.refusal, 'init_conflict');
  assert.match(refused.answer.message, /temrax\.config\.json/u);
  assert.equal(edited.read(), custom);
});

test('init gives language-specific no-test hints and a general unknown-project hint without Maven', async (t) => {
  // Go project without tests: Go example, never Maven.
  const goEmpty = project(t, {
    'go.mod': 'module example.com/app\ngo 1.22\n',
    'main.go': 'package main\n',
  });
  const goRes = await goEmpty.init();
  assert.equal(goRes.exit, EXIT.refused);
  assert.equal(goRes.answer.refusal, 'stack_unknown');
  assert.match(goRes.answer.message, /Found Go in the repository root, but no test/u);
  assert.match(goRes.answer.message, /Add a test and run "temrax init" again/u);
  assert.match(goRes.answer.message, /go test -json/u);
  assert.doesNotMatch(goRes.answer.message, /\bmvn\b/u);

  // Unknown language (Zig): general --test-command / --test-reports form, never Maven.
  const zig = project(t, {
    'build.zig': 'pub fn build() void {}\n',
    'src/main.zig': 'test "ok" {}\n',
  });
  const zigRes = await zig.init();
  assert.equal(zigRes.exit, EXIT.refused);
  assert.equal(zigRes.answer.refusal, 'stack_unknown');
  assert.match(zigRes.answer.message, /Temrax recognizes no project here\./u);
  assert.match(zigRes.answer.message, /--test-command.*JUnit XML.*--test-reports/u);
  assert.doesNotMatch(zigRes.answer.message, /\bmvn\b|<command>|<path/u);
});

test('init prints preset notes to the terminal for both kept-adapter and command-stack setups without changing config', async (t) => {
  for (const [label, setupResult, notCovered, preSetUp] of [
    ['kept adapter', null, [], false],
    ['kept adapter beside sibling', null, [{ technology: 'Go', folder: 'service' }], true],
    ['command stack', { commands: [pythonCommand], environment: [] }, [], false],
  ] as const) {
    const { root, host: plain, lines } = makeHost(t);
    const dir = join(root, 'init-notes-' + label.replaceAll(' ', '-'));
    mkdirSync(dir);
    git(dir, ['init', '--quiet', '--initial-branch', 'main']);
    commitAll(dir, {
      'pyproject.toml': '[project]\nname = "demo"\n',
      'tests/test_ok.py': 'def test_ok():\n    assert True\n',
      ...(preSetUp ? { 'temrax.config.json': PYTHON_BEFORE } : {}),
    });
    const shown: string[] = [];
    const terminalHost = {
      ...plain,
      terminal: () => ({
        show: (text: string) => void shown.push(text),
        ask: async () => assert.fail('setup never prompts'),
      }),
    };
    const exit = await init(['--repository', dir], terminalHost, () => ({
      setup: setupResult,
      notCovered,
      notes: [`Preset note for ${label}.`],
      notRun: [],
    }));
    assert.equal(exit, EXIT.passed, label);
    const stdoutJson = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
    assert.equal('notes' in stdoutJson, false, `${label}: stdout JSON must not include notes`);
    const configText = readFileSync(join(dir, 'temrax.config.json'), 'utf8');
    const parsedConfig = JSON.parse(configText) as Record<string, unknown>;
    assert.equal('notes' in parsedConfig, false, `${label}: config must not include notes`);
    assert.doesNotThrow(() => resolveConfig({ project: configText }), label);
    if (setupResult === null) {
      assert.equal(
        configText,
        PYTHON_BEFORE,
        `${label}: v7 config must stay byte-for-byte unchanged`,
      );
    }
    assert.ok(
      shown.some((text) => text.includes(`Preset note for ${label}.`)),
      `expected init to print preset note for ${label}, got: ${shown.join('\n')}`,
    );
    if (notCovered.length > 0) {
      assert.ok(
        shown.some((text) => text.includes('service')),
        `expected notCovered sibling note alongside preset note, got: ${shown.join('\n')}`,
      );
    }
  }

  // N4 end-to-end without stubbing recognized(): real .NET MTP preset emits a setup note via init on every OS.
  const dotnetMtp = project(t, {
    'global.json': '{"test":{"runner":"Microsoft.Testing.Platform"}}\n',
    'Directory.Build.props':
      '<Project><PropertyGroup><EnableNUnitRunner>true</EnableNUnitRunner></PropertyGroup></Project>\n',
    'tests/UnitTests/UnitTests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="NUnit" Version="4.3.2" /><PackageReference Include="Microsoft.Testing.Extensions.TrxReport" Version="1.6.3" /></ItemGroup></Project>\n',
    'tests/UnitTests/UnitTest1.cs': 'public class UnitTest1 {}\n',
  });
  const dotnetMtpRes = await dotnetMtp.init();
  assert.equal(dotnetMtpRes.exit, EXIT.passed, JSON.stringify(dotnetMtpRes.answer));
  assert.deepEqual(dotnetMtpRes.answer.notes, [
    'Microsoft.Testing.Platform runs via `dotnet test --project` can leave MSBuild worker nodes alive on .NET 10+; set `MSBUILDDISABLENODEREUSE=1` (and `DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER=1`) in your environment if a verification waits after tests finish.',
    'In each new worktree and after package changes, run `dotnet restore ./tests/UnitTests/UnitTests.csproj` before testing.',
  ]);
  assert.equal('notes' in (JSON.parse(dotnetMtp.read()) as Record<string, unknown>), false);
  assert.match(dotnetMtp.shown.join('\n'), /MSBUILDDISABLENODEREUSE=1/u);
});

test('init passes over .github/ helper scripts and manifests for every stack', async (t) => {
  // Real Stirling-PDF shape: Java project alongside .github/scripts/package.json and other helpers.
  const javaWithGithub = project(t, {
    'pom.xml': '<project/>',
    'src/test/java/AppTest.java': 'class AppTest {}\n',
    '.github/scripts/package.json': JSON.stringify({
      scripts: { test: 'mocha' },
      devDependencies: { mocha: '11.0.0' },
    }),
    '.github/actions/check/go.mod': 'module example.com/gh\n',
    '.github/actions/check/check_test.go': 'package check\nfunc TestCheck(t *testing.T) {}\n',
    '.github/tools/Check.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="TUnit" /></ItemGroup></Project>',
  });
  const javaRes = await javaWithGithub.init();
  assert.equal(javaRes.exit, EXIT.passed, JSON.stringify(javaRes.answer));
  assert.deepEqual(
    javaWithGithub.stack().commands!.map((c) => c.tool),
    ['mvn'],
  );

  // Root JavaScript project with a nested helper package under .github/ keeps setup green.
  const jsWithGithub = project(t, {
    ...NODE,
    '.github/actions/release/package.json': JSON.stringify({
      scripts: { test: 'mocha' },
      devDependencies: { mocha: '11.0.0' },
    }),
  });
  const jsRes = await jsWithGithub.init();
  assert.equal(jsRes.exit, EXIT.passed, JSON.stringify(jsRes.answer));
  assert.equal(jsWithGithub.read(), NODE_BEFORE);
});

test('init notes Java frontend overlaps and dynamic Gradle settings on one line without false positives', async (t) => {
  // 1. Maven frontend-maven-plugin alongside a JavaScript command (jhipster / spring-boot-admin shape).
  const mavenFrontend = project(t, {
    'pom.xml':
      '<project><build><plugins><plugin><groupId>com.github.eirslett</groupId><artifactId>frontend-maven-plugin</artifactId></plugin></plugins></build></project>',
    'src/test/java/AppTest.java': 'class AppTest {}\n',
    ...NODE,
  });
  const mavenRes = await mavenFrontend.init();
  assert.equal(mavenRes.exit, EXIT.passed, JSON.stringify(mavenRes.answer));
  assert.match(mavenFrontend.shown.join('\n'), /frontend-maven-plugin/u);

  // Negative counterparts: commented frontend-maven-plugin or Maven-only without JS prints no overlap note.
  for (const [label, files] of [
    [
      'commented frontend-maven-plugin',
      {
        'pom.xml': '<project><!-- <artifactId>frontend-maven-plugin</artifactId> --></project>',
        'src/test/java/AppTest.java': 'class AppTest {}\n',
        ...NODE,
      },
    ],
    [
      'Maven without JS command',
      {
        'pom.xml':
          '<project><build><plugins><plugin><artifactId>frontend-maven-plugin</artifactId></plugin></plugins></build></project>',
        'src/test/java/AppTest.java': 'class AppTest {}\n',
      },
    ],
  ] as const) {
    const clean = project(t, files);
    assert.equal((await clean.init()).exit, EXIT.passed, label);
    assert.doesNotMatch(clean.shown.join('\n'), /frontend-maven-plugin/u, label);
  }

  // 2. Gradle module with frontend tasks alongside a JavaScript command (halo-dev/halo shape).
  const gradleFrontend = project(t, {
    'settings.gradle': "rootProject.name = 'halo'\ninclude 'api', 'ui'\n",
    'gradle/libs.versions.toml':
      '[plugins]\nnode = { id = "com.github.node-gradle.node", version = "7.1.0" }\n',
    'api/build.gradle': "plugins { id 'java' }\n",
    'api/src/test/java/ApiTest.java': '@Test void ok() {}\n',
    'ui/build.gradle':
      "plugins { id 'base'; alias(libs.plugins.node) }\ntasks.register('test', PnpmTask) { pnpmCommand = ['run', 'test'] }\n",
    ...moved('ui', NODE),
  });
  const gradleRes = await gradleFrontend.init();
  assert.equal(gradleRes.exit, EXIT.passed, JSON.stringify(gradleRes.answer));
  assert.match(gradleFrontend.shown.join('\n'), /Gradle includes module "ui".*-x :ui:test/u);

  // Negative counterparts: separate frontend folder not built by Gradle, or `apply false` in root build.gradle.kts.
  const gradleSeparate = project(t, {
    'settings.gradle': "include 'api'\n",
    'build.gradle.kts':
      'plugins { id("com.github.node-gradle.node") version "7.1.0" apply false }\n',
    'api/build.gradle': "plugins { id 'java' }\n",
    'api/src/test/java/ApiTest.java': '@Test void ok() {}\n',
    ...moved('ui', NODE),
  });
  assert.equal((await gradleSeparate.init()).exit, EXIT.passed);
  assert.doesNotMatch(gradleSeparate.shown.join('\n'), /frontend tasks/u);

  // 3. Dynamic settings.gradle prints a note naming the unverified modules without excluding them.
  const gradleDynamic = project(t, {
    'settings.gradle': 'file(\'modules\').listFiles().each { include ":${it.name}" }\n',
    'modules/billing/src/test/java/BillingTest.java': '@Test void ok() {}\n',
  });
  const dynRes = await gradleDynamic.init();
  assert.equal(dynRes.exit, EXIT.passed, JSON.stringify(dynRes.answer));
  assert.match(
    gradleDynamic.shown.join('\n'),
    /settings\.gradle.*includes modules dynamically.*"modules\/billing"/u,
  );
  const reports = gradleDynamic.stack().commands![0]!.reports;
  assert.ok(reports !== 'stdout' && !reports[0]!.modules!.includes('!modules/billing'));
});

test('init prints the finished pytest line for a project with Python tests only', async (t) => {
  for (const path of ['test_cart.py', 'tests/cart_test.py']) {
    const world = project(t, { 'cart.py': 'TOTAL = 0\n', [path]: 'def test_ok():\n    pass\n' });
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.refused);
    assert.equal(answer.refusal, 'stack_unknown');
    assert.ok(answer.message.includes(JSON.stringify(path)), answer.message);
    // What it prints is what a person types: the same project takes exactly these words.
    const said = /temrax init (--test-command .+)\.$/u.exec(answer.message)?.[1];
    const words = [...(said ?? '').matchAll(/"([^"]*)"|(\S+)/gu)].map((m) => m[1] ?? m[2]!);
    assert.equal(words.length, 4, answer.message);
    assert.ok(world.untouched());
    const second = await world.init(...words);
    assert.equal(second.exit, EXIT.passed, second.answer.message);
    const [command] = second.answer.commands;
    assert.deepEqual([command.tool, ...command.args].join(' '), words[1]);
  }
  // A name that pytest does not look for is no Python test.
  const plain = project(t, { 'latest.py': 'A = 1\n', 'contest_data.py': 'B = 1\n' });
  assert.match((await plain.init()).answer.message, /--test-command.*--test-reports/u);
});

test('#542 reading faults 1 & 3: covered Node suites keep setting up beside stray Python tests, and markerless Python prints -B -p no:cacheprovider', async (t) => {
  // Fault 1: keep Node and report uncovered spec/*Spec.js separately,
  // with stray markerless Python files named under `notRun` (never refused whole).
  const fault1Cases: readonly Readonly<Record<string, string>>[] = [
    {
      'package.json': JSON.stringify({ name: 'shop', scripts: { test: 'node --test' } }),
      'lib/cart-test.js': 'import test from "node:test"; test("ok", () => {});\n',
      'lib/sum-test.js': 'import test from "node:test"; test("ok", () => {});\n',
      'lib/tax_test.js': 'import test from "node:test"; test("ok", () => {});\n',
      'tools/test_gen.py': 'def test_gen():\n    pass\n',
    },
    {
      'package.json': JSON.stringify({ name: 'shop', scripts: { test: 'node --test' } }),
      'spec/cartSpec.js': 'import test from "node:test"; test("ok", () => {});\n',
      'spec/sumSpec.js': 'import test from "node:test"; test("ok", () => {});\n',
      'ci/test_release.py': 'def test_release():\n    pass\n',
    },
    {
      // Even a custom Node test filename outside heuristic counts keeps the root Node adapter.
      'package.json': JSON.stringify({ name: 'shop', scripts: { test: 'node --test' } }),
      'checks/verify.js': 'import test from "node:test"; test("ok", () => {});\n',
      'tools/test_gen.py': 'def test_gen():\n    pass\n',
    },
  ];
  for (const files of fault1Cases) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(answer.stack, 'node');
    const spec = 'spec/cartSpec.js' in files;
    assert.equal(answer.notRun?.length, spec ? 2 : 1, JSON.stringify(answer.notRun));
    assert.deepEqual(
      answer.notRun.map(
        ({ technology, folder, file }: { technology: string; folder: string; file: string }) => [
          technology,
          folder,
          file,
        ],
      ),
      spec
        ? [
            ['JavaScript', 'spec', 'spec/cartSpec.js'],
            ['Python', 'ci', 'ci/test_release.py'],
          ]
        : [['Python', 'tools', 'tools/test_gen.py']],
    );
    if (spec)
      assert.equal(answer.notRun[0].reason, 'is in "spec" and no configured command runs it');
    assert.equal(
      answer.notRun.at(-1).reason,
      'has Python test files without a Python project file (pyproject.toml, pytest.ini, requirements.txt, or setup.py)',
    );
  }

  // Fault 3: when markerless Python outnumbers another stack, the refusal never prints a bare
  // Python command that drops the covered stack, and any printed Python example uses `-B -p no:cacheprovider`.
  const goAndManyPy = decideProject(t, {
    'go.mod': 'module example.com/app\n\ngo 1.22\n',
    'sum_test.go': 'package app\nimport "testing"\nfunc TestSum(t *testing.T) {}\n',
    'scripts/test_a.py': 'def test_a(): pass\n',
    'scripts/test_b.py': 'def test_b(): pass\n',
  });
  const goPyRes = await goAndManyPy.init();
  assert.equal(goPyRes.exit, EXIT.refused, JSON.stringify(goPyRes.answer));
  assert.doesNotMatch(String(goPyRes.answer.message), /--test-command "python -m pytest/u);
  assert.match(
    String(goPyRes.answer.message),
    /pyproject\.toml, pytest\.ini, requirements\.txt, or setup\.py/u,
  );
});
