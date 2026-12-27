import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CiRecordRefusal,
  ciRecordLimits,
  parseCiRecord,
  type CiRecordKind,
} from '@temrax/schema/ci';
import dispatchSchema from '@temrax/schema/ci-dispatch-v1.schema.json' with { type: 'json' };
import resultSchema from '@temrax/schema/ci-shard-result-v1.schema.json' with { type: 'json' };
import verifyRunSchema from '@temrax/schema/ci-verify-run-v1.schema.json' with { type: 'json' };
import historyRunSchema from '@temrax/schema/ci-history-run-v1.schema.json' with { type: 'json' };

// Invented records; values in the form of a secret are assembled at run time.
type Json = Record<string, any>;
const hex = (digit: string, length: number) => digit.repeat(length);
const step = (digit: string) => hex(digit, 64);
const dispatch = (): Json => ({
  schemaVersion: 1,
  kind: 'ci-dispatch',
  provider: 'github-actions',
  repository: 'toy-owner/toy-repo',
  workflow: 'temrax-verify.yml',
  ref: 'main',
  head: hex('a', 40),
  nonce: hex('b', 32),
  shards: [[step('1'), step('3')], [step('2')]],
});
const shardResult = (): Json => ({
  schemaVersion: 1,
  kind: 'ci-shard-result',
  repository: 'toy-owner/toy-repo',
  head: hex('a', 40),
  nonce: hex('b', 32),
  run: '4711',
  shard: 1,
  shards: 2,
  obligations: [
    { step: step('1'), outcome: 'passed', evidence: [step('d')] },
    { step: step('3'), outcome: 'blocked', evidence: [] },
  ],
});
const verifyRun = (): Json => ({
  schemaVersion: 1,
  kind: 'ci-verify-run',
  repository: 'toy-owner/toy-repo',
  run: { id: '4711', attempt: 1 },
  workflow: {
    ref: 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main',
    sha: hex('c', 40),
  },
  subject: {
    base: hex('a', 40),
    head: hex('b', 40),
    group: hex('d', 40),
    tree: hex('e', 40),
    pullRequest: 7,
  },
  pin: { tag: 'pin-12', commit: hex('f', 40) },
  plan: {
    basePlan: step('1'),
    serverApproval: step('2'),
    confirmation: step('3'),
    contract: step('4'),
    profile: step('5'),
  },
  obligations: [step('6'), step('7')],
  inventory: {
    total: 3,
    kinds: [{ testKind: 'unit', cases: 3 }],
    groups: [{ group: 'toy', cases: 3 }],
  },
  green: step('8'),
  records: [step('8'), step('9')],
});
const verifyPlan = (): Json => ({
  schemaVersion: 1,
  kind: 'ci-verify-plan',
  repository: 'toy-owner/toy-repo',
  run: { id: '4711', attempt: 1 },
  workflow: {
    ref: 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main',
    sha: hex('c', 40),
  },
  subject: {
    base: hex('a', 40),
    head: hex('b', 40),
    group: hex('d', 40),
    tree: hex('e', 40),
    pullRequest: 7,
  },
  pin: { tag: 'pin-12', commit: hex('f', 40) },
  plannedAt: '2026-12-10T20:00:00Z',
  binding: {
    head: hex('d', 40),
    tree: hex('e', 40),
    base: hex('a', 40),
    package: 'TOY-1',
    contract: step('4'),
    profile: step('5'),
    basePlan: step('1'),
  },
  confirmation: step('3'),
  path: 'correspondence',
  groups: ['toy-alpha', 'toy-build'],
  obligations: [step('6'), step('7')],
  records: [step('1'), step('3'), step('4')],
});
const historyRun = (): Json => ({
  schemaVersion: 1,
  kind: 'ci-history-run',
  repository: 'toy-owner/toy-repo',
  run: { id: '4711', attempt: 1 },
  workflow: {
    ref: 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main',
    sha: hex('c', 40),
  },
  subject: { base: hex('a', 40), group: hex('d', 40) },
  index: step('2'),
  records: [step('1'), step('2'), step('3')],
});
test('version 2 binds an ordered partition and names failed files without partial green', () => {
  const part = { index: 1, files: step('e'), tools: [], host: [] };
  const plan = {
    ...verifyPlan(),
    schemaVersion: 2,
    executionPlan: step('2'),
    records: [step('1'), step('2'), step('3'), step('4')],
    parts: [
      { ...part, obligations: [step('5')] },
      { ...part, index: 2, obligations: [step('7')] },
    ],
  };
  const row = {
    step: step('6'),
    record: step('9'),
    files: [{ path: 'test/a.ts', cases: 3, failed: 1 }],
  };
  const run = {
    ...verifyRun(),
    schemaVersion: 2,
    manifest: step('3'),
    part: { ...part, count: 2 },
    green: null,
    complete: false,
    steps: [row],
  };
  assert.deepEqual(parseCiRecord(JSON.stringify(plan), 'ci-verify-plan'), plan);
  assert.deepEqual(parseCiRecord(JSON.stringify(run), 'ci-verify-run'), run);
  for (const [kind, record] of [
    ['ci-verify-plan', plan],
    ['ci-verify-run', run],
  ] as const) {
    const untagged = { ...record, pin: { commit: hex('f', 40) } };
    assert.deepEqual(parseCiRecord(JSON.stringify(untagged), kind), untagged);
    for (const pin of [
      {},
      { commit: hex('f', 39) },
      { commit: hex('f', 40), tag: 'not-a-label' },
      { tag: 'pin-12' },
    ]) {
      refused(JSON.stringify({ ...record, pin }), kind, 'invalid_document');
    }
    const legacy = kind === 'ci-verify-plan' ? verifyPlan() : verifyRun();
    refused(JSON.stringify({ ...legacy, pin: untagged.pin }), kind, 'invalid_document');
  }
  for (const parts of [
    [plan.parts[0], plan.parts[0]],
    [plan.parts[1], plan.parts[0]],
    [{ ...plan.parts[0], other: true }, plan.parts[1]],
    [],
  ])
    refused(JSON.stringify({ ...plan, parts }), 'ci-verify-plan', 'invalid_document');
  for (const change of [
    { green: step('8') },
    { part: { ...run.part, index: 3 } },
    { steps: [{ ...row, files: [...row.files, ...row.files] }] },
    { steps: [{ ...row, record: step('5') }] },
    { complete: true, obligations: [row.step] },
    { schemaVersion: 1 },
  ])
    refused(JSON.stringify({ ...run, ...change }), 'ci-verify-run', 'invalid_document');
});

const examples: Record<CiRecordKind, () => Json> = {
  'ci-dispatch': dispatch,
  'ci-shard-result': shardResult,
  'ci-verify-run': verifyRun,
  'ci-verify-plan': verifyPlan,
  'ci-history-run': historyRun,
};
function refused(text: string, kind: CiRecordKind, code: string, label = text): void {
  assert.throws(
    () => parseCiRecord(text, kind),
    (error) => error instanceof CiRecordRefusal && error.code === code,
    label.slice(0, 200),
  );
}
const variant = (kind: CiRecordKind, change: (record: Json) => void) => {
  const record = examples[kind]();
  change(record);
  return JSON.stringify(record);
};

test('claim 8: each record reads; version, kind, fields and structure are read exactly', () => {
  for (const kind of Object.keys(examples) as CiRecordKind[]) {
    const text = JSON.stringify(examples[kind]());
    assert.deepEqual(parseCiRecord(text, kind), JSON.parse(text));
    const unknown = kind === 'ci-verify-plan' || kind === 'ci-verify-run' ? 3 : 2;
    refused(
      text.replace('"schemaVersion":1', '"schemaVersion":' + unknown),
      kind,
      'unsupported_version',
    );
    for (const token of ['1.5', '0', '"1"', 'null'])
      refused(
        text.replace('"schemaVersion":1', '"schemaVersion":' + token),
        kind,
        'invalid_document',
      );
    const other = kind === 'ci-dispatch' ? 'ci-shard-result' : 'ci-dispatch';
    if (kind === 'ci-verify-run' || kind === 'ci-verify-plan' || kind === 'ci-history-run')
      refused(text, 'ci-shard-result', 'invalid_document', 'kind ' + kind);
    refused(text, other, 'invalid_document', 'kind ' + kind);
    for (const field of Object.keys(examples[kind]()))
      refused(
        variant(kind, (record) => delete record[field]),
        kind,
        'invalid_document',
        field,
      );
    refused(
      variant(kind, (record) => (record.extra = null)),
      kind,
      'invalid_document',
    );
    refused(text.slice(0, -1), kind, 'invalid_json');
    refused(text.replace('{', '{"kind":"x",'), kind, 'invalid_document', 'duplicate key');
    refused(text.replace('{', '{"__proto__":{},'), kind, 'invalid_document', 'prototype key');
    const token = 'gh' + 'p_' + 'A'.repeat(36);
    refused(
      variant(kind, (record) => (record.nonce = token)),
      kind,
      'secret_value',
    );
    refused(' '.repeat(ciRecordLimits[kind] + 1), kind, 'invalid_document', 'size');
  }
  assert.equal(dispatchSchema.properties.kind.const, 'ci-dispatch');
  assert.equal(resultSchema.properties.kind.const, 'ci-shard-result');
  assert.equal(verifyRunSchema.properties.kind.const, 'ci-verify-run');
  assert.equal(historyRunSchema.properties.kind.const, 'ci-history-run');
});

test('parseCiRecord enforces UTF-8 byte limits on multi-byte input', () => {
  const limit = ciRecordLimits['ci-dispatch'];
  const multibyte = '€'.repeat(Math.floor(limit / 2));
  assert.ok(multibyte.length <= limit);
  assert.ok(Buffer.byteLength(multibyte, 'utf8') > limit);
  refused(multibyte, 'ci-dispatch', 'invalid_document', 'utf8 byte size');
  const valid = JSON.stringify(dispatch());
  assert.deepEqual(parseCiRecord(valid, 'ci-dispatch'), dispatch());
});

test('claim 8: identifiers of the bound target are read in their fixed forms', () => {
  const accepted: [string, string][] = [
    ['repository', 'a/b'],
    ['repository', 'o-w-n/x.y_z-1'],
    ['workflow', 'ci.yaml'],
    ['ref', 'release/v1.2'],
    ['ref', 'feature_x'],
    ['ref', 'refsx/v1'],
    ['ref', 'HEADS'],
  ];
  for (const [field, value] of accepted)
    parseCiRecord(
      variant('ci-dispatch', (record) => (record[field] = value)),
      'ci-dispatch',
    );
  const refusedValues: [string, string][] = [
    ['repository', 'owner'],
    ['repository', 'owner/..'],
    ['repository', 'owner/.'],
    ['repository', '-owner/repo'],
    ['repository', 'own--er/repo'],
    ['repository', 'owner/re po'],
    ['repository', 'owner/repo/extra'],
    ['repository', 'owner/repo?x=1'],
    ['workflow', '../ci.yml'],
    ['workflow', 'ci.yml/x'],
    ['workflow', 'ci.json'],
    ['workflow', 'dir/ci.yml'],
    ['ref', 'refs/heads/main'.replace('refs/heads/', '/')],
    ['ref', 'a..b'],
    ['ref', 'a/'],
    ['ref', 'a.lock'],
    ['ref', 'a.lock/b'],
    ['ref', 'a.'],
    ['ref', '-x'],
    ['ref', 'a b'],
    ['ref', 'a?b'],
    ['ref', 'a%2fb'],
    ['ref', 'refs/tags/v1'],
    ['ref', 'refs/heads/main'],
    ['ref', 'HEAD'],
    ['head', hex('a', 64)],
    ['head', hex('A', 40)],
    ['nonce', hex('b', 31)],
    ['provider', 'gitlab-ci'],
  ];
  for (const [field, value] of refusedValues)
    refused(
      variant('ci-dispatch', (record) => (record[field] = value)),
      'ci-dispatch',
      'invalid_document',
      field + ' ' + value,
    );
});

test('claim 8: a dispatch deals each step once, in order, onto 1 to 32 shards', () => {
  const cases: [string, (record: Json) => void][] = [
    ['unsorted shard', (record) => (record.shards[0] = [step('3'), step('1')])],
    ['step twice in a shard', (record) => (record.shards[0] = [step('1'), step('1')])],
    ['step in two shards', (record) => (record.shards[1] = [step('1')])],
    ['empty shard', (record) => record.shards.push([])],
    ['no shard', (record) => (record.shards = [])],
    ['33 shards', (record) => (record.shards = Array.from({ length: 33 }, () => [step('1')]))],
    ['short step', (record) => (record.shards[1] = ['2'.repeat(63)])],
  ];
  for (const [label, change] of cases)
    refused(variant('ci-dispatch', change), 'ci-dispatch', 'invalid_document', label);
});

test('claim 8: a shard result binds shard, run and evidence exactly', () => {
  const cases: [string, (record: Json) => void][] = [
    ['shard beyond shards', (record) => (record.shard = 3)],
    ['shard zero', (record) => (record.shard = 0)],
    ['fractional shard', (record) => (record.shard = 1.5)],
    ['run with a leading zero', (record) => (record.run = '04711')],
    ['run as a number', (record) => (record.run = 4711)],
    ['run beyond 2^53 - 1', (record) => (record.run = '9007199254740993')],
    ['unsorted obligations', (record) => record.obligations.reverse()],
    ['step twice', (record) => (record.obligations[1].step = step('1'))],
    ['passed without evidence', (record) => (record.obligations[0].evidence = [])],
    [
      'failed without evidence',
      (record) => Object.assign(record.obligations[0], { outcome: 'failed', evidence: [] }),
    ],
    ['evidence twice', (record) => (record.obligations[0].evidence = [step('d'), step('d')])],
    ['unknown outcome', (record) => (record.obligations[0].outcome = 'skipped')],
    ['no obligations', (record) => (record.obligations = [])],
    ['evidence path', (record) => (record.obligations[0].evidence = ['../' + step('d')])],
  ];
  for (const [label, change] of cases)
    refused(variant('ci-shard-result', change), 'ci-shard-result', 'invalid_document', label);
  // The twins: the same shapes inside the rules read.
  parseCiRecord(
    variant('ci-shard-result', (record) => (record.run = '9007199254740991')),
    'ci-shard-result',
  );
  parseCiRecord(
    variant('ci-shard-result', (record) => (record.obligations[1].evidence = [step('e')])),
    'ci-shard-result',
  );
  parseCiRecord(
    variant('ci-shard-result', (record) => (record.shard = 2)),
    'ci-shard-result',
  );
});

test('claim 8: the verify run manifest reads only in its rules; each refusal beside its twin', () => {
  // The twin: the example as it stands.
  parseCiRecord(JSON.stringify(verifyRun()), 'ci-verify-run');
  // A green record that no record entry carries, then its twin with the entry.
  const unnamed = variant('ci-verify-run', (record) => (record.records = [step('9')]));
  refused(unnamed, 'ci-verify-run', 'invalid_document', 'green outside records');
  parseCiRecord(
    variant('ci-verify-run', (record) => (record.green = null)),
    'ci-verify-run',
  );
  for (const [label, change] of [
    ['obligations unsorted', (record: Json) => (record.obligations = [step('7'), step('6')])],
    ['obligations twice', (record: Json) => (record.obligations = [step('6'), step('6')])],
    ['records unsorted', (record: Json) => (record.records = [step('9'), step('8')])],
    ['no obligation', (record: Json) => (record.obligations = [])],
    ['run id not decimal', (record: Json) => (record.run.id = '0x12')],
    ['run id with a sign', (record: Json) => (record.run.id = '-4711')],
    ['attempt zero', (record: Json) => (record.run.attempt = 0)],
    ['attempt a string', (record: Json) => (record.run.attempt = '1')],
    ['a 64-hex group commit', (record: Json) => (record.subject.group = hex('d', 64))],
    ['pull request zero', (record: Json) => (record.subject.pullRequest = 0)],
    ['pin tag of another form', (record: Json) => (record.pin.tag = 'v1.0.0')],
    [
      'workflow ref without its ref',
      (record: Json) =>
        (record.workflow.ref = 'toy-owner/toy-repo/.github/workflows/queue-gate.yml'),
    ],
    [
      'workflow ref outside the workflows folder',
      (record: Json) => (record.workflow.ref = 'toy-owner/toy-repo/queue-gate.yml@refs/heads/main'),
    ],
    [
      'inventory kinds unsorted',
      (record: Json) =>
        (record.inventory.kinds = [
          { testKind: 'web', cases: 1 },
          { testKind: 'unit', cases: 2 },
        ]),
    ],
    [
      'inventory groups unsorted',
      (record: Json) =>
        (record.inventory.groups = [
          { group: 'z', cases: 1 },
          { group: 'a', cases: 2 },
        ]),
    ],
    ['a plan digest too short', (record: Json) => (record.plan.contract = hex('4', 63))],
  ] as [string, (record: Json) => void][])
    refused(variant('ci-verify-run', change), 'ci-verify-run', 'invalid_document', label);
  // Twins of the forms: a pin of three digits, a workflow on another branch, the next attempt.
  for (const change of [
    (record: Json) => (record.pin.tag = 'pin-123'),
    (record: Json) =>
      (record.workflow.ref =
        'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/release/1'),
    (record: Json) => (record.run.attempt = 2),
  ])
    parseCiRecord(variant('ci-verify-run', change), 'ci-verify-run');
});

test('claim 8: the verify plan reads only in its rules; each refusal beside its twin', () => {
  parseCiRecord(JSON.stringify(verifyPlan()), 'ci-verify-plan');
  for (const [label, change] of [
    [
      'binding head other than the group commit',
      (record: Json) => (record.binding.head = hex('b', 40)),
    ],
    [
      'binding tree other than the subject tree',
      (record: Json) => (record.binding.tree = hex('a', 40)),
    ],
    [
      'binding base other than the subject base',
      (record: Json) => (record.binding.base = hex('d', 40)),
    ],
    ['the base plan not carried', (record: Json) => (record.records = [step('3'), step('4')])],
    ['the contract head not carried', (record: Json) => (record.records = [step('1'), step('3')])],
    ['the confirmation not carried', (record: Json) => (record.records = [step('1'), step('4')])],
    ['groups unsorted', (record: Json) => (record.groups = ['toy-build', 'toy-alpha'])],
    ['obligations twice', (record: Json) => (record.obligations = [step('6'), step('6')])],
    ['another path', (record: Json) => (record.path = 'reuse')],
    [
      'a planning time in another form',
      (record: Json) => (record.plannedAt = '2026-12-10 20:00:00'),
    ],
    ['no group', (record: Json) => (record.groups = [])],
  ] as [string, (record: Json) => void][])
    refused(variant('ci-verify-plan', change), 'ci-verify-plan', 'invalid_document', label);
  // Twins: the transfer path, more records carried, a time with milliseconds.
  for (const change of [
    (record: Json) => (record.path = 'transfer'),
    (record: Json) => (record.records = [step('1'), step('2'), step('3'), step('4')]),
    (record: Json) => (record.plannedAt = '2026-12-10T20:00:00.250Z'),
  ])
    parseCiRecord(variant('ci-verify-plan', change), 'ci-verify-plan');
});

test('stage 1b, row M7.6b: the history run manifest reads only in its rules; each refusal beside its twin', () => {
  const kind = 'ci-history-run';
  assert.deepEqual(parseCiRecord(JSON.stringify(historyRun()), kind), historyRun());
  // Each row: the refused change, then its twin, the nearest change that keeps the rule.
  const pairs: [string, (record: Json) => void, (record: Json) => void][] = [
    [
      'the index not carried',
      (record) => (record.records = [step('1'), step('3')]),
      (record) => (record.index = step('3')),
    ],
    [
      'records unsorted',
      (record) => (record.records = [step('2'), step('1'), step('3')]),
      (record) => (record.records = [step('1'), step('2')]),
    ],
    [
      'a record twice',
      (record) => (record.records = [step('1'), step('2'), step('2')]),
      (record) => (record.records = [step('2')]),
    ],
    [
      'a run ID beyond 2^53 - 1',
      (record) => (record.run.id = '9007199254740993'),
      (record) => (record.run.id = '9007199254740991'),
    ],
    [
      'attempt beyond 1000',
      (record) => (record.run.attempt = 1001),
      (record) => (record.run.attempt = 1000),
    ],
    [
      'a 64-hex group commit',
      (record) => (record.subject.group = hex('d', 64)),
      (record) => (record.subject.group = hex('e', 40)),
    ],
    [
      'a subject with the tree of a verify run',
      (record) => (record.subject.tree = hex('e', 40)),
      (record) => (record.subject.base = hex('e', 40)),
    ],
    [
      'a workflow ref without its ref',
      (record) => (record.workflow.ref = 'toy-owner/toy-repo/.github/workflows/queue-gate.yml'),
      (record) =>
        (record.workflow.ref =
          'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/release/1'),
    ],
  ];
  for (const [label, refusal, twin] of pairs) {
    refused(variant(kind, refusal), kind, 'invalid_document', label);
    parseCiRecord(variant(kind, twin), kind);
  }
  for (const [label, change] of [
    ['no record', (record: Json) => (record.records = [])],
    ['no index', (record: Json) => (record.index = null)],
    ['an index digest too short', (record: Json) => (record.index = hex('2', 63))],
    ['a record path', (record: Json) => (record.records = ['../' + step('1'), step('2')])],
    ['a run ID with a leading zero', (record: Json) => (record.run.id = '04711')],
    ['a run ID as a number', (record: Json) => (record.run.id = 4711)],
    ['attempt zero', (record: Json) => (record.run.attempt = 0)],
    ['a base in upper case', (record: Json) => (record.subject.base = hex('A', 40))],
    ['a subject without its group', (record: Json) => delete record.subject.group],
  ] as [string, (record: Json) => void][])
    refused(variant(kind, change), kind, 'invalid_document', label);
  // A verify run manifest is no history manifest, nor the other way round.
  refused(JSON.stringify(verifyRun()), kind, 'invalid_document', 'verify run as history');
  refused(JSON.stringify(historyRun()), 'ci-verify-run', 'invalid_document', 'history as run');
});

test('stage 1b, row M7.6b: a history run manifest is at most 4 MiB, counted before its records bound', () => {
  const kind = 'ci-history-run';
  const many = (count: number) =>
    variant(kind, (record) => {
      record.records = Array.from({ length: count }, (_, i) => i.toString(16).padStart(64, '0'));
      record.index = record.records[0];
    });
  assert.equal(ciRecordLimits[kind], 4 * 1024 * 1024);
  // 60,000 digests take about 4.0 MB and are read; 63,000 take about 4.2 MB, within the bound of
  // 65,536 records, and are refused by size alone.
  const within = many(60_000);
  assert.ok(Buffer.byteLength(within) <= ciRecordLimits[kind]);
  assert.equal(parseCiRecord(within, kind).records.length, 60_000);
  const over = many(63_000);
  assert.ok(Buffer.byteLength(over) > ciRecordLimits[kind]);
  refused(over, kind, 'invalid_document', 'over the size limit');
  assert.equal(historyRunSchema.properties.records.maxItems, 65536);
});
