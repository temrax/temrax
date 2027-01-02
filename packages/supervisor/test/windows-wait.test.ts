import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { HELPER_STORE_VARIABLE } from '../src/host.ts';
import { createOwnedFolder } from '../src/windows/folders.ts';
import { inspectWaiting } from '../src/windows/index.ts';
import { freshHelperStore } from './support/helper-store.ts';
import { blockRecord, injected } from './support/inject.ts';

const onWindows = { skip: process.platform !== 'win32' };

test('an explicit Windows policy refusal wins even beside a timeout code', onWindows, async (t) => {
  const slot = join(freshHelperStore(t), 'slot');
  createOwnedFolder(slot);
  mkdirSync(join(slot, 'generation-1'));
  let calls = 0;
  let event = '';
  const state = await injected(
    {
      execFileSync(original, file, ...rest) {
        if (file.endsWith('cscript.exe')) {
          calls++;
          const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
          event = blockRecord(file, digest, new Date().toISOString());
          throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
        }
        if (file.endsWith('wevtutil.exe')) return event;
        return original(...([file, ...rest] as never[]));
      },
    },
    () =>
      inspectWaiting(
        { slot, generation: 1, token: randomUUID() },
        Date.now() + 60000,
        async () => true,
      ),
  );
  assert.equal(calls, 1);
  assert.equal(state.state, 'unconfirmed');
  assert.equal(state.helper?.outcome, 'policy_blocked');
});

test(
  'one missed bootstrap read needs an unchanged ticket, time and a wanted run',
  onWindows,
  async (t) => {
    const home = freshHelperStore(t);
    const store = join(home, 'store');
    createOwnedFolder(store);
    process.env[HELPER_STORE_VARIABLE] = store;
    for (const [scenario, reads] of [
      ['confirmed', 2],
      ['refused', 1],
      ['no time', 1],
      ['stopped before', 1],
      ['stopped after', 2],
      ['expired after', 2],
      ['replaced', 2],
      ['unreadable', 2],
      ['retry refused', 2],
    ] as const) {
      const slot = join(home, scenario);
      createOwnedFolder(slot);
      const token = randomUUID();
      const generation = join(slot, 'generation-1');
      mkdirSync(generation);
      const record = (name: string, ...fields: string[]) =>
        writeFileSync(join(generation, name), fields.join('\n'));
      const born = '133000000000000000';
      record('request', randomUUID(), token, 'cmd', '42', born);
      record('keeper', token, '43', born);
      record('intent', token, 'launch');
      record('root', token, '44', born);
      record('receipt', token, 'confirmed-end', '44', born, '0', 'complete', '0');

      let calls = 0;
      let guards = 0;
      const deadline = Date.now() + (scenario === 'no time' ? 100 : 60000);
      const current = async () => {
        guards++;
        if (guards === 2) {
          if (scenario === 'replaced')
            record('request', randomUUID(), randomUUID(), 'cmd', '42', born);
          if (scenario === 'unreadable') record('request', 'partial');
          if (scenario === 'expired after') t.mock.method(Date, 'now', () => deadline);
        }
        return scenario !== 'stopped before' && !(scenario === 'stopped after' && guards === 2);
      };
      try {
        const state = await injected(
          {
            execFileSync(original, file, ...rest) {
              const args = rest[0];
              if (file.endsWith('cscript.exe') && Array.isArray(args) && args[3] === slot) {
                calls++;
                if (scenario === 'refused' || (calls === 2 && scenario === 'retry refused'))
                  throw Object.assign(new Error('denied'), { status: 1, stdout: 'refused 1\r\n' });
                if (calls === 1) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
              }
              return original(...([file, ...rest] as never[]));
            },
          },
          () => inspectWaiting({ slot, generation: 1, token }, deadline, current),
        );
        assert.equal(calls, reads, scenario);
        assert.equal(
          state.state,
          scenario === 'confirmed' ? 'confirmed-end' : 'unconfirmed',
          scenario,
        );
        if (state.state === 'unconfirmed')
          assert.equal(
            state.helper?.cause.code,
            scenario === 'refused' ? null : 'ETIMEDOUT',
            scenario,
          );
      } finally {
        t.mock.restoreAll();
      }
    }
  },
);
