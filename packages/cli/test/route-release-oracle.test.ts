// Decision table from "The release of a route" in docs/design/config-v6-provider-data.md.
// Each row asks to send to X. The last column is the hand-written oracle. No Git or job runs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import { providerDataOf, releaseFor } from '@temrax/router';
import { readConfinement, routeJobConfig } from '../src/route-release.ts';

const review = { provider: 'x', operations: ['review'], sides: ['base'], attachments: false };
const both = [{ ...review, operations: ['review', 'role'] }];
const other = [{ ...review, provider: 'y' }];
const none = [] as const;
const missing = undefined;

// Installation release, base release, requested operation, expected decision.
const cases = [
  [both, missing, 'review', 'provider_data_missing'],
  [both, none, 'review', 'provider_data_unreleased'],
  [both, other, 'review', 'provider_data_unreleased'],
  [both, [review], 'review', 'send'],
  [both, [review], 'role', 'provider_data_unreleased'],
  [none, other, 'review', 'provider_data_unreleased'],
  [none, [review], 'review', 'send'],
  [missing, missing, 'role', 'provider_data_missing'],
  [missing, both, 'role', 'send'],
  [other, both, 'role', 'send'],
] as const;

function config(providerData: unknown) {
  return resolveConfig({
    project: JSON.stringify({ schemaVersion: 6, security: { providerData } }),
  });
}

for (const [index, [installation, base, operation, expected]] of cases.entries()) {
  test(`route release row ${index + 1} for ${operation} expects ${expected}`, () => {
    const job = routeJobConfig(config(installation), config(base));
    const actual = releaseFor(providerDataOf(job.security), 'x', operation);
    assert.equal(actual.released ? 'send' : actual.refusal, expected);
  });
}

test('an unreadable base never inherits the installation release', () => {
  const job = routeJobConfig(config(both), null);
  assert.equal(providerDataOf(job.security), null);
});

test('the installation retains its global rules and checks the base release against its patterns', () => {
  const installation = resolveConfig({
    project: JSON.stringify({
      schemaVersion: 6,
      security: {
        exclude: ['internal/**'],
        secretPatterns: ['forbidden-value'],
        readProfile: { denyPaths: ['private'] },
        providerData: other,
      },
    }),
  });
  const job = routeJobConfig(installation, config(both));
  assert.deepEqual(job.security, { ...installation.security, providerData: both });
  const invalid = config([{ ...review, exclude: ['forbidden-value'] }]);
  assert.throws(
    () => routeJobConfig(installation, invalid),
    (error) => error instanceof ConfigRefusal && error.code === 'secret_value',
  );
});

// Base setting, installation (null means no installation), command, expected launch setting.
for (const [base, installation, option, expected] of [
  [undefined, null, null, 'strict'],
  [undefined, null, 'non-strict', 'refused'],
  [undefined, 'non-strict', null, 'refused'],
  ['unreadable', 'non-strict', null, 'refused'],
  ['strict', null, 'non-strict', 'refused'],
  ['accept-only', null, 'non-strict', 'refused'],
  ['non-strict', null, null, 'non-strict'],
  ['non-strict', null, 'non-strict', 'non-strict'],
  ['non-strict', 'non-strict', null, 'non-strict'],
  ['non-strict', undefined, null, 'strict'],
  ['non-strict', null, 'strict', 'strict'],
] as const) {
  test(
    'read confinement ' +
      [
        base,
        installation === null ? 'no installation' : 'installation ' + installation,
        option,
        expected,
      ].join(' / '),
    () => {
      const setting = (value: string | undefined) =>
        resolveConfig({
          project: JSON.stringify({
            schemaVersion: 6,
            ...(value === 'accept-only'
              ? { review: { acceptNonStrict: true } }
              : { router: { readConfinement: value } }),
          }),
        });
      const project = base === 'unreadable' ? null : setting(base);
      const installed = installation === null ? null : setting(installation);
      const decide = () => readConfinement(project, installed, option);
      if (expected === 'refused') assert.throws(decide, { code: 'config_refused' });
      else assert.equal(decide(), expected);
    },
  );
}
