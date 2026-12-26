// The parts of QA plan rows A6, A8, F2, F4, F8, G1, G3, G7, H1, H2 and I3 that no other test
// asserts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { ghCommand } from '@temrax/core';
import { addCheckout, removeCheckout } from '@temrax/vcs-github';
import {
  configured,
  fakeGh,
  ok as rest,
  PATHS,
  repositoryAnswer,
  rulesAnswer,
} from '../../vcs-github/test/support/settings-answers.ts';
import { MISSING, ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { checkoutPull, deliverProject } from '../src/deliver.ts';
import { forgetMaker, newCheckout, removeDeadCheckouts } from '../src/gate-checkouts.ts';
import type { Host } from '../src/host.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { redEnvironmentHint } from '../src/red-steps.ts';
import { setup } from './support/delivery.ts';
import { gateWorld, git, type GateWorld } from './support/gate-world.ts';
import { onPlatform } from './support/review-platform.ts';
import { command, commandWorld, configuration, suite } from './support/test-command.ts';
import { gitPath, makeWorld } from './support/world.ts';

/** The arguments of `temrax gate` on GitHub; the host answers in place of the named `gh`. */
function githubGateArgs(world: GateWorld): string[] {
  const args = world.gateArgs();
  args.splice(args.indexOf('--checkout'), 2);
  return [...args, '--vcs', 'github', '--gh', join(world.world.root, 'gh-stand-in')];
}

/** A process writes its maker note beside each folder and ends. */
function endedMaker(folders: readonly string[]): void {
  const source = new URL('../src/gate-checkouts.ts', import.meta.url).href;
  const script =
    `import { makers, noteMaker } from ${JSON.stringify(source)};\n` +
    'for (const folder of process.argv.slice(1)) noteMaker(folder, makers());';
  execFileSync(process.execPath, ['--input-type=module', '-e', script, ...folders]);
  for (const folder of folders) assert.ok(existsSync(folder + '.maker'), 'no maker note');
}

test('row F2: an enqueued delivery never says that anything is merged', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'command', true);
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed, world.world.lines.at(-1));
  const answer = world.last();
  assert.equal(answer.outcome, 'enqueued');
  const { lines, output } = world.world;
  assert.doesNotMatch([...lines, output.stdout, output.stderr].join('\n'), /is merged/iu);
  assert.doesNotMatch(String(answer.message ?? ''), /merged/iu);
});

test('row F8: the start notice comes once before the first execution; without a terminal there is one JSON line', async (t) => {
  const { target, row, hostFor } = await setup(t);
  const base = hostFor([row]);
  const events: string[] = [];
  const written: string[] = [];
  const passedOn: string[] = [];
  const watched: Host = {
    ...base,
    write: (line) => written.push(line),
    output: (_channel, bytes) => passedOn.push(Buffer.from(bytes).toString('utf8')),
    execution: (slot) => {
      const execute = base.execution(slot);
      return (request) => {
        events.push('execution');
        return execute(request);
      };
    },
  };
  const terminal = () => ({
    show: () => {
      events.push('show');
    },
    ask: async () => assert.fail('deliver never prompts'),
  });
  assert.equal(await deliverProject({ ...watched, terminal }, target), EXIT.passed, written.at(-1));
  assert.equal(events[0], 'show');
  assert.ok(events.includes('execution'));
  assert.equal(events.filter((event) => event === 'show').length, 1);

  written.length = 0;
  passedOn.length = 0;
  const quiet = { ...watched, terminal: () => null };
  assert.equal(await deliverProject(quiet, target), EXIT.passed, written.at(-1));
  assert.deepEqual(passedOn, []);
  assert.equal(written.length, 1);
  assert.ok(!written[0]!.includes('\n'));
  assert.equal(JSON.parse(written[0]!).outcome, 'merged');
});

test('row G3: a checkout of 86400000 ms stays, one more goes, also with a link as its maker note', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-plan-rows-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, 'checkouts');
  mkdirSync(parent);
  const now = Date.UTC(2026, 0, 10);
  const checkout = (name: string, ageMs: number) => {
    const folder = join(parent, name);
    mkdirSync(folder);
    writeFileSync(join(folder, '.git'), 'gitdir: /invented/repository/worktrees/' + name + '\n');
    utimesSync(folder, new Date(now - ageMs), new Date(now - ageMs));
    return folder;
  };
  checkout('merge-exact1', 86_400_000);
  checkout('merge-over01', 86_400_001);
  // Followed, the link would name a living maker and keep its checkout at any age.
  const living = { pid: 4002, created: 'living' };
  const note = join(root, 'living.json');
  writeFileSync(note, JSON.stringify(living));
  symlinkSync(note, checkout('merge-linked', 86_400_001) + '.maker');
  removeDeadCheckouts(parent, { current: () => living, state: () => 'living' }, now);
  assert.deepEqual(readdirSync(parent), ['merge-exact1']);
});

test('row H1: a closed pull request lookup that does not complete never advises opening one', async (t) => {
  const { target, hostFor } = await setup(t);
  const base = hostFor([]);
  const host: Host = {
    ...base,
    github: (program) => ({
      run: async (args, input, limit) =>
        args[3]?.includes('pulls?state=closed')
          ? { exit: null, stdout: new Uint8Array() }
          : base.github!(program).run(args, input, limit),
    }),
  };
  await assert.rejects(deliverProject(host, target), (error: unknown) => {
    assert.ok(error instanceof CliRefusal, String(error));
    assert.equal(error.code, 'github_unavailable');
    assert.match(error.message, /could not check whether .* was already merged into main/u);
    assert.match(error.message, /Your work and any saved verification are kept/u);
    assert.match(error.message, /inspect your pull requests on GitHub before opening/u);
    assert.doesNotMatch(error.message, /Push this branch|open one pull request/iu);
    return true;
  });
});

test('row I3: a rate-limited gate says so, keeps the work and names the time only when given', async (t) => {
  const world = await gateWorld(t, { config: { gateEffect: 'observing' } });
  const args = githubGateArgs(world);
  const reset = Date.parse('2026-12-25T13:00:00Z') / 1000;
  for (const [name, headers, limit, when] of [
    [
      'primary',
      `x-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${reset}`,
      'API rate limit exceeded for user.',
      /try again from 13:00 UTC/u,
    ],
    [
      'secondary',
      'x-ratelimit-remaining: 4950',
      'You have exceeded a secondary rate limit.',
      /wait at least a minute/u,
    ],
  ] as const) {
    const answer = `HTTP/2 403\r\n${headers}\r\n\r\n{"message":"${limit}"}`;
    const script = world.world.file(
      `${name}.mjs`,
      `process.stdout.write(${JSON.stringify(answer)});\nprocess.exitCode = 1;\n`,
    );
    const runner = ghCommand({ program: process.execPath, prefix: [script] });
    assert.equal(await world.run(args, { ...world.host, github: () => runner }), EXIT.refused);
    const { refusal, message } = world.last();
    assert.equal(refusal, 'vcs_unavailable');
    assert.match(message, /rate-limited/u);
    assert.match(message, /work and any saved verification are kept/u);
    assert.match(message, when);
    assert.doesNotMatch(message, /sign[ -]?in|gh auth login/iu);
    if (name === 'secondary') assert.doesNotMatch(message, /\d{2}:\d{2} UTC/u);
  }
});

test('row A6: review run with a refused target read starts no job and writes no record', async (t) => {
  const p = onPlatform(t);
  const missing = platform({ read: () => ({ exit: 1, stdout: MISSING }) });
  const host: Host = {
    ...p.host,
    github: () => missing.runner,
    execution: () => assert.fail('no job may start'),
  };
  const args = p.args('run');
  assert.equal(await run(args, host), EXIT.refused, p.world.lines.at(-1));
  assert.equal(p.last().refusal, 'vcs_refused');
  assert.equal(p.api.calls, 0);
  assert.ok(!existsSync(args[args.indexOf('--result') + 1]!));
  assert.equal(git(p.world.repository, ['for-each-ref', 'refs/temrax']), '');
});

test('row A8: doctor exits 1 on a branch mismatch and reads an agreeing branch by its encoded name', async (t) => {
  const world = makeWorld(t);
  const folder = join(world.root, 'project');
  mkdirSync(folder);
  writeFileSync(join(folder, 'temrax.config.json'), '{"schemaVersion":7}');
  const rules = '/repos/temrax/temrax/rules/branches/release%2F2?per_page=100';
  const defaultBranchRef = {
    name: 'release/2',
    target: { oid: 'a'.repeat(40) },
    rules: { totalCount: 1 },
    branchProtectionRule: null,
    refUpdateRule: null,
  };
  const target = { viewerPermission: 'ADMIN', mergeQueue: { id: 'MQ_example' }, defaultBranchRef };
  const gh = process.platform === 'win32' ? 'C:\\tools\\gh.exe' : '/usr/bin/gh';

  const doctor = async (settingsBranch: string) => {
    const answers = configured();
    answers.set(PATHS.repository, rest({ ...repositoryAnswer(), default_branch: settingsBranch }));
    answers.set(rules, rest(rulesAnswer([])));
    const settings = fakeGh(answers);
    const host: Host = {
      ...world.host,
      github: () => ({
        run: async (args, input, limit) => {
          if (args.includes('/user')) return { exit: 0, stdout: new Uint8Array() };
          if (args[1] !== 'graphql') return settings.runner.run(args, input, limit);
          const document = JSON.stringify({ data: { repository: target } });
          return { exit: 0, stdout: Buffer.from(document) };
        },
      }),
    };
    const args = ['doctor', '--config-dir', folder, '--vcs', 'github', '--gh', gh];
    const exit = await run([...args, '--repository-name', 'temrax/temrax'], host);
    const { checks } = JSON.parse(world.lines.at(-1)!) as {
      checks: { id: string; status: string; reason: string | null }[];
    };
    const blocked = checks.filter((check) => check.status === 'blocked');
    return {
      exit,
      blocked: blocked.map((check) => [check.id, check.reason]),
      asked: settings.calls.map((call) => call.at(-1)),
    };
  };

  const mismatch = await doctor('main');
  assert.equal(mismatch.exit, EXIT.domainBlocked);
  assert.deepEqual(mismatch.blocked, [['vcs.github.settings', 'wrong_target']]);
  const agreeing = await doctor('release/2');
  assert.equal(agreeing.exit, EXIT.passed);
  assert.ok(agreeing.asked.includes(rules), agreeing.asked.join(' '));
});

test('row F4: exit 0 and a lone RUST_BACKTRACE line raise no hint, and the hint changes no detail', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-plan-rows-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The answer for one command that names no failed case and printed `text`.
  const hint = (text: string, exit: number) => {
    const output = join(root, 'output.log');
    writeFileSync(output, text);
    const entry = { name: 'build', exit, output, failed: [], flaky: [] };
    return redEnvironmentHint(cures.redCommand, [], [{ ...entry, problems: [], stillRunning: [] }]);
  };
  const needed = 'Error: DATABASE_URL is not set\n';
  const lone = 'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n';
  assert.equal(hint(needed, 1), cures.redTestOfCommandEnvironment);
  assert.equal(hint(needed, 0), null);
  assert.equal(hint(lone, 1), null);

  // All of an answer of the command line but the hint, with each kept file by its name.
  const details = async (message: string) => {
    const report = suite(`<testcase name="needs"><failure message="${message}"/></testcase>`);
    const plan = { write: { 'target/b.xml': report }, complain: message + '\n', exit: 1 };
    const files = { 'plan.json': JSON.stringify(plan) };
    const { line } = await commandWorld(t, files, configuration([command()])).verify();
    const commands = line.commands.map((entry: { output: string; reports: string[] }) => ({
      ...entry,
      output: basename(entry.output),
      reports: entry.reports.map((file) => basename(file)),
    }));
    const { reason, environmentHint } = line;
    const keys = Object.keys(line).filter((key) => key !== 'environmentHint');
    return { environmentHint, rest: { keys, reason, hint: line.hint, commands } };
  };
  const hinted = await details('Error: DATABASE_URL is not set');
  const plain = await details('Error: expected 1 to equal 2');
  assert.equal(hinted.environmentHint, cures.redTestOfCommandEnvironment);
  assert.equal(plain.environmentHint, undefined);
  assert.deepEqual(hinted.rest, plain.rest);
});

test('row G1: a checkout of an ended maker goes with its registration, young or old, its pid in use again or not', async (t) => {
  const world = makeWorld(t);
  const parent = join(world.root, 'checkouts');
  mkdirSync(parent);
  const repo = { repository: world.repository, git: gitPath() };
  const registered = () =>
    git(world.repository, ['worktree', 'list', '--porcelain']).split('\n\n').length - 1;
  const [young, recheckYoung, old, reused] = [
    'merge-young1',
    'recheck-young2',
    'merge-old001',
    'merge-reused',
  ].map((name) => {
    const folder = join(parent, name);
    git(world.repository, ['worktree', 'add', '--detach', '--quiet', folder, world.base]);
    return folder;
  }) as [string, string, string, string];
  endedMaker([young, recheckYoung, old]);
  const before = new Date(Date.now() - 2 * 86_400_000);
  utimesSync(old, before, before);
  // This process has the number now; the note names a process of another creation time.
  const { created } = JSON.parse(readFileSync(young + '.maker', 'utf8')) as { created: string };
  writeFileSync(reused + '.maker', JSON.stringify({ pid: process.pid, created }));
  assert.equal(registered(), 4);

  // What the next gate does: it removes the dead, adds its own checkout and removes that.
  const next = newCheckout(parent, 'merge');
  await addCheckout(repo, world.base, next);
  await removeCheckout(repo, next);
  forgetMaker(next);
  assert.deepEqual(readdirSync(parent), []);
  assert.equal(registered(), 0);
});

test('row G7: an ended leftover planted right before deliver, and before gate, is gone right after', async (t) => {
  const plant = (home: string, repository: string, commit: string) => {
    const { state } = placesOf(home);
    createPrivateFolder(state, process.platform, process.env);
    const parent = join(state, 'gate', 'checkouts');
    mkdirSync(parent, { recursive: true });
    const folder = join(parent, 'merge-left01');
    git(repository, ['worktree', 'add', '--detach', '--quiet', folder, commit]);
    endedMaker([folder]);
    return folder;
  };
  const assertGone = (folder: string, repository: string) => {
    assert.ok(!existsSync(folder));
    assert.ok(!existsSync(folder + '.maker'));
    assert.deepEqual(readdirSync(join(folder, '..')), []);
    assert.doesNotMatch(git(repository, ['worktree', 'list', '--porcelain']), /merge-left01/u);
  };

  const delivery = await setup(t);
  const { world, target, row, hostFor } = delivery;
  const beforeDeliver = plant(world.world.host.home, world.work, world.base);
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  assertGone(beforeDeliver, world.work);

  const alone = await gateWorld(t, { config: { gateEffect: 'observing' } });
  const github = platform({
    read: () =>
      ok(pullAnswer({ headRefOid: alone.head, baseRef: { target: { oid: alone.base } } })),
  });
  const host = { ...alone.host, github: () => github.runner };
  const args = [...githubGateArgs(alone), '--ci', 'none'];
  const beforeGate = plant(alone.world.host.home, alone.bare, alone.base);
  assert.equal(await alone.run(args, host), EXIT.passed, JSON.stringify(alone.last()));
  assertGone(beforeGate, alone.bare);
});

test('row H2: the closed lookup asks with a --jq that keeps an answer that is no list', async (t) => {
  const { target, hostFor } = await setup(t);
  const base = hostFor([]);
  let closed: readonly string[] = [];
  const host: Host = {
    ...base,
    github: (program) => ({
      run: async (args, input, limit) => {
        if (args[3]?.includes('pulls?state=closed')) closed = args;
        return base.github!(program).run(args, input, limit);
      },
    }),
  };
  await assert.rejects(checkoutPull(host, target, 'deliver'), { code: 'pull_refused' });
  assert.match(
    closed[closed.indexOf('--jq') + 1] ?? '',
    /^if type == "array" then \[\.\[\] \| \{[^}]+\}\] else \. end$/u,
  );
});
