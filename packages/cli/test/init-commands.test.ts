// `temrax init` for projects with test commands (`docs/design/test-commands.md`, "Setup"): what the
// presets and the options write, what is refused before a file is written, and that a project with
// only Node or only Python keeps its configuration byte for byte.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { COMMAND_OPTIONS, namedCommands, recognizedCommands } from '../src/commands/setup.ts';
import { cures } from '../src/cures.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import { passedOverProjects } from '../src/passed-over.ts';
import { noPreset, type Preset, type PresetAnswer } from '../src/presets/types.ts';
import { git } from './support/gate-world.ts';
import { commandWorld, commitAll, writeFiles, type Files } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

function project(t: TestContext, files: Files) {
  const shown: string[] = [];
  const { root, host: plain, lines } = makeHost(t);
  const terminal = () => ({
    show: (text: string) => void shown.push(text),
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
    read,
    shown,
    stack: () => evidenceSettings(resolveConfig({ project: read() })).stack,
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], host);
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
  args: ['-m', 'pytest', '-p', 'no:cacheprovider', '--junitxml={reports}/pytest.xml'],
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
        'package.json': JSON.stringify(manifest),
        'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages }),
        'src/sum.test.js': '',
      },
      [],
      cures.notInstalled(['vitest']),
    ],
    [
      'a test tool without a lockfile that nobody installed',
      { 'package.json': JSON.stringify(manifest), 'src/sum.test.js': '' },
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
  for (const [label, files, options, hint] of rows) {
    const world = project(t, files);
    const { exit, answer } = await world.init(...options);
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(answer.hint, hint, label);
    assert.ok(answer.changed.includes('temrax.config.json') && !world.untouched(), label);
    // Run again it finds its own files and says the same.
    assert.equal((await world.init()).answer.hint, hint, label);
    if (hint === undefined || options.length > 0) continue;
    // So does a first verification.
    const first = await world.verify('run');
    assert.equal(first.exit, EXIT.domainBlocked, label);
    assert.equal(first.line.hint ?? first.line.detail?.hint, hint, JSON.stringify(first.line));
    if (label !== 'a test tool that is not installed') continue;
    // Planning alone cannot list the tests of such a tool, either.
    const { line } = await world.verify('plan');
    assert.deepEqual([line.stage, line.hint], ['inventory', cures.notListed]);
  }
  // A runner without a preset is refused before anything is written, so the project can be set up
  // at once with the command that the message asks for.
  const other = project(t, { ...NODE, ...script('mocha') });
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
  for (const files of [{ 'notes.txt': '' }, moved('web', { 'package.json': '{}' })]) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.refused);
    assert.equal(answer.refusal, 'stack_unknown');
    assert.match(answer.message, /--test-command/u);
    assert.ok(world.untouched());
  }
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
  // A refused second technology is never swallowed by a root Node or Python adapter.
  for (const [label, rootFiles] of [
    ['Node plus refused second technology', NODE],
    ['Python plus refused second technology', PYTHON],
  ] as const) {
    const blocked = project(t, { ...rootFiles, 'ios/Gemfile': '', 'ios/test/a_test.rb': '' });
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

  // Preset notes are preserved and deduplicated both when keeping an adapter and when emitting commands.
  assert.deepEqual(
    recognizedCommands(root, [], 'python', [
      {
        folder: '.',
        preset: presetOf('Python', {
          commands: [sampleCommand],
          environment: [],
          keepAdapter: true,
          notes: ['Install pytest.', 'Install pytest.'],
        }),
      },
    ]),
    { setup: null, notCovered: [], notes: ['Install pytest.'] },
  );
  assert.deepEqual(
    recognizedCommands(root, [], null, [
      {
        folder: 'a',
        preset: presetOf('Python', {
          commands: [sampleCommand],
          environment: [],
          notes: ['Install pytest.'],
        }),
      },
      {
        folder: 'b',
        preset: presetOf('Python', {
          commands: [sampleCommand],
          environment: [],
          notes: ['Install pytest.', 'Second note.'],
        }),
      },
    ]).notes,
    ['Install pytest.', 'Second note.'],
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
    const { exit, answer } = await project(t, files).init();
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

const POM = '<project><modelVersion>4.0.0</modelVersion></project>';
const SHOP: Files = {
  'pom.xml': POM,
  'src/test/java/SumTest.java':
    'import org.junit.jupiter.api.Test;\nclass SumTest { @Test void sum() {} }\n',
};
const DOTNET =
  '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>' +
  '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk"/></ItemGroup></Project>';
const PLAYWRIGHT: Files = {
  'package.json': JSON.stringify({
    scripts: { test: 'playwright test' },
    devDependencies: { '@playwright/test': '1.58.0' },
  }),
  'shop.spec.ts': '',
};
const placesOf = (entries: readonly { technology: string; folder: string }[] | undefined) =>
  entries?.map(({ technology, folder }) => [technology, folder]);

test('setup asks to ignore only the test reports that Git would list', async (t) => {
  const maven = '"target/surefire-reports/TEST-*.xml" of each module';
  const own = ['--test-command', 'git version', '--test-reports', 'out/*.xml'];
  const api = moved('api', SHOP);
  for (const [what, files, options, advice] of [
    ['nothing is ignored', SHOP, [], maven],
    ['the usual rule', { ...SHOP, '.gitignore': 'target/\n' }, [], undefined],
    ['a rule for the root alone', { ...SHOP, ...api, '.gitignore': '/target/\n' }, [], maven],
    ['a rule of the module', { ...api, 'api/.gitignore': 'target/\n' }, [], undefined],
    ['a module below a folder', api, [], `${maven} in "api"`],
    ['a named command', { 'a.txt': '' }, own, '"out/*.xml"'],
    ['a named command and a rule', { '.gitignore': 'out\n' }, own, undefined],
    ['reports outside the checkout', { 'Demo.csproj': DOTNET }, [], undefined],
  ] as [string, Files, string[], string | undefined][]) {
    const world = project(t, files);
    const { exit, answer } = await world.init(...options);
    assert.equal(exit, EXIT.passed, `${what}: ${JSON.stringify(answer)}`);
    const line = world.shown[0]!.split('\n').find((text) => text.startsWith('Git does not ignore'));
    if (advice === undefined) assert.equal(line, undefined, what);
    else assert.ok(line?.includes(advice) && !line.includes('{'), `${what}: ${line}`);
  }
});

test('setup names a project of its own in a test folder and shows how to add it', async (t) => {
  const world = project(t, {
    ...SHOP,
    ...moved('tests/e2e', PLAYWRIGHT),
    ...moved('tests', { 'requirements.txt': '', 'test_api.py': '' }),
  });
  const { exit, answer } = await world.init();
  assert.equal(exit, EXIT.passed);
  assert.deepEqual(
    answer.commands.map(({ name }: { name: string }) => name),
    ['maven'],
  );
  assert.deepEqual(placesOf(answer.passedOver), [
    ['JavaScript', 'tests/e2e'],
    ['Python', 'tests'],
  ]);
  assert.match(
    answer.passedOver[0].example,
    /^--test-command "npm --silent run test -- --reporter=junit .+ --test-folder "tests\/e2e"$/u,
  );
  assert.match(
    world.shown[0]!,
    /no test command to .*: JavaScript in "tests\/e2e", Python in "tests"\. If no other command runs its tests, .*--test-command "npm /u,
  );

  // The examples add the projects.
  const examples = answer.passedOver.map(({ example }: { example: string }) => example);
  rmSync(join(world.folder, 'temrax.config.json'));
  const added = await world.init(
    ...['--test-command', 'mvn verify', '--test-reports', 'target/*.xml', '--test-folder', '.'],
    ...commandWords(examples.join(' '))!,
  );
  assert.equal(added.exit, EXIT.passed, JSON.stringify(added.answer));
  const [, browser, python] = added.answer.commands;
  assert.deepEqual([browser.tool, browser.cwd, browser.reports], ['npm', 'tests/e2e', 'stdout']);
  assert.deepEqual(python, { ...pythonCommand, cwd: 'tests' });
  assert.equal(added.answer.passedOver, undefined);
});

test('setup names the first five test projects and the number of the others', async (t) => {
  const folders = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `tests/${name}`);
  const files = folders.map((folder) => moved(folder, { 'pytest.ini': '', 'test_a.py': '' }));
  const world = project(t, Object.assign({}, SHOP, ...files));
  const { exit, answer } = await world.init();
  assert.equal(exit, EXIT.passed);
  assert.deepEqual(
    placesOf(answer.passedOver),
    folders.slice(0, 5).map((folder) => ['Python', folder]),
  );
  assert.equal(answer.morePassedOver, 2);
  assert.match(world.shown[0]!, /Python in "tests\/e" and 2 more\./u);
});

test('setup says nothing about a folder without tests, a fixture or a part of an outer project', async (t) => {
  const tests = 'project(shop CXX)\nenable_testing()\nadd_test(NAME sum COMMAND sum)\n';
  const script = (test: string) => ({ 'package.json': JSON.stringify({ scripts: { test } }) });
  const rows: [string, Files][] = [
    ['no tests', { ...SHOP, 'tests/requirements.txt': '', 'tests/package.json': '{}' }],
    ['the module type of a Node project', { ...NODE, 'test/package.json': '{"type":"module"}' }],
    [
      'a folder that a command of the outer package names',
      {
        ...moved('test/unit', { ...NODE, ...script('node --test') }),
        ...script('node --test test/unit/a.js'),
      },
    ],
    [
      'a folder that a script of the outer package names',
      {
        ...moved('test/unit', script('jest')),
        'package.json': JSON.stringify({
          scripts: { test: 'npm run test:unit', 'test:unit': 'cross-env CI=1 jest ./test/unit' },
        }),
      },
    ],
    [
      'a member of the outer workspace',
      {
        ...moved('tests/e2e', { ...PLAYWRIGHT, 'playwright.config.ts': '' }),
        'package.json': JSON.stringify({ workspaces: ['tests/*'], scripts: { test: 'jest' } }),
      },
    ],
    ['a module of the outer build', { ...SHOP, ...moved('tests', SHOP) }],
    [
      'a folder of the outer build',
      { 'CMakeLists.txt': tests, 'tests/CMakeLists.txt': 'add_test(NAME all COMMAND all)\n' },
    ],
    ['the only CMake project', { ...SHOP, 'test/CMakeLists.txt': tests }],
    ['two folders below', { ...SHOP, ...moved('tests/web/e2e', PLAYWRIGHT) }],
    ...['fixtures', 'testdata', 'examples', 'samples', 'docs', 'vendor', 'third_party'].map(
      (name): [string, Files] => [name, { ...SHOP, ...moved(`tests/${name}`, PLAYWRIGHT) }],
    ),
    ['__tests__', { ...SHOP, ...moved('__tests__', PLAYWRIGHT) }],
  ];
  for (const [what, files] of rows) {
    const { exit, answer } = await project(t, files).init();
    assert.equal(exit, EXIT.passed, `${what}: ${JSON.stringify(answer)}`);
    assert.equal(answer.passedOver, undefined, what);
  }
  // A project of its own is named beside another runner and beside the same one.
  for (const [folder, inner] of [
    ['test', PLAYWRIGHT],
    ['tests/e2e', PLAYWRIGHT],
    ['tests/e2e', { ...NODE, ...script('node --test') }],
    ['test/unit', NODE],
  ] as const) {
    const { answer } = await project(t, { ...NODE, ...moved(folder, inner) }).init();
    assert.deepEqual(placesOf(answer.passedOver), [['JavaScript', folder]]);
  }
  // The outer script names the folder to leave it out, or for another tool.
  for (const [outer, inner] of [
    ['jest --testPathIgnorePatterns tests/web', 'jest'],
    ['jest --testPathIgnorePatterns=tests/web/', 'jest'],
    ['jest tests/web', 'vitest run'],
    ['jest tests/web-old', 'jest'],
  ] as const) {
    const files = { ...script(outer), ...moved('tests/web', script(inner)) };
    const { exit, answer } = await project(t, files).init();
    assert.equal(exit, EXIT.passed, `${outer}: ${JSON.stringify(answer)}`);
    assert.deepEqual(placesOf(answer.passedOver), [['JavaScript', 'tests/web']], outer);
  }
  // No package.json at the root, and a script that setup cannot read.
  for (const [tool, words] of [
    ['@playwright/test', 'playwright test --reporter=junit'],
    ['jest', 'jest --ci'],
  ] as const) {
    const shell = { scripts: { test: `tsc && ${tool}` }, devDependencies: { [tool]: '1.0.0' } };
    const suite = moved('tests/web', { 'package.json': JSON.stringify(shell) });
    const { answer } = await project(t, { ...SHOP, ...suite }).init();
    assert.deepEqual(placesOf(answer.passedOver), [['JavaScript', 'tests/web']]);
    assert.ok(answer.passedOver[0].example.startsWith(`--test-command "npx --no-install ${words}`));
  }
  // .NET takes the test projects beside a solution along.
  assert.deepEqual(passedOverProjects('.', ['Shop.sln', 'tests/Shop.Tests/Shop.Tests.csproj']), []);
});

test('init groups refusals beyond three projects and tailors the 32-command hint to the technology', async (t) => {
  // Five refused C/C++ projects: first three are shown and the remaining two are counted.
  const refusedFiles: Record<string, string> = {};
  for (const name of ['a', 'b', 'c', 'd', 'e']) {
    refusedFiles[`${name}/CMakeLists.txt`] = 'cmake_minimum_required(VERSION 3.21)\nproject(x)\n';
    refusedFiles[`${name}/x_test.cpp`] = 'int main() { return 0; }\n';
  }
  const refusedWorld = project(t, refusedFiles);
  const refused = await refusedWorld.init();
  assert.equal(refused.exit, EXIT.refused);
  assert.equal(refused.answer.refusal, 'stack_unsupported');
  assert.match(refused.answer.message, /Found C or C\+\+ in "a"\./u);
  assert.match(refused.answer.message, /Found C or C\+\+ in "b"\./u);
  assert.match(refused.answer.message, /Found C or C\+\+ in "c"\./u);
  assert.doesNotMatch(refused.answer.message, /Found C or C\+\+ in "d"\./u);
  assert.match(
    refused.answer.message,
    /And 2 more projects could not be configured automatically\./u,
  );

  // 34 Go modules: refusal names Go and shows a go test example rather than Maven.
  const goFiles: Record<string, string> = {};
  for (let i = 1; i <= 34; i++) {
    const mod = `mod-${String(i).padStart(2, '0')}`;
    goFiles[`${mod}/go.mod`] = `module example.com/${mod}\ngo 1.22\n`;
    goFiles[`${mod}/a_test.go`] = 'package a\nimport "testing"\nfunc TestA(t *testing.T) {}\n';
  }
  const goWorld = project(t, goFiles);
  const tooMany = await goWorld.init();
  assert.equal(tooMany.exit, EXIT.refused);
  assert.equal(tooMany.answer.refusal, 'stack_unsupported');
  assert.match(tooMany.answer.message, /Found 34 Go test commands, and Temrax runs at most 32/u);
  assert.match(tooMany.answer.message, /go test -json/u);
  assert.doesNotMatch(tooMany.answer.message, /\bmvn\b/u);

  // 34 .NET test projects: refusal uses default TRX filenames so multi-project solutions do not overwrite one file.
  const csproj =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" /><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>\n';
  const dotnetFiles: Record<string, string> = {};
  for (let i = 1; i <= 34; i++) {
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
  assert.match(
    zigRes.answer.message,
    /--test-command "<command>" --test-reports "<path\/to\/junit\.xml>"/u,
  );
  assert.doesNotMatch(zigRes.answer.message, /\bmvn\b/u);
});
