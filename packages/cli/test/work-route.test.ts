// The refusal oracle counts receiver invocations, including login, independently
// of the exit and the result. Its expectations come from the admission table.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import { writer } from '../../router/test/support/work-client.ts';
import { runWorkTurn } from '../../router/src/work/turn.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { project, workCommand } from './support/work.ts';
import { makeWorld } from './support/world.ts';

type Command = ReturnType<typeof workCommand>;
const base = project();
const [release] = base.security.providerData;
const review = { providerData: [{ ...release, operations: ['review'] }] };
const refused: readonly [string, string, object?, ((c: Command) => void)?][] = [
  ['review only', 'provider_data_unreleased', { security: review }],
  ['no release', 'provider_data_missing', { security: {} }],
  [
    'base side only',
    'provider_data_unreleased',
    { security: { providerData: [{ ...release, sides: ['base'] }] } },
  ],
  ['version six', 'role_unassigned', { schemaVersion: 6, work: undefined, security: review }],
  ['role ineligible', 'role_unassigned', { work: { roles: [] } }],
  ['unmarked', 'subscription_not_personal'],
  [
    'personal allowance on CI',
    'subscription_not_personal',
    {},
    ({ environment }) => {
      environment.CI = 'true';
    },
  ],
  [
    'base missing',
    'base_unrelated',
    {},
    ({ options }) => {
      options['--base'] = '0'.repeat(40);
    },
  ],
  [
    'base without configuration',
    'config_refused',
    {},
    ({ options, f }) => {
      options['--base'] = f.git('rev-parse', 'HEAD^');
    },
  ],
  [
    'Git inside the tree',
    'invalid_request',
    {},
    ({ options, f }) => {
      options['--git'] = join(f.tree, 'original');
    },
  ],
  [
    'remote launcher',
    'route_unsupported',
    {},
    ({ options }) => {
      options['--launcher'] = 'wsl';
    },
  ],
  [
    'unregistered',
    'worktree_invalid',
    {},
    ({ options, f }) => {
      options['--worktree'] = f.state;
    },
  ],
  [
    'detached',
    'branch_invalid',
    {},
    ({ f }) => {
      f.git('switch', '--detach');
    },
  ],
  [
    'read-only provider',
    'route_unsupported',
    {
      models: [{ ...base.models[0], provider: 'anthropic' }, base.models[1]],
      security: { providerData: [{ ...release, provider: 'anthropic' }] },
    },
  ],
  [
    'wrong hooks',
    'hooks_invalid',
    {},
    ({ f }) => {
      f.git('config', 'core.hooksPath', f.root);
    },
  ],
  [
    'main checkout',
    'worktree_invalid',
    {},
    ({ f, options }) => {
      options['--worktree'] = f.main;
    },
  ],
  [
    'foreign branch',
    'branch_invalid',
    {},
    ({ f }) => {
      f.git('switch', '-c', 'foreign/branch');
    },
  ],
  [
    'unrelated',
    'base_unrelated',
    {},
    ({ f, options }) => {
      options['--base'] = f.git('commit-tree', 'HEAD^{tree}', '-m', 'Unrelated');
    },
  ],
  [
    'unrepresentable effort',
    'config_refused',
    { models: [{ ...base.models[0], effort: 'bad/effort' }, base.models[1]] },
  ],
  [
    'unsupported effort',
    'invalid_request',
    { models: [{ ...base.models[0], effort: 'unsupported' }, base.models[1]] },
  ],
  [
    'unrepresentable model',
    'invalid_request',
    { models: [{ ...base.models[0], model: 'bad/model' }, base.models[1]] },
  ],
  [
    'no prior job',
    'continuation_invalid',
    {},
    ({ options }) => {
      options['--conversation'] = randomUUID();
    },
  ],
  [
    'installation override',
    'invalid_option',
    {},
    ({ options, f }) => {
      options['--config-dir'] = f.root;
    },
  ],
  [
    'answer in worktree',
    'invalid_option',
    {},
    ({ options, f }) => {
      options['--answer'] = join(f.tree, 'answer');
    },
  ],
];

for (const [fact, code, change, setup] of refused) {
  test('public refusal and twin: ' + fact, compiledToyOptions(), async (t) => {
    const c = workCommand(t, { ...project(), ...change }, fact !== 'unmarked');
    setup?.(c);
    const denied = await c.invoke();
    assert.equal(c.client.calls().length, 0);
    assert.equal(denied.refusal, code, JSON.stringify(denied));
    const twin = workCommand(t);
    const accepted = await twin.invoke();
    assert.equal(accepted.exit, 0, JSON.stringify(accepted));
    assert.deepEqual(
      twin.client.calls().map((call) => call.args[0]),
      ['login', 'exec'],
    );
  });
}

test(
  'one commit through both hooks binds a result and the last private answer',
  compiledToyOptions(),
  async (t) => {
    const c = workCommand(t);
    const { f } = c;
    const output = join(f.root, 'result.json');
    const answer = join(f.root, 'answer');
    const summary = await c.invoke({ '--result': output, '--answer': answer });
    assert.equal(summary.result, output, JSON.stringify(summary));
    assert.equal(summary.probeRecord, join(f.root, 'job-record.json'));
    assert.equal(summary.exit, 0);
    const result = c.result(summary);
    assert.deepEqual(result.binding, {
      delivery: 'D1',
      base: f.base,
      head: f.git('rev-parse', 'HEAD'),
    });
    assert.equal(f.git('rev-parse', 'HEAD^'), f.base);
    assert.equal(f.git('show', 'HEAD:original'), 'changed');
    assert.equal(result.worktreeClean, true);
    assert.deepEqual(
      readFileSync(join(f.main, '.githooks', 'trace'), 'utf8')
        .trim()
        .split(/\r?\n/u),
      ['pre-commit', 'commit-msg', 'pre-commit', 'commit-msg'],
    );
    assert.equal(readFileSync(answer, 'utf8'), 'finished\nprivate last message');
    for (const name of ['started', 'ended'])
      assert.equal(statSync(join(c.jobDirectory(summary.job), name)).size, 0);
    assert.equal((await c.invoke({ '--result': output })).refusal, 'output_exists');
    assert.equal(c.client.calls().length, 2);
  },
);

for (const path of ['AGENTS.override.md', 'agents.override.md', '.Codex/hooks.json', '.agents/x']) {
  test(
    'project file blocks staging and the next login: ' + path,
    compiledToyOptions(),
    async (t) => {
      const c = workCommand(t);
      const { f } = c;
      const blocked = c.result(await c.invoke({}, path));
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.cause, 'project_files_changed');
      assert.equal(blocked.binding.head, f.base);
      assert.equal(f.git('rev-parse', 'HEAD'), f.base);
      assert.equal(f.git('diff', '--cached', '--name-only'), '');
      assert.equal(readFileSync(join(f.tree, path), 'utf8'), 'added');
      assert.equal(readFileSync(join(f.tree, 'original'), 'utf8'), 'changed');
      const resume = { '--conversation': blocked.conversation! };
      assert.equal((await c.invoke(resume)).refusal, 'project_files_changed');
      assert.equal(c.client.calls().length, 2);

      unlinkSync(join(f.tree, path));
      const repaired = c.result(await c.invoke(resume));
      assert.equal(repaired.status, 'finished');
      assert.equal(f.git('rev-parse', 'HEAD^'), f.base);
      assert.equal(f.git('diff', '--name-only', f.base, 'HEAD'), 'original');
      assert.equal(c.client.calls().length, 4);
    },
  );
}

test(
  'hook refusal leaves the staged change and diagnostics for a repair',
  compiledToyOptions(),
  async (t) => {
    const c = workCommand(t);
    const { f } = c;
    const hook = join(f.main, '.githooks', 'pre-commit');
    const original = readFileSync(hook);
    writeFileSync(hook, '#!/bin/sh\necho "temrax-hook: blocked: example" >&2\nexit 1\n');
    const summary = await c.invoke();
    const result = c.result(summary);
    assert.equal(summary.cause, 'commit_refused');
    assert.equal(summary.exit, 2);
    assert.equal(result.reportState, 'blocked');
    assert.equal(result.binding.head, f.base);
    assert.equal(result.worktreeClean, false);
    assert.equal(result.attempts[0]!.outcome, 'completed');
    assert.equal(f.git('show', ':original'), 'changed');
    assert.equal(
      readFileSync(join(c.jobDirectory(summary.job), 'commit-findings'), 'utf8'),
      'temrax-hook: blocked: example\n',
    );
    writeFileSync(hook, original);
    const repair = c.result(await c.invoke({ '--conversation': result.conversation! }));
    assert.equal(repair.status, 'finished');
    assert.equal(repair.conversation, result.conversation);
  },
);

test(
  'invalid conversation blocks without losing usage or committing',
  compiledToyOptions(),
  async (t) => {
    const c = workCommand(t);
    const summary = await c.invoke({}, 'bad thread');
    const saved = c.result(summary);
    assert.equal(summary.exit, 2);
    assert.equal(summary.cause, 'invalid_response');
    assert.equal(saved.status, 'blocked');
    assert.equal(saved.conversation, null);
    assert.deepEqual(saved.attempts[0]!.usage, { inputTokens: 101, outputTokens: 23 });
    assert.equal(saved.binding.head, c.f.base);
    assert.equal(saved.worktreeClean, false);
  },
);

test(
  'only the originating tree, branch, delivery and client can continue a private conversation',
  compiledToyOptions(),
  async (t) => {
    const c = workCommand(t);
    const first = c.result(await c.invoke());
    const other = writer(c.f, 'other-client');
    const resume = { '--conversation': first.conversation! };
    const different: Record<string, string>[] = [
      { '--delivery': 'D2' },
      { '--worktree': c.secondTree() },
      { '--codex': other.executable },
      { '--codex-home': other.home },
    ];
    for (const option of different)
      assert.equal((await c.invoke({ ...resume, ...option })).refusal, 'continuation_invalid');
    c.f.git('switch', '-c', 'codex/renamed');
    assert.equal((await c.invoke(resume)).refusal, 'continuation_invalid');
    // Keep even the original branch name and change only the physical tree.
    const tree = join(c.f.root, 'elsewhere');
    c.f.git('worktree', 'add', tree, 'codex/package');
    assert.equal(
      (await c.invoke({ ...resume, '--worktree': tree })).refusal,
      'continuation_invalid',
    );
    c.f.git('-C', tree, 'switch', '--detach');
    assert.equal(c.client.calls().length, 2);
    assert.equal(other.calls().length, 0);
    c.f.git('switch', 'codex/package');
    const next = c.result(await c.invoke(resume));
    assert.notEqual(next.job, first.job);
    assert.equal(next.conversation, first.conversation);
    assert.deepEqual(c.client.calls().at(-1)!.args.slice(-3), ['resume', first.conversation, '-']);
    const original = c.jobDirectory(first.job);
    const proof = readdirSync(original).find((name) => name.startsWith('conversation-'))!;
    unlinkSync(join(original, proof));
    assert.equal((await c.invoke(resume)).refusal, 'continuation_invalid');
    assert.equal(c.client.calls().length, 4);
  },
);

test(
  'a failed login produces no subscription attempt and releases both reservations',
  compiledToyOptions(),
  async (t) => {
    const c = workCommand(t);
    const flag = join(c.client.home, 'login-fails');
    writeFileSync(flag, '');
    const result = join(c.f.root, 'result.json');
    const refusal = await c.invoke({ '--result': result });
    assert.equal(refusal.refusal, 'authentication_failed');
    assert.deepEqual(
      c.client.calls().map((call) => call.args[0]),
      ['login'],
    );
    for (const folder of [c.f.root, c.jobDirectory(c.announced[0]!)])
      for (const name of ['result.json', 'job-record.json'])
        assert.equal(existsSync(join(folder, name)), false);
    unlinkSync(flag);
    assert.equal((await c.invoke({ '--result': result })).exit, 0);
  },
);

test(
  'a POSIX executable removed during login fails before reservation without any result or record',
  { skip: process.platform === 'win32' },
  async (t) => {
    const c = workCommand(t);
    const once = join(c.client.home, 'once.cjs');
    writeFileSync(
      once,
      '#!' +
        process.execPath +
        '\n' +
        "require('node:fs').unlinkSync(__filename); require('./stub.cjs');\n",
      { mode: 0o755 },
    );
    const output = join(c.f.root, 'result.json');
    const refusal = await c.invoke({ '--codex': once, '--result': output });
    assert.equal(refusal.refusal, 'launch_failed');
    assert.deepEqual(
      c.client.calls().map((call) => call.args[0]),
      ['login'],
    );
    for (const folder of [c.f.root, c.jobDirectory(c.announced[0]!)])
      for (const name of ['result.json', 'job-record.json'])
        assert.equal(existsSync(join(folder, name)), false);
    assert.equal((await c.invoke({ '--result': output })).exit, 0);
  },
);

test(
  'only the original job can reap an uncertain login through the shared Git directory',
  compiledToyOptions(),
  async (t) => {
    const c = workCommand(t);
    const request = c.f.request();
    const state = placesOf(c.host.home).state;
    createPrivateFolder(state, c.host.platform, c.host.environment);
    const other = makeWorld(t, { personal: ['openai'] }).host;
    const reap = (host: typeof c.host) =>
      run(
        ['route', 'reap', '--job', request.job, '--worktree', c.f.tree, '--git', request.git],
        host,
      );
    await assert.rejects(
      runWorkTurn({
        ...request,
        state,
        adapter: {
          ...request.adapter,
          async run(input) {
            input.starting('login');
            const proof = await nativeExecution(join(input.directory, 'login'))({
              executable: process.execPath,
              args: ['-e', ''],
              env: request.environment,
              input: '',
              cwd: c.f.tree,
              deadline: input.deadline,
            });
            assert.ok(proof.confirmedEnd);
            throw new UnconfirmedEnd();
          },
        },
      }),
      { code: 'end_unconfirmed' },
    );
    assert.equal(await reap(other), 2);
    assert.equal((await c.invoke({}, 'write', other)).refusal, 'worktree_busy');
    assert.equal(c.client.calls().length, 0);
    assert.equal(await reap(c.host), 0);
    assert.equal((await c.invoke()).exit, 0);
  },
);

// In a shared process the test runner also listens for termination signals.
// Deliver the signal only to the handler registered by this invocation.
function waitingTurn(c: Command, signal: 'SIGINT' | 'SIGTERM') {
  const prior = new Set(process.listeners(signal));
  const running = c.invoke({}, 'stop');
  const added = process.listeners(signal).filter((listener) => !prior.has(listener));
  assert.equal(added.length, 1);
  return { running, cancel: () => added[0]!(signal) };
}

async function live(c: Command, running: Promise<unknown>) {
  const until = Date.now() + 60000;
  while (Date.now() < until) {
    const id = c.announced[0];
    if (id) {
      const lines: string[] = [];
      await run(['route', 'status', '--job', id], { ...c.host, write: (line) => lines.push(line) });
      const status = JSON.parse(lines[0]!);
      if (status.steps === 1) {
        assert.deepEqual(status, {
          state: 'running',
          elapsedMs: status.elapsedMs,
          steps: 1,
          tokens: null,
          lastEvent: 'item.completed',
        });
        return;
      }
    }
    await Promise.race([delay(50), running.then((value) => assert.fail(JSON.stringify(value)))]);
  }
  assert.fail('no live status');
}

test(
  'the base work deadline stops the supervised writer independently of review timeouts',
  compiledToyOptions(),
  async (t) => {
    const config = project();
    config.work.timeoutMs = 45000;
    const c = workCommand(t, { ...config, router: { ...config.router, timeoutMs: 1 } });
    const { running, cancel } = waitingTurn(c, 'SIGTERM');
    const now = Date.now;
    const guard = setTimeout(cancel, 60000);
    try {
      await live(c, running);
      // Advance only the coordinator's clock. The supervisor still needs a real
      // cancellation and end proof before the turn can return.
      t.mock.method(Date, 'now', () => now() + 60000);
      const summary = await running;
      assert.equal(summary.cause, 'deadline', JSON.stringify(summary));
      const saved = c.result(summary);
      assert.equal(saved.attempts[0].outcome, 'limit_exceeded');
      assert.equal(saved.binding.head, c.f.base);
      assert.equal(saved.worktreeClean, false);
    } finally {
      clearTimeout(guard);
      t.mock.restoreAll();
      cancel();
      await running;
    }
  },
);

for (const sameTree of [true, false]) {
  test(
    sameTree
      ? 'a second job on the same tree is refused'
      : 'project limit covers another tree until cancellation',
    compiledToyOptions(),
    async (t) => {
      const config = project();
      config.work.maxConcurrentTurns = sameTree ? 2 : 1;
      const c = workCommand(t, config);
      const tree = sameTree ? c.f.tree : c.secondTree();
      const alternate = makeWorld(t, { personal: ['openai'] }).host;
      assert.notEqual(alternate.home, c.host.home);
      const second = (caller = c.host) =>
        c.invoke({ '--worktree': tree, '--repository': tree }, 'write', caller);
      const { running, cancel } = waitingTurn(c, 'SIGINT');
      try {
        await live(c, running);
        for (const caller of [alternate, c.host]) {
          const denied = await second(caller);
          assert.equal(c.client.calls().length, 2);
          assert.equal(denied.refusal, sameTree ? 'worktree_busy' : 'work_limit');
        }
      } finally {
        cancel();
        await running;
      }
      const summary = await running;
      const stopped = c.result(summary);
      assert.equal(summary.cause, 'aborted');
      assert.equal(stopped.binding.head, c.f.base);
      assert.equal(stopped.worktreeClean, false);
      const supervisor = process.platform === 'win32' ? windows : posix;
      const ticket = supervisor.recover(join(c.jobDirectory(stopped.job), 'client'))!;
      assert.equal(supervisor.inspect(ticket).state, 'confirmed-end');
      assert.equal((await second()).exit, 0);
      assert.equal(c.client.calls().length, 4);
    },
  );
}
