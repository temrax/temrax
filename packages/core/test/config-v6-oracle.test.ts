// Counter-test for configuration version 6. Every expected outcome below comes only from
// docs/design/config-v6-provider-data.md ("Configuration version 6", the field table of "The release"
// and its rules beyond the schema); the rows were written from that text, not from the reader.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigRefusal, resolveConfig } from '../src/config.ts';

type Expect = 'accept' | 'invalid_document' | 'unsupported_version' | 'secret_value';

const entry = (fields: Record<string, unknown> = {}) => ({
  provider: 'example-provider',
  operations: ['review'],
  sides: ['base', 'candidate'],
  attachments: false,
  ...fields,
});
const doc = (providerData: unknown, version = 6, security: Record<string, unknown> = {}) =>
  JSON.stringify({ schemaVersion: version, security: { ...security, providerData } });

const ROWS: readonly (readonly [string, string, Expect])[] = [
  // The version.
  ['version 6 without a release', '{"schemaVersion":6}', 'accept'],
  ['version 6 with an empty release', doc([]), 'accept'],
  ['version 11', '{"schemaVersion":11}', 'unsupported_version'],
  ['the release in a version-5 layer', doc([entry()], 5), 'invalid_document'],
  // provider
  ['a provider of letters', doc([entry({ provider: 'openai' })]), 'accept'],
  ['a provider with digits, hyphen and underscore', doc([entry({ provider: 'a1-b_c' })]), 'accept'],
  ['a provider of 64 characters', doc([entry({ provider: 'a'.repeat(64) })]), 'accept'],
  ['a provider of 65 characters', doc([entry({ provider: 'a'.repeat(65) })]), 'invalid_document'],
  ['a provider with a capital letter', doc([entry({ provider: 'Openai' })]), 'invalid_document'],
  ['a provider starting with a digit', doc([entry({ provider: '1openai' })]), 'invalid_document'],
  ['no provider', doc([{ ...entry(), provider: undefined }]), 'invalid_document'],
  ['two entries of one provider', doc([entry(), entry()]), 'invalid_document'],
  ['two entries of two providers', doc([entry(), entry({ provider: 'other' })]), 'accept'],
  [
    '256 entries of 256 providers',
    doc(Array.from({ length: 256 }, (_, i) => entry({ provider: `p${i}` }))),
    'accept',
  ],
  [
    '257 entries of 257 providers',
    doc(Array.from({ length: 257 }, (_, i) => entry({ provider: `p${i}` }))),
    'invalid_document',
  ],
  // operations
  ['every operation', doc([entry({ operations: ['review', 'qa', 'role'] })]), 'accept'],
  ['no operation', doc([entry({ operations: [] })]), 'invalid_document'],
  ['an unknown operation', doc([entry({ operations: ['write'] })]), 'invalid_document'],
  ['an operation twice', doc([entry({ operations: ['qa', 'qa'] })]), 'invalid_document'],
  ['operations missing', doc([{ ...entry(), operations: undefined }]), 'invalid_document'],
  // sides
  ['the candidate side only', doc([entry({ sides: ['candidate'] })]), 'accept'],
  ['the base side only', doc([entry({ sides: ['base'] })]), 'accept'],
  ['no side', doc([entry({ sides: [] })]), 'invalid_document'],
  ['an unknown side', doc([entry({ sides: ['head'] })]), 'invalid_document'],
  ['a side twice', doc([entry({ sides: ['base', 'base'] })]), 'invalid_document'],
  ['sides missing', doc([{ ...entry(), sides: undefined }]), 'invalid_document'],
  // attachments
  ['attachments allowed', doc([entry({ attachments: true })]), 'accept'],
  ['attachments as text', doc([entry({ attachments: 'false' })]), 'invalid_document'],
  ['attachments missing', doc([{ ...entry(), attachments: undefined }]), 'invalid_document'],
  // exclude
  ['no exclusion field', doc([entry()]), 'accept'],
  ['an empty exclusion list', doc([entry({ exclude: [] })]), 'accept'],
  ['an exclusion pattern', doc([entry({ exclude: ['docs/private/**'] })]), 'accept'],
  ['an exclusion of 256 characters', doc([entry({ exclude: ['x'.repeat(256)] })]), 'accept'],
  [
    'an exclusion of 257 characters',
    doc([entry({ exclude: ['x'.repeat(257)] })]),
    'invalid_document',
  ],
  ['an empty exclusion', doc([entry({ exclude: [''] })]), 'invalid_document'],
  [
    '257 exclusions',
    doc([entry({ exclude: Array.from({ length: 257 }, (_, i) => `p${i}`) })]),
    'invalid_document',
  ],
  // Nothing else in an entry, and no secret value.
  [
    'an endpoint in an entry',
    doc([entry({ endpoint: 'https://example.invalid' })]),
    'invalid_document',
  ],
  [
    'a credential name in an entry',
    doc([entry({ credentialName: 'EXAMPLE_KEY' })]),
    'invalid_document',
  ],
  [
    'an exclusion the secret patterns name',
    doc([entry({ exclude: ['example-secret-1'] })], 6, { secretPatterns: ['^example-secret-'] }),
    'secret_value',
  ],
  ['the release not a list', doc({ openai: entry() }), 'invalid_document'],
];

const outcome = (text: string): string => {
  try {
    resolveConfig({ project: text });
    return 'accept';
  } catch (error) {
    if (error instanceof ConfigRefusal) return error.code;
    throw error;
  }
};

for (const [name, text, expected] of ROWS)
  test(`configuration version 6 oracle: ${name}`, () => {
    assert.equal(outcome(text), expected);
  });

test('configuration version 6 oracle: the per-run override cannot set the release', () => {
  assert.throws(
    () =>
      resolveConfig({
        project: '{"schemaVersion":6}',
        override: doc([entry()]),
      }),
    (error) => error instanceof ConfigRefusal && error.layer === 'override',
  );
});
