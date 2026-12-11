// Counter-test of the project's data release (REQ-SEC-003): a hand-written table, written from the
// requirement and the design note (docs/design/config-v6-provider-data.md, "The release" and
// "Enforcement") before reading the router's check. The rule:
//
//   Without a release (no `providerData`) the router sends nothing. A provider the release does not
//   name, or an operation not listed for it, receives nothing. A request with attachments goes only
//   to a provider whose release allows attachments. What a released provider receives is the view
//   built under its release: the global rules, its own exclusions on top, its released sides only.
//
// Each row names the release (absent, or one entry), the job's provider, operation and attachments;
// then the refusal, or the parts the receiver gets: the base-only text, the candidate text and the
// file the provider's own exclusion names. The API route of an invented OpenAI profile; no process.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderRelease } from '@temrax/schema/config';
import { bindRequest, buildView, releasedSecurity, RouterRefusal } from '../src/index.ts';
import type { Operation } from '../src/index.ts';
import { config, openaiPrimary } from './support/fixtures.ts';
import { memoryObjects } from './support/objects.ts';
import { receiver } from './support/receiver.ts';

const BASE_TEXT = 'base-side-text-91c0d3e5f7';
const CANDIDATE_TEXT = 'candidate-side-text-4a2b6c8d0e';
const EXCLUDED_TEXT = 'excluded-file-text-5f1e3d7c9b';

const objects = memoryObjects();
const base = objects.commit({ 'src/old.ts': `export const old = '${BASE_TEXT}';\n` });
const candidate = objects.commit({
  'src/new.ts': `export const fresh = '${CANDIDATE_TEXT}';\n`,
  'docs/internal.md': `${EXCLUDED_TEXT}\n`,
});

type Entry = Omit<ProviderRelease, 'provider'> & { readonly provider?: string };
interface Row {
  readonly name: string;
  readonly release: Entry | 'none' | 'empty';
  readonly operation: Operation;
  readonly attachments: boolean;
  readonly expected:
    | { readonly refused: string }
    | { readonly base: boolean; readonly candidate: boolean; readonly excluded: boolean };
}

const FULL = { operations: ['review'], sides: ['base', 'candidate'], attachments: false } as const;
const SENT_ALL = { base: true, candidate: true, excluded: true };

const ROWS: readonly Row[] = [
  {
    name: 'no release',
    release: 'none',
    operation: 'review',
    attachments: false,
    expected: { refused: 'provider_data_missing' },
  },
  {
    name: 'an empty release',
    release: 'empty',
    operation: 'review',
    attachments: false,
    expected: { refused: 'provider_data_unreleased' },
  },
  {
    name: 'another provider only',
    release: { ...FULL, provider: 'anthropic' },
    operation: 'review',
    attachments: false,
    expected: { refused: 'provider_data_unreleased' },
  },
  {
    name: 'review released',
    release: FULL,
    operation: 'review',
    attachments: false,
    expected: SENT_ALL,
  },
  {
    name: 'role only, a review job',
    release: { ...FULL, operations: ['role'] },
    operation: 'review',
    attachments: false,
    expected: { refused: 'provider_data_unreleased' },
  },
  {
    name: 'qa only, a review job',
    release: { ...FULL, operations: ['qa'] },
    operation: 'review',
    attachments: false,
    expected: { refused: 'provider_data_unreleased' },
  },
  {
    name: 'review and role, a review job',
    release: { ...FULL, operations: ['review', 'role'] },
    operation: 'review',
    attachments: false,
    expected: SENT_ALL,
  },
  {
    name: 'attachments not released, a request with one',
    release: FULL,
    operation: 'review',
    attachments: true,
    expected: { refused: 'attachments_unreleased' },
  },
  {
    name: 'attachments released, a request with one',
    release: { ...FULL, attachments: true },
    operation: 'review',
    attachments: true,
    expected: SENT_ALL,
  },
  {
    name: 'attachments not released, a request without',
    release: FULL,
    operation: 'review',
    attachments: false,
    expected: SENT_ALL,
  },
  {
    name: 'candidate side only',
    release: { ...FULL, sides: ['candidate'] },
    operation: 'review',
    attachments: false,
    expected: { base: false, candidate: true, excluded: true },
  },
  {
    name: 'base side only',
    release: { ...FULL, sides: ['base'] },
    operation: 'review',
    attachments: false,
    expected: { base: true, candidate: false, excluded: false },
  },
  {
    name: 'an own exclusion of docs',
    release: { ...FULL, exclude: ['docs/**'] },
    operation: 'review',
    attachments: false,
    expected: { base: true, candidate: true, excluded: false },
  },
  {
    name: 'an own exclusion of another folder',
    release: { ...FULL, exclude: ['vendor/**'] },
    operation: 'review',
    attachments: false,
    expected: SENT_ALL,
  },
  {
    name: 'candidate side only and an own exclusion',
    release: { ...FULL, sides: ['candidate'], exclude: ['docs/**'] },
    operation: 'review',
    attachments: false,
    expected: { base: false, candidate: true, excluded: false },
  },
];

for (const row of ROWS)
  test(`data release oracle: ${row.name}`, async () => {
    const entry: ProviderRelease | null =
      typeof row.release === 'object' ? { provider: 'openai', ...row.release } : null;
    const providerData =
      row.release === 'none' ? undefined : row.release === 'empty' ? [] : [entry!];
    // The view a released provider is meant to get: built under its release.
    const view = await buildView({
      objects,
      base,
      candidate,
      security: entry === null ? config.security : releasedSecurity(config.security, entry),
    });
    const h = receiver(view, {
      api: ['complete'],
      security: {
        ...config.security,
        providerData: providerData as typeof config.security.providerData,
      },
    });
    let refused: string | null = null;
    try {
      await h.run({
        operation: row.operation,
        configuredRoute: 'api-first',
        callerProvider: null,
        profiles: [openaiPrimary],
        bound: bindRequest(view, {
          operation: row.operation,
          prompt: 'Review the change.',
          ...(row.attachments ? { attachments: [{ name: 'note.txt', text: 'A note.' }] } : {}),
        }),
      });
    } catch (error) {
      if (!(error instanceof RouterRefusal)) throw error;
      refused = error.code;
    }
    if ('refused' in row.expected) {
      assert.equal(refused, row.expected.refused);
      assert.equal(h.apiRequests.length + h.launches.length + h.probes.length, 0);
      return;
    }
    assert.equal(refused, null);
    const received = h.everything();
    assert.deepEqual(
      {
        base: received.includes(BASE_TEXT),
        candidate: received.includes(CANDIDATE_TEXT),
        excluded: received.includes(EXCLUDED_TEXT),
      },
      row.expected,
    );
  });
