import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { setup } from './support/delivery.ts';
import { typedIn } from './support/typed-in.ts';

test('the name of the calling session never changes a delivery', async (t) => {
  const { world, row, hostFor } = await setup(t);
  typedIn(t, world.work);
  const { sessionMarks } = placesOf(world.host.home);
  const deliver = async (named: Record<string, string>) => {
    const host = hostFor([row]);
    const environment = { ...host.environment, ...named };
    const exit = await run(['deliver'], { ...host, environment });
    return [exit, JSON.parse(world.world.lines.at(-1)!)];
  };
  // The tests of the first call serve all of them.
  assert.equal((await deliver({}))[0], EXIT.passed);
  const reference = await deliver({});
  assert.ok(!existsSync(sessionMarks));
  const caller = { CLAUDE_CODE_SESSION_ID: '0a1b2c3d-0000-4000-8000-00000000000a' };
  assert.deepEqual(await deliver(caller), reference);
  const [mark, ...others] = readdirSync(sessionMarks);
  assert.deepEqual(others, []);
  assert.equal(JSON.parse(readFileSync(join(sessionMarks, mark!), 'utf8')).head, world.head);
  rmSync(sessionMarks, { recursive: true });
  writeFileSync(sessionMarks, 'A file in place of the folder');
  assert.deepEqual(await deliver(caller), reference);
  assert.equal(readFileSync(sessionMarks, 'utf8'), 'A file in place of the folder');
});
