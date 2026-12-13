import assert from 'node:assert/strict';
import { test } from 'node:test';

import { variant } from '../../scripts/test/support/script-variant.ts';
import { isAllowedAddress } from '../lib/checks.ts';

// Verdicts from the address requirements, independent of the hook's pattern.
const domain = '@users.noreply.github.com';
const cases = [
  ['app bot', `12345678+example-app[bot]${domain}`, true],
  ['missing ID', `example-app[bot]${domain}`, false],
  ['empty ID', `+example-app[bot]${domain}`, false],
  ['non-numeric ID', `12x+example-app[bot]${domain}`, false],
  ['missing slug', `12345678+[bot]${domain}`, false],
  ['leading hyphen', `12345678+-example-app[bot]${domain}`, false],
  ['underscore', `12345678+example_app[bot]${domain}`, false],
  ['one character', `12345678+7[bot]${domain}`, true],
  ['39 characters', `12345678+${'a'.repeat(39)}[bot]${domain}`, true],
  ['40 characters', `12345678+${'a'.repeat(40)}[bot]${domain}`, false],
  ['mixed case slug and domain', '12345678+Example-App2[bot]@Users.NoReply.GitHub.com', true],
  ['other suffix', `12345678+example-app[app]${domain}`, false],
  ['uppercase suffix', `12345678+example-app[BOT]${domain}`, false],
  ['mixed case suffix', `12345678+example-app[Bot]${domain}`, false],
  ['two suffixes', `12345678+example-app[bot][bot]${domain}`, false],
  ['suffix in slug', `12345678+example[bot]-app${domain}`, false],
  ['text after suffix', `12345678+example-app[bot]more${domain}`, false],
  ['other domain', '12345678+example-app[bot]@example.org', false],
  ['service domain', '12345678+example-app[bot]@github.com', false],
  ['extended domain', `12345678+example-app[bot]${domain}.invalid`, false],
  ['person with ID', `12345678+example-person${domain}`, true],
  ['person without ID', `example-person${domain}`, true],
  ['mixed case person', 'Example-Person@Users.NoReply.GitHub.com', true],
  ['invalid login', `12345678+-example-person${domain}`, false],
  ['long login', `${'a'.repeat(40)}${domain}`, false],
  ['service', 'noreply@github.com', true],
  ['mixed case service', 'NoReply@GitHub.com', true],
  ['service with suffix', 'noreply[bot]@github.com', false],
  ['arbitrary address', 'example-person@example.org', false],
] as const;

function disagreements(check: typeof isAllowedAddress): string[] {
  return cases.flatMap(([label, address, expected]) =>
    check(address) === expected ? [] : [label],
  );
}

test('the identity check agrees with the hand-written address verdicts', () => {
  assert.deepEqual(disagreements(isAllowedAddress), []);
});

async function mutatedDisagreements(fault: string, edits: readonly [string, string][]) {
  const mutant: typeof import('../lib/checks.ts') = await variant(
    '../.githooks/lib/checks',
    fault,
    edits,
  );
  return disagreements(mutant.isAllowedAddress);
}

test('the oracle detects a bot with an optional ID', async () => {
  const missed = await mutatedDisagreements('optional-id', [['id !== undefined && ', '']]);
  assert.deepEqual(missed, ['missing ID']);
});

test('the oracle detects acceptance of any bracketed suffix', async () => {
  const missed = await mutatedDisagreements('any-suffix', [
    ['\\[bot\\]', '\\[[^\\]]+\\]'],
    [" && suffix === '[bot]'", ''],
  ]);
  assert.deepEqual(missed, ['other suffix', 'uppercase suffix', 'mixed case suffix']);
});

test('the oracle detects a missing end anchor on the domain', async () => {
  const missed = await mutatedDisagreements('unanchored-domain', [
    ['github\\.com$', 'github\\.com'],
  ]);
  assert.deepEqual(missed, ['extended domain']);
});
