import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { CiRefusal, type CiDispatchRecord } from '@temrax/core/ci';
import { readEvidence } from '@temrax/core/evidence';
import { actionsApi, githubActionsCi } from '@temrax/ci-github-actions';
import {
  binding,
  GitHubStub,
  head,
  memoryStore,
  otherHead,
  repository,
  shardArchive,
  step,
  toyJob,
  toyReport,
  type StubRun,
} from './support/github-stub.ts';

const refusal = (code: string) => (error: unknown) =>
  error instanceof CiRefusal && error.code === code;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const steps = ['1', '2', '3'].map(step);
let nonces = 0;
const adapterOn = (stub: GitHubStub) =>
  githubActionsCi(binding, actionsApi(repository, stub), {
    nonce: () => (++nonces).toString(16).padStart(32, '0'),
  });

/** A dispatched run, its record and a fresh store. */
async function dispatched(stub = new GitHubStub()) {
  const adapter = adapterOn(stub);
  const record = await adapter.dispatch(head, steps);
  const run = stub.runs.at(-1)!;
  return { stub, adapter, record, run, store: memoryStore() };
}

test('collection: pending until the run completes, then green with every passed step', async () => {
  const { stub, adapter, record, run, store } = await dispatched();
  assert.deepEqual(await adapter.collect(record, store), { state: 'pending', run: String(run.id) });
  run.status = 'in_progress';
  assert.deepEqual(await adapter.collect(record, store), { state: 'pending', run: String(run.id) });
  stub.complete(run, 'success');
  const collection = await adapter.collect(record, store);
  assert.equal(collection.state, 'completed');
  if (collection.state !== 'completed') return;
  assert.equal(collection.green, true);
  assert.equal(collection.run, String(run.id));
  assert.deepEqual(
    collection.obligations.map(({ step, outcome, reason }) => [step, outcome, reason]),
    steps.map((id) => [id, 'passed', null]),
  );
  for (const { step: id, evidence } of collection.obligations) {
    assert.deepEqual(evidence, [sha256(toyReport(id, 'passed'))]);
    assert.deepEqual(await readEvidence(store, evidence[0]!), toyReport(id, 'passed'));
  }
  assert.deepEqual(stub.unexpected, []);
});

test('collection: no run of the dispatch yet is pending without a run', async () => {
  const { stub, adapter, record, store } = await dispatched();
  stub.runs.length = 0;
  assert.deepEqual(await adapter.collect(record, store), { state: 'pending', run: null });
  // A run of another dispatch at the same head is not this dispatch's run.
  stub.addRun({
    title: 'temrax verify ' + 'f'.repeat(32),
    status: 'completed',
    conclusion: 'success',
  });
  assert.deepEqual(await adapter.collect(record, store), { state: 'pending', run: null });
});

test('collection: a run that ended without results blocks every step and reads no artifact', async () => {
  const conclusions = [
    'cancelled',
    'skipped',
    'timed_out',
    'stale',
    'startup_failure',
    'action_required',
    'neutral',
  ];
  for (const conclusion of conclusions) {
    const { stub, adapter, record, run, store } = await dispatched();
    stub.complete(run, 'success');
    // The run carries complete artifacts, yet its conclusion yields no results.
    run.conclusion = conclusion;
    const collection = await adapter.collect(record, store);
    assert.ok(collection.state === 'completed' && !collection.green, conclusion);
    assert.deepEqual(
      collection.obligations.map(({ outcome, reason, evidence }) => [outcome, reason, evidence]),
      steps.map(() => ['blocked', `run_${conclusion}`, []]),
    );
    assert.ok(!stub.endpoints().some((call) => /artifacts/.test(call)), conclusion);
    assert.equal(store.entries.size, 0);
  }
});

test('collection: a partial run blocks the steps of each missing shard and is never green', async () => {
  for (const conclusion of ['failure', 'success']) {
    const { stub, adapter, record, run, store } = await dispatched();
    stub.complete(run, conclusion, { skip: [2] });
    const collection = await adapter.collect(record, store);
    assert.ok(collection.state === 'completed' && !collection.green);
    assert.deepEqual(
      collection.obligations.map(({ step: id, outcome, reason }) => [id, outcome, reason]),
      [
        [step('1'), 'passed', null],
        [step('2'), 'blocked', 'artifact_missing'],
        [step('3'), 'passed', null],
      ],
    );
    assert.equal(store.entries.size, 2);
  }
  // An expired artifact is a missing one.
  const { stub, adapter, record, run, store } = await dispatched();
  stub.complete(run, 'success');
  run.artifacts[0]!.expired = true;
  const collection = await adapter.collect(record, store);
  assert.ok(collection.state === 'completed' && !collection.green);
  assert.equal(collection.obligations[0]!.reason, 'artifact_missing');
});

test('collection: a failed or blocked step keeps the collection red', async () => {
  for (const outcome of ['failed', 'blocked'] as const) {
    const { stub, adapter, record, run, store } = await dispatched();
    stub.complete(run, outcome === 'failed' ? 'failure' : 'success', {
      outcome: (id) => (id === step('2') ? outcome : 'passed'),
    });
    const collection = await adapter.collect(record, store);
    assert.ok(collection.state === 'completed' && !collection.green);
    const second = collection.obligations[1]!;
    assert.equal(second.outcome, outcome);
    assert.equal(second.reason, outcome === 'blocked' ? 'reported_blocked' : null);
  }
});

test('binding: a run must be the dispatch run of the bound workflow, repository and head', async () => {
  const changes: [string, Partial<StubRun>][] = [
    ['push event', { event: 'push' }],
    ['other workflow', { path: '.github/workflows/other.yml' }],
    ['other repository', { repository: 'other-owner/toy-repo' }],
    ['other head', { head: otherHead }],
    ['other branch', { branch: 'v1' }],
    ['no branch', { branch: null }],
  ];
  for (const [label, change] of changes) {
    const { stub, adapter, record, run, store } = await dispatched();
    stub.complete(run, 'success');
    // The answer names the run although the listing asked for the dispatched head.
    stub.answers.push({
      match: /\/runs\?/,
      answer: () => {
        Object.assign(run, change);
        const listed = { ...run };
        return {
          exit: 0,
          stdout: new TextEncoder().encode(
            JSON.stringify({ total_count: 1, workflow_runs: [runJson(listed)] }),
          ),
        };
      },
    });
    await assert.rejects(adapter.collect(record, store), refusal('result_mismatch'), label);
    assert.equal(store.entries.size, 0, label);
  }
});

test('binding: two runs with the dispatch title, or a rerun, are refused', async () => {
  const { stub, adapter, record, run, store } = await dispatched();
  stub.complete(run, 'success');
  stub.addRun({ title: run.title, request: run.request });
  await assert.rejects(adapter.collect(record, store), refusal('run_ambiguous'));
  stub.runs.pop();
  run.attempt = 2;
  await assert.rejects(adapter.collect(record, store), refusal('run_rerun'));
  run.attempt = 1;
  assert.equal((await adapter.collect(record, store)).state, 'completed');
});

test('binding: concurrent dispatches of one head each collect their own run only', async () => {
  const stub = new GitHubStub();
  const adapter = adapterOn(stub);
  const first = await adapter.dispatch(head, steps);
  const second = await adapter.dispatch(head, steps);
  const [one, two] = stub.runs as [StubRun, StubRun];
  stub.complete(two, 'success');
  const store = memoryStore();
  assert.deepEqual(await adapter.collect(first, store), { state: 'pending', run: String(one.id) });
  const collected = await adapter.collect(second, store);
  assert.ok(collected.state === 'completed' && collected.green && collected.run === String(two.id));
  // The second run's artifacts moved to the first run are foreign there: their nonce differs.
  stub.complete(one, 'success', { skip: [1, 2] });
  one.artifacts.push(...two.artifacts.map((artifact) => ({ ...artifact, run: one.id })));
  const crossed = await adapter.collect(first, memoryStore());
  assert.ok(crossed.state === 'completed' && !crossed.green);
  assert.ok(crossed.obligations.every(({ reason }) => reason === 'artifact_missing'));
});

test('binding: an artifact of another run or head, or with an unknown index, is refused', async () => {
  const cases: [string, string, (run: StubRun, record: CiDispatchRecord) => void][] = [
    ['artifact_foreign', 'other run', (run) => (run.artifacts[0]!.run = run.id + 1)],
    ['artifact_foreign', 'no run', (run) => (run.artifacts[0]!.run = null)],
    ['artifact_foreign', 'other head', (run) => (run.artifacts[0]!.head = otherHead)],
    [
      'artifact_unexpected',
      'index 3',
      (run, r) => (run.artifacts[0]!.name = `temrax-${r.nonce}-3`),
    ],
    [
      'artifact_unexpected',
      'index 01',
      (run, r) => (run.artifacts[0]!.name = `temrax-${r.nonce}-01`),
    ],
    [
      'artifact_unexpected',
      'suffix',
      (run, r) => (run.artifacts[0]!.name = `temrax-${r.nonce}-1x`),
    ],
    ['artifact_ambiguous', 'twice', (run) => run.artifacts.push({ ...run.artifacts[0]!, id: 9 })],
    [
      'artifact_too_large',
      'size',
      (run) => (run.artifacts[0]!.bytes = new Uint8Array(64 * 1024 * 1024 + 1)),
    ],
  ];
  for (const [code, label, change] of cases) {
    const { stub, adapter, record, run, store } = await dispatched();
    stub.complete(run, 'success');
    change(run, record);
    await assert.rejects(adapter.collect(record, store), refusal(code), label);
    assert.equal(store.entries.size, 0, label);
    assert.ok(
      !stub.endpoints().some((call) => call.endsWith('/zip')) || code === 'artifact_ambiguous',
    );
  }
  // Twin: other artifacts of the run are left alone.
  const { stub, adapter, record, run, store } = await dispatched();
  stub.complete(run, 'success');
  stub.addArtifact(run, 'coverage-report', new Uint8Array([1]));
  stub.addArtifact(run, `temrax-${'e'.repeat(32)}-1`, new Uint8Array([1]));
  const collection = await adapter.collect(record, store);
  assert.ok(collection.state === 'completed' && collection.green);
});

test('binding: a shard result for another head, nonce, run, shard or step set is refused', async () => {
  const cases: [string, (result: Record<string, any>) => void][] = [
    ['head', (result) => (result.head = otherHead)],
    ['nonce', (result) => (result.nonce = 'd'.repeat(32))],
    ['run', (result) => (result.run = '1')],
    ['repository', (result) => (result.repository = 'other-owner/toy-repo')],
    ['shard', (result) => (result.shard = result.shard === 1 ? 2 : 1)],
    ['shards', (result) => (result.shards = 3)],
    ['missing step', (result) => result.obligations.pop()],
    [
      'foreign step',
      (result) => result.obligations.push({ step: step('f'), outcome: 'blocked', evidence: [] }),
    ],
  ];
  for (const [label, change] of cases) {
    const { stub, adapter, record, run, store } = await dispatched();
    stub.complete(run, 'success', { change: (result, index) => index === 1 && change(result) });
    await assert.rejects(adapter.collect(record, store), refusal('result_mismatch'), label);
    assert.equal(store.entries.size, 0, label);
  }
  // Twin: the repository's case is GitHub's to choose.
  const { stub, adapter, record, run, store } = await dispatched();
  stub.complete(run, 'success', { change: (result) => (result.repository = 'Toy-Owner/Toy-Repo') });
  const collection = await adapter.collect(record, store);
  assert.ok(collection.state === 'completed' && collection.green);
});

test('evidence: a file that does not hash to its name, is unnamed or missing is refused', async () => {
  const { stub, adapter, record, run, store } = await dispatched();
  stub.complete(run, 'success');
  const result = (index: number) => ({
    schemaVersion: 1,
    kind: 'ci-shard-result',
    repository,
    head,
    nonce: record.nonce,
    run: String(run.id),
    shard: index,
    shards: 2,
    obligations: record.shards[index - 1]!.map((id) => ({
      step: id,
      outcome: 'passed',
      evidence: [sha256(toyReport(id, 'passed'))],
    })),
  });
  const reports = record.shards[0]!.map((id) => toyReport(id, 'passed'));
  const cases: [string, Uint8Array][] = [
    [
      'evidence_mismatch',
      shardArchive(result(1), reports.slice(1), [
        { name: `evidence/${sha256(reports[0]!)}`, bytes: new TextEncoder().encode('other') },
      ]),
    ],
    ['evidence_mismatch', shardArchive(result(1), reports.slice(1))],
    ['evidence_unnamed', shardArchive(result(1), [...reports, new TextEncoder().encode('extra')])],
    ['result_invalid', shardArchive({ ...result(1), kind: 'other' }, reports)],
  ];
  for (const [code, bytes] of cases) {
    run.artifacts[0]!.bytes = bytes;
    await assert.rejects(adapter.collect(record, store), refusal(code), code);
    assert.equal(store.entries.size, 0);
  }
  run.artifacts[0]!.bytes = shardArchive(result(1), reports);
  const collection = await adapter.collect(record, store);
  assert.ok(collection.state === 'completed' && collection.green);
});

test('token: secret shapes in evidence or in the shard result are refused, never stored', async () => {
  const token = 'gh' + 's_' + 'Q'.repeat(36);
  const { stub, adapter, record, run, store } = await dispatched();
  stub.complete(run, 'success');
  const report = new TextEncoder().encode(`<testsuites><!-- ${token} --></testsuites>`);
  const [id] = record.shards[0]!;
  const result = {
    schemaVersion: 1,
    kind: 'ci-shard-result',
    repository,
    head,
    nonce: record.nonce,
    run: String(run.id),
    shard: 1,
    shards: 2,
    obligations: record.shards[0]!.map((other) => ({
      step: other,
      outcome: 'passed',
      evidence: [sha256(other === id ? report : toyReport(other, 'passed'))],
    })),
  };
  const reports = record.shards[0]!.map((other) =>
    other === id ? report : toyReport(other, 'passed'),
  );
  run.artifacts[0]!.bytes = shardArchive(result, reports);
  await assert.rejects(adapter.collect(record, store), refusal('secret_in_artifact'));
  const plainReports = record.shards[0]!.map((other) => toyReport(other, 'passed'));
  const plainResult = {
    ...result,
    obligations: record.shards[0]!.map((other) => ({
      step: other,
      outcome: 'passed',
      evidence: [sha256(toyReport(other, 'passed'))],
    })),
  };
  run.artifacts[0]!.bytes = shardArchive({ ...plainResult, nonce: token }, plainReports);
  await assert.rejects(adapter.collect(record, store), refusal('secret_in_artifact'));
  // The toy job's own writer refuses such a result before it is uploaded.
  assert.throws(() =>
    toyJob(record, String(run.id), 1, record.shards[0]!, {
      change: (shard) => (shard.nonce = token),
    }),
  );
  assert.equal(store.entries.size, 0);
  // Twin: a token prefix without its body is plain text.
  const plain = new TextEncoder().encode('<testsuites><!-- ghs_ short --></testsuites>');
  run.artifacts[0]!.bytes = shardArchive(
    {
      ...result,
      obligations: result.obligations.map((entry) =>
        entry.step === id ? { ...entry, evidence: [sha256(plain)] } : entry,
      ),
    },
    reports.map((bytes) => (bytes === report ? plain : bytes)),
  );
  const collection = await adapter.collect(record, store);
  assert.ok(collection.state === 'completed' && collection.green);
});

test('collection: a dispatch record of another binding is refused before any call', async () => {
  const { stub, adapter, record, store } = await dispatched();
  const calls = stub.calls.length;
  const others: Partial<CiDispatchRecord>[] = [
    { repository: 'other-owner/toy-repo' },
    { workflow: 'other.yml' },
    { ref: 'release' },
  ];
  for (const change of others)
    await assert.rejects(
      adapter.collect({ ...record, ...change }, store),
      refusal('unbound_dispatch'),
    );
  assert.equal(stub.calls.length, calls);
});

function runJson(run: StubRun) {
  return {
    id: run.id,
    head_sha: run.head,
    head_branch: run.branch,
    path: run.path,
    display_title: run.title,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    run_attempt: run.attempt,
    repository: { full_name: run.repository },
  };
}
