// `temrax verify run` for a project with its own test commands (`docs/design/test-commands.md`):
// what makes a change green, red or blocked, what the base decides alone, and what is refused
// before anything runs. Each refusal stands beside its valid counterpart.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { indexPath } from '../src/commands/judge.ts';
import { watchCommands } from '../src/commands/answer.ts';
import { EXIT } from '../src/outcome.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  PASSED,
  runOnce,
  suite,
  type Files,
  type ToolPlan,
} from './support/test-command.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const GREEN = plan({ write: { 'target/a.xml': PASSED } });
const own = configuration([command()]);
const WINDOWS = process.platform === 'win32';

test('green needs exit code 0 and a passed case; a failed case or exit code is red', async (t) => {
  const green = await commandWorld(t, GREEN, own).verify();
  assert.equal(green.exit, EXIT.passed, JSON.stringify(green.line));
  assert.equal(green.line.outcome, 'passed');
  assert.match(green.line.green, /^[0-9a-f]{64}$/u);
  assert.deepEqual(green.line.obligations[0].cases, { total: 1, passed: 1, failed: 0, skipped: 0 });
  assert.deepEqual(green.line.commands, [
    { name: 'tests', exit: 0, failed: [], flaky: [], problems: [], stillRunning: [] },
  ]);

  const rows: [ToolPlan, string, object][] = [
    [{ write: { 'target/a.xml': FAILED } }, 'red_evidence', { failed: ['keeps'], exit: 0 }],
    [{ write: { 'target/a.xml': PASSED }, exit: 1 }, 'red_evidence', { failed: [], exit: 1 }],
    [{}, 'no_results', { problems: ['No report at "target/*.xml".'], exit: 0 }],
  ];
  await Promise.all(
    rows.map(async ([tool, reason, answer]) => {
      const { exit, line } = await commandWorld(t, plan(tool), own).verify();
      assert.equal(exit, EXIT.domainBlocked);
      assert.equal(line.reason, reason);
      assert.equal(line.green, null);
      assert.partialDeepStrictEqual(line.commands[0], answer);
    }),
  );
});

test('a case that passed only in a second try of the tool is green and named', async (t) => {
  const report = suite('<testcase classname="Net" name="loads"><flakyFailure/></testcase>');
  const world = commandWorld(t, plan({ write: { 'target/a.xml': report } }), own);
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.deepEqual(line.commands[0].flaky, ['Net loads']);
});

test('a red command beside a green one is red, wherever the change lies', async (t) => {
  const commands = ['api', 'web'].map((name) =>
    command({ name, cwd: name, args: ['../tool.mjs', 'plan.json', '{reports}'] }),
  );
  const files = (web: string): Files => ({
    'api/plan.json': JSON.stringify({ write: { 'target/a.xml': PASSED } }),
    'web/plan.json': JSON.stringify({ write: { 'target/a.xml': web } }),
  });
  const change = { 'api/value.txt': 'changed\n' };
  const [red, green] = await Promise.all(
    [FAILED, PASSED].map((web) =>
      commandWorld(t, files(web), configuration(commands), change).verify(),
    ),
  );
  assert.equal(red!.line.reason, 'red_evidence');
  // The first red command ends the run, so the green one may not have started.
  const answers = new Map(red!.line.commands.map((entry: any) => [entry.name, entry.failed]));
  assert.deepEqual(answers.get('web'), ['keeps']);
  assert.equal(green!.line.outcome, 'passed', JSON.stringify(green!.line));
});

test('the base decides the command and the variables that judge a change', async (t) => {
  const witness = (root: string) => join(root, 'witness.txt');
  const start = (environment?: string[]) => {
    const world = commandWorld(t, GREEN, configuration([command()], environment));
    return world;
  };
  // The change names another command that is always green, and a variable the base does not name.
  const base = configuration([command({ args: ['tool.mjs', 'judge.json', '{reports}'] })]);
  const changed = configuration(
    [command({ args: ['tool.mjs', 'always.json', '{reports}'] })],
    ['JAVA_HOME'],
  );
  const probe = start();
  const file = witness(probe.root);
  const judge = { write: { 'target/a.xml': FAILED }, witness: file };
  const world = commandWorld(t, { 'judge.json': JSON.stringify(judge) }, base, {
    'temrax.config.json': JSON.stringify(changed),
    'always.json': JSON.stringify({ write: { 'target/a.xml': PASSED }, witness: file }),
  });
  const { line } = await world.verify({ JAVA_HOME: '/invented/java' });
  assert.equal(line.reason, 'red_evidence', JSON.stringify(line));
  const runs = () =>
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row));
  assert.ok(runs().every(([name, java]) => name === 'judge.json' && java === null));

  // The twin: the base names the variable, so the command sees exactly its value.
  writeFileSync(file, '');
  const named = commandWorld(
    t,
    plan({ write: { 'target/a.xml': PASSED }, witness: file }),
    configuration([command()], ['JAVA_HOME']),
  );
  assert.equal((await named.verify({ JAVA_HOME: '/invented/java' })).exit, EXIT.passed);
  assert.deepEqual(runs(), [['plan.json', '/invented/java']]);
});

const MVNW: Files = {
  mvnw: '#!/bin/sh\nexec node "$(dirname "$0")/tool.mjs" "$@"\n',
  'mvnw.cmd': '@node "%~dp0tool.mjs" %*\r\n',
};
const wrapped = configuration([
  command({ tool: './mvnw', wrapper: ['mvnw', 'mvnw.cmd', '.mvn/wrapper/'], args: ['plan.json'] }),
]);

test('a wrapper script changes only in a pull request of its own', async (t) => {
  const files = { ...GREEN, ...MVNW };
  const changed = Object.fromEntries(
    Object.entries(MVNW).map(([name, text]) => [name, text.replace(/\r?\n$/u, ' $&')]),
  );
  const alone = commandWorld(t, files, wrapped, { ...changed, 'src/value.txt': 'changed\n' });
  const mixed = await alone.verify();
  assert.equal(mixed.exit, EXIT.domainBlocked);
  assert.equal(mixed.line.reason, 'wrapper_changed');
  assert.deepEqual(mixed.line.detail.wrapper, ['mvnw', 'mvnw.cmd']);
  assert.match(mixed.line.detail.hint, /other changes first/u);
  assert.equal(existsSync(join(alone.repository, 'target')), false);

  const only = commandWorld(t, { ...files, 'src/value.txt': 'changed\n' }, wrapped, changed);
  const { exit, line } = await only.verify();
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
});

test(
  'a wrapper without its executable bit is refused with the cure',
  { skip: WINDOWS ? 'Windows has no executable bit' : false },
  async (t) => {
    const world = commandWorld(t, { ...GREEN, ...MVNW }, wrapped);
    chmodSync(join(world.repository, 'mvnw'), 0o644);
    const { line } = await world.verify();
    assert.equal(line.reason, 'tool_not_executable');
    assert.equal(line.detail.hint, 'git update-index --chmod=+x mvnw');
  },
);

test('a plan that cannot run says why before anything starts', async (t) => {
  const none = { schemaVersion: 10, evidence: { stack: { adapter: 'command' } } };
  const rows: [string, unknown, object, Files?][] = [
    ['commands_unsupported', none, { adapter: 'command' }],
    [
      'commands_unsupported',
      { schemaVersion: 10, evidence: { stack: { adapter: 'node', commands: [command()] } } },
      { adapter: 'node' },
    ],
    ['format_unknown', configuration([command({ format: 'other' })]), { format: 'other' }],
    ['folder_missing', configuration([command({ cwd: 'absent' })]), { folder: 'absent' }],
    [
      'tool_missing',
      configuration([command({ tool: 'invented-tool' })]),
      { tool: 'invented-tool' },
    ],
    [
      'report_tracked',
      configuration([command({ reports: [{ files: 'reports/*.xml' }] })]),
      { path: 'reports/a.xml' },
      { 'reports/a.xml': PASSED },
    ],
    ['configuration_refused', configuration([command()], ['NPM_TOKEN']), {}],
  ];
  await Promise.all(
    rows.map(async ([reason, config, detail, files]) => {
      const world = commandWorld(t, { ...GREEN, ...files }, config);
      const { exit, line } = await world.verify();
      assert.equal(line.reason ?? line.refusal, reason, JSON.stringify(line));
      assert.equal(exit, line.reason ? EXIT.domainBlocked : EXIT.refused);
      assert.partialDeepStrictEqual(line.detail ?? {}, detail);
      assert.equal(existsSync(join(world.repository, 'target')), false);
    }),
  );
});

test('a program from the checkout or from installed packages is never the tool', async (t) => {
  const files = { ...GREEN, 'bin/build': '#!/bin/sh\n', 'bin/build.cmd': '@exit 0\r\n' };
  const world = commandWorld(t, files, configuration([command({ tool: 'build' })]));
  const packages = join(world.root, 'node_modules', '.bin');
  mkdirSync(packages, { recursive: true });
  for (const name of ['build', 'build.cmd'])
    writeFileSync(join(packages, name), files[('bin/' + name) as keyof typeof files]!, {
      mode: 0o755,
    });
  chmodSync(join(world.repository, 'bin/build'), 0o755);
  const PATH = [join(world.repository, 'bin'), 'bin', packages, process.env.PATH].join(delimiter);
  const { line } = await world.verify({ PATH });
  assert.equal(line.reason, 'tool_missing', JSON.stringify(line));
});

test(
  'an argument the command interpreter would change is refused for a script',
  { skip: WINDOWS ? false : 'only Windows starts scripts through an interpreter' },
  async (t) => {
    const reports: TestCommandConfig['reports'] = [{ files: 'target/*.xml' }];
    const config = (last: string) =>
      configuration([
        command({
          tool: './mvnw',
          wrapper: ['mvnw', 'mvnw.cmd'],
          args: ['plan.json', last],
          reports,
        }),
      ]);
    const files = { ...GREEN, ...MVNW };
    const [unsafe, safe] = await Promise.all(
      ['a%PATH%', 'a b (c)\\'].map((last) => commandWorld(t, files, config(last)).verify()),
    );
    assert.equal(unsafe!.line.reason, 'argument_unsafe');
    assert.equal(safe!.exit, EXIT.passed, JSON.stringify(safe!.line));
  },
);

test('a process that outlives its command is named', async (t) => {
  const left = await runOnce(t, command(), {
    'plan.json': JSON.stringify({ write: { 'target/a.xml': PASSED }, leave: true }),
  });
  assert.equal(left.exit, 0);
  assert.ok(existsSync(join(left.reports, indexPath('tests'))));
  const shown: string[] = [];
  const waiting = Promise.withResolvers<void>();
  using watch = watchCommands(
    left.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    (line) => {
      shown.push(line);
      waiting.resolve();
    },
    undefined,
    50,
  );
  const keep = setTimeout(() => waiting.reject(new Error('No process was named')), 60_000);
  await waiting.promise.finally(() => clearTimeout(keep));
  const [entry] = watch.answer().commands!;
  const running = entry!.stillRunning.filter(({ name }) => /^node/u.test(name));
  for (const { pid } of running) process.kill(pid);
  assert.equal(running.length, 1, JSON.stringify(entry));
  assert.match(shown[0]!, new RegExp(`"tests" has ended, but .*process ${running[0]!.pid}`, 'u'));
});
