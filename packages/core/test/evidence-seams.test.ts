import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseVerifyRecord } from '@temrax/schema/verify';
import {
  identifyStep,
  readEvidence,
  stackAdapter,
  writeEvidence,
  EvidenceRefusal,
  type EvidenceStore,
  type MarkerStore,
  type StackTransport,
} from '@temrax/core/evidence';
import { toyRunner } from './support/toy-runner.ts';

const adapterScript = fileURLToPath(new URL('./support/toy-stack-adapter.ts', import.meta.url));
const tree = 'b'.repeat(40);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function checkout(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'temrax-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'reports'));
  return root;
}

/**
 * The out-of-process transport of the tests: a fixed argument vector (the stub and its fault
 * mode), the request on stdin, stdout read only after the process ended with exit code 0.
 */
function stdioTransport(
  cwd: string,
  fault = 'none',
): StackTransport & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    exchange(request) {
      calls.push(request);
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [adapterScript, fault], {
          cwd,
          stdio: ['pipe', 'pipe', 'ignore'],
          env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' },
        });
        const chunks: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0
            ? resolve(Buffer.concat(chunks).toString('utf8'))
            : reject(new Error('adapter ended with ' + code)),
        );
        child.stdin.end(request, 'utf8');
      });
    },
  };
}

test('REQ-STACK-001: the stub adapter answers all five parts over stdio', async (t) => {
  const root = checkout(t);
  const adapter = stackAdapter(stdioTransport(root), tree);
  const described = await adapter.describe();
  assert.equal(described.outcome, 'answered');
  if (described.outcome !== 'answered') return;
  assert.equal(described.output.adapter, 'toy-stack');
  assert.deepEqual(described.output.runners, [{ runner: 'toy-runner', runnerVersion: 1 }]);
  const layout = await adapter.layout(['README.md', 'src/alpha.ts', 'test/alpha.test.ts']);
  assert.deepEqual(layout.outcome === 'answered' && layout.output.classes.map((c) => c.class), [
    null,
    'source',
    'test',
  ]);
  const affected = await adapter.affected(['README.md', 'src/alpha.ts']);
  assert.equal(affected.outcome, 'answered');
  if (affected.outcome !== 'answered') return;
  // The unmapped path is reported, never dropped: selection becomes UNKNOWN for it.
  assert.deepEqual(affected.output.unknown, ['README.md']);
  assert.deepEqual(affected.output.groups, [
    { group: 'toy-unit', members: ['test/alpha.test.ts'] },
  ]);
  const steps = await adapter.steps(affected.output.groups);
  assert.equal(steps.outcome, 'answered');
  if (steps.outcome !== 'answered') return;
  const [proposed] = steps.output.steps;
  assert.deepEqual(proposed!.qualification, { outcome: 'qualified', reason: null });
  const step = identifyStep(proposed!.step);
  // The identified step is a valid step record body.
  assert.doesNotThrow(() =>
    parseVerifyRecord(JSON.stringify({ schemaVersion: 1, kind: 'step', ...step }), 'step'),
  );
  // Without the report of a listing, the step's cases are not listable before the run.
  const unlisted = await adapter.inventory([step]);
  assert.deepEqual(unlisted.outcome === 'answered' && unlisted.output.steps[0], {
    step: step.id,
    outcome: 'not_listable',
    files: null,
  });
  // The core runs the listing command as data and passes its report; then the cases are listed.
  const listing = proposed!.listing!;
  assert.deepEqual(listing.args, ['--list', 'test/alpha.test.ts']);
  writeFileSync(join(root, listing.report), 'test/alpha.test.ts 2\n');
  const inventory = await adapter.inventory([step], [{ step: step.id, report: listing.report }]);
  assert.deepEqual(inventory.outcome === 'answered' && inventory.output.steps[0]!.files, [
    { path: 'test/alpha.test.ts', testKind: 'unit', cases: 2 },
  ]);
  // An unreadable report is a failed listing, never an empty one.
  const failed = await adapter.inventory([step], [{ step: step.id, report: 'reports/none.txt' }]);
  assert.equal(failed.outcome === 'answered' && failed.output.steps[0]!.outcome, 'failed');
  writeFileSync(join(root, 'reports', 'toy-unit.txt'), 'test/alpha.test.ts 2 0\n');
  const evidence = await adapter.evidence(step, 'reports/toy-unit.txt', 0);
  assert.equal(evidence.outcome, 'answered');
  assert.deepEqual(evidence.outcome === 'answered' && evidence.output.cases, {
    total: 2,
    passed: 2,
    failed: 0,
    skipped: 0,
  });
});

test('claim 8 on a stdio response: every fault blocks, never succeeds', async (t) => {
  const root = checkout(t);
  const faults: [string, string, string][] = [
    ['version-2', 'invalid', 'unsupported_version'],
    ['version-fraction', 'invalid', 'invalid_document'],
    ['other-request', 'invalid', 'mismatched_answer'],
    ['other-operation', 'invalid', 'mismatched_answer'],
    ['extra-field', 'invalid', 'invalid_document'],
    ['truncated', 'invalid', 'invalid_json'],
    ['exit-1', 'invalid', 'transport_failed'],
    ['refuse', 'refused', 'unreadable_tree'],
  ];
  for (const [fault, outcome, reason] of faults) {
    const adapter = stackAdapter(stdioTransport(root, fault), tree);
    for (const result of [await adapter.describe(), await adapter.affected(['src/alpha.ts'])])
      assert.deepEqual(result, { outcome, reason }, fault);
  }
  // The permitted twin: the exact version token 1.0 reads as version 1.
  const twin = await stackAdapter(stdioTransport(root, 'version-token'), tree).describe();
  assert.equal(twin.outcome, 'answered');
});

test('record 0004 decision 10: nothing of a request reaches the adapter but stdin', async (t) => {
  const root = checkout(t);
  const transport = stdioTransport(root);
  const adapter = stackAdapter(transport, tree);
  // A path that looks like an option stays data inside the request.
  await adapter.affected(['--inspect.ts', 'src/alpha.ts']);
  assert.equal(transport.calls.length, 1);
  assert.equal(JSON.parse(transport.calls[0]!).input.changed[0], '--inspect.ts');
  // A request the core would send invalid is refused before any process starts.
  await assert.rejects(() => adapter.layout(['../bad']));
  assert.equal(transport.calls.length, 1);
});

test('empty layout needs no process and one path still goes to the adapter', async (t) => {
  const transport = stdioTransport(checkout(t));
  const adapter = stackAdapter(transport, tree);
  assert.deepEqual(await adapter.layout([]), { outcome: 'answered', output: { classes: [] } });
  assert.equal(transport.calls.length, 0);
  const answer = await adapter.layout(['src/alpha.ts']);
  assert.deepEqual(answer, {
    outcome: 'answered',
    output: { classes: [{ path: 'src/alpha.ts', class: 'source' }] },
  });
  assert.equal(transport.calls.length, 1);
  assert.deepEqual(JSON.parse(transport.calls[0]!).input.paths, ['src/alpha.ts']);
});

test('REQ-STACK-006: the stub runner qualifies per obligation and blocks an image it cannot prove', () => {
  const base = {
    label: 'toy-unit',
    class: 'test' as const,
    testKind: 'unit',
    runner: 'toy-runner',
    members: ['test/alpha.test.ts'],
    command: { tool: 'toy-test', args: [], cwd: '.' },
    inputs: ['src/'],
    outputs: [],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  };
  assert.deepEqual(toyRunner.qualify(base), { outcome: 'qualified', reason: null });
  assert.deepEqual(toyRunner.qualify({ ...base, needs: { window: false, capture: true } }), {
    outcome: 'blocked',
    reason: 'capture_unproven',
  });
  assert.deepEqual(toyRunner.qualify({ ...base, runner: 'other-runner' }), {
    outcome: 'blocked',
    reason: 'runner_unqualified',
  });
  const empty = toyRunner.evidence(new Uint8Array(), identifyStep(base), 0);
  assert.deepEqual(empty.cases, { total: 0, passed: 0, failed: 0, skipped: 0 });
});

function memoryStore(
  destination: 'local' | 'ci-artifact',
): EvidenceStore & { tamper(d: string): void; lie(): void } {
  const blobs = new Map<string, Uint8Array>();
  let lying = false;
  return {
    destination,
    async put(bytes) {
      const digest = sha256(bytes);
      blobs.set(digest, Uint8Array.from(bytes));
      return lying ? '0'.repeat(64) : digest;
    },
    async get(digest) {
      return blobs.get(digest) ?? null;
    },
    tamper(digest) {
      blobs.set(digest, new TextEncoder().encode('changed'));
    },
    lie() {
      lying = true;
    },
  };
}

test('REQ-VERIFY-018: both evidence destinations store by content and reads are re-hashed', async () => {
  for (const destination of ['local', 'ci-artifact'] as const) {
    const store = memoryStore(destination);
    const bytes = new TextEncoder().encode('toy report');
    const digest = await writeEvidence(store, bytes);
    assert.equal(digest, sha256(bytes));
    assert.deepEqual(await readEvidence(store, digest), bytes);
    assert.equal(await readEvidence(store, 'a'.repeat(64)), null);
    for (const bad of ['../x', 'A'.repeat(64), 'a'.repeat(63), ''])
      await assert.rejects(
        () => readEvidence(store, bad),
        (e) => e instanceof EvidenceRefusal && e.code === 'invalid_digest',
      );
    store.tamper(digest);
    await assert.rejects(
      () => readEvidence(store, digest),
      (e) => e instanceof EvidenceRefusal && e.code === 'digest_mismatch',
    );
    store.lie();
    await assert.rejects(
      () => writeEvidence(store, bytes),
      (e) => e instanceof EvidenceRefusal && e.code === 'digest_mismatch',
    );
  }
});

test('REQ-VCS-007: concurrent compareAndSet on a stub marker store lets exactly one writer win', async () => {
  let stored: string | null = null;
  const store: MarkerStore = {
    kind: 'memory',
    async read() {
      return stored;
    },
    async compareAndSet(expected, next) {
      await new Promise((resolve) => setImmediate(resolve));
      if (stored !== expected) return false;
      stored = next;
      return true;
    },
  };
  const marker = (revision: number, run: string) =>
    JSON.stringify({
      schemaVersion: 1,
      kind: 'marker',
      revision,
      lastGreen: null,
      running: {
        run,
        candidate: 'a'.repeat(40),
        since: '2026-12-04T10:00:00Z',
        holder: { pid: 7, created: '133800000000000001' },
        host: 'e'.repeat(64),
      },
      updatedAt: '2026-12-04T10:00:00Z',
    });
  const before = await store.read();
  const results = await Promise.all(
    ['1', '2', '3'].map((digit) => store.compareAndSet(before, marker(1, digit.repeat(32)))),
  );
  assert.equal(results.filter(Boolean).length, 1);
  const winner = parseVerifyRecord((await store.read())!, 'marker');
  assert.equal(winner.revision, 1);
  assert.equal(await store.compareAndSet(before, marker(2, '4'.repeat(32))), false);
});
