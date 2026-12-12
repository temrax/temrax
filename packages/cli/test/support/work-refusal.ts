// The refusal oracle counts receiver invocations, including login, independently
// of the exit and the result. Its expectations come from the admission table.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { project, workCommand } from './work.ts';

type Command = ReturnType<typeof workCommand>;
export type Refusal = readonly [
  fact: string,
  code: string,
  change?: object,
  setup?: (c: Command) => void,
];

export async function checkRefusal(t: TestContext, [fact, code, change, setup]: Refusal) {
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
}
