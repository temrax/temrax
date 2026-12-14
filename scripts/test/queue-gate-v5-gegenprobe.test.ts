import assert from 'node:assert/strict';
import test from 'node:test';
import { repairOnly } from '../queue-gate/v5/repair.ts';

test('only a nonempty single-user repair can proceed without the pinned tool', () => {
  const single = { operation: { mode: 'single-user' } };
  const allowed = [
    'temrax.pin.json',
    '.github/workflows/queue-gate.yml',
    'scripts/queue-gate/v5/main.ts',
    'scripts/queue-gate/v5/would-run.ts',
  ];
  for (const path of allowed) assert.equal(repairOnly(single, [path]), true, path);
  assert.equal(repairOnly(single, allowed), true);
  assert.equal(repairOnly(single, []), false);
  for (const config of [undefined, null, {}, { operation: {} }, { operation: { mode: 'team' } }])
    assert.equal(repairOnly(config, allowed), false);
  for (const path of [
    'packages/gate/src/index.ts',
    'temrax.config.json',
    '.github/workflows/ci.yml',
    'scripts/pinned-gate.ts',
    'scripts/queue-gate/v4/main.ts',
    'scripts/queue-gate/v5/test.ts\n',
    'scripts/queue-gate/v5/../other.ts',
    '.github/workflows/queue-gate-shadow.yml',
    '',
  ]) {
    assert.equal(repairOnly(single, [...allowed, path]), false, path);
  }
});
