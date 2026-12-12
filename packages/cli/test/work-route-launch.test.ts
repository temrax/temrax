import assert from 'node:assert/strict';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { nativeExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { workStream } from '../../router/src/work/stream.ts';
import { runWorkTurn } from '../../router/src/work/turn.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { removeWorkFixtures, workCommand } from './support/work.ts';
import { makeHost } from './support/world.ts';

after(removeWorkFixtures);

test(
  'a failed login frees both reservations before a later attempt fails with only a message',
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
    const summary = await c.invoke({ '--result': result }, 'client failure');
    assert.equal(summary.exit, 2);
    assert.equal(summary.cause, 'invalid_response');
    assert.equal(summary.reason, 'client_error_unclassified');
    assert.doesNotMatch(JSON.stringify(summary), /private login/u);
    const attempt = c.result(summary).attempts[0]!;
    assert.equal(attempt.outcome, 'invalid_response');
    assert.equal(attempt.usage, null);
    assert.deepEqual(
      c.client.calls().map((call) => call.args[0]),
      ['login', 'login', 'exec'],
    );
  },
);

test('an error preserves measured usage and differs from a missing completion', () => {
  const stream = workStream(() => {});
  stream.output(Buffer.from('{"type":"error","message":"unavailable"}\n'));
  stream.output(
    Buffer.from('{"type":"turn.completed","usage":{"input_tokens":8,"output_tokens":3}}'),
  );
  const attempt = stream.finish();
  assert.equal(attempt.cause, 'invalid_response');
  assert.equal(attempt.reason, 'client_error_unclassified');
  assert.deepEqual(attempt.usage, { input_tokens: 8, output_tokens: 3 });
  assert.equal(workStream(() => {}).finish().reason, 'turn_incomplete');
});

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
    const other = makeHost(t, ['openai']).host;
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
