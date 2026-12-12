// Decisions from the provider table in docs/design/config-v7-work.md. The request always
// names the same provider. A role in the project confers no permission on that provider.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { providerDataOf, releaseFor } from '@temrax/router';

const work = {
  provider: 'first',
  operations: ['work'],
  sides: ['base'],
  attachments: false,
  exclude: ['hidden/**'],
};
const other = { ...work, provider: 'second' };
const previous = { ...work, operations: ['review', 'qa', 'role'] };
const all = { ...work, operations: ['review', 'qa', 'role', 'work'] };

for (const [name, providerData, operation, expected] of [
  ['no project release', undefined, 'work', 'provider_data_missing'],
  ['empty list', [], 'work', 'provider_data_unreleased'],
  ['other provider', [other], 'work', 'provider_data_unreleased'],
  ['all previous operations', [previous, other], 'work', 'provider_data_unreleased'],
  ['work only', [work], 'work', work],
  ['four operations', [other, all], 'work', all],
  ['work does not grant review', [work], 'review', 'provider_data_unreleased'],
  ['work does not grant role', [work], 'role', 'provider_data_unreleased'],
  ['work does not grant qa', [work], 'qa', 'provider_data_unreleased'],
] as const) {
  test(`provider release oracle: ${name}`, () => {
    const config = resolveConfig({
      project: JSON.stringify({
        schemaVersion: 7,
        models: [{ id: 'a', provider: 'first', family: 'b', model: 'c', effort: 'high' }],
        router: { assignments: [{ role: 'edit', profiles: ['a'] }] },
        work: { roles: ['edit'] },
        security: { providerData },
      }),
    });
    const answer = releaseFor(providerDataOf(config.security), 'first', operation);
    assert.deepEqual(answer.released ? answer.release : answer.refusal, expected);
  });
}
