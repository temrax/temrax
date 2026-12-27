// V1.63 / V1.86 round-2 Track C cures (Findings 5, 11, 12) and Codex 2 HOLD cures (A3 status
// --profile, J3 leading blank CRLF before unmarked bare-LF paste). Every key is invented.
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { deriveRequired } from '@temrax/gate';
import { clientsFor } from '../src/clients.ts';
import { run } from '../src/cli.ts';
import { deliveryDuties, gateCure } from '../src/cures.ts';
import { hiddenAnswer } from '../src/hidden-answer.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import { CLIENT_OPTIONS, clientSettings } from '../src/settings.ts';
import { reviewCheckout } from './support/review-checkout.ts';
import { CONFIG } from './support/review-platform.ts';

test('Finding 5: explicit --claude, --codex, and --agy paths inside the project checkout are refused', (t) => {
  const c = reviewCheckout(t);
  const inside = join(c.work, 'fake-client');
  writeFileSync(inside, '');
  chmodSync(inside, 0o755);
  for (const option of ['--claude', '--codex', '--agy'] as const) {
    const parsed = clientSettings(c.host, parseOptions([option, inside], CLIENT_OPTIONS));
    assert.throws(() => clientsFor(c.host, c.work, parsed), { code: 'invalid_option' }, option);
  }
  // Valid control: explicit client path outside the checkout is accepted.
  const outside = join(c.world.root, 'outside-client');
  writeFileSync(outside, '');
  chmodSync(outside, 0o755);
  const valid = clientSettings(c.host, parseOptions(['--claude', outside], CLIENT_OPTIONS));
  assert.equal(clientsFor(c.host, c.work, valid).claude, outside);
});

test('Finding 11: gateCure follows path-matched qa duty on RequiredAssignment instead of recommending both commands', () => {
  const role = 'check';
  const config = resolveConfig({
    project: JSON.stringify({
      schemaVersion: 10,
      models: [
        {
          id: 'r',
          provider: 'anthropic',
          family: 'claude',
          model: 'claude-haiku-5-5',
          effort: 'high',
        },
      ],
      router: { assignments: [{ role, profiles: ['r'] }] },
      review: {
        familyPolicy: [{ role, policy: 'other-family' }],
        required: [{ role, paths: ['src/a.ts'] }],
      },
      qa: { required: [{ role, paths: ['db/a.sql'] }] },
    }),
  });
  const cureFor = (changed: readonly string[]) => {
    // Match `packages/gate/src/decision.ts`, which strips `qa` and keeps `{ role, paths, tags }`.
    const assignments = deriveRequired({ contract: null, changed, config }).assignments.map(
      ({ role, paths, tags }) => ({ role, paths, tags }),
    );
    const hint =
      gateCure(
        {
          required: { assignments },
          reasons: [{ role, code: 'assignment_missing' }],
        },
        deliveryDuties(config, changed),
      ) ?? '';
    return [hint.includes('temrax qa'), hint.includes('temrax review run')];
  };
  assert.deepEqual(cureFor(['src/a.ts']), [false, true]);
  assert.deepEqual(cureFor(['db/a.sql']), [true, false]);
  assert.deepEqual(cureFor(['src/a.ts', 'db/a.sql']), [true, true]);
});

test('Finding 12: review run key_missing hint mentions credentials.names when no key name is configured', async (t) => {
  const c = reviewCheckout(t, {
    ...CONFIG,
    credentials: { names: [] },
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: 'repository' }] },
  });
  const writer = c.session('claude-code', 'claude-haiku-5-5');
  const exit = await run(['review', 'run'], c.as(writer));
  assert.equal(exit, EXIT.jobBlocked);
  const out = JSON.parse(c.world.lines.at(-1)!);
  assert.equal(out.cause, 'key_missing');
  assert.match(out.hint, /credentials\.names/u);
});

test('Codex 2 HOLD #2 (A3): review status --profile refuses a discovered writer profile just like run', async (t) => {
  const c = reviewCheckout(t, {
    ...CONFIG,
    router: {
      ...CONFIG.router,
      assignments: [{ role: 'code-review', profiles: ['claude-author', 'sol'] }],
    },
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: 'repository' }] },
  });
  const writer = c.session('claude-code', 'claude-haiku-5-5');

  const refused = await run(['review', 'status', '--profile', 'claude-author'], c.as(writer));
  assert.equal(refused, EXIT.refused);
  assert.equal(JSON.parse(c.world.lines.at(-1)!).refusal, 'profile_not_eligible');

  // Valid control: an eligible other-family reviewer succeeds with exit 0.
  const eligible = await run(['review', 'status', '--profile', 'sol'], c.as(writer));
  assert.equal(eligible, EXIT.passed);
});

test('Codex 2 HOLD #4 (J3): leading blank CRLF does not mark a delayed unmarked bare-LF paste as complete', async () => {
  const sendSplit = async (prefix: string) => {
    const input = Object.assign(new PassThrough(), { setRawMode: () => {} });
    const pending = hiddenAnswer(input, () => {}, 'Key: ');
    pending.catch(() => undefined);
    input.write(`${prefix}first-line\n`);
    const timer = setTimeout(() => input.write('second-line\n'), 500);
    try {
      return await pending;
    } finally {
      clearTimeout(timer);
    }
  };
  // Leading blank CRLF followed by bare-LF first line and delayed second line must refuse.
  await assert.rejects(sendSplit('\r\n'), { code: 'key_unreadable' });
  // Without leading CRLF, bare-LF split paste also refuses.
  await assert.rejects(sendSplit(''), { code: 'key_unreadable' });

  // Valid controls: leading LF or leading CRLF followed by a line completed with Enter works.
  for (const prefix of ['\n', '\r\n']) {
    const input = Object.assign(new PassThrough(), { setRawMode: () => {} });
    const pending = hiddenAnswer(input, () => {}, 'Key: ');
    input.write(`${prefix}invented-complete-key\r`);
    assert.equal(await pending, 'invented-complete-key', JSON.stringify(prefix));
  }
});
