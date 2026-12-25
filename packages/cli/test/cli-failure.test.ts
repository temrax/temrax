// What the command line says of a failure nobody expected: its kind, and of what the system said
// at most a code of a closed list. Never a path and never a message. Values are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { makeHost } from './support/world.ts';

const PLACE = 'X:\\invented\\place';

test('an unexpected failure names a code of the closed list and nothing else of the system', async (t) => {
  for (const [code, named] of [
    ['EPERM', true],
    ['EBUSY', true],
    ['EACCES', true],
    ['ENOSPC', false],
    ['INVENTED_CODE', false],
  ] as const) {
    const { host, lines } = makeHost(t);
    // The first thing the command asks its host fails as the system fails.
    const failing = new Proxy(host, {
      get(target, property, receiver) {
        if (property === 'home')
          throw Object.assign(new Error(`${code}: operation refused, rename '${PLACE}'`), {
            code,
            path: PLACE,
          });
        return Reflect.get(target, property, receiver);
      },
    });
    assert.equal(await run(['slot', 'status'], failing), EXIT.failed, code);
    assert.deepEqual(JSON.parse(lines.at(-1)!), {
      command: 'slot',
      exit: EXIT.failed,
      failure: 'Error',
      ...(named ? { code } : {}),
    });
    assert.ok(!lines.at(-1)!.includes('invented'), code);
  }
});
