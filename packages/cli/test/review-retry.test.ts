import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeExecution, SlotOccupied } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import { nativeSlotSeams } from '../src/native-slot.ts';
import { EXIT } from '../src/outcome.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { freshHelperStore } from '../../supervisor/test/support/helper-store.ts';
import { APPROVE, FINDING } from './support/review-answers.ts';
import { REVIEWED, reviewCheckout } from './support/review-checkout.ts';
import { OPENAI_KEY } from './support/review-platform.ts';
import { edit, setup } from './support/review-rounds.ts';
import { MODEL } from './support/world.ts';

test('a missing credential and exhausted rounds both keep the request file in the retry', async (t) => {
  const c = reviewCheckout(t, {
    ...REVIEWED,
    mergeGovernance: { ...REVIEWED.mergeGovernance, approvers: ['toy-owner'] },
    review: { ...REVIEWED.review, rounds: 1 },
  });
  const words = ['--request-file', c.world.file('order.txt', 'Keep two items in stock.')];
  const command = ['review', 'run', '--author', 'claude', ...words];
  c.row.head = c.commit({}, 'Criterion stock: remaining items => 2');
  const host = { ...c.host, environment: { ...c.host.environment, [OPENAI_KEY]: undefined } };
  assert.equal(await run(command, host), EXIT.jobBlocked);
  assert.equal(c.last().cause, 'key_missing');
  assert.ok(c.last().hint.includes('temrax review run --request-file <file> again.'));
  assert.equal(c.api.requests, 0);
  assert.equal(await run(command, c.host), EXIT.passed);
  c.push({ 'example.ts': 'export const remaining = 2;' });
  assert.equal(await run(command, c.host), EXIT.domainBlocked);
  assert.equal(c.last().reason.code, 'rounds_exhausted');
  assert.ok(c.last().hint.includes('temrax review authorize --request-file <file>'));
  assert.ok(c.last().hint.includes('temrax review run --request-file <file> again.'));
  assert.equal(c.api.requests, 1);
});

test('only the authorized words can spend an extra review', async (t) => {
  const { p, state, records, invoke, check } = setup(t, false, 1);
  await check(1, 1);
  p.head = p.commitOn(p.head, edit(2));
  const request = ['--request-file', p.world.file('request.txt', 'Keep two items in stock.')];
  const other = ['--request-file', p.world.file('other.txt', 'Keep three items in stock.')];
  assert.equal((await invoke('run', EXIT.domainBlocked, request)).reason.code, 'rounds_exhausted');
  const calls = state.calls;
  assert.equal((await invoke('authorize', EXIT.passed, request)).status, 'authorized');
  assert.equal((await invoke('run', EXIT.domainBlocked, other)).reason.code, 'rounds_exhausted');
  assert.equal(state.calls, calls);
  assert.equal(records().length, 1);
  state.expectClaim = true;
  assert.equal((await invoke('run', EXIT.passed, request)).status, 'written');
  assert.equal(p.api.requests, 2);
});

test('status keeps the request option for named criteria before and after rejection', async (t) => {
  const c = reviewCheckout(t);
  const writer = c.session('claude-code', MODEL);
  const command = 'temrax review run --request-file <file>';
  c.row.head = c.commit({}, 'Criterion stock: remaining items => 2');
  assert.equal((await c.review(writer, 'status')).line.hint, 'Run ' + command + '.');
  c.api.answer = FINDING;
  const file = c.world.file('order.txt', 'Keep two items in stock.');
  assert.equal((await c.review(writer, 'run', '--request-file', file)).exit, EXIT.domainBlocked);
  const rejected = await c.review(writer, 'status');
  assert.ok(rejected.line.hint.includes('push and run ' + command + ' again.'));
  c.row.head = c.commit({}, 'Criterion stock: remaining items => 3');
  const stale = await c.review(writer, 'status', '--role', 'code-review');
  assert.equal(stale.line.hint, 'Run ' + command + ' --role code-review.');
  assert.equal(c.api.requests, 1);
});

for (const supplied of [false, true]) {
  test('a rejected review keeps the request option if supplied: ' + supplied, async (t) => {
    const c = reviewCheckout(t);
    const writer = c.session('claude-code', MODEL);
    const file = c.world.file('original-order.txt', 'Refuse an order above the stock.');
    c.api.answer = FINDING;
    const options = supplied ? ['--request-file', file] : [];
    const command = supplied ? 'temrax review run --request-file <file>' : 'temrax review run';
    for (const status of ['written', 'current']) {
      const { exit, line } = await c.review(writer, 'run', ...options);
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.equal(line.status, status);
      assert.equal(
        line.hint,
        'The review asks for changes: correct the findings, commit, push and run ' +
          command +
          ' again. 1 review round used, 1 left. Collect and prove all corrections before the one remaining round, because only the user can allow more rounds after that.',
      );
    }
    assert.equal(c.api.requests, 1);
  });
}

test('the next required reviewer also needs the supplied file', async (t) => {
  const c = reviewCheckout(t, {
    ...REVIEWED,
    router: {
      ...REVIEWED.router,
      assignments: [...REVIEWED.router.assignments, { role: 'second', profiles: ['sol'] }],
    },
    review: {
      ...REVIEWED.review,
      familyPolicy: [...REVIEWED.review.familyPolicy, { role: 'second', policy: 'any' }],
      required: [...REVIEWED.review.required, { role: 'second', paths: 'repository' }],
    },
  });
  const writer = c.session('claude-code', MODEL);
  const file = c.world.file('original-order.txt', 'Refuse an order above the stock.');
  c.api.answer = APPROVE;
  const { exit, line } = await c.review(writer, 'run', '--request-file', file);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(
    line.hint,
    'Run temrax review run --request-file <file> again for the role "second". 1 review round used, 1 left.',
  );
  assert.equal(c.api.requests, 1);
});

for (const supplied of [false, true]) {
  test('an unfinished review keeps the request option if supplied: ' + supplied, async (t) => {
    const c = reviewCheckout(t);
    const writer = c.session('claude-code', MODEL);
    const words = 'Refuse an order above the stock.';
    const file = c.world.file('original-order.txt', words);
    c.api.answer = 'No verdict here.';
    const { line } = await c.review(writer, 'run', ...(supplied ? ['--request-file', file] : []));
    assert.equal(line.cause, 'verdict_missing');
    assert.equal(c.api.requests, 1);
    assert.equal(c.api.body.includes(words), supplied);
    const command = supplied ? 'temrax review run --request-file <file>' : 'temrax review run';
    assert.equal(
      line.hint,
      'The review did not finish, and it used none of the reviews this change may have. Run ' +
        command +
        ' once more. If it ends the same way, run temrax doctor.',
    );
  });
}

function occupiedSlot(slot: string) {
  return new SlotOccupied({
    slot,
    generation: 4,
    state: 'running',
    reason: null,
    since: '2026-12-29T19:00:00.000Z',
  });
}

for (const supplied of [false, true]) {
  test(
    'an occupied slot keeps the request option if supplied (initial read, role read, dispatch): ' +
      supplied,
    async (t) => {
      const command = supplied ? 'temrax review run --request-file <file>' : 'temrax review run';
      const expectedHint =
        'Wait for the other job to finish, then run ' +
        command +
        ' again. If it stays occupied, run temrax doctor.';

      // 1. Initial Git view read hits SlotOccupied.
      {
        const c = reviewCheckout(t);
        const writer = c.session('claude-code', MODEL);
        const file = c.world.file('original-order.txt', 'Refuse an order above the stock.');
        const options = supplied ? ['--request-file', file] : [];
        const baseHost = c.as(writer);
        const host = {
          ...baseHost,
          execution: (slot: string) => async () => {
            throw occupiedSlot(slot);
          },
        };
        assert.equal(await run(['review', 'run', ...options], host), EXIT.jobBlocked);
        const line = c.last();
        assert.equal(line.cause, 'slot_occupied');
        assert.ok(String(line.message).includes('generation 4'));
        assert.ok(!String(line.message).includes(file));
        assert.equal(line.hint, expectedHint);
        assert.equal(c.api.requests, 0);
      }

      // 2. Role-specific narrowed Git view read hits SlotOccupied on the second Git slot execution.
      {
        const c = reviewCheckout(t, {
          ...REVIEWED,
          security: {
            ...REVIEWED.security,
            providerData: [
              {
                provider: 'openai',
                operations: ['review'],
                sides: ['candidate'],
                attachments: false,
              },
            ],
          },
        });
        const writer = c.session('claude-code', MODEL);
        const file = c.world.file('original-order.txt', 'Refuse an order above the stock.');
        const options = supplied ? ['--request-file', file] : [];
        const baseHost = c.as(writer);
        const places = placesOf(baseHost.home);
        let gitCalls = 0;
        const host = {
          ...baseHost,
          execution: (slot: string) => {
            const inner = baseHost.execution(slot);
            if (slot !== places.gitJobDirectory) return inner;
            return async (...args: Parameters<typeof inner>) => {
              gitCalls += 1;
              if (gitCalls > 2) throw occupiedSlot(slot);
              return inner(...args);
            };
          },
        };
        assert.equal(await run(['review', 'run', ...options], host), EXIT.jobBlocked);
        const line = c.last();
        assert.equal(line.cause, 'slot_occupied');
        assert.ok(String(line.message).includes('generation 4'));
        assert.ok(!String(line.message).includes(file));
        assert.equal(line.hint, expectedHint);
        assert.equal(c.api.requests, 0);
      }

      // 3. Dispatch native CLI job hits real SlotOccupied on the native job directory.
      {
        freshHelperStore(t);
        const c = reviewCheckout(t, {
          ...REVIEWED,
          router: {
            ...REVIEWED.router,
            route: 'api-first',
            timeoutMs: 12_000,
            assignments: [{ role: 'code-review', profiles: ['opus'] }],
          },
          models: [
            ...REVIEWED.models,
            {
              id: 'opus',
              provider: 'anthropic',
              family: 'claude',
              model: 'claude-opus-5-6',
              effort: 'high',
              credentialName: 'TEMRAX_ANTHROPIC_API_KEY',
            },
          ],
          credentials: {
            names: [{ provider: 'anthropic', name: 'TEMRAX_ANTHROPIC_API_KEY' }],
          },
          security: {
            ...REVIEWED.security,
            providerData: [
              {
                provider: 'anthropic',
                operations: ['review'],
                sides: ['base', 'candidate'],
                attachments: false,
              },
            ],
          },
        });
        const writer = c.session('codex', 'gpt-6.1-sol');
        const file = c.world.file('original-order.txt', 'Refuse an order above the stock.');
        const options = supplied ? ['--request-file', file] : [];
        const baseHost = c.as(writer);
        const places = placesOf(baseHost.home);
        createPrivateFolder(places.state, process.platform, process.env);

        const started = join(c.world.root, `native-started-${String(supplied)}`);
        const release = join(c.world.root, `native-release-${String(supplied)}`);
        const holder = nativeExecution(places.nativeJobDirectory)({
          executable: process.execPath,
          cwd: c.world.root,
          args: [
            '-e',
            `const fs=require('node:fs');fs.writeFileSync(process.argv[1],'1');` +
              `const until=Date.now()+180000;const loop=()=>{if(fs.existsSync(process.argv[2])||Date.now()>=until)return;setTimeout(loop,25);};loop();`,
            started,
            release,
          ],
          env:
            process.platform === 'win32'
              ? {
                  SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
                  PATH: process.env.PATH ?? '',
                }
              : { PATH: process.env.PATH ?? '/usr/bin:/bin' },
          input: '',
          deadline: Date.now() + 180_000,
        });
        try {
          const waitUntil = Date.now() + 45_000;
          while (!existsSync(started) && Date.now() < waitUntil) await delay(25);
          assert.equal(existsSync(started), true);

          // 3a. Normal native-slot preflight wait outlasted by live holder (real nativeSlotOccupation
          // against the live holder, with a virtual clock so Case 3b keeps the full 12 s timeout):
          // returns slot_occupied with scrubbed occupation details and --request-file retry hint.
          const realSeams = nativeSlotSeams(process.platform);
          let clock = 0;
          const preflightBase = {
            ...baseHost,
            environment: { ...baseHost.environment, TEMRAX_ANTHROPIC_API_KEY: 'invented-key' },
          };
          const preflightHost = {
            ...preflightBase,
            nativeSlot: {
              occupied: realSeams.occupied,
              occupation: realSeams.occupation,
              now: () => clock,
              sleep: async (ms: number) => {
                clock += Math.max(ms, 12_000);
              },
            },
          };
          assert.equal(
            await run(['review', 'run', '--claude', process.execPath, ...options], preflightHost),
            EXIT.jobBlocked,
          );
          const preflightLine = c.last();
          assert.equal(preflightLine.cause, 'slot_occupied');
          assert.ok(String(preflightLine.message).includes('generation 1'));
          assert.ok(String(preflightLine.message).includes('~'));
          assert.ok(!String(preflightLine.message).includes(baseHost.home));
          assert.ok(!String(preflightLine.message).includes(file));
          assert.equal(preflightLine.hint, expectedHint);
          assert.equal(c.api.requests, 0);

          // 3b. Post-preflight dispatch race (holder arrives after preflight passes):
          // returns slot_occupied with scrubbed occupation details and --request-file retry hint.
          const dispatchHost = {
            ...preflightBase,
            nativeSlot: {
              occupied: () => false,
              now: () => Date.now(),
              sleep: async () => undefined,
            },
          };
          assert.equal(
            await run(['review', 'run', '--claude', process.execPath, ...options], dispatchHost),
            EXIT.jobBlocked,
          );
          const line = c.last();
          assert.equal(line.cause, 'slot_occupied');
          assert.ok(String(line.message).includes('generation 1'));
          assert.ok(String(line.message).includes('~'));
          assert.ok(!String(line.message).includes(baseHost.home));
          assert.ok(!String(line.message).includes(file));
          assert.equal(line.hint, expectedHint);
          assert.equal(c.api.requests, 0);
        } finally {
          writeFileSync(release, 'go');
          await holder.catch(() => undefined);
        }
      }
    },
  );
}
