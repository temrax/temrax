import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import { writer } from './support/work-client.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { codexWorker } from '../src/work/codex.ts';
import { readWorkStatus } from '../src/work/files.ts';
import { workStream } from '../src/work/stream.ts';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture, type WorkFixture } from './support/work.ts';

after(removeWorkFixtures);

function nativeWriter(f: WorkFixture) {
  const { executable, home, calls } = writer(f);
  const request = f.request();
  const adapter = codexWorker({
    executable,
    home,
    personalHost: f.host,
    environment: { ...request.environment, OPENAI_API_KEY: 'invented' },
  });
  return { request: { ...request, adapter }, calls };
}

test(
  'native writer receives only stdin, resumes its thread and commits after end proof',
  compiledToyOptions(),
  async () => {
    const f = workFixture();
    const { request, calls } = nativeWriter(f);
    const result = await runWorkTurn(request);
    assert.equal(result.cause, null);
    assert.equal(result.reportState, 'finished');
    assert.equal(f.git('show', 'HEAD:original'), 'changed');
    assert.equal(
      readFileSync(join(result.directory, 'answer'), 'utf8'),
      'finished\nprivate last message',
    );
    assert.deepEqual(result.attempt.usage, {
      input_tokens: 101,
      input_tokens_details: { cached_tokens: 11 },
      output_tokens: 23,
    });
    const status = readWorkStatus(f.state, request.job)!;
    assert.deepEqual(status, {
      state: 'finished',
      elapsedMs: status.elapsedMs,
      steps: 2,
      tokens: 124,
      lastEvent: 'turn.completed',
    });
    const [login, call] = calls();
    assert.deepEqual(login?.args.slice(0, 2), ['login', 'status']);
    assert.equal(login?.input, '');
    assert.ok(call);
    assert.equal(call.input, request.brief);
    assert.equal(call.cwd, f.tree);
    assert.equal(call.account, undefined);
    assert.equal(call.scratch, join(result.directory, 'scratch'));
    const args = call.args;
    assert.equal(args[0], 'exec');
    assert.equal(args.at(-1), '-');
    assert.equal(args.includes('--ignore-rules'), false);
    assert.equal(args.includes(request.brief), false);
    assert.ok(args.includes('projects={' + JSON.stringify(f.tree) + '={trust_level="trusted"}}'));
    assert.ok(args.some((arg) => arg.startsWith('features=') && arg.includes('hooks=true')));
    for (const setting of [
      'forced_login_method="chatgpt"',
      'approval_policy="never"',
      'web_search="disabled"',
      'default_permissions="temrax_work"',
    ])
      assert.ok(args.includes(setting));
    const permissions = args.find((arg) => arg.startsWith('permissions.temrax_work='))!;
    assert.ok(permissions.includes('network={enabled=false}'));
    assert.ok(!permissions.includes('":root"'));
    for (const folder of [f.tree, call.scratch])
      assert.ok(permissions.includes(JSON.stringify(folder) + '="write"'));
    assert.equal(permissions.match(/="write"/gu)?.length, 2);
    for (const path of ['.codex', '.agents', 'AGENTS.md', 'AGENTS.override.md'])
      assert.ok(permissions.includes(JSON.stringify(join(f.tree, path)) + '="read"'));
    for (const name of ['.git', '.env*', '*.key'])
      assert.ok(permissions.includes('"**/' + name + '"="deny"'));
    const conversation = result.attempt.conversation!;
    const next = await runWorkTurn({
      ...request,
      job: randomUUID(),
      brief: 'continue',
      conversation,
    });
    assert.equal(next.cause, null);
    assert.equal(next.head, result.head);
    assert.equal(next.attempt.conversation, conversation);
    assert.deepEqual(calls().at(-1)!.args.slice(-3), ['resume', conversation, '-']);
  },
);

test(
  'status is live and content-free, stop confirms the tree before another start',
  compiledToyOptions(),
  async () => {
    const f = workFixture();
    const { request } = nativeWriter(f);
    const stop = new AbortController();
    const running = runWorkTurn({ ...request, brief: 'stop', signal: stop.signal });
    const read = () => readWorkStatus(f.state, request.job);
    const deadline = Date.now() + 60_000;
    try {
      while (!read()?.steps && Date.now() < deadline)
        await Promise.race([
          delay(50),
          running.then(() => assert.fail('stopped before cancellation')),
        ]);
      const status = read()!;
      assert.deepEqual(status, {
        state: 'running',
        elapsedMs: status.elapsedMs,
        steps: 1,
        tokens: null,
        lastEvent: 'item.completed',
      });
      assert.equal(existsSync(join(f.state, 'work', 'v1', 'jobs', request.job, 'answer')), false);
      await assert.rejects(runWorkTurn(f.request()), { code: 'worktree_busy' });
    } finally {
      stop.abort();
    }
    const result = await running;
    assert.equal(result.cause, 'aborted');
    const supervisor = process.platform === 'win32' ? windows : posix;
    const ticket = supervisor.recover(join(result.directory, 'client'))!;
    assert.equal(supervisor.inspect(ticket).state, 'confirmed-end');
    assert.equal(read()?.state, 'blocked');
    assert.equal(f.git('rev-parse', 'HEAD'), f.base);
    assert.equal(readFileSync(join(f.tree, 'original'), 'utf8'), 'partial');
    assert.equal(result.clean, false);
    assert.equal((await runWorkTurn(f.request())).cause, null);
  },
);

test('unusable thread and unknown event keep usage without carrying client content to status', () => {
  const observations: unknown[] = [];
  const stream = workStream((value) => observations.push(value));
  const source = [
    { type: 'thread.started', thread_id: 'private/context' },
    { type: 'private event' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'finished\n✓' } },
    { type: 'turn.completed', usage: { input_tokens: 9, output_tokens: 8 } },
  ]
    .map((row) => JSON.stringify(row))
    .join('\n');
  for (const byte of Buffer.from(source)) stream.output(Buffer.from([byte]));
  const result = stream.finish();
  assert.equal(result.cause, 'invalid_response');
  assert.equal(result.conversation, null);
  assert.equal(result.text, 'finished\n✓');
  assert.deepEqual(result.usage, { input_tokens: 9, output_tokens: 8 });
  assert.deepEqual(observations[1], { steps: 0, tokens: null, lastEvent: 'other' });
  assert.doesNotMatch(JSON.stringify(observations), /private|finished/u);
});

test('a malformed profile or continuation starts nothing', async () => {
  const f = workFixture();
  for (const invalid of [{ model: '/x' }, { effort: '\n' }, { conversation: '--last' }])
    await assert.rejects(runWorkTurn({ ...f.request(), ...invalid }), { code: 'invalid_request' });
  assert.equal(f.starts, 0);
  assert.throws(
    () =>
      codexWorker({
        home: f.root,
        environment: {},
        executable: process.execPath,
        personalHost: null,
      }),
    { code: 'subscription_not_personal' },
  );
});
