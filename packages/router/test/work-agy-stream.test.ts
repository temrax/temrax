import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { agyStream } from '../src/work/agy-stream.ts';
import { slugFor } from '../src/providers/agy-cli.ts';

const id = randomUUID();
const tree = 'fixture';
const model = 'gemini-4-neon-high';
const init = {
  event: 'init',
  conversation_id: id,
  init: { model, cwd: tree, permission_mode: 'proceed-in-sandbox' },
};
const usage = {
  input_tokens: 20,
  cache_read_tokens: 8,
  output_tokens: 10,
  thinking_tokens: 6,
  total_tokens: 30,
};
const result = {
  conversation_id: id,
  num_turns: 1,
  status: 'SUCCESS',
  response: 'finished',
  usage,
};
const complete = { event: 'result', result };
const step = {
  conversation_id: id,
  step_type: 'tool',
  tool_name: 'read_file',
  tool_info: { name: 'read_file', output: 'ok' },
  state: 'DONE',
  usage,
};
const event = { event: 'step_update', step_update: step };

function parse(
  rows: unknown[],
  previous: ReturnType<ReturnType<typeof agyStream>['snapshot']> = null,
  stderr = false,
) {
  const stream = agyStream(
    { tree, conversation: previous ? id : null, progress: () => {} },
    model,
    previous,
  );
  for (const row of rows) {
    const bytes = Buffer.from(JSON.stringify(row) + '\n');
    stream.output(bytes.subarray(0, 7));
    stream.output(bytes.subarray(7));
  }
  if (stderr) stream.stderr();
  return { ...stream.finish(), snapshot: stream.snapshot() };
}

test('the closed table accepts exactly the supported levels', () => {
  for (const name of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium']) {
    for (const level of ['low', 'medium', 'high'])
      assert.equal(slugFor(name, level), name + '-' + level);
    for (const level of ['', 'auto', 'HIGH', 'high-extra'])
      assert.equal(slugFor(name, level), null);
  }
  assert.equal(slugFor('gemini-4-carbon', 'xhigh'), null);
  assert.equal(slugFor('gemini-4-neon', 'xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(slugFor('gemini-helium', 'xhigh'), 'gemini-helium-xhigh');
  // The API knows a level more than the client.
  assert.equal(slugFor('gemini-helium', 'minimal'), null);
  assert.equal(slugFor('unknown', 'high'), null);
});

test('the cumulative answer alone bills the turn, with the cache included once', () => {
  const first = parse([init, event, event, complete]);
  assert.equal(first.cause, null);
  assert.deepEqual(first.usage, {
    input_tokens: 28,
    input_tokens_details: { cached_tokens: 8 },
    output_tokens: 10,
  });
  assert.ok(first.snapshot);
  const next = {
    input_tokens: 22,
    cache_read_tokens: 13,
    output_tokens: 13,
    thinking_tokens: 8,
    total_tokens: 35,
  };
  const resume = (changes: object) =>
    parse(
      [
        init,
        event,
        { event: 'result', result: { ...result, num_turns: 2, usage: { ...next, ...changes } } },
      ],
      first.snapshot,
    );
  assert.deepEqual(resume({}).usage, {
    input_tokens: 7,
    input_tokens_details: { cached_tokens: 5 },
    output_tokens: 3,
  });
  for (const changes of [
    { input_tokens: 19, total_tokens: 32 },
    { thinking_tokens: 5 },
    { cache_read_tokens: 7 },
    { output_tokens: 9, total_tokens: 31 },
    { thinking_tokens: 10 },
    { total_tokens: 36 },
  ]) {
    const bad = resume(changes);
    assert.equal(bad.cause, 'invalid_response');
    assert.equal(bad.usage, null);
    assert.equal(bad.snapshot, null);
  }
  assert.equal(parse([init, complete], first.snapshot).cause, 'invalid_response');
});

test('step_update reports item.completed and increments steps only on DONE', () => {
  const seen: { steps: number; lastEvent: string | null }[] = [];
  const stream = agyStream(
    {
      tree,
      conversation: null,
      progress: ({ steps, lastEvent }) => seen.push({ steps, lastEvent }),
    },
    model,
    null,
  );
  const running = { ...step, state: 'ACTIVE' };
  for (const row of [init, { event: 'step_update', step_update: running }, event, complete])
    stream.output(Buffer.from(JSON.stringify(row) + '\n'));
  const ended = stream.finish();
  assert.equal(ended.cause, null);
  assert.deepEqual(seen, [
    { steps: 0, lastEvent: 'thread.started' },
    { steps: 0, lastEvent: 'item.updated' },
    { steps: 1, lastEvent: 'item.completed' },
    { steps: 1, lastEvent: 'turn.completed' },
  ]);
});

test('an error or denial beats a successful reply and retains measured costs', () => {
  for (const failed of [
    parse([init, { ...event, step_update: { ...step, state: 'ERROR' } }, complete]),
    parse([
      init,
      { ...event, step_update: { ...step, tool_info: { name: 'read_file', error: 'denied' } } },
      complete,
    ]),
    parse([
      init,
      event,
      { ...complete, result: { ...result, denied_actions: [{ action: 'write_file' }] } },
    ]),
    parse([init, event, complete], null, true),
  ]) {
    assert.equal(failed.cause, 'invalid_response');
    assert.equal(failed.conversation, null);
    assert.equal(failed.usage?.input_tokens, 28);
  }
});

test('a missing, repeated, foreign or contradictory event cannot authorize a commit', () => {
  for (const rows of [
    [complete],
    [init, event],
    [init, event, complete, complete],
    [init, complete, event],
    [init, init, complete],
    [init, { ...event, step_update: { ...step, conversation_id: randomUUID() } }, complete],
    [init, { ...complete, result: { ...result, conversation_id: randomUUID() } }],
    [init, { ...complete, result: { ...result, num_turns: 2 } }],
    [init, { ...complete, result: { ...result, usage: null } }],
    [{ ...init, init: { ...init.init, cwd: 'foreign' } }, complete],
    [{ ...init, init: { ...init.init, permission_mode: 'turbo' } }, complete],
  ])
    assert.equal(parse(rows).cause, 'invalid_response');
  assert.equal(
    parse([{ ...init, init: { ...init.init, model: 'gemini-4-neon-low' } }, complete]).cause,
    'model_mismatch',
  );
});
