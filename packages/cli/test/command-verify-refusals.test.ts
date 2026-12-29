// Plan refusals, argument safety and leftover-process reporting for `temrax verify run`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestCommandConfig } from '@temrax/schema/config';
import { watchCommands } from '../src/commands/answer.ts';
import { indexPath } from '../src/commands/judge.ts';
import { leftoversOf, type ListedProcess, type RunningStep } from '../src/commands/leftovers.ts';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  commandWorld,
  commitAll,
  configuration,
  makeRepository,
  PASSED,
  type Files,
  type ToolPlan,
} from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const GREEN = plan({ write: { 'target/a.xml': PASSED } });
const WINDOWS = process.platform === 'win32';
const MVNW: Files = {
  mvnw: '#!/bin/sh\nexec node "$(dirname "$0")/tool.mjs" "$@"\n',
  'mvnw.cmd': '@node "%~dp0tool.mjs" %*\r\n',
};

test('a base without a usable setup says what is missing and where to change it', async (t) => {
  const { exit, line } = await commandWorld(
    t,
    GREEN,
    configuration([command()], ['NPM_TOKEN']),
  ).verify();
  assert.deepEqual([exit, line.refusal], [EXIT.refused, 'configuration_refused']);
  assert.match(line.message, /base commit \([a-z_]+\)\. Correct it on the default branch/u);
  // The change brings the setup itself, so the base has none.
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, GREEN);
  const base = git(repository, ['rev-parse', 'HEAD']);
  commitAll(repository, { 'temrax.config.json': JSON.stringify(configuration([command()])) });
  const verify = ['verify', 'run', '--repository', repository, '--base'];
  assert.equal(await run([...verify, base], host), EXIT.refused);
  const missing = JSON.parse(lines.at(-1)!);
  assert.equal(missing.refusal, 'configuration_refused');
  assert.equal(
    missing.message,
    'The base commit has no temrax.config.json. If the file is missing, run temrax init. If it exists, run "git check-ignore -v -- temrax.config.json" in the project root to see the rule. If Git ignores it, review the file and run "git add -f temrax.config.json" or add "!temrax.config.json" at the end of .gitignore and stage both files. Commit the setup on the default branch and retry with the new base.',
  );
  // Planning alone keeps its own exit code and says the same.
  const plan = ['verify', 'plan', '--repository', repository, '--base', base];
  assert.equal(await run(plan, host), EXIT.domainBlocked);
  const planned = JSON.parse(lines.at(-1)!);
  assert.deepEqual([planned.reason, planned.detail.hint], [missing.refusal, missing.message]);
  assert.equal(await run([...verify, 'a'.repeat(40)], host), EXIT.refused);
  const unknown = JSON.parse(lines.at(-1)!);
  assert.equal(unknown.refusal, 'base_unresolved');
  assert.match(unknown.message, /no commit with the ID given to --base\. Fetch the base and pass/u);
  assert.equal(await run([...plan.slice(0, -1), 'a'.repeat(40)], host), EXIT.domainBlocked);
  const nowhere = JSON.parse(lines.at(-1)!);
  assert.deepEqual([nowhere.reason, nowhere.detail.hint], [unknown.refusal, unknown.message]);
});

for (const remedy of ['force-add', 'exception']) {
  test(`verify explains how to commit an ignored setup file by ${remedy}`, async (t) => {
    const file = 'temrax.config.json';
    const rules = '*.config.json\ntarget/\n.temrax/\n';
    const { repository, host, lines, base } = commandWorld(
      t,
      { ...GREEN, '.gitignore': rules },
      configuration([command()]),
    );
    assert.equal(git(repository, ['status', '--porcelain']), '');
    const verify = ['verify', 'run', '--repository', repository, '--base'];
    assert.equal(await run([...verify, base], host), EXIT.refused);
    const { refusal, message } = JSON.parse(lines.at(-1)!);
    assert.equal(refusal, 'configuration_refused');
    assert.match(message, /git check-ignore -v -- temrax\.config\.json/u);
    assert.match(
      git(repository, ['check-ignore', '-v', '--', file]),
      /^\.gitignore:1:\*\.config\.json\t/u,
    );
    if (remedy === 'force-add') {
      assert.match(message, /git add -f temrax\.config\.json/u);
      git(repository, ['add', '-f', file]);
    } else {
      assert.match(message, /!temrax\.config\.json/u);
      writeFileSync(join(repository, '.gitignore'), rules + '!temrax.config.json\n');
    }
    const fixed = commitAll(repository, {});
    assert.equal(git(repository, ['ls-tree', '--name-only', fixed, '--', file]), file);
    commitAll(repository, { 'src/value.txt': 'next change\n' });
    assert.equal(await run([...verify, fixed], host), EXIT.passed, lines.at(-1));
  });
}

test('verify tells a project without a setup file when to run init', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, GREEN);
  const base = git(repository, ['rev-parse', 'HEAD']);
  assert.equal(
    await run(['verify', 'run', '--repository', repository, '--base', base], host),
    EXIT.refused,
  );
  const { refusal, message } = JSON.parse(lines.at(-1)!);
  assert.equal(refusal, 'configuration_refused');
  assert.match(message, /If the file is missing, run temrax init\./u);
});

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
      if (/^(?:commands_unsupported|format_unknown)$/u.test(reason))
        assert.match(line.detail.hint, new RegExp(`does not know \\(${reason}\\)`, 'u'));
      assert.equal(existsSync(join(world.repository, 'target')), false);
    }),
  );
});

test('a tool on the shell PATH can be missing from a background check', async (t) => {
  const world = commandWorld(t, GREEN, configuration([command()]));
  const { line } = await world.verify({ PATH: world.root });
  assert.equal(line.reason, 'tool_missing', JSON.stringify(line));
  assert.equal(line.detail.tool, 'node');
  assert.match(line.detail.hint, /"node".*PATH.*shell.*same PATH/u);
  assert.doesNotMatch(line.detail.hint, /^Install/u);
  const restored = await world.verify();
  assert.equal(restored.line.verdict, 'passed', JSON.stringify(restored.line));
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
    const [unsafe, ending, safe] = await Promise.all(
      ['a%PATH%', 'a\\', 'a b (c)'].map((last) => commandWorld(t, files, config(last)).verify()),
    );
    assert.equal(unsafe!.line.reason, 'argument_unsafe');
    assert.equal(ending!.line.reason, 'argument_unsafe');
    assert.equal(safe!.exit, EXIT.passed, JSON.stringify(safe!.line));
  },
);

test('only the step that runs now is asked for what its command left behind', async (t) => {
  const root = realpathSync.native(makeHost(t).root);
  const { runner, ...times } = { runner: 40, parent: 30, startedAt: 0, endedAt: 1 };
  mkdirSync(join(root, indexPath('tests'), '..'), { recursive: true });
  const index = {
    ...{ schemaVersion: 1, kind: 'command-reports', command: 'tests', refusal: null },
    ...{ problems: [], exit: 0, process: { runner, ...times, command: 41 } },
    ...{ expected: [], reports: [] },
  };
  writeFileSync(join(root, indexPath('tests')), JSON.stringify(index));
  const web = { ...index, command: 'web', process: { ...index.process, runner: 70, command: 44 } };
  writeFileSync(join(root, indexPath('web')), JSON.stringify(web));
  const all = [
    { pid: 50, parent: 41, name: 'daemon' },
    { pid: 60, parent: 44, name: 'foreign' },
  ];
  const ask = async (step: RunningStep | null, unreadable = 0, expectAsk = false) => {
    const initialUnreadable = unreadable;
    let asked = 0;
    let looks = 0;
    const shown: string[] = [];
    const processes = async () => (asked++, all);
    const list = ['tests', 'web'].map((name) => ({ name, format: 'junit-xml' }));
    using watch = watchCommands(
      root,
      list,
      (line) => shown.push(line),
      () => {
        looks++;
        return unreadable-- > 0 ? null : step;
      },
      processes,
      5,
    );
    const targetLooks = step === null ? 6 : initialUnreadable + list.length;
    const end = Date.now() + 10_000;
    while (Date.now() < end && (looks < targetLooks || (expectAsk && asked === 0))) await delay(20);
    // Allow extra poll intervals to confirm the same step is never asked twice.
    await delay(50);
    const { commands } = watch.answer({ folder: join(root, 'kept'), passed: new Set() });
    const [left, beside] = commands!.map(({ stillRunning }) => stillRunning);
    return { asked, shown, left, beside };
  };
  const none = { asked: 0, shown: [], left: [], beside: [] };
  // The step has ended: nobody waits. Or a step of neither command runs, and what it holds is its own.
  assert.deepEqual(await ask(null), none);
  assert.deepEqual(await ask({ root: 90, processes: () => [50] }), none);
  // While the step of the second command runs, only that one is asked for what it left.
  const second = await ask({ root: 70, processes: () => [60] }, 0, true);
  assert.deepEqual([second.asked, second.left], [1, []]);
  const running = { root: runner, processes: () => [50] };
  const { asked, shown, left, beside } = await ask(running, 0, true);
  assert.deepEqual([asked, beside], [1, []]);
  // Its records can be unreadable at one moment. The next look asks again, and only once.
  assert.equal((await ask(running, 2, true)).asked, 1);
  if (process.platform !== 'win32') return;
  assert.deepEqual(left, [{ name: 'daemon', pid: 50 }]);
  assert.deepEqual(second.beside, [{ name: 'foreign', pid: 60 }]);
  assert.match(shown[0]!, /"tests" has ended, but daemon \(process 50\) is still running/u);
});

test('each platform names what belongs to the step, whoever started at the same time', () => {
  const step = (held: number[] | null) => ({ root: 40, processes: () => held });
  const named = (platform: NodeJS.Platform, held: number[] | null, all: ListedProcess[]) =>
    leftoversOf({ runner: 40, parent: 30 }, step(held), all, platform).map(({ pid }) => pid);
  const listed = (pid: number, parent: number, group?: number) => ({
    ...{ pid, parent, name: 'x' },
    ...(group === undefined ? {} : { group }),
  });
  // The job object knows its members, whatever became of their parents.
  const windows = [listed(40, 30), listed(50, 41), listed(51, 50), listed(60, 44)];
  assert.deepEqual(named('win32', [40, 50, 51], windows), [50, 51]);
  assert.deepEqual(named('win32', [], windows), []);
  // The helper takes in every orphan of its job and nobody else's.
  const linux = [listed(30, 1), listed(40, 30), listed(50, 30), listed(51, 50), listed(60, 1)];
  assert.deepEqual(named('linux', null, linux), [50, 51]);
  // The system takes them in. The group of the runner tells them apart.
  const mac = [listed(50, 1, 40), listed(51, 50, 40), listed(60, 1, 60), listed(61, 1, 44)];
  assert.deepEqual(named('darwin', null, mac), [50, 51]);
});

test('a process that outlives its command is named while the step waits for it', async (t) => {
  // On macOS nobody can tell whose a process is that has left its group.
  if (process.platform === 'darwin') return t.skip('macOS does not name such a process');
  const { root } = makeHost(t);
  const file = join(root, 'left.txt');
  const world = commandWorld(
    t,
    plan({ write: { 'target/a.xml': PASSED }, leave: file }),
    configuration([command()]),
  );
  const shown: string[] = [];
  const left = () => Number(readFileSync(file, 'utf8'));
  const output: Host['output'] = (stream, bytes) => {
    const text = Buffer.from(bytes).toString();
    if (stream !== 'stderr' || !text.includes('has ended')) return;
    shown.push(text);
    assert.equal(world.lines.length, 0, 'the result came before the process had ended');
    // Only the process this test started; the step ends with it.
    process.kill(left());
  };
  // Beside the command another program of this computer loses its parent.
  const foreign = join(root, 'foreign.txt');
  const orphan = `const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(foreign)}, String(child.pid)); child.unref();`;
  const beside = (async () => {
    for (const end = Date.now() + 60_000; !existsSync(file); await delay(10))
      assert.ok(Date.now() < end, 'the command left nothing behind');
    await once(spawn(process.execPath, ['-e', orphan], { stdio: 'ignore' }), 'exit');
    const pid = Number(readFileSync(foreign, 'utf8'));
    t.after(() => process.kill(pid));
  })();
  const [{ exit, line }] = await Promise.all([world.verify({}, { output }), beside]);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(shown.length, 1);
  assert.match(
    shown[0]!,
    new RegExp(`"tests" has ended, but node[^,]* \\(process ${left()}\\) is still`, 'u'),
  );
  const [named, ...others] = line.commands[0].stillRunning;
  assert.deepEqual([named.pid, others], [left(), []]);
  assert.match(named.name, /^node/u);
});
