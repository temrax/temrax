// `temrax init` for projects with test commands (`docs/design/test-commands.md`, "Setup"): what the
// presets and the options write, what is refused before a file is written, and that a project with
// only Node or only Python keeps its configuration byte for byte.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { COMMAND_OPTIONS, namedCommands, recognizedCommands } from '../src/commands/setup.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import type { Preset, PresetAnswer } from '../src/presets/types.ts';
import { git } from './support/gate-world.ts';
import { commandWorld, commitAll, writeFiles, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function project(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const read = () => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
  return {
    folder,
    read,
    stack: () => evidenceSettings(resolveConfig({ project: read() })).stack,
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], host);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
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

test('setup writes the script and the folder as Git spells them', async (t) => {
  type Place = { cwd?: string; tool: string; wrapper?: string[] };
  const at = (tool: string, cwd?: string, wrapper?: string[]): Place => ({
    ...(cwd === undefined ? {} : { cwd }),
    tool,
    ...(wrapper === undefined ? {} : { wrapper }),
  });
  const one = ['Api/Web/mvnw', 'Api/Web/mvnw.cmd', 'Api/Web/src/a.txt', 'run.sh'];
  const wrapper = ['Api/Web/mvnw', 'Api/Web/mvnw.cmd'];
  const two = ['api/a.txt', 'API/a.txt', 'Mvnw', 'mvnw'];
  const rows: [string, readonly string[], string, string, Place | RegExp][] = [
    ['exact script', one, './mvnw.cmd', 'Api/Web', at('./mvnw.cmd', 'Api/Web', wrapper)],
    ['ending of another case', one, './mvnw.CMD', 'Api/Web', at('./mvnw.cmd', 'Api/Web', wrapper)],
    ['name of another case', one, './MVNW', 'Api/Web', at('./mvnw', 'Api/Web', wrapper)],
    ['script in the root', one, './Run.sh', '.', at('./run.sh', undefined, ['run.sh'])],
    ['exact folder', one, 'mvn', 'Api/Web', at('mvn', 'Api/Web')],
    ['folder of another case', one, 'mvn', './api/WEB/', at('mvn', 'Api/Web')],
    ['script and folder', one, './Mvnw.Cmd', 'API/web', at('./mvnw.cmd', 'Api/Web', wrapper)],
    ['a program on PATH as typed', one, 'Mvn', '.', at('Mvn')],
    ['one of two scripts', two, './mvnw', '.', at('./mvnw', undefined, ['Mvnw', 'mvnw'])],
    ['a third script', two, './MVNW', '.', /^Git tracks "Mvnw" and "mvnw"\. .*--test-command\.$/u],
    ['one of two folders', two, 'mvn', 'API', at('mvn', 'API')],
    ['a third folder', two, 'mvn', 'Api', /^Git tracks "API" and "api"\. .*--test-folder\.$/u],
    [
      'no such script',
      one,
      './mvn',
      'Api/Web',
      /^Git tracks no "Api\/Web\/mvn" for --test-command$/u,
    ],
    ['no such folder', one, 'mvn', 'Api/We', /^Git tracks no "Api\/We" for --test-folder$/u],
    [
      'a script whose files lie under two spellings',
      ['api/gradlew', 'API/gradlew.bat', 'API/Gradle/wrapper/a.jar'],
      ...(['./gradlew', 'api'] as const),
      at('./gradlew', 'api', ['API/gradlew.bat', 'api/gradlew', 'API/Gradle/wrapper/']),
    ],
    ['a file for a folder', one, 'mvn', 'run.sh', /^Git tracks no "run\.sh" for --test-folder$/u],
  ];
  for (const [label, paths, tool, folder, expected] of rows) {
    const argv = ['--test-command', tool, '--test-reports', '{reports}/*.xml'];
    const options = parseOptions([...argv, '--test-folder', folder], COMMAND_OPTIONS);
    const setup = () => namedCommands(options, { committed: true, paths })!.commands[0]!;
    if (expected instanceof RegExp) {
      assert.throws(setup, { message: expected }, label);
      continue;
    }
    const { cwd, tool: written, wrapper: files } = setup();
    assert.deepEqual(at(written, cwd, files && [...files]), expected, label);
  }

  // The same through the command, with the names of a real commit.
  const world = project(t, { 'Api/mvnw': '', 'Api/mvnw.cmd': '', 'Api/.mvn/wrapper/a.jar': '' });
  const typed = ['--test-command', './MVNW.CMD verify', '--test-reports', 'out/*.xml'];
  const { exit, answer } = await world.init(...typed, '--test-folder', 'api');
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  const { cwd, tool, wrapper: files } = world.stack().commands![0]!;
  assert.deepEqual(
    { cwd, tool, files },
    {
      cwd: 'Api',
      tool: './mvnw.cmd',
      files: ['Api/mvnw', 'Api/mvnw.cmd', 'Api/.mvn/wrapper/'],
    },
  );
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
  const world = project(t, JAVA);
  const refused = await world.init();
  assert.equal(refused.exit, EXIT.refused);
  assert.equal(refused.answer.refusal, 'stack_unsupported');
  assert.match(refused.answer.message, /Java.*--test-command.*--test-reports/u);
  assert.ok(world.untouched());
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
  // A technology without a preset does not take the adapter away either.
  const other = project(t, { ...NODE, 'ios/Gemfile': '' });
  assert.deepEqual((await other.init()).answer.notCovered, [{ technology: 'Ruby', folder: 'ios' }]);
  assert.equal(other.read(), NODE_BEFORE);
});
