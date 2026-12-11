// G's collection of job V's artifacts (stage 1b, row M7.6a): only the run's own listing, only V's
// names, each archive read in memory; another run's or head's artifact, an expired one, a download
// that refuses and an archive the reader refuses are handed on as unreadable. Each beside its twin.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import {
  collectPlanArtifacts,
  collectVerifyArtifacts,
  type ActionsApi,
  type RunArtifact,
} from '../src/index.ts';
import { writeZip } from './support/zip.ts';

const Q = 'c'.repeat(40);
const RUN = '4711';
const bytes = (text: string) => new TextEncoder().encode(text);
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const record = '{"kind":"green-record"}';
const goodArchive = () =>
  writeZip([
    { name: 'manifest.json', bytes: bytes('{"kind":"ci-verify-run"}') },
    { name: `evidence/${digest(record)}`, bytes: bytes(record) },
  ]);

function artifact(id: string, name: string, overrides: Partial<RunArtifact> = {}): RunArtifact {
  return { id, name, size: 10, expired: false, run: RUN, head: Q, ...overrides };
}

function api(
  listed: readonly RunArtifact[],
  archives: Readonly<Record<string, Uint8Array | 'refuse'>>,
): ActionsApi & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    repository: 'toy-owner/toy-repo',
    branchHead: () => Promise.reject(new Error('not used')),
    dispatchWorkflow: () => Promise.reject(new Error('not used')),
    workflowRuns: () => Promise.reject(new Error('not used')),
    queueRuns: () => Promise.reject(new Error('not used')),
    runArtifacts: async (run) => {
      calls.push(`list ${run}`);
      return listed;
    },
    artifactArchive: async (id) => {
      calls.push(`archive ${id}`);
      const archive = archives[id];
      if (archive === undefined || archive === 'refuse') throw new CiRefusal('invalid_response');
      return archive;
    },
  };
}

test('the run’s own listing: V’s artifact is read with its manifest and record files', async () => {
  const fake = api([artifact('1', 'temrax-verify-1'), artifact('2', 'queue-gate-attempt-1')], {
    '1': goodArchive(),
  });
  const collected = await collectVerifyArtifacts(fake, { id: RUN, head: Q });
  assert.deepEqual(fake.calls, [`list ${RUN}`, 'archive 1']);
  assert.equal(collected.length, 1);
  const [only] = collected;
  assert.equal(only!.name, 'temrax-verify-1');
  const content = only!.content;
  if (content === 'unreadable') throw new Error('the artifact was read');
  assert.equal(content.manifest, '{"kind":"ci-verify-run"}');
  assert.deepEqual([...content.files.keys()], [digest(record)]);
});

test('another run, another head and an expired artifact are unreadable and never downloaded', async () => {
  for (const overrides of [
    { run: '4712' },
    { head: 'd'.repeat(40) },
    { expired: true },
    { run: null },
  ]) {
    const fake = api([artifact('1', 'temrax-verify-1', overrides)], { '1': goodArchive() });
    const [only] = await collectVerifyArtifacts(fake, { id: RUN, head: Q });
    assert.equal(only!.content, 'unreadable', JSON.stringify(overrides));
    assert.deepEqual(fake.calls, [`list ${RUN}`], JSON.stringify(overrides));
  }
});

test('a download that refuses and an archive the reader refuses are unreadable; the twin reads', async () => {
  const cases: [string, Uint8Array | 'refuse'][] = [
    ['download refused', 'refuse'],
    ['not an archive', bytes('not a zip at all, just text bytes for the reader')],
    ['no manifest', writeZip([{ name: `evidence/${digest(record)}`, bytes: bytes(record) }])],
    [
      'a file outside the evidence folder',
      writeZip([
        { name: 'manifest.json', bytes: bytes('{}') },
        { name: 'other.txt', bytes: bytes('x') },
      ]),
    ],
    [
      'a manifest that is no UTF-8',
      writeZip([{ name: 'manifest.json', bytes: new Uint8Array([0xff, 0xfe, 0x00]) }]),
    ],
  ];
  for (const [label, archive] of cases) {
    const fake = api([artifact('1', 'temrax-verify-1')], { '1': archive });
    const [only] = await collectVerifyArtifacts(fake, { id: RUN, head: Q });
    assert.equal(only!.content, 'unreadable', label);
  }
  const twin = api([artifact('1', 'temrax-verify-1')], { '1': goodArchive() });
  const [read] = await collectVerifyArtifacts(twin, { id: RUN, head: Q });
  assert.notEqual(read!.content, 'unreadable');
});

test('every attempt’s V artifact is handed on; the admission picks its own attempt', async () => {
  const fake = api([artifact('1', 'temrax-verify-1'), artifact('2', 'temrax-verify-2')], {
    '1': goodArchive(),
    '2': goodArchive(),
  });
  const collected = await collectVerifyArtifacts(fake, { id: RUN, head: Q });
  assert.deepEqual(
    collected.map((entry) => entry.name),
    ['temrax-verify-1', 'temrax-verify-2'],
  );
});

test('P’s plan artifacts are collected by their own prefix, by the same rules; V’s are not', async () => {
  const fake = api(
    [
      artifact('1', 'temrax-verify-1'),
      artifact('2', 'temrax-plan-1'),
      artifact('3', 'temrax-plan-2', { run: '4712' }),
    ],
    { '1': goodArchive(), '2': goodArchive() },
  );
  const collected = await collectPlanArtifacts(fake, { id: RUN, head: Q });
  assert.deepEqual(fake.calls, [`list ${RUN}`, 'archive 2']);
  assert.deepEqual(
    collected.map((entry) => [entry.name, entry.content === 'unreadable']),
    [
      ['temrax-plan-1', false],
      ['temrax-plan-2', true],
    ],
  );
});
