import { bound, checkoutRoot } from './view.ts';
import assert from 'node:assert/strict';
import { dispatch, ProviderRegistry } from '../../src/index.ts';
import type { Launcher, ProcessCommand, ProcessOutcome } from '../../src/index.ts';
import { report } from '../../src/types.ts';
import { anthropicPrimary, catalog, config } from './fixtures.ts';
import { personalHost } from './personal-host.ts';

// A router job whose invented CLI exercises the real launcher and supervisor boundary.
export async function routerJob(
  binding: Launcher,
  command: ProcessCommand,
): Promise<ProcessOutcome> {
  let observed: ProcessOutcome | undefined;
  const registry = new ProviderRegistry([
    {
      id: 'fixture-process',
      provider: 'anthropic',
      billing: 'subscription',
      operations: ['review'],
      usageFormat: 'fixture',
      readsView: 'checkout',
      execution: {
        read: true,
        write: false,
        workLocation: { kind: binding.location, path: command.cwd },
        providerSession: 'custom',
        confirmedEnd: true,
      },
      async attempt(request) {
        observed = await binding.launch({
          ...command,
          signal: request.signal,
          deadline: request.deadline,
        });
        return report(observed.aborted ? 'interrupted' : 'completed', {
          evidencedModel: anthropicPrimary.model,
        });
      },
    },
  ]);
  const result = await dispatch(
    {
      operation: 'review',
      configuredRoute: 'subscription-only',
      callerProvider: null,
      profiles: [anthropicPrimary],
      bound: bound('review', 'invented process-tree job'),
      signal: command.signal,
      deadline: command.deadline,
    },
    {
      registry,
      credentials: { read: () => undefined },
      config,
      catalog,
      cli: { checkoutRoot: checkoutRoot(), probe: async () => true },
      personalHost: personalHost(),
    },
  );
  assert.ok(observed);
  if (observed.aborted) assert.equal(result.status, 'stopped');
  return observed;
}
