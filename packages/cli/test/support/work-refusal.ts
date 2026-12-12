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

async function runTwin(t: TestContext) {
  const twin = workCommand(t);
  const accepted = await twin.invoke();
  return { accepted, calls: twin.client.calls().map((call) => call.args[0]) };
}

// Every row has the same unmodified command as its positive control. Share
// only its observations, never a tree or a client with a refusal.
export function refusalOracle() {
  let control: ReturnType<typeof runTwin> | undefined;
  return async (t: TestContext, [fact, code, change, setup]: Refusal) => {
    const c = workCommand(t, { ...project(), ...change }, fact !== 'unmarked');
    setup?.(c);
    const denied = await c.invoke();
    assert.equal(c.client.calls().length, 0);
    assert.equal(denied.refusal, code, JSON.stringify(denied));
    control ??= runTwin(t);
    const { accepted, calls } = await control;
    assert.equal(accepted.exit, 0, JSON.stringify(accepted));
    assert.deepEqual(calls, ['login', 'exec']);
  };
}
