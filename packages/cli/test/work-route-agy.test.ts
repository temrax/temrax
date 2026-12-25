// The receiver has no router imports. Observe the arguments, the real Git ref and
// the saved public records independently of the client's success indication.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { parseWorkResult } from '@temrax/schema/work-result';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { command } from './support/work-route-agy.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

test('only the released client can start, even for login', compiledToyOptions(), async (t) => {
  for (const [variant, refusal] of Object.entries({
    unmarked: 'subscription_not_personal',
    unreleased: 'provider_data_unreleased',
    client: 'route_unsupported',
    branch: 'branch_invalid',
    unknown: 'invalid_request',
    pattern: 'route_unsupported',
    mixed: 'invalid_option',
  })) {
    const c = command(t, variant);
    const summary = await c.invoke('write');
    assert.equal(summary.refusal, refusal, variant + ' ' + JSON.stringify(summary));
    assert.equal(c.client.calls().length, 0, variant);
  }
});

test(
  'a soft denial overrides success and leaves the real ref untouched',
  compiledToyOptions(),
  async (t) => {
    const c = command(t);
    const summary = await c.invoke('deny');
    assert.equal(summary.cause, 'invalid_response', JSON.stringify(summary));
    assert.equal(c.f.git('rev-parse', 'HEAD'), c.f.base);
    assert.equal(readFileSync(join(c.f.tree, 'original'), 'utf8'), 'first');
    assert.deepEqual(parseWorkResult(readFileSync(summary.result, 'utf8')).attempts[0]?.usage, {
      inputTokens: 120,
      outputTokens: 10,
    });
  },
);

test(
  'a refused continuation consumes the baseline before another process can reuse it',
  compiledToyOptions(),
  async (t) => {
    const c = command(t);
    const first = await c.invoke('write');
    const saved = parseWorkResult(readFileSync(first.result, 'utf8'));
    assert.ok(saved.conversation);
    const args = { '--conversation': saved.conversation };
    const denied = await c.invoke('deny', args);
    assert.equal(denied.cause, 'invalid_response');
    assert.equal((await c.invoke('continue', args)).refusal, 'continuation_invalid');
    assert.equal(c.client.calls().length, 4);
    assert.equal(c.f.git('rev-parse', 'HEAD'), saved.binding.head);
  },
);
