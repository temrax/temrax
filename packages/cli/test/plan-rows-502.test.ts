// The parts of QA plan rows A6, F2, F8, G3, H1 and I3 that no other test asserts.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ghCommand } from '@temrax/core';
import { MISSING, platform } from '../../vcs-github/test/support/world.ts';
import { run } from '../src/cli.ts';
import { deliverProject } from '../src/deliver.ts';
import { removeDeadCheckouts } from '../src/gate-checkouts.ts';
import type { Host } from '../src/host.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { gateWorld } from './support/gate-world.ts';
import { git, onPlatform } from './support/review-platform.ts';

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
  const args = world.gateArgs();
  args.splice(args.indexOf('--checkout'), 2);
  args.push('--vcs', 'github', '--gh', join(world.world.root, 'gh-stand-in'));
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
