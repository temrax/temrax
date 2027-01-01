// Modules, base rules and wrapper rules for `temrax verify run`.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { git } from './support/gate-world.ts';
import { watchCommands } from '../src/commands/answer.ts';
import { EXIT } from '../src/outcome.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  PASSED,
  runOnce,
  type Files,
  type ToolPlan,
} from './support/test-command.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const GREEN = plan({ write: { 'target/a.xml': PASSED } });
const WINDOWS = process.platform === 'win32';

test('an output that cannot be kept changes nothing else of the answer', async (t) => {
  const tests = command();
  const { reports, repository } = await runOnce(
    t,
    tests,
    plan({ print: 'an error', exit: 1, write: { 'target/a.xml': FAILED } }),
  );
  using watch = watchCommands(
    reports,
    [{ name: tests.name, format: tests.format }],
    () => undefined,
    () => null,
  );
  const answer = (folder: string) => watch.answer({ folder, passed: new Set() }).commands![0]!;
  const { output, reports: red, ...kept } = answer(join(reports, 'kept'));
  assert.equal(readFileSync(output!, 'utf8'), 'an error');
  assert.equal(readFileSync(red![0]!, 'utf8'), FAILED);
  assert.deepEqual([kept.exit, kept.failed], [1, ['keeps']]);
  // A file stands where the folder has to be.
  assert.deepEqual(answer(join(repository, 'plan.json')), kept);
});

test('a module without a report is named with the way to take it out, unless the build failed', async (t) => {
  const marks = '{module}/src/*.java';
  const run = (modules: string[], build: ToolPlan = {}) =>
    commandWorld(
      t,
      {
        ...plan({ write: { 'services/a/target/TEST-a.xml': PASSED }, ...build }),
        'services/a/src/A.java': '',
        'services/legacy/src/B.java': '',
      },
      configuration([command({ reports: [{ files: '{module}/target/TEST-*.xml', modules }] })]),
    ).verify();
  const [missing, without, broken] = await Promise.all([
    run([marks]),
    run([marks, '!services/legacy']),
    run([marks], { exit: 1, print: 'B.java:3: error: cannot find symbol' }),
  ]);
  assert.equal(missing!.line.reason, 'no_results', JSON.stringify(missing!.line));
  assert.equal(missing!.line.green, null);
  const [problem] = missing!.line.commands[0].problems;
  assert.match(problem, /"services\/legacy" has no report.*add "!services\/legacy"/u);
  assert.equal(without!.exit, EXIT.passed, JSON.stringify(without!.line));

  assert.equal(broken!.line.reason, 'red_evidence', JSON.stringify(broken!.line));
  const [failed] = broken!.line.commands;
  assert.deepEqual(failed.problems, [
    'The command ended with exit code 1 before the module "services/legacy" had a report with a test at "target/TEST-*.xml".',
  ]);
  assert.match(readFileSync(failed.output, 'utf8'), /cannot find symbol/u);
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
  const files = { ...GREEN, ...MVNW, '.mvn/wrapper/maven-wrapper.properties': 'a=b\n' };
  const { 'plan.json': _, ...scripts } = files;
  const changed = Object.fromEntries(
    Object.entries(scripts).map(([name, text]) => [name, text.replace(/\r?\n$/u, ' $&')]),
  );
  // Each file of the wrapper alone is enough to hold a mixed change back.
  await Promise.all(
    Object.entries(changed).map(async ([name, text]) => {
      const world = commandWorld(t, files, wrapped, { [name]: text, 'src/value.txt': 'changed\n' });
      const mixed = await world.verify();
      assert.equal(mixed.exit, EXIT.domainBlocked);
      assert.equal(mixed.line.reason, 'wrapper_changed');
      assert.deepEqual(mixed.line.detail.wrapper, [name]);
      assert.match(mixed.line.detail.hint, /other changes first/u);
      assert.equal(existsSync(join(world.repository, 'target')), false);
    }),
  );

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
    assert.match(line.detail.hint, /chmod \+x mvnw/u);
    assert.doesNotMatch(line.detail.hint, /update-index/u);

    writeFileSync(join(world.repository, 'mvnw'), 'selected change\n');
    git(world.repository, ['add', 'mvnw']);
    writeFileSync(join(world.repository, 'mvnw'), 'later edit\n');
    const blocked = (await world.verify()).line;
    assert.equal(blocked.reason, 'tool_not_executable');
    assert.match(blocked.detail.hint, /Finish and review changes/u);
    assert.doesNotMatch(blocked.detail.hint, /update-index/u);
    assert.equal(git(world.repository, ['show', ':mvnw']).trim(), 'selected change');
  },
);
