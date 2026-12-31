import assert from 'node:assert/strict';
import fs, { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { indexPath } from '../src/commands/judge.ts';
import { commit, deliveries, measured, stock } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { PASSED, command, configuration } from './support/test-command.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

// Model the index the older runner wrote, before the verifier reads and hashes it.
// All receipts and green records are then created and checked by the real verifier.
async function withoutValues<T>(deliver: () => Promise<T>) {
  const read = fs.readFileSync;
  let written = false;
  fs.readFileSync = new Proxy(read, {
    apply(fn, self, args) {
      const path = args[0];
      if (
        !written &&
        typeof path === 'string' &&
        path.replaceAll('\\', '/').endsWith('/' + indexPath('tests'))
      ) {
        const index = JSON.parse(read(path, 'utf8'));
        assert.equal(index.kind, 'command-reports');
        assert.ok(index.values);
        delete index.values;
        writeFileSync(path, JSON.stringify(index));
        written = true;
      }
      return Reflect.apply(fn, self, args);
    },
  });
  syncBuiltinESMExports();
  try {
    const result = await deliver();
    assert.equal(written, true);
    return result;
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
}

test('reuse a command without observations until a value is asked for, then run it just once', async (t) => {
  const at = await setup(t, 'command', false, {
    configText: JSON.stringify(configuration([command({ args: ['tool.mjs'], reports: 'stdout' })])),
    files: {
      'tool.mjs': [
        "import {appendFileSync} from 'node:fs';",
        "appendFileSync('../starts','S');",
        "if(process.env.TEMRAX_PROOF) appendFileSync(process.env.TEMRAX_PROOF,'units-after=' + (5 - 3) + '\\n');",
        'console.log(' + JSON.stringify(PASSED) + ');',
      ].join('\n'),
    },
  });
  const starts = () => readFileSync(join(at.world.world.root, 'starts'), 'utf8');
  const { deliver } = deliveries(at);
  const first = await withoutValues(deliver);
  assert.equal(first.exit, 0, JSON.stringify(first.answer));
  assert.equal(starts(), 'S');
  const reused = await deliver();
  assert.equal(reused.answer.green, first.answer.green);
  assert.equal(starts(), 'S');
  commit(at.world.work, stock);
  const fresh = await deliver();
  assert.equal(fresh.exit, 0, JSON.stringify(fresh.answer));
  assert.equal(starts(), 'SS');
  assert.notEqual(fresh.answer.green, first.answer.green);
  assert.equal(fresh.answer.proof.state, 'verified');
  const again = await deliver();
  assert.equal(again.answer.green, fresh.answer.green);
  assert.equal(again.answer.proof.state, 'verified');
  assert.equal(starts(), 'SS');
});

for (const state of ['open', 'dropped']) {
  test('a commit-only ' + state + ' answer after the stop reuses the green run', async (t) => {
    const at = await setup(t);
    const { deliver } = deliveries(at);
    const { work, world } = at.world;
    commit(work, stock, measured("console.log('units-after=' + (5 - 3));"));
    const first = await deliver();
    assert.equal(first.answer.reason, 'proof_missing');
    assert.equal(readFileSync(join(world.root, 'starts'), 'utf8'), 'S');
    commit(work, 'Criterion units-after ' + state + ': confirm in person');
    const second = await deliver();
    assert.equal(second.exit, 0, JSON.stringify(second.answer));
    assert.equal(second.answer.proof.state, 'open');
    assert.equal(second.answer.proof.criteria[0].state, state);
    assert.equal(readFileSync(join(world.root, 'starts'), 'utf8'), 'S');
  });
}
