import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { routerLimits, runJob } from '../src/index.ts';
import {
  answer,
  context,
  ended,
  job,
  openaiPrimary,
  openaiFallback,
  scripted,
  USAGE,
} from './support/jobs.ts';

const settings = (budgetPolicy: 'warn' | 'stop', maxBudgetUsd = 0.25) =>
  routerLimits(
    resolveConfig({
      project: JSON.stringify({ schemaVersion: 9, router: { maxBudgetUsd, budgetPolicy } }),
    }).router,
  );
const warning = (budgetUsd: number) => [{ code: 'budget_exceeded', budgetUsd, spentUsd: 0.3 }];
const approval = 'VERDICT: APPROVE';

test('the project alone can choose warnings and both old and new projects default to a stop', () => {
  for (const schemaVersion of [7, 8, 9]) {
    const project = JSON.stringify({ schemaVersion });
    assert.equal(routerLimits(resolveConfig({ project }).router).budgetPolicy, 'stop');
    const override = (router: object) =>
      resolveConfig({ project, override: JSON.stringify({ schemaVersion: 9, router }) });
    assert.throws(() => override({ budgetPolicy: 'warn' }), { code: 'protected_override' });
    assert.equal(override({ maxBudgetUsd: 1 }).router.maxBudgetUsd, 1);
  }
});

test('a warning preserves the paid answer and the fallback after API and subscription unavailability', async () => {
  for (const policy of ['warn', 'stop'] as const) {
    for (const fallback of [false, true]) {
      const { registry, calls } = scripted(
        fallback
          ? {
              openaiApi: [ended('unavailable', USAGE), answer(approval, 'completed', null)],
              openaiSubscription: [ended('unavailable')],
            }
          : { openaiApi: [answer(approval)] },
      );
      const { result, warnings } = await runJob(
        job({
          operation: 'review',
          profiles: [openaiPrimary, openaiFallback],
          limits: settings(policy),
        }),
        context(registry),
      );
      assert.deepEqual(calls, [
        'openai/api:example-gpt-large',
        ...(fallback ? ['openai/subscription:example-gpt-large'] : []),
        ...(fallback && policy === 'warn' ? ['openai/api:example-gpt-small'] : []),
      ]);
      if (policy === 'warn') {
        assert.equal(result.status, 'finished');
        assert.ok('verdictLine' in result && result.verdictLine === approval);
        assert.equal(result.attempts.at(-1)?.outcome, 'completed');
        assert.deepEqual(warnings, warning(0.25));
      } else {
        assert.equal(result.status, 'blocked');
        assert.equal(result.cause, 'budget_exceeded');
        assert.equal(warnings, undefined);
      }
    }
    const { registry } = scripted({ openaiApi: [answer(approval)] });
    const exact = await runJob(
      job({ operation: 'review', limits: settings(policy, 0.3) }),
      context(registry),
    );
    assert.equal(exact.result.status, 'finished');
    assert.equal(exact.warnings, undefined);
  }
});

test('zero warns on any API spend but unpriced models still cannot start', async () => {
  const { registry, calls } = scripted({ openaiApi: [answer(approval)] });
  const request = job({ operation: 'review', limits: settings('warn', 0) });
  for (const policy of ['warn', 'stop'] as const) {
    // A positive allowance reaches the price lookup in both modes.
    const missing = await runJob(
      {
        ...request,
        limits: settings(policy),
        profiles: [{ ...openaiPrimary, model: 'example-unpriced' }],
      },
      context(registry),
    );
    assert.equal(missing.result.status, 'blocked');
    assert.equal(missing.result.cause, 'budget_exceeded');
    assert.equal(missing.warnings, undefined);
    assert.deepEqual(calls, []);
  }
  const charged = await runJob(request, context(registry));
  assert.equal(charged.result.status, 'finished');
  assert.deepEqual(charged.warnings, warning(0));
});

test('warnings keep every hard limit and report spend even on a late or oversize answer', async () => {
  for (const kind of ['answer', 'time', 'prompt', 'image'] as const) {
    const limits = settings('warn');
    const released = kind === 'answer' || kind === 'time';
    let now = 100;
    const { registry, calls } = scripted({
      openaiApi: [
        (request) => {
          if (kind === 'time') now += limits.limits.jobTimeoutMs;
          return answer(approval)(request);
        },
      ],
    });
    const { result, warnings } = await runJob(
      job({
        operation: 'review',
        images: kind === 'image' ? 9 : 0,
        limits: {
          ...limits,
          limits: {
            ...limits.limits,
            ...(kind === 'answer' ? { answerBytes: 1 } : {}),
            ...(kind === 'prompt' ? { promptBytes: 1 } : {}),
          },
        },
      }),
      context(registry, { clock: () => now }),
    );
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, kind + '_limit_exceeded');
    assert.equal(calls.length, released ? 1 : 0);
    assert.deepEqual(warnings, released ? warning(0.25) : undefined);
  }
});

test('the threshold compares the total paid across profiles and excludes subscription usage', async () => {
  for (const maxBudgetUsd of [0.25, 0.3]) {
    const { registry } = scripted({
      openaiApi: [
        ended('unavailable', { input_tokens: 50000, output_tokens: 0 }),
        answer(approval, 'completed', { input_tokens: 100000, output_tokens: 0 }),
      ],
      openaiSubscription: [ended('unavailable', USAGE)],
    });
    const { result, warnings } = await runJob(
      job({
        operation: 'review',
        profiles: [openaiPrimary, openaiFallback],
        limits: settings('warn', maxBudgetUsd),
      }),
      context(registry),
    );
    assert.equal(result.status, 'finished');
    assert.deepEqual(warnings, maxBudgetUsd < 0.3 ? warning(0.25) : undefined);
  }
});
