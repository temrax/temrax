import assert from 'node:assert/strict';
import { verifyRules } from '../src/commands/team.ts';
import { runCommand } from '../src/commands/run-command.ts';
import { commandLog, endLines, summary } from '../src/commands/team-summary.ts';
import { teamEvent } from '@temrax/vcs-github';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { gitPath, makeHost } from './support/world.ts';
import { command, configuration, makeRepository } from './support/test-command.ts';
import { capture, until } from './support/verify-interrupt.ts';
import { project, fixture } from './support/team-runner.ts';

test('a failed build strips terminal controls and accounts for the other command', async (t) => {
  const f = fixture(t, {
    ...configuration(
      ['color', 'later'].map((name) => command({ name, args: ['suite.mjs', name] })),
    ),
    teamCheck: 'workflow-pr',
  });
  const result = await f.check();
  assert.equal(result.outcome, 'blocked');
  const text = readFileSync(f.summary, 'utf8');
  for (const surface of [text, f.output.stderr]) {
    assert.match(surface, /safe start\n\[withheld\]\ncompile failed/u);
    assert.ok(!surface.includes('\x1b') && !surface.includes('\x07'));
    assert.doesNotMatch(surface, /Bearer/u);
  }
  assert.doesNotMatch(JSON.stringify(result), /safe start|Bearer|compile failed/u);
  const ran = f.calls().includes('later false');
  assert.equal(text.includes('1 more command did not run.'), !ran);
  assert.equal(text.includes('later, rules of main: passed'), ran);
});
for (const mode of ['timeout', 'quiet']) {
  test(
    'an interrupted command keeps its output and counts only the unstarted command: ' + mode,
    async (t) => {
      const f = fixture(t, {
        ...configuration(
          ['alpha', 'beta'].map((name) => command({ name, args: ['suite.mjs', mode] })),
        ),
        execution: { slots: { runtimeLimitMs: 60000, cancelWaitMs: 1000 } },
        teamCheck: 'workflow-pr',
      });
      // The child records its start after flushing any diagnostic. The deadline only bounds a stuck test.
      const calls = join(f.repository, 'target', 'calls');
      const listeners = capture();
      const [result] = await Promise.all([
        f.check(),
        until(async () => existsSync(calls) && readFileSync(calls, 'utf8').endsWith('\n')).then(
          () => listeners.send('SIGTERM'),
        ),
      ]);
      assert.equal(result.reason, 'interrupted', JSON.stringify(result));
      assert.deepEqual(f.calls(), [mode + ' false']);
      assert.equal(result.commands.length, 1);
      const [entry] = result.commands;
      assert.equal(entry.exit, null);
      assert.equal(entry.outcome, 'no_results');
      assert.deepEqual(entry.problems, ['The command did not finish.']);
      assert.deepEqual(entry.stillRunning, []);
      assert.deepEqual(result.remaining, { base: 1 });
      assert.equal(f.output.stderr.includes('::group::' + entry.name), mode === 'timeout');
      assert.doesNotMatch(JSON.stringify(result), /last compiler line/u);
      const text = readFileSync(f.summary, 'utf8');
      assert.ok(text.includes(entry.name + ', rules of main: no results'));
      assert.match(text, /The command did not finish\./u);
      assert.equal(text.includes('last compiler line'), mode === 'timeout');
      assert.match(text, /1 more command did not run\./u);
    },
  );
}

test('an interruption overrides a finished command report even with exit zero', async (t) => {
  const f = fixture(t, project('workflow-pr'));
  const event = teamEvent(f.environment, () => JSON.stringify(f.pull));
  for (const outcome of ['passed', 'blocked']) {
    const answer = await verifyRules(
      { ...f.host, environment: f.environment },
      { repository: f.repository, git: gitPath() },
      event,
      f.base,
      'base',
      'command',
      async (_host, _repo, _base, _contract, _python, _check, write) => {
        write?.(
          JSON.stringify({
            obligations: [
              { label: 'original', outcome, reason: outcome === 'blocked' ? 'interrupted' : null },
            ],
            commands: [
              { name: 'original', exit: 0, failed: [], flaky: [], problems: [], stillRunning: [] },
            ],
          }),
        );
        return null;
      },
    );
    assert.equal(answer.commands[0]?.outcome, outcome === 'blocked' ? 'no_results' : 'passed');
  }
});

test('a command refused before launch has no results', async (t) => {
  const f = fixture(t, project('workflow-pr'));
  const answer = await verifyRules(
    { ...f.host, environment: f.environment },
    { repository: f.repository, git: gitPath() },
    teamEvent(f.environment, () => JSON.stringify(f.pull)),
    f.base,
    'base',
    'command',
    async (_host, _repo, _base, _contract, _python, _check, write) => {
      write?.(
        JSON.stringify({
          reason: 'no_results',
          commands: [
            {
              name: 'original',
              exit: null,
              failed: [],
              flaky: [],
              stillRunning: [],
              problems: ['The command did not start: the old report cannot be deleted.'],
            },
          ],
        }),
      );
      return null;
    },
  );
  assert.equal(answer.reason, 'no_results');
  assert.equal(answer.commands[0]?.exit, null);
  assert.equal(answer.commands[0]?.outcome, 'no_results');
  summary(f.summary, f.commit, f.base, { outcome: 'blocked', ...answer });
  assert.match(readFileSync(f.summary, 'utf8'), /original, rules of main: no results/u);
  assert.throws(f.calls);
});

test('built-in test results name failed cases and counts without private report locations', async (t) => {
  const f = fixture(
    t,
    {
      ...project('workflow-pr'),
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
    },
    undefined,
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
      'sum.test.mjs':
        "import test from 'node:test'; import assert from 'node:assert/strict'; test('broken addition',()=>assert.equal(1+1,3));test('one',()=>{});test.skip('later',()=>{});",
    },
  );
  const result = await f.check();
  assert.equal(result.reason, 'red_evidence', JSON.stringify(result));
  const failed = result.steps.find((step: { outcome: string }) => step.outcome === 'red');
  assert.ok(failed.name);
  assert.equal(failed.rules, 'base');
  assert.equal(failed.passed, 1);
  assert.equal(failed.skipped, 1);
  assert.match(failed.failed.join('\n'), /broken addition/u);
  assert.doesNotMatch(JSON.stringify(result), /"details"/u);
  const text = readFileSync(f.summary, 'utf8');
  assert.ok(text.includes(failed.name + ', rules of main: red'));
  assert.match(text, /broken addition/u);
  assert.match(text, /rules of main: red, 1 test passed, 1 skipped/u);
  assert.doesNotMatch(text, /"failures"|evidence file/u);
});

test('a build server holding a stream cannot hide the command exit or its final line', async (t) => {
  for (const keepOpen of [false, true]) {
    const world = makeHost(t, null);
    const repo = makeRepository(world.root, {
      'build.mjs': `
      import {spawn} from 'node:child_process';
      import {existsSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      // On Windows the server needs its own process group to outlive this build.
      const server = spawn(process.execPath, ['server.mjs'], {
        stdio: ['ignore', 'ignore', 'inherit'],
        detached: process.platform === 'win32',
        windowsHide: true,
      });
      let ended = false;
      server.once('exit', () => { ended = true; });
      while (!existsSync('ready') && !ended) await delay(25);
      server.unref();
      console.error('last diagnostic');
      process.exitCode=7;
    `,
      'server.mjs': `
      import {existsSync,writeFileSync} from 'node:fs';
      console.error('server ready');
      writeFileSync('ready', String(process.pid));
      if(!${keepOpen})process.exit(0);
      const limit = setTimeout(() => { writeFileSync('expired',''); process.exit(1) }, 120000);
      const poll = setInterval(() => {
        if (existsSync('done')) { clearInterval(poll); clearTimeout(limit); writeFileSync('stopped',''); }
      }, 25);
    `,
    });
    const tail = join(world.root, 'build', 'output');
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const serverPid = () => {
      const ready = join(repo, 'ready');
      if (!existsSync(ready)) return 0;
      const pid = Number(readFileSync(ready, 'utf8').trim());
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
        join(world.root, 'build.json'),
        repo,
      );
      assert.equal(exit, 7);
      assert.deepEqual(readFileSync(tail, 'utf8').trim().split(/\r?\n/u), [
        'server ready',
        'last diagnostic',
      ]);
      assert.ok(!existsSync(join(repo, 'expired')));
    } finally {
      writeFileSync(join(repo, 'done'), '');
      const pid = keepOpen ? serverPid() : 0;
      const guard = Date.now() + 120_000;
      while (
        keepOpen &&
        !existsSync(join(repo, 'expired')) &&
        !existsSync(join(repo, 'stopped')) &&
        (pid ? alive(pid) : Date.now() < guard) &&
        Date.now() < guard
      )
        await delay(25);
    }
    if (keepOpen) assert.ok(existsSync(join(repo, 'stopped')));
  }
});

test('a summary distinguishes one unstarted command from a complete run', (t) => {
  const world = makeHost(t, null);
  const path = join(world.root, 'summary');
  summary(path, 'commit', 'base', { outcome: 'blocked', remaining: { base: 1 } });
  assert.match(readFileSync(path, 'utf8'), /1 more command did not run\./u);
});
test('a compiler failure retains only the tail and no report cannot pass', async (t) => {
  const f = fixture(t, project('workflow-pr', 'compiler'));
  const answer = await f.check();
  assert.equal(answer.outcome, 'blocked');
  assert.doesNotMatch(JSON.stringify(answer), /compiler error at line/u);
  const text = readFileSync(f.summary, 'utf8');
  assert.match(text, /\ncompiler error at line 7\n/u);
  assert.doesNotMatch(text, /xxx|earlier failure/u);
  assert.match(
    f.output.stderr,
    /::group::compiler\n::stop-commands::([^\n]+)\nearlier failure\nx+\ncompiler error at line 7\n+::\1::\n::endgroup::/u,
  );
  const full = 'a'.repeat(8191) + '\n';
  assert.equal(endLines(Buffer.from('ü\n' + full), 8192), full);
  assert.equal(endLines(Buffer.from('ü' + full), 8192), '');
  const sample = Buffer.from('before\nBearer ' + 'x'.repeat(20) + '\nafter\n');
  assert.equal(endLines(sample, 8192), 'before\n[withheld]\nafter\n');
  assert.match(commandLog('test', sample).toString(), /before\n\[withheld\]\nafter/u);
  const log = () =>
    commandLog('test', Buffer.from('first\n' + 'x'.repeat(1024 * 1024) + '\nlast')).toString();
  const one = log();
  assert.notEqual(one, log());
  assert.match(one, /\nlast\n/u);
  assert.doesNotMatch(one, /first|xxx/u);
  const row = 'build output '.repeat(78) + 'complete!\n';
  assert.equal(Buffer.byteLength(row), 1024);
  const exact = row.repeat(1024);
  const body = (input: string) =>
    commandLog('test', Buffer.from(input)).toString().split('\n').slice(2, -3).join('\n');
  assert.equal(body('ü\n' + exact) === exact, true);
  assert.equal(body('ü' + exact) === exact.slice(row.length), true);
  const long = 'a'.repeat(1024 * 1024 - 1) + '\n';
  assert.equal(body('ü\n' + long) === long, true);
  const resource = new URL('https://example.invalid');
  const prefix = 'compiler: 1.2+';
  const visible = prefix + resource.href;
  resource.username = 'sample';
  resource.password = 'sample';
  assert.equal(
    body(visible + '\n' + prefix + resource.href + '\nend'),
    visible + '\n[withheld]\nend',
  );
});

test('unconfigured runs start nothing and a missing report cannot print a verdict', async (t) => {
  const absent = fixture(t, undefined);
  assert.equal(
    (await absent.check(undefined, { GITHUB_WORKFLOW_REF: 'other' })).outcome,
    'not_set_up',
  );
  assert.throws(absent.calls);
  const f = fixture(t, project('workflow-pr', 'silent'));
  const answer = await f.check();
  assert.equal(answer.reason, 'no_results', JSON.stringify(answer));
  assert.match(readFileSync(f.summary, 'utf8'), /&lt;\/pre&gt;\{"outcome":"passed"\}/u);
});

test('a passing report cannot excuse a failing exit and an unusable report cannot pass', async (t) => {
  for (const name of ['exit', 'unreadable', 'skips']) {
    const f = fixture(t, project('workflow-pr', name));
    const result = await f.check();
    assert.equal(
      result.reason,
      name === 'exit' ? 'red_evidence' : 'no_results',
      JSON.stringify(result),
    );
    assert.equal(result.commands[0].exit, name === 'exit' ? 7 : 0);
    assert.equal(result.commands[0].outcome, name === 'exit' ? 'red' : 'no_results');
    if (name === 'skips') assert.match(readFileSync(f.summary, 'utf8'), /1 skipped, 0 passed/u);
  }
});
