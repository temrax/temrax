import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { makeHost } from './support/world.ts';

const example = ['verify', 'example'];

test('the cart example runs without a checkout and identifies the wrong total', async (t) => {
  const { host, temporary, home, lines } = makeHost(t, null);
  const previous = process.cwd();
  const before = readdirSync(home, { recursive: true });
  const shown: string[] = [];
  const terminal = () => ({ show: (s: string) => shown.push(s), ask: async () => null });
  try {
    process.chdir(temporary);
    assert.equal(await run(example, { ...host, terminal }), EXIT.domainBlocked);
  } finally {
    process.chdir(previous);
  }
  assert.equal(lines.length, 1);
  const answer = JSON.parse(lines[0]!);
  assert.equal(answer.operation, 'example');
  assert.equal(answer.provesDelivery, false);
  assert.equal(answer.outcome, 'red');
  assert.equal(answer.exit, 1);
  assert.deepEqual(answer.passed, ['One item costs 125 cents']);
  assert.deepEqual(answer.failed, ['Two items cost 250 cents']);
  assert.deepEqual(shown, [answer.message]);
  assert.match(answer.message, /ignores quantity/u);
  assert.match(answer.message, /verify check/u);
  assert.deepEqual(readdirSync(temporary), []);
  assert.deepEqual(readdirSync(home, { recursive: true }), before);
});

test('an unavailable runtime is no demonstration and accepts no project options', async (t) => {
  const { host, temporary, lines } = makeHost(t, null);
  const unavailable = { ...host, node: join(temporary, 'absent') };
  assert.equal(await run([...example, '--repository', temporary], unavailable), EXIT.refused);
  assert.equal(JSON.parse(lines[0]!).refusal, 'invalid_option');
  assert.equal(await run([...example, '--help'], unavailable), EXIT.passed);
  assert.match(lines[1]!, /exit 1/u);
  assert.equal(await run(example, unavailable), EXIT.refused);
  const answer = JSON.parse(lines[2]!);
  assert.equal(answer.outcome, 'not_run');
  assert.equal(answer.provesDelivery, false);
  assert.equal(answer.failed, undefined);
});

test('setup and no_change offer the project check before the optional example', () => {
  for (const hint of [cures.checkSetup, cures.noChange]) {
    assert.match(hint, /verify check".*verify example".*optional.*exits 1/u);
  }
});
