// G's collection of job V's artifacts (stage 1b, row M7.6a): only the run's own listing, only V's
// names, each archive read in memory; another run's or head's artifact, an expired one, a download
// that refuses and an archive the reader refuses are handed on as unreadable. Each beside its twin.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ghCommand, type GhRunner } from '@temrax/core';
import { CiRefusal } from '@temrax/core/ci';
import {
  actionsApi,
  artifactRetryDelaysMs,
  collectHistoryArtifacts,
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

test('V1.281a: artifact GET calls retry call_failed at most twice (1 s, 3 s) and never retry other refusals', async () => {
  assert.deepEqual(artifactRetryDelaysMs, [1_000, 3_000]);
  const listBody = (entries: readonly object[]) =>
    bytes(JSON.stringify({ total_count: entries.length, artifacts: entries }));
  const entry = (overrides: Record<string, unknown> = {}) => ({
    id: 11,
    name: 'temrax-verify-1',
    size_in_bytes: 120,
    expired: false,
    workflow_run: { id: Number(RUN), head_sha: Q },
    ...overrides,
  });

  // 1. Runner fails once on artifact archive GET -> succeeds on attempt 2 after 1 s delay with exact digest-bound content.
  {
    const delays: number[] = [];
    let archiveCalls = 0;
    const runner: GhRunner = {
      async run(args) {
        const endpoint = args.at(-1) ?? '';
        if (endpoint.includes('/artifacts?')) return { exit: 0, stdout: listBody([entry()]) };
        archiveCalls += 1;
        if (archiveCalls === 1) return { exit: 1, stdout: new Uint8Array() };
        return { exit: 0, stdout: goodArchive() };
      },
    };
    const real = actionsApi('toy-owner/toy-repo', runner, 'github.com', {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const [only] = await collectVerifyArtifacts(real, { id: RUN, head: Q });
    assert.equal(archiveCalls, 2);
    assert.deepEqual(delays, [1_000]);
    assert.notEqual(only!.content, 'unreadable');
    if (only!.content !== 'unreadable') {
      assert.equal(only!.content.manifest, '{"kind":"ci-verify-run"}');
      assert.deepEqual([...only!.content.files.keys()], [digest(record)]);
    }
  }

  // 2. Runner fails twice on runArtifacts GET and twice on artifactArchive GET -> succeeds on attempt 3 after [1000, 3000] each.
  {
    const delays: number[] = [];
    let listCalls = 0;
    let archiveCalls = 0;
    const runner: GhRunner = {
      async run(args) {
        const endpoint = args.at(-1) ?? '';
        if (endpoint.includes('/artifacts?')) {
          listCalls += 1;
          if (listCalls <= 2) return { exit: 1, stdout: new Uint8Array() };
          return { exit: 0, stdout: listBody([entry({ name: 'temrax-plan-1' })]) };
        }
        archiveCalls += 1;
        if (archiveCalls <= 2) throw new Error('transient network drop');
        return { exit: 0, stdout: goodArchive() };
      },
    };
    const real = actionsApi('toy-owner/toy-repo', runner, 'github.com', {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const [only] = await collectPlanArtifacts(real, { id: RUN, head: Q });
    assert.equal(listCalls, 3);
    assert.equal(archiveCalls, 3);
    assert.deepEqual(delays, [1_000, 3_000, 1_000, 3_000]);
    assert.notEqual(only!.content, 'unreadable');
  }

  // 3. Runner fails three times on runArtifacts GET -> stops after 3 attempts (2 retries) and still refuses call_failed.
  {
    const delays: number[] = [];
    let listCalls = 0;
    const runner: GhRunner = {
      async run() {
        listCalls += 1;
        return { exit: 1, stdout: new Uint8Array() };
      },
    };
    const real = actionsApi('toy-owner/toy-repo', runner, 'github.com', {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    await assert.rejects(
      collectVerifyArtifacts(real, { id: RUN, head: Q }),
      (error: unknown) => error instanceof CiRefusal && error.code === 'call_failed',
    );
    assert.equal(listCalls, 3);
    assert.deepEqual(delays, [1_000, 3_000]);
  }

  // 4. Runner fails three times on artifactArchive GET -> stops after 3 attempts (2 retries) and hands on unreadable.
  {
    const delays: number[] = [];
    let archiveCalls = 0;
    const runner: GhRunner = {
      async run(args) {
        const endpoint = args.at(-1) ?? '';
        if (endpoint.includes('/artifacts?'))
          return { exit: 0, stdout: listBody([entry({ name: 'temrax-history-1' })]) };
        archiveCalls += 1;
        return { exit: 1, stdout: new Uint8Array() };
      },
    };
    const real = actionsApi('toy-owner/toy-repo', runner, 'github.com', {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const [only] = await collectHistoryArtifacts(real, { id: RUN, head: Q });
    assert.equal(only!.content, 'unreadable');
    assert.equal(archiveCalls, 3);
    assert.deepEqual(delays, [1_000, 3_000]);
  }

  // 5. Non-retryable refusals (wrong run/head, expired, too large in listing or response body, invalid JSON, corrupt archive) NEVER retry.
  {
    const delays: number[] = [];
    let calls = 0;
    const realWith = (fn: GhRunner['run']) =>
      actionsApi('toy-owner/toy-repo', { run: fn }, 'github.com', {
        sleep: async (ms) => {
          delays.push(ms);
        },
      });

    // Real ghCommand oversized response (> limit) settles { exit: null, oversized: true } and NEVER retries.
    {
      const tempDir = mkdtempSync(join(tmpdir(), 'temrax-gh-oversized-'));
      try {
        const countFile = join(tempDir, 'calls.txt');
        const scriptFile = join(tempDir, 'big-gh.mjs');
        writeFileSync(countFile, '');
        writeFileSync(
          scriptFile,
          `import { appendFileSync } from 'node:fs';\n` +
            `appendFileSync(${JSON.stringify(countFile)}, '1\\n');\n` +
            `process.stdout.write('x'.repeat(256));\n`,
        );
        const realGh = ghCommand({ program: process.execPath, prefix: [scriptFile] });
        const realOversizedDelays: number[] = [];
        const realOversizedApi = actionsApi('toy-owner/toy-repo', realGh, 'github.com', {
          sleep: async (ms) => {
            realOversizedDelays.push(ms);
          },
        });
        await assert.rejects(
          realOversizedApi.artifactArchive('11', 100),
          (error: unknown) => error instanceof CiRefusal && error.code === 'call_failed',
        );
        assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length, 1);
        assert.deepEqual(realOversizedDelays, []);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }

    // Runner signaling oversized: true refuses call_failed with 1 attempt and 0 retries.
    calls = 0;
    await assert.rejects(
      realWith(async () => {
        calls += 1;
        return { exit: null, stdout: new Uint8Array(), oversized: true };
      }).runArtifacts(RUN),
      (error: unknown) => error instanceof CiRefusal && error.code === 'call_failed',
    );
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);

    // Oversized response body (> limit with exit 0) refuses call_failed with 1 attempt and 0 retries.
    calls = 0;
    await assert.rejects(
      realWith(async () => {
        calls += 1;
        return { exit: 0, stdout: bytes('x'.repeat(101)) };
      }).artifactArchive('11', 100),
      (error: unknown) => error instanceof CiRefusal && error.code === 'call_failed',
    );
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);

    // Invalid JSON in runArtifacts refuses invalid_response with 1 attempt and 0 retries.
    calls = 0;
    await assert.rejects(
      realWith(async () => {
        calls += 1;
        return { exit: 0, stdout: bytes('{not-json') };
      }).runArtifacts(RUN),
      (error: unknown) => error instanceof CiRefusal && error.code === 'invalid_response',
    );
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);

    // Corrupt zip archive returns unreadable with 1 archive call and 0 retries.
    calls = 0;
    const [corrupt] = await collectVerifyArtifacts(
      realWith(async (args) => {
        const endpoint = args.at(-1) ?? '';
        if (endpoint.includes('/artifacts?')) return { exit: 0, stdout: listBody([entry()]) };
        calls += 1;
        return { exit: 0, stdout: bytes('not a zip') };
      }),
      { id: RUN, head: Q },
    );
    assert.equal(corrupt!.content, 'unreadable');
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);

    // Wrong run, wrong head, expired, and oversized metadata never even call artifactArchive (0 calls, 0 retries).
    for (const bad of [
      entry({ workflow_run: { id: 9999, head_sha: Q } }),
      entry({ workflow_run: { id: Number(RUN), head_sha: 'd'.repeat(40) } }),
      entry({ expired: true }),
      entry({ size_in_bytes: 999_999_999 }),
    ]) {
      calls = 0;
      const [item] = await collectVerifyArtifacts(
        realWith(async (args) => {
          const endpoint = args.at(-1) ?? '';
          if (endpoint.includes('/artifacts?')) return { exit: 0, stdout: listBody([bad]) };
          calls += 1;
          return { exit: 0, stdout: goodArchive() };
        }),
        { id: RUN, head: Q },
      );
      assert.equal(item!.content, 'unreadable');
      assert.equal(calls, 0);
      assert.deepEqual(delays, []);
    }

    // Deadline exhaustion before sleep prevents sleeping past the job deadline.
    calls = 0;
    const deadlineDelays: number[] = [];
    const deadlineApi = actionsApi(
      'toy-owner/toy-repo',
      {
        async run() {
          calls += 1;
          return { exit: 1, stdout: new Uint8Array() };
        },
      },
      'github.com',
      {
        now: () => 10_000,
        deadlineMs: 10_500,
        sleep: async (ms) => {
          deadlineDelays.push(ms);
        },
      },
    );
    await assert.rejects(
      deadlineApi.runArtifacts(RUN),
      (error: unknown) => error instanceof CiRefusal && error.code === 'call_failed',
    );
    assert.equal(calls, 1);
    assert.deepEqual(deadlineDelays, []);

    // Late wake: when the clock advances to or past the deadline during sleep, no next GET runs.
    calls = 0;
    let clockMs = 10_000;
    const lateWakeDelays: number[] = [];
    const lateWakeApi = actionsApi(
      'toy-owner/toy-repo',
      {
        async run() {
          calls += 1;
          return { exit: 1, stdout: new Uint8Array() };
        },
      },
      'github.com',
      {
        now: () => clockMs,
        deadlineMs: 15_000,
        sleep: async (ms) => {
          lateWakeDelays.push(ms);
          clockMs = 15_000;
        },
      },
    );
    await assert.rejects(
      lateWakeApi.runArtifacts(RUN),
      (error: unknown) => error instanceof CiRefusal && error.code === 'call_failed',
    );
    assert.equal(calls, 1);
    assert.deepEqual(lateWakeDelays, [1_000]);
  }
});
