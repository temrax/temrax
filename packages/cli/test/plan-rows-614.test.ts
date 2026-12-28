import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig, resolveConfig } from '@temrax/core/config';
import { programOnPath } from '@temrax/core/project-files';
import { teamEvent } from '@temrax/vcs-github';
import { repositoryHead, environmentProfileDigest } from '@temrax/verify';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { commandProfile } from '../src/commands/profile.ts';
import { runCommand } from '../src/commands/run-command.ts';
import { fetchTeam as fetchCheckout } from '../src/commands/team-git.ts';
import { commandLog, endLines, summary } from '../src/commands/team-summary.ts';
import { checkedBase, planCandidate } from '../src/verify-plan.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { command, makeRepository, commitAll } from './support/test-command.ts';
import { PROJECT } from './support/verify.ts';
import { gitPath, makeHost } from './support/world.ts';
import {
  places,
  file,
  workflow,
  main,
  pr,
  queue,
  task,
  project,
  fixture,
  settings,
  script,
} from './support/team-plan.ts';

const governance = { schemaVersion: 10, ...teamProject };

test('teamCheck respects document versions and preserves the other version 10 choices', () => {
  const resolve = (value: unknown) => resolveConfig({ project: JSON.stringify(value) });
  const absent = resolve(settings);
  assert.ok(!('teamCheck' in absent));
  assert.partialDeepStrictEqual(absent, settings);
  for (const teamCheck of [pr, queue]) {
    assert.deepEqual(resolve({ ...settings, teamCheck }), { ...absent, teamCheck });
    for (let schemaVersion = 1; schemaVersion < 10; schemaVersion++)
      assert.throws(() => resolve({ schemaVersion, teamCheck }), { code: 'invalid_document' });
    assert.throws(
      () =>
        resolveConfig({
          project: JSON.stringify(settings),
          override: JSON.stringify({ schemaVersion: 10, teamCheck }),
        }),
      { code: 'protected_override' },
    );
  }
  for (const teamCheck of ['WORKFLOW-PR', '', 1, []])
    assert.throws(() => resolve({ ...settings, teamCheck }), { code: 'team_check_unknown' });
});

test('a team installation resolves without a switch and rejects either switch on its effective settings', async (t) => {
  const { root } = makeHost(t, null);
  writeFileSync(join(root, file), JSON.stringify(governance));
  // Installation is a source for the project document, not a second resolveConfig layer.
  const installed = await loadConfig({ source: { kind: 'installation', directory: root } });
  assert.partialDeepStrictEqual(installed, governance);
  const resolve = (teamCheck?: string) =>
    resolveConfig({ project: JSON.stringify({ ...installed, teamCheck }) });
  assert.deepEqual(resolve(), installed);
  for (const value of [pr, queue])
    assert.throws(() => resolve(value), { code: 'team_check_mode_conflict' });
});

const untrusted = { GITHUB_WORKFLOW_REF: 'owner/project/' + workflow + '@refs/heads/work' };
test('PR merge requires exactly the ordered pair of event parents', async (t) => {
  const f = fixture(t);
  for (const parents of [[f.head, f.base], [f.base], [f.base, f.head, f.merge]]) {
    const result = await f.check(f.pull, { GITHUB_SHA: f.commit(...parents) });
    assert.equal(result.reason, 'state_parents');
    assert.deepEqual(f.starts(), []);
  }
  f.gitRun('switch', '-q', '--detach', f.merge);
  assert.equal((await f.check()).outcome, 'passed');
  assert.deepEqual(f.starts(), ['alpha']);
});

test('checkout validates JSON, fetched parents and workflow source without an API call', async (t) => {
  const f = fixture(t);
  async function checkout(folder: string, payload: unknown, extra: Record<string, string> = {}) {
    const destination = join(f.root, folder);
    mkdirSync(destination);
    const result = await f.check(
      payload,
      { GITHUB_WORKSPACE: destination, GITHUB_TOKEN: 'fixture-token', ...extra },
      'checkout',
    );
    assert.ok(!existsSync(join(destination, 'target/calls')));
    return result;
  }
  assert.equal((await checkout('malformed', '{')).reason, 'state_mismatch');
  assert.equal(
    (await checkout('wrong', { pull_request: { ...f.pull.pull_request, head: { sha: f.base } } }))
      .reason,
    'state_parents',
  );
  assert.equal((await checkout('branch', f.pull, untrusted)).reason, 'source_not_main');
  assert.equal((await checkout('trusted', f.pull)).outcome, 'checked_out');
});

test('a group binds its repository and immediate parent and cannot stack over a merge', async (t) => {
  const f = fixture(t, project(undefined, queue));
  const q1 = f.commit(f.base);
  const q2 = commitAll(f.repository, { 'second.txt': 'two' });
  const ahead = commitAll(f.repository, { 'third.txt': 'three' });
  f.gitRun('switch', '-q', '--detach', q2);
  assert.equal((await f.group(q2, ahead)).reason, 'state_parents');
  assert.equal((await f.group(q2, q1, 'other/project')).reason, 'state_mismatch');
  const afterMerge = f.commit(f.merge);
  assert.equal((await f.group(afterMerge, f.merge)).reason, 'base_not_on_main');
  assert.deepEqual(f.starts(), []);
  f.gitRun('switch', '-q', '--detach', q2);
  assert.partialDeepStrictEqual(await f.group(q2, q1), { base: q1, outcome: 'passed' });
  assert.deepEqual(f.starts(), ['alpha']);
});

test('an unknown workflow commit or a workflow deleted ahead on main blocks the PR', async (t) => {
  const f = fixture(t);
  assert.equal(
    (await f.check(f.pull, { GITHUB_WORKFLOW_SHA: 'a'.repeat(40) })).reason,
    'source_not_main',
  );
  f.gitRun('switch', '-q', 'main');
  f.gitRun('rm', '-q', workflow);
  f.gitRun('update-ref', main, commitAll(f.repository, {}));
  f.gitRun('switch', '-q', '--detach', f.merge);
  assert.equal((await f.check()).reason, 'workflow_changed_ahead');
  assert.deepEqual(f.starts(), []);
});

test('fetch preserves occupied workspaces and rejects absent and multiline tokens before Git', (t) => {
  const f = fixture(t);
  const event = teamEvent(f.environment, () => JSON.stringify(f.pull));
  const folder = join(f.root, 'empty');
  mkdirSync(folder);
  let calls = 0;
  const fetch = (repository: string, token?: string) =>
    fetchCheckout(
      { repository, git: gitPath() },
      event,
      f.environment.GITHUB_SERVER_URL,
      token,
      () => {
        calls++;
        return '';
      },
    );
  for (const token of [undefined, 'one\ntwo'])
    assert.throws(() => fetch(folder, token), { reason: 'fetch_failed' });
  const ordinary = join(folder, 'keep.txt');
  writeFileSync(ordinary, 'keep');
  assert.throws(() => fetch(folder, 'token'), { reason: 'work_folder_not_empty' });
  assert.equal(readFileSync(ordinary, 'utf8'), 'keep');
  const existing = join(f.root, 'existing');
  mkdirSync(join(existing, '.git'), { recursive: true });
  assert.throws(() => fetch(existing, 'token'), { reason: 'work_folder_not_empty' });
  assert.ok(existsSync(join(existing, '.git')));
  assert.equal(calls, 0);
});

test('a failing command and its child cannot see the checkout token', async (t) => {
  const f = fixture(t, project([task('alpha', 'child')]));
  const result = await f.check(f.pull, { GITHUB_TOKEN: 'runner-only-marker' });
  assert.equal(result.reason, 'red_evidence');
  assert.equal(result.commands[0].exit, 7);
  assert.match(f.output.stderr, /parent token present: false/u);
  assert.match(f.output.stderr, /child token present: false/u);
  for (const surface of [JSON.stringify(result), f.output.stderr, f.text()])
    assert.doesNotMatch(surface, /GITHUB_TOKEN|runner-only-marker/u);
});

test('an edit to established PR policy cannot claim the setup exception', async (t) => {
  const f = fixture(t, project(), { [file]: JSON.stringify(project([task('delta')], queue)) });
  assert.equal((await f.check(f.pull, untrusted)).reason, 'source_not_main');
  assert.deepEqual(f.starts(), []);
  assert.equal((await f.check()).outcome, 'passed');
  assert.deepEqual(f.starts(), ['alpha', 'delta']);
});

for (const mode of ['empty', 'skip', 'fail'])
  test('report with exit zero: ' + mode, async (t) => {
    const f = fixture(t, project([task('alpha', mode)]));
    const result = await f.check();
    assert.equal(result.outcome, 'blocked');
    assert.equal(
      result.reason,
      mode === 'fail' ? 'red_evidence' : 'no_results',
      JSON.stringify(result),
    );
    assert.equal(result.commands[0].exit, 0);
    if (mode === 'skip') {
      assert.partialDeepStrictEqual(result.commands[0], { passed: 0, skipped: 3 });
      assert.match(f.text(), /3 skipped/u);
    }
  });

test('a changed package input remains visible beside a command failure', async (t) => {
  const config = project([command({ tool: 'npm', args: ['test'] })]);
  const f = fixture(
    t,
    config,
    { 'package.json': JSON.stringify({ scripts: { test: 'node suite.mjs script fail' } }) },
    { 'package.json': '{}' },
  );
  // An offline npm stand-in runs the fixture script without using a user cache.
  const bin = join(f.root, 'tools');
  mkdirSync(bin);
  const win = process.platform === 'win32';
  writeFileSync(
    join(bin, win ? 'npm.cmd' : 'npm'),
    win ? '@node suite.mjs script fail\r\n' : '#!/bin/sh\nexec node suite.mjs script fail\n',
    { mode: 0o755 },
  );
  const result = await f.check(f.pull, { PATH: bin + delimiter + dirname(process.execPath) });
  assert.equal(result.reason, 'red_evidence', JSON.stringify(result));
  assert.deepEqual(result.notices, [{ code: 'command_inputs_changed', files: ['package.json'] }]);
  assert.match(f.text(), /package\.json/u);
  assert.ok(f.starts().includes('script'));
});

function logBody(bytes: Buffer) {
  const text = commandLog('build', bytes).toString('utf8');
  const header =
    /^::group::build\n::stop-commands::([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\n/u.exec(text);
  assert.ok(header);
  const footer = '\n::' + header[1] + '::\n::endgroup::\n';
  assert.ok(text.endsWith(footer));
  return text.slice(header[0].length, -footer.length);
}

for (const limit of [8192, 1048576])
  test('complete output lines at the ' + limit + ' byte boundary', () => {
    const read = limit === 8192 ? (bytes: Buffer) => endLines(bytes, limit) : logBody;
    assert.equal(read(Buffer.alloc(0)), '');
    for (const length of [limit - 1, limit, limit + 1]) {
      // The first discarded byte at limit+1 is the first half of ü.
      const tail = 'last & unterminated';
      const fill = 'x'.repeat(length - Buffer.byteLength('ü\r\n' + tail));
      const bytes = Buffer.from('ü' + fill + '\r\n' + tail);
      assert.equal(bytes.length, length);
      assert.equal(read(bytes), length <= limit ? 'ü' + fill + '\n' + tail : tail);
      assert.equal(read(Buffer.alloc(length, 120)), length <= limit ? 'x'.repeat(length) : '');
    }
    assert.equal(read(Buffer.from('\n' + 'y'.repeat(limit))), 'y'.repeat(limit));
  });

test('terminal links disappear and workflow commands stay inside the log fence and escaped summary', (t) => {
  const { root } = makeHost(t, null);
  const link = '\x1b]8;;https://example.invalid\x07link\x1b]8;;\x07';
  const lines = '::error::fake\n::endgroup::\n</pre>&';
  const bytes = Buffer.from(link + '\n' + lines);
  assert.equal(logBody(bytes), 'link\n' + lines);
  const path = join(root, 'summary');
  summary(path, 'commit', 'base', {
    outcome: 'blocked',
    commands: [
      {
        name: 'build',
        rules: 'base',
        outcome: 'red',
        exit: 7,
        failed: [],
        flaky: [],
        problems: [],
        stillRunning: [],
        tail: bytes.toString(),
      },
    ],
  });
  const text = readFileSync(path, 'utf8');
  assert.match(
    text,
    /<pre>[^<]*link\n::error::fake\n::endgroup::\n&lt;\/pre&gt;&amp;[^<]*<\/pre>/u,
  );
  assert.doesNotMatch(text, /example\.invalid|\x1b|\x07/u);
});

for (const code of [7, 0])
  test('a lingering stdout writer preserves final lines and exit ' + code, async (t) => {
    const { root } = makeHost(t, null);
    const repo = makeRepository(root, {
      'build.mjs': `
      import {spawn} from 'node:child_process';
      import {existsSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      const server=spawn(process.execPath,['server.mjs'],{stdio:['ignore','inherit','ignore'],detached:process.platform==='win32',windowsHide:true});
      let ended=false;
      server.once('exit',()=>{ended=true;});
      while(!existsSync('ready')&&!ended)await delay(25);
      server.unref();
      console.log('last line');
      process.exitCode=${code};
    `,
      'server.mjs': `
      import {existsSync,writeFileSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      console.log('listening');
      writeFileSync('ready',String(process.pid));
      const guard=Date.now()+120000;
      while(!existsSync('done')&&Date.now()<guard)await delay(25);
      writeFileSync(existsSync('done')?'stopped':'expired','');
    `,
    });
    const exists = (name: string) => existsSync(join(repo, name));
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const serverPid = () => {
      if (!exists('ready')) return 0;
      const pid = Number(readFileSync(join(repo, 'ready'), 'utf8').trim());
      return Number.isSafeInteger(pid) && pid > 0 ? pid : 0;
    };
    t.after(() => {
      const pid = serverPid();
      if (pid && alive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    });
    try {
      const exit = await runCommand(
        {
          name: 'build',
          cwd: '.',
          start: process.execPath,
          file: null,
          args: ['build.mjs'],
          reports: [],
          git: gitPath(),
        },
        join(root, 'build.json'),
        repo,
      );
      assert.equal(exit, code);
      assert.deepEqual(readFileSync(join(root, 'build/output'), 'utf8').trim().split(/\r?\n/u), [
        'listening',
        'last line',
      ]);
      assert.ok(!exists('expired'));
    } finally {
      writeFileSync(join(repo, 'done'), '');
      const pid = serverPid();
      const guard = Date.now() + 120_000;
      while (
        !exists('stopped') &&
        !exists('expired') &&
        (pid ? alive(pid) : Date.now() < guard) &&
        Date.now() < guard
      )
        await delay(25);
    }
    assert.ok(exists('stopped'));
  });

function program(folder: string, name: string) {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name);
  writeFileSync(file, '', { mode: 0o755 });
  return file;
}

test('PATH skips invalid entries and resolves both the installer link and the checkout root', (t) => {
  const { root, home } = makeHost(t, null);
  const lookup = (dirs: string[], checkout = home) =>
    programOnPath([checkout], ['tool'], dirs.join(delimiter));
  const directory = join(root, 'folder');
  mkdirSync(join(directory, 'tool'), { recursive: true });
  const broken = join(root, 'broken');
  mkdirSync(broken);
  symlinkSync(join(root, 'missing'), join(broken, 'tool'), 'file');
  const first = program(join(root, 'first'), 'tool');
  const second = program(join(root, 'second'), 'tool');
  const rejected = ['', 'relative', join(root, 'missing'), directory, broken];
  assert.equal(lookup(rejected), null);
  assert.deepEqual(lookup([...rejected, dirname(first), dirname(second)]), {
    found: first,
    file: first,
  });
  const checkout = join(root, 'alias');
  symlinkSync(home, checkout, 'junction');
  const inside = program(join(home, 'bin'), 'tool');
  assert.equal(lookup([dirname(inside)], checkout), null);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(inside, join(outside, 'tool'), 'file');
  assert.equal(lookup([outside]), null);
  assert.deepEqual(lookup([outside, dirname(first)]), { found: first, file: first });
});

async function planning(
  t: TestContext,
  config: unknown = project(),
  files: Record<string, string> = {},
) {
  const { host, root, home } = makeHost(t, null);
  const repository = makeRepository(root, {
    [file]: JSON.stringify(config),
    'suite.mjs': script,
    ...files,
  });
  const candidate = { repository, git: gitPath() };
  const base = git(repository, ['rev-parse', 'HEAD']);
  commitAll(repository, { 'test/a.test.mjs': PROJECT['test/a.test.mjs'] + '\n' });
  const configuration = await checkedBase(candidate, base);
  const inputs = { candidate, base, configuration };
  const reportRoot = join(root, 'reports');
  async function plan(transport = adapter, path = host.environment.PATH) {
    const runner = {
      ...host,
      environment: { ...host.environment, PATH: path },
      execution: () => transport,
    };
    const profile = await commandProfile({
      ...inputs,
      host: runner,
      state: home,
      tools: new Map(),
    });
    const planned = await planCandidate({
      ...inputs,
      host: runner,
      contract: repositoryHead(),
      places: places(home),
      reportRoot,
      profile,
      profileDigest: environmentProfileDigest(profile.environment, profile.tools),
    });
    return { planned, profile };
  }
  return { plan, root, repository, reportRoot };
}

test('command profile and plan bind the first independent setup-pnpm launcher', async (t) => {
  const cmd = command({ tool: 'pnpm', args: ['test'] });
  const f = await planning(t, project([cmd]));
  const name = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const forbidden = program(join(f.repository, 'node_modules/.bin'), name);
  const setup = program(join(f.root, 'setup-pnpm/node_modules/.bin/bin'), name);
  const later = program(join(f.root, 'other'), name);
  await assert.rejects(f.plan(adapter, dirname(forbidden)), { stop: 'tool_missing' });
  const { profile, planned } = await f.plan(
    adapter,
    [forbidden, setup, later].map((path) => dirname(path)).join(delimiter),
  );
  const tool = planned.basePlan.steps[0]!.command.tool;
  assert.equal(tool, 'command-' + cmd.name);
  assert.partialDeepStrictEqual(JSON.parse(profile.tools.get(tool)!.args[1]!), {
    start: setup,
    file: setup,
  });
});
