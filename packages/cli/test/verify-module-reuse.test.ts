import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CONTRACT, verifyWorld } from './support/verify.ts';
import type { ContractHead } from '@temrax/schema/verify';
import { verifyMerge } from '../src/verify.ts';
import { prepare } from './support/verify-module.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('delivery reuses the same inputs and runs again after an ignored input changes', async (t) => {
  for (const child of [false, 'nested'] as const) {
    const w = verifyWorld(t, {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' } },
    });
    const { target, base, folder } = prepare(w.repository, child);
    const cache = join(folder, 'cache.txt');
    writeFileSync(cache, 'first\n');
    writeFileSync(join(folder, 'state', '.gitignore'), '');
    const receipt: string[] = [];
    const verify = () =>
      verifyMerge(w.host, target, base, CONTRACT as unknown as ContractHead, undefined, (digest) =>
        receipt.push(digest),
      );
    const first = await verify();
    assert.ok(first?.green, JSON.stringify(first?.result));
    await verify();
    assert.deepEqual(receipt, [first.green]);
    writeFileSync(cache, 'second\n');
    const again = await verify();
    assert.ok(again?.green, JSON.stringify(again?.result));
    assert.deepEqual(receipt, [first.green]);
  }
});
