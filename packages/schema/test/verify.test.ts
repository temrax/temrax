import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  parseVerifyRecord,
  stepIdentity,
  verifyRecordKinds,
  VerifyRecordRefusal,
  type VerifyRecordKind,
} from '@temrax/schema/verify';

// Invented records; values in the form of a secret are assembled at run time.
type Json = Record<string, any>;
const read = (kind: VerifyRecordKind): Json =>
  JSON.parse(readFileSync(new URL(`./fixtures/verify-v1/${kind}.json`, import.meta.url), 'utf8'));
const json = JSON.stringify;
const commit = (digit: string) => digit.repeat(40);
const digest = (digit: string) => digit.repeat(64);

function refused(text: string, kind: VerifyRecordKind, code: string, label = text): void {
  assert.throws(
    () => parseVerifyRecord(text, kind),
    (error) => error instanceof VerifyRecordRefusal && error.code === code,
    label.slice(0, 300),
  );
}
function accepted(text: string, kind: VerifyRecordKind, label = text): void {
  assert.doesNotThrow(() => parseVerifyRecord(text, kind), label.slice(0, 300));
}
/** A copy of the example of `kind` with `change` applied. */
function variant(kind: VerifyRecordKind, change: (record: Json) => void): string {
  const record = read(kind);
  change(record);
  return json(record);
}
/** Recomputes a step body's identity after a change, so only the changed rule decides. */
function reidentify(step: Json): Json {
  const { id: _id, ...rest } = step;
  step.id = stepIdentity(rest as never);
  return step;
}

test('claim 8: every kind reads its example and refuses an unknown version beside it', () => {
  assert.deepEqual(verifyRecordKinds, [
    'contract-head',
    'step',
    'base-plan',
    'plan-scaffold',
    'plan-approval',
    'dispatch',
    'step-record',
    'green-record',
    'marker',
    'history-index',
    'known-failing',
    'aggregate-assignment',
  ]);
  for (const kind of verifyRecordKinds) {
    const text = json(read(kind));
    assert.deepEqual(parseVerifyRecord(text, kind), JSON.parse(text));
    const next =
      kind === 'plan-approval' ? 4 : kind === 'contract-head' || kind === 'marker' ? 3 : 2;
    refused(
      text.replace('"schemaVersion":1', `"schemaVersion":${next}`),
      kind,
      'unsupported_version',
    );
    refused(
      text.replace('"schemaVersion":1', '"schemaVersion":1e400'),
      kind,
      'unsupported_version',
    );
    for (const token of ['1.5', '0', '-1', '1.00000000000000001', '"1"', 'null', 'true'])
      refused(
        text.replace('"schemaVersion":1', '"schemaVersion":' + token),
        kind,
        'invalid_document',
      );
    for (const token of ['1.0', '10e-1', '0.1e1'])
      assert.equal(
        parseVerifyRecord(text.replace('"schemaVersion":1', '"schemaVersion":' + token), kind)
          .schemaVersion,
        1,
      );
    refused(text.replace('"schemaVersion":1,', ''), kind, 'invalid_document');
  }
});

test('claim 8: a record of another kind, or without its kind, is refused', () => {
  for (const kind of verifyRecordKinds) {
    const text = json(read(kind));
    for (const other of verifyRecordKinds)
      if (other !== kind) refused(text, other, 'invalid_document', `${kind} as ${other}`);
    refused(
      variant(kind, (record) => delete record.kind),
      kind,
      'invalid_document',
    );
    refused(
      variant(kind, (record) => (record.kind = 'Step')),
      kind,
      'invalid_document',
    );
  }
  assert.throws(() => parseVerifyRecord('{}', 'unknown' as VerifyRecordKind), TypeError);
});

test('claim 8: structure is closed and every field is required at the top', () => {
  for (const kind of verifyRecordKinds) {
    const record = read(kind);
    refused(json({ ...record, extra: null }), kind, 'invalid_document', `${kind} extra`);
    for (const field of Object.keys(record)) {
      const { [field]: _removed, ...rest } = record;
      refused(json(rest), kind, 'invalid_document', `${kind} without ${field}`);
    }
  }
});

test('claim 8: syntax, duplicate keys, prototype keys, secrets and size refuse before structure', () => {
  const text = json(read('marker'));
  refused(text.slice(0, -1), 'marker', 'invalid_json');
  refused('', 'marker', 'invalid_json');
  refused(text.replace('{', '{"revision":1,'), 'marker', 'invalid_document');
  refused(text.replace('{', '{"__proto__":{},'), 'marker', 'invalid_document');
  const token = ['sk', 'invented'.repeat(5)].join('-');
  refused(
    variant('step', (step) => step.command.args.push(token)),
    'step',
    'secret_value',
  );
  // A secret shape is refused even where the structure would refuse anyway.
  refused(text.replace('{', `{"note":"${token}",`), 'marker', 'secret_value');
  refused(text + ' '.repeat(8 * 1024 * 1024), 'marker', 'invalid_document');
  // The limit counts UTF-8 bytes: three-byte characters exceed it with a third of the length.
  const third = Math.ceil((8 * 1024 * 1024) / 3);
  refused(text.replace('{', `{"pad":"${'一'.repeat(third)}",`), 'marker', 'invalid_document');
  assert.ok(text.length + third < 8 * 1024 * 1024);
  const plan = read('base-plan');
  plan.changed = Array.from(
    { length: 1400 },
    (_, i) => '一'.repeat(1000) + String(i).padStart(5, '0'),
  ).sort();
  plan.unknown = [];
  plan.selection = 'complete';
  // About 4.2 MB of UTF-8 in 1.4 million characters: within the limit and accepted.
  accepted(json(plan), 'base-plan', 'multibyte within limit');
  plan.changed = Array.from(
    { length: 3000 },
    (_, i) => '一'.repeat(1000) + String(i).padStart(5, '0'),
  ).sort();
  // About 9 MB of UTF-8 in 3 million characters: refused by bytes although under 8 Mi characters.
  refused(json(plan), 'base-plan', 'invalid_document', 'multibyte over limit');
  refused(42 as unknown as string, 'marker', 'invalid_json', 'not a string');
});

test('claim 8: value forms of paths, identifiers, IDs, digests, timestamps and counts', () => {
  const badPaths = [
    '',
    '/abs/file.ts',
    'C:/file.ts',
    'a\\b.ts',
    'a//b.ts',
    'a/./b.ts',
    'a/../b.ts',
    '..',
    '.',
    'a/',
    'a\u0000b',
    'a\nb',
    'a*b',
    'a?b',
    'a"b',
    'a<b',
    'a|b',
    'x'.repeat(1025),
    'a\ud800b',
  ];
  for (const path of badPaths)
    refused(
      variant('contract-head', (head) => (head.criteria[0].tests = [path])),
      'contract-head',
      'invalid_document',
      json(path),
    );
  for (const path of ['a', 'a.b/c-d_e/f g.ts', '.github/x.yml', 'ä/ö.ts', 'x'.repeat(1024)])
    accepted(
      variant('contract-head', (head) => (head.criteria[0].tests = [path])),
      'contract-head',
      json(path),
    );
  for (const prefix of ['packages/', 'a/b/', 'file.ts'])
    accepted(
      variant('contract-head', (head) => (head.scope = [prefix])),
      'contract-head',
    );
  for (const prefix of ['/', '//', 'a//', '../', 'a\\']) {
    refused(
      variant('contract-head', (head) => (head.scope = [prefix])),
      'contract-head',
      'invalid_document',
      prefix,
    );
  }
  for (const identifier of ['Toy', '1toy', '', 'toy risk', 'a'.repeat(65), 'toy.risk'])
    refused(
      variant('contract-head', (head) => (head.risks = [identifier])),
      'contract-head',
      'invalid_document',
      identifier,
    );
  for (const name of ['M4.2', 'M4.2a', '0', 'a'.repeat(64)])
    accepted(
      variant('contract-head', (head) => (head.package = name)),
      'contract-head',
    );
  for (const name of ['', '.M4', 'M4 2', 'M4/2', 'a'.repeat(65)])
    refused(
      variant('contract-head', (head) => (head.package = name)),
      'contract-head',
      'invalid_document',
    );
  for (const id of [commit('A'), 'a'.repeat(39), 'a'.repeat(41), 'g'.repeat(40), 'a'.repeat(63)])
    refused(
      variant('dispatch', (dispatch) => (dispatch.binding.head = id)),
      'dispatch',
      'invalid_document',
      id,
    );
  for (const value of [digest('A'), 'a'.repeat(63), commit('a')])
    refused(
      variant('dispatch', (dispatch) => (dispatch.effective.tool = value)),
      'dispatch',
      'invalid_document',
    );
  for (const run of ['d'.repeat(31), 'D'.repeat(32), 'd'.repeat(33)])
    refused(
      variant('dispatch', (dispatch) => (dispatch.run = run)),
      'dispatch',
      'invalid_document',
    );
  for (const time of [
    '2026-02-30T00:00:00Z',
    '2026-12-31T23:59:60Z',
    '2026-12-04T09:30:00',
    '2026-12-04T09:30:00+01:00',
    '2026-12-04T09:30:00.1234567890Z',
  ])
    refused(
      variant('dispatch', (dispatch) => (dispatch.startedAt = time)),
      'dispatch',
      'invalid_document',
      time,
    );
  accepted(
    variant('dispatch', (dispatch) => (dispatch.startedAt = '2028-02-29T23:59:59.123456789Z')),
    'dispatch',
  );
  for (const token of ['-1', '1.5', '9007199254740992', '"4"'])
    refused(
      json(read('marker')).replace('"revision":4', '"revision":' + token),
      'marker',
      'invalid_document',
      token,
    );
  for (const token of ['0', '9007199254740991', '4.0', '40e-1'])
    accepted(json(read('marker')).replace('"revision":4', '"revision":' + token), 'marker', token);
});

test('claim 8: all Git object IDs of one record share one object format', () => {
  const sha256 = 'a'.repeat(64);
  accepted(
    variant('dispatch', (dispatch) => {
      dispatch.binding.head = sha256;
      dispatch.binding.tree = sha256;
      dispatch.binding.base = sha256;
    }),
    'dispatch',
  );
  refused(
    variant('dispatch', (dispatch) => (dispatch.binding.tree = sha256)),
    'dispatch',
    'invalid_document',
  );
  refused(
    variant('marker', (marker) => (marker.lastGreen = sha256)),
    'marker',
    'invalid_document',
  );
  accepted(
    variant('marker', (marker) => {
      marker.lastGreen = sha256;
      marker.running = null;
    }),
    'marker',
  );
});

test('lists of paths and identifiers are sorted and unique', () => {
  const twins: [VerifyRecordKind, (record: Json) => void][] = [
    ['contract-head', (head) => head.scope.reverse()],
    ['contract-head', (head) => (head.risks = ['toy-risk', 'toy-risk'])],
    ['contract-head', (head) => head.criteria.push(head.criteria[0])],
    ['contract-head', (head) => head.criteria[0].tests.push('a.ts')],
    ['step', (step) => reidentify(step).members.reverse()],
    ['base-plan', (plan) => plan.changed.reverse()],
    ['plan-scaffold', (scaffold) => scaffold.groups[1].members.reverse()],
    ['green-record', (green) => green.steps.reverse()],
  ];
  for (const [kind, change] of twins)
    refused(variant(kind, change), kind, 'invalid_document', `${kind} ${change}`);
  accepted(
    variant('contract-head', (head) => (head.scope = 'repository')),
    'contract-head',
  );
  refused(
    variant('contract-head', (head) => (head.scope = [])),
    'contract-head',
    'invalid_document',
  );
});

test('record 0004 decision 4: a step is identified by its identity fields, never its name', () => {
  const step = read('step');
  const { id, ...body } = step;
  assert.equal(stepIdentity(body as never), id);
  // Same members, runner, command, inputs and outputs under another name: the same obligation.
  const renamed = { ...step, label: 'another-name', fixed: true, risks: [], criteria: [] };
  accepted(json(renamed), 'step');
  assert.equal(stepIdentity(renamed as never), id);
  // Same name, other members: another obligation, and the old identity no longer fits.
  const other = { ...step, members: ['packages/toy/test/alpha.test.ts'] };
  refused(json(other), 'step', 'invalid_document');
  assert.notEqual(reidentify({ ...other }).id, id);
  for (const change of [
    (s: Json) => (s.runner = 'other-runner'),
    (s: Json) => (s.testKind = 'integration'),
    (s: Json) => s.command.args.push('--watch'),
    (s: Json) => (s.command.tool = 'other-tool'),
    (s: Json) => (s.command.cwd = 'packages'),
    (s: Json) => (s.inputs = 'repository'),
    (s: Json) => (s.outputs = []),
    (s: Json) => (s.resources = ['toy-db']),
  ]) {
    const changed = read('step');
    change(changed);
    refused(json(changed), 'step', 'invalid_document', String(change));
    accepted(json(reidentify(changed)), 'step', String(change));
    assert.notEqual(changed.id, id);
  }
});

test('step classes: test steps name a kind, a runner and members; capture is a test need', () => {
  const twins: [(step: Json) => void, boolean][] = [
    [(step) => (step.runner = null), false],
    [(step) => (step.testKind = null), false],
    [(step) => (step.members = []), false],
    [(step) => (step.class = 'build'), false],
    [(step) => Object.assign(step, { class: 'static', runner: null, testKind: null }), true],
    [
      (step) => Object.assign(step, { class: 'static', runner: null, testKind: null, members: [] }),
      true,
    ],
    [
      (step) =>
        Object.assign(step, {
          class: 'static',
          runner: null,
          testKind: null,
          needs: { window: false, capture: true },
        }),
      false,
    ],
    [(step) => (step.needs = { window: true, capture: true }), true],
    [(step) => (step.command.args = ['line\nbreak']), false],
    [(step) => (step.command.args = ['x'.repeat(4097)]), false],
    [(step) => (step.command.args = ['x'.repeat(512), '-', '--']), true],
    [(step) => (step.command.cwd = '/'), false],
    [(step) => (step.command.cwd = '..'), false],
    [(step) => (step.command.tool = 'C:/tools/x.exe'), false],
    [(step) => (step.label = 'Toy Unit'), false],
    [(step) => (step.inputs = []), true],
    [(step) => (step.inputs = 'all'), false],
  ];
  for (const [change, valid] of twins) {
    const step = read('step');
    change(step);
    reidentify(step);
    if (valid) accepted(json(step), 'step', String(change));
    else refused(json(step), 'step', 'invalid_document', String(change));
  }
});

test('T6: a command argument follows the argument grammar or is exactly a member or output path', () => {
  const step = read('step');
  const member = step.members[0];
  const output = step.outputs[0];
  const cases: [string, boolean][] = [
    ['-', true],
    ['--', true],
    ['.', true],
    ['--rootdir=.', true],
    ['./test/setup.mjs', true],
    ['--import=./test/setup.mjs', true],
    ['./-x', false],
    ['./../x', false],
    ['././x', false],
    ['.//x', false],
    ['./', false],
    ['--test', true],
    ['-k', true],
    ['-O2', true],
    ['--coverage.enabled=true', true],
    ['--reporter=junit', true],
    ['--outputFile=reports/toy.xml', true],
    ['--max-old-space-size=4096', true],
    ['--formats=json,html', true],
    ['packages/toy/src', true],
    ['packages/toy/src/', true],
    ['.eslintrc.json', true],
    ['pkg@1.0', true],
    ['1.5', true],
    ['x'.repeat(512), true],
    [member, true],
    [output, true],
    ['x'.repeat(513), false],
    ['', false],
    ['/toy/private.txt', false],
    ['--out=/toy/x.xml', false],
    ['C:/toy/x.txt', false],
    ['--out=C:/toy', false],
    ['c:', false],
    ['../outside.txt', false],
    ['--out=../outside', false],
    ['a/../b', false],
    ['./x', true],
    ['..', false],
    ['a//b', false],
    ['toy-scheme://host/x', false],
    ['TOY_TOKEN=abc', false],
    ['toy=value', false],
    ['remove every file now', false],
    ['tab\tvalue', false],
    ['~/toy', false],
    ['$HOME', false],
    ['a\\b', false],
    ['packages/toy/test/other name.test.ts', false],
    // A value attached to a short option, a response file and value lists cannot carry a path
    // outside the tree either.
    ['-I/toy/include', false],
    ['-o/toy/out', false],
    ['-IC:/toy', false],
    ['-I..', false],
    ['-I../x', false],
    ['-I.', false],
    ['@/toy/args.txt', false],
    ['@../args.txt', false],
    ['@args.txt', false],
    ['--paths=a,/toy', false],
    ['--x=a:/toy', false],
    ['--x=a,..', false],
    ['--x=.', true],
    ['+/toy', false],
    ['-x/y', false],
    ['---x', false],
    ['--=x', false],
    ['%SystemRoot%', false],
    ['--out=%TEMP%', false],
    ['80%', false],
    ['--x=..', false],
  ];
  for (const [argument, valid] of cases) {
    const changed = read('step');
    changed.command.args = [argument];
    const text = json(reidentify(changed));
    if (valid) accepted(text, 'step', argument);
    else refused(text, 'step', 'invalid_document', argument);
    // The same rule holds for the steps of a base plan.
    const plan = read('base-plan');
    const [build, unit] = plan.steps;
    unit.command.args = [argument];
    reidentify(unit);
    plan.groups[1].steps = [unit.id];
    void build;
    if (valid) accepted(json(plan), 'base-plan', argument);
    else refused(json(plan), 'base-plan', 'invalid_document', argument);
  }
});

test('T6: an own member or output path is an argument only when no tool reads it as more', () => {
  const own: [string, 'members' | 'outputs', boolean][] = [
    ['packages/toy/test/other#name.test.ts', 'members', true],
    ['reports/(toy)/', 'outputs', true],
    // A tool may split a value at a comma, a semicolon or a space and read each part on its own.
    ['packages/toy/test/other name.test.ts', 'members', false],
    ['reports/test results/', 'outputs', false],
    ['a,/toy', 'outputs', false],
    ['a,../outside', 'outputs', false],
    ['lib;/toy', 'members', false],
    ['x /toy', 'members', false],
    ['reports/über.xml', 'outputs', true],
    ['-I/toy', 'members', false],
    ['+x/toy', 'members', false],
    ['@/toy/args.txt', 'members', false],
    ['~/toy.txt', 'members', false],
    ['TOY=value', 'members', false],
    ['--out=/toy', 'outputs', false],
    ['$HOME/toy', 'members', false],
    ['%TEMP%/toy', 'outputs', false],
  ];
  for (const [path, list, valid] of own) {
    // In a step record and in a base plan's step alike.
    const step = read('step');
    step[list] = [...step[list], path].sort();
    step.command.args = [path];
    const text = json(reidentify(step));
    if (valid) accepted(text, 'step', path);
    else refused(text, 'step', 'invalid_document', path);
    const plan = read('base-plan');
    const unit = plan.steps[1];
    unit[list] = [...unit[list], path].sort();
    unit.command.args = [path];
    reidentify(unit);
    plan.groups[1].steps = [unit.id];
    if (valid) accepted(json(plan), 'base-plan', path);
    else refused(json(plan), 'base-plan', 'invalid_document', path);
    // The same path as an argument without being the step's own path is refused.
    const foreign = read('step');
    foreign.command.args = [path];
    refused(json(reidentify(foreign)), 'step', 'invalid_document', 'foreign ' + path);
  }
});

test('REQ-VERIFY-003 and -005: base plan references, unknown inputs and fixed groups', () => {
  const plan = read('base-plan');
  const [build, unit] = plan.steps;
  const twins: [(plan: Json) => void, boolean][] = [
    // Unmapped inputs are a selection failure, never a complete selection.
    [(plan) => (plan.selection = 'complete'), false],
    [(plan) => Object.assign(plan, { unknown: [], selection: 'complete' }), true],
    [(plan) => (plan.unknown = []), true],
    [(plan) => (plan.unknown = ['not/changed.txt']), false],
    [(plan) => (plan.groups[0].steps = [digest('0')]), false],
    [(plan) => (plan.groups[1].steps = [unit.id, unit.id]), false],
    [(plan) => plan.groups.pop(), false],
    [(plan) => (plan.groups[0].fixed = false), false],
    [(plan) => (plan.groups[1].steps = [unit.id, build.id]), false],
    [(plan) => ((plan.groups[1].fixed = true), (plan.groups[1].steps = [unit.id, build.id])), true],
    [(plan) => plan.groups.push({ ...plan.groups[1] }), false],
    [(plan) => plan.steps.push(unit), false],
    [(plan) => (plan.steps[1].label = 'renamed'), true],
    [(plan) => (plan.steps[1].members = ['packages/toy/test/beta.test.ts']), false],
    [
      (plan) => Object.assign(plan, { groups: [], steps: [], unknown: [], selection: 'complete' }),
      true,
    ],
    [(plan) => (plan.unknownPolicy = 'skip'), false],
    [(plan) => (plan.adapter.version = 0), false],
  ];
  for (const [change, valid] of twins) {
    const copy = structuredClone(plan);
    change(copy);
    if (valid) accepted(json(copy), 'base-plan', String(change));
    else refused(json(copy), 'base-plan', 'invalid_document', String(change));
  }
});

test('REQ-VERIFY-016: the scaffold inventory names each group once and adds up', () => {
  const twins: [(scaffold: Json) => void, boolean][] = [
    [(s) => (s.inventory.total = 13), false],
    [(s) => s.inventory.kinds.push({ testKind: 'unit', cases: 0 }), false],
    [(s) => s.inventory.kinds.push({ testKind: 'zz-browser', cases: 0 }), true],
    [
      (s) => (
        (s.inventory.kinds[0].cases = 10),
        s.inventory.kinds.push({ testKind: 'zz', cases: 2 })
      ),
      true,
    ],
    [(s) => s.inventory.groups.pop(), false],
    [(s) => s.inventory.groups.push({ group: 'other', cases: 1 }), false],
    [(s) => (s.inventory.groups[0].group = 'toy-unit'), false],
    [(s) => (s.inventory.groups = [...s.inventory.groups].reverse()), true],
    [(s) => (s.inventory = null), false],
    [(s) => (s.inventory.kinds = []), false],
    [(s) => Object.assign(s.inventory, { total: 0, kinds: [] }), true],
    [
      (s) =>
        Object.assign(s.inventory, {
          total: 9007199254740991,
          kinds: [
            { testKind: 'a', cases: 9007199254740990 },
            { testKind: 'b', cases: 1 },
          ],
        }),
      true,
    ],
    [
      (s) =>
        Object.assign(s.inventory, {
          total: 9007199254740991,
          kinds: [
            { testKind: 'a', cases: 9007199254740991 },
            { testKind: 'b', cases: 1 },
          ],
        }),
      false,
    ],
    [(s) => s.groups.push({ ...s.groups[0] }), false],
    [(s) => (s.groups[1].steps = [s.groups[1].steps[0], s.groups[1].steps[0]]), false],
    [(s) => (s.groups = []), false],
  ];
  for (const [change, valid] of twins) {
    const text = variant('plan-scaffold', change);
    if (valid) accepted(text, 'plan-scaffold', String(change));
    else refused(text, 'plan-scaffold', 'invalid_document', String(change));
  }
});

test('REQ-VERIFY-006, -016 and -024: approval decisions, evidence, team profile and growth', () => {
  const twins: [(approval: Json) => void, boolean][] = [
    [(a) => (a.decisions[0].reason = 'unaffected'), false],
    [(a) => Object.assign(a.decisions[1], { decision: 'exclude', reason: 'affected' }), false],
    [(a) => Object.assign(a.decisions[1], { decision: 'exclude', reason: 'covered' }), true],
    [(a) => Object.assign(a.decisions[1], { decision: 'exclude', reason: 'unaffected' }), true],
    [(a) => (a.decisions[0].reason = 'because'), false],
    [(a) => (a.decisions[0].evidence = []), false],
    [(a) => a.decisions[1].evidence.push(a.decisions[1].evidence[0]), false],
    [(a) => (a.decisions[0].evidence[0].line = 0), false],
    [(a) => (a.decisions[0].evidence[0].line = 2147483648), false],
    [(a) => (a.decisions[0].evidence[0].path = '../outside.md'), false],
    [(a) => a.decisions.push(a.decisions[0]), false],
    [(a) => (a.decisions = []), false],
    [(a) => (a.decisions[0].note = 'free text'), false],
    [(a) => (a.mode = 'team'), true],
    [
      (a) => Object.assign(a, { mode: 'team', approver: { role: 'architect', profile: null } }),
      false,
    ],
    [(a) => (a.approver = { role: 'architect', profile: null }), true],
    [(a) => (a.growth.approver = null), false],
    [(a) => Object.assign(a.growth, { decision: 'within', approver: null }), true],
    [(a) => (a.growth.decision = 'within'), false],
    [(a) => (a.growth.previous = digest('7')), true],
    [(a) => (a.growth.initial = null), false],
    [(a) => (a.growth.decision = 'pending'), false],
  ];
  for (const [change, valid] of twins) {
    const text = variant('plan-approval', change);
    if (valid) accepted(text, 'plan-approval', String(change));
    else refused(text, 'plan-approval', 'invalid_document', String(change));
  }
});

/** A copy of the version-2 plan approval, the confirmation, with `change` applied. */
function confirmation(change: (record: Json) => void = () => {}): string {
  const record = JSON.parse(
    readFileSync(new URL('./fixtures/verify-v2/plan-approval.json', import.meta.url), 'utf8'),
  ) as Json;
  change(record);
  return json(record);
}

test('team plan approval and confirmation require a bound account', () => {
  const team = (change: (record: Json) => void) =>
    confirmation((record) => {
      record.schemaVersion = 3;
      record.mode = 'team';
      record.approver.account = 'example-architect';
      record.growth.approver = { ...record.approver };
      change(record);
    });
  accepted(
    team(() => {}),
    'plan-approval',
  );
  accepted(
    team((a) => {
      a.subject = null;
      a.growth.approver.account = 'Example-Architect';
    }),
    'plan-approval',
  );
  for (const change of [
    (a: Json) => delete a.approver.account,
    (a: Json) => (a.approver.profile = null),
    (a: Json) => (a.mode = 'single-user'),
    (a: Json) => delete a.subject,
    (a: Json) => (a.subject.base = commit('e')),
    (a: Json) => (a.subject.head = digest('d')),
    (a: Json) => (a.growth.approver.account = 'another'),
  ])
    refused(team(change), 'plan-approval', 'invalid_document', String(change));
});

test('REQ-VERIFY-024, stage 1b: a version-2 approval names its subject, made by the architect with a model profile', () => {
  const text = confirmation();
  const read = parseVerifyRecord(text, 'plan-approval');
  assert.equal(read.schemaVersion, 2);
  assert.deepEqual(read.schemaVersion === 2 ? read.subject : null, {
    base: commit('c'),
    head: commit('d'),
    tree: commit('b'),
  });
  const twins: [string, (approval: Json) => void, boolean][] = [
    [
      'the binding and the subject move together',
      (a) => {
        a.binding.base = commit('e');
        a.subject.base = commit('e');
      },
      true,
    ],
    ['the subject names another base', (a) => (a.subject.base = commit('e')), false],
    ['the subject names another tree', (a) => (a.subject.tree = commit('e')), false],
    ['the head is another commit', (a) => (a.subject.head = commit('f')), true],
    ['an owner confirms', (a) => (a.approver = { role: 'owner', profile: 'toy-owner' }), false],
    ['the architect without a model profile', (a) => (a.approver.profile = null), false],
    ['no subject', (a) => delete a.subject, false],
    ['a subject field more', (a) => (a.subject.pullRequest = 7), false],
    ['a subject field less', (a) => delete a.subject.head, false],
    ['a head of another object format', (a) => (a.subject.head = digest('d')), false],
    ['a team confirmation', (a) => (a.mode = 'team'), true],
  ];
  for (const [label, change, valid] of twins) {
    const variantText = confirmation(change);
    if (valid) accepted(variantText, 'plan-approval', label);
    else refused(variantText, 'plan-approval', 'invalid_document', label);
  }
  // Version 1 has no subject: a subject is refused there, as any field more.
  refused(
    variant(
      'plan-approval',
      (a) => (a.subject = { base: commit('c'), head: commit('d'), tree: commit('b') }),
    ),
    'plan-approval',
    'invalid_document',
  );
});

test('claim 18 at the record: a passing fresh test needs exit 0, a report and passed cases', () => {
  const cases = (total: number, passed: number, failed: number, skipped: number) => ({
    total,
    passed,
    failed,
    skipped,
  });
  const twins: [(record: Json) => void, boolean][] = [
    [(r) => (r.receipt.exit = 1), false],
    [(r) => (r.receipt.exit = null), false],
    [(r) => (r.receipt.report = null), false],
    [(r) => (r.receipt.cases = null), false],
    [(r) => (r.receipt.cases = cases(0, 0, 0, 0)), false],
    [(r) => (r.receipt.cases = cases(3, 0, 0, 3)), false],
    [(r) => (r.receipt.cases = cases(3, 2, 1, 0)), false],
    [(r) => (r.receipt.cases = cases(3, 3, 0, 1)), false],
    [(r) => (r.receipt.cases = cases(1, 1, 0, 0)), true],
    [(r) => Object.assign(r, { outcome: 'failed' }), true],
    [
      (r) => ((r.outcome = 'failed'), (r.receipt.exit = 1), (r.receipt.cases = cases(3, 2, 1, 0))),
      true,
    ],
    [(r) => ((r.outcome = 'failed'), (r.receipt.cases = cases(3, 2, 2, 0))), false],
    [(r) => ((r.outcome = 'failed'), (r.receipt.exit = null), (r.receipt.report = null)), true],
    [(r) => ((r.outcome = 'failed'), (r.receipt.cases = null)), true],
    [(r) => (r.receipt.exit = 4294967295), false],
    [(r) => ((r.outcome = 'failed'), (r.receipt.exit = 4294967296)), false],
    [(r) => Object.assign(r, { class: 'build' }), false],
    [(r) => Object.assign(r, { class: 'build' }, { receipt: { ...r.receipt, cases: null } }), true],
    [
      (r) =>
        Object.assign(
          r,
          { class: 'static' },
          { receipt: { ...r.receipt, cases: null, report: null } },
        ),
      true,
    ],
    [(r) => (r.outcome = 'skipped'), false],
    [(r) => (r.attempt = 2), true],
    [(r) => (r.attempt = 3), false],
    [(r) => (r.receipt.dispatch = null), false],
  ];
  for (const [change, valid] of twins) {
    const text = variant('step-record', change);
    if (valid) accepted(text, 'step-record', String(change));
    else refused(text, 'step-record', 'invalid_document', String(change));
  }
});

test('REQ-VERIFY-007 and -008: a fresh record has a receipt, a reuse names a passed original', () => {
  const original = {
    record: digest('f'),
    run: 'c'.repeat(32),
    head: commit('1'),
    tree: commit('2'),
    base: commit('3'),
  };
  const reused = (change: (record: Json) => void = () => {}) =>
    variant('step-record', (record) => {
      Object.assign(record, { origin: 'reused', receipt: null, original });
      change(record);
    });
  accepted(reused(), 'step-record');
  refused(
    reused((r) => (r.outcome = 'failed')),
    'step-record',
    'invalid_document',
  );
  refused(
    reused((r) => (r.receipt = read('step-record').receipt)),
    'step-record',
    'invalid_document',
  );
  refused(
    reused((r) => (r.original = null)),
    'step-record',
    'invalid_document',
  );
  refused(
    reused((r) => (r.original.head = 'a'.repeat(64))),
    'step-record',
    'invalid_document',
  );
  refused(
    variant('step-record', (record) => (record.original = original)),
    'step-record',
    'invalid_document',
  );
  refused(
    variant('step-record', (record) => (record.receipt = null)),
    'step-record',
    'invalid_document',
  );
  refused(
    variant('step-record', (record) => (record.origin = 'cached')),
    'step-record',
    'invalid_document',
  );
});

test('team assignments and running markers bind a single scope, time interval and window', () => {
  const kind = 'aggregate-assignment';
  const assignment = read(kind);
  for (const change of [
    { scope: ['src/', 'src/'] },
    { target: 'refs/heads/../main' },
    { validUntil: assignment.validFrom },
    { validFrom: '2026-02-30T00:00:00Z' },
    { approver: { account: 'owner', extra: true } },
  ])
    refused(json({ ...assignment, ...change }), kind, 'invalid_document');
  accepted(json({ ...assignment, scope: 'repository' }), kind);
  const start = commit('a');
  const updatedAt = assignment.validFrom;
  const running = {
    run: 'a'.repeat(32),
    job: '12',
    attempt: 1,
    candidate: commit('c'),
    since: updatedAt,
    assignment: digest('b'),
    plan: digest('c'),
  };
  const marker = {
    schemaVersion: 2,
    kind: 'marker',
    repository: assignment.repository,
    revision: 1,
    start,
    lastGreen: start,
    running,
    updatedAt,
  };
  accepted(json(marker), 'marker');
  accepted(json({ ...marker, running: null }), 'marker');
  for (const change of [
    { lastGreen: commit('b') },
    { start: digest('a') },
    { extra: null },
    { running: { ...running, attempt: 0 } },
    { running: { ...running, job: '' } },
    { running: { ...running, assignment: null } },
    { running: { ...running, candidate: start } },
    { updatedAt: assignment.validUntil },
  ])
    refused(json({ ...marker, ...change }), 'marker', 'invalid_document');
});

test('dispatch, green record and marker keep their bounds and uniqueness', () => {
  const twins: [VerifyRecordKind, (record: Json) => void, boolean][] = [
    ['dispatch', (d) => (d.attempt = 0), false],
    ['dispatch', (d) => (d.approval = null), true],
    ['dispatch', (d) => (d.acquisition = null), true],
    ['dispatch', (d) => (d.acquisition = 'e'.repeat(31)), false],
    ['dispatch', (d) => (d.binding.package = 'M9 1'), false],
    ['dispatch', (d) => delete d.binding.basePlan, false],
    ['dispatch', (d) => (d.effective.extra = digest('1')), false],
    ['green-record', (g) => (g.steps = []), false],
    ['green-record', (g) => (g.steps[1].record = g.steps[0].record), false],
    ['green-record', (g) => (g.steps[1].step = g.steps[0].step), false],
    ['green-record', (g) => (g.approval = null), false],
    ['green-record', (g) => (g.mode = 'required'), true],
    ['green-record', (g) => (g.mode = 'blocking'), false],
    ['marker', (m) => (m.running = null), true],
    ['marker', (m) => (m.lastGreen = null), true],
    ['marker', (m) => (m.running.holder.pid = 0), false],
    ['marker', (m) => (m.running.holder.created = '0133800000000000001'), false],
    ['marker', (m) => (m.running.host = 'toy-host'), false],
    ['marker', (m) => (m.running.since = '2026-13-01T00:00:00Z'), false],
  ];
  for (const [kind, change, valid] of twins) {
    const text = variant(kind, change);
    if (valid) accepted(text, kind, `${kind} ${change}`);
    else refused(text, kind, 'invalid_document', `${kind} ${change}`);
  }
});

test('stage 1b, row M7.6b: the history index reads only in its rules; each refusal beside its twin', () => {
  const sha256 = 'a'.repeat(64);
  const swap = (left: Json, right: Json, keys: readonly string[]) => {
    for (const key of keys) [left[key], right[key]] = [right[key], left[key]];
  };
  // Each row: the refused change, then its twin, the nearest change that keeps the rule.
  const pairs: [string, (index: Json) => void, (index: Json) => void][] = [
    [
      'entries by package: a smaller package after a larger one',
      (x) => (x.entries[1].package = 'M9.0'),
      (x) => (x.entries[1].package = 'M9.10'),
    ],
    [
      'entries of one package by scaffold: a larger scaffold first',
      (x) => {
        x.entries[1].package = 'M9.1';
        x.entries.reverse();
      },
      (x) => (x.entries[1].package = 'M9.1'),
    ],
    [
      'entries as a pair: the package decides before the scaffold',
      (x) => swap(x.entries[0], x.entries[1], ['package']),
      (x) => swap(x.entries[0], x.entries[1], ['scaffold']),
    ],
    [
      'an entry twice',
      (x) => (x.entries[1] = structuredClone(x.entries[0])),
      (x) => (x.entries = [x.entries[0]]),
    ],
    [
      'one scaffold under two packages',
      (x) => (x.entries[1].scaffold = x.entries[0].scaffold),
      (x) => (x.entries[1].scaffold = x.entries[0].scaffold.slice(0, -1) + '6'),
    ],
    [
      'steps of an entry unsorted',
      (x) => x.entries[0].steps.reverse(),
      (x) => swap(x.entries[0].steps[0], x.entries[0].steps[1], ['record', 'dispatch']),
    ],
    [
      'a step twice in an entry',
      (x) => (x.entries[0].steps[1].step = x.entries[0].steps[0].step),
      (x) => (x.entries[0].steps[1].step = digest('f')),
    ],
    [
      'a step record twice in an entry',
      (x) => (x.entries[0].steps[1].record = x.entries[0].steps[0].record),
      (x) => (x.entries[1].steps[0].record = x.entries[0].steps[0].record),
    ],
    [
      'a dispatch twice in an entry',
      (x) => (x.entries[0].steps[1].dispatch = x.entries[0].steps[0].dispatch),
      (x) => (x.entries[1].steps[0].dispatch = x.entries[0].steps[0].dispatch),
    ],
    [
      'a run ID beyond 2^53 - 1',
      (x) => (x.entries[1].run.id = '9007199254740993'),
      (x) => (x.entries[1].run.id = '9007199254740991'),
    ],
    [
      'record tips unsorted',
      (x) => x.recordTips.reverse(),
      (x) => swap(x.recordTips[0], x.recordTips[1], ['commit']),
    ],
    [
      'a record tip twice',
      (x) => (x.recordTips[1].ref = x.recordTips[0].ref),
      (x) => (x.recordTips[1].ref = 'refs/temrax/approvals-2'),
    ],
    [
      'tip commits of two object formats',
      (x) => (x.recordTips[1].commit = sha256),
      (x) => (x.recordTips[0].commit = x.recordTips[1].commit = sha256),
    ],
    [
      'a finish time that is not in the calendar',
      (x) => (x.entries[1].finishedAt = '2026-02-30T00:00:00Z'),
      (x) => (x.entries[1].finishedAt = '2028-02-29T23:59:59.123456789Z'),
    ],
  ];
  accepted(json(read('history-index')), 'history-index', 'the example');
  for (const [label, refusal, twin] of pairs) {
    refused(variant('history-index', refusal), 'history-index', 'invalid_document', label);
    accepted(variant('history-index', twin), 'history-index', 'twin of ' + label);
  }
  accepted(
    variant('history-index', (x) => Object.assign(x, { entries: [], recordTips: [] })),
    'history-index',
    'an empty history',
  );
});

test('stage 1b, row M7.6b: history index fields keep their forms', () => {
  const twins: [string, (index: Json) => void, boolean][] = [
    ['a tip of three segments', (x) => (x.recordTips[1].ref = 'refs/x.y/z_1'), true],
    ['the shortest tip ref', (x) => (x.recordTips[1].ref = 'refs/x'), true],
    ['a branch tip', (x) => (x.recordTips[1].ref = 'refs/heads/main'), false],
    ['a tag tip', (x) => (x.recordTips[1].ref = 'refs/tags/v1'), false],
    ['a remote tip', (x) => (x.recordTips[1].ref = 'refs/remotes/origin/main'), false],
    ['a notes tip', (x) => (x.recordTips[1].ref = 'refs/notes/commits'), false],
    ['a lock file tip', (x) => (x.recordTips[1].ref = 'refs/temrax/marker.lock'), false],
    ['a tip outside refs', (x) => (x.recordTips[1].ref = 'temrax/marker'), false],
    ['a tip with an empty segment', (x) => (x.recordTips[1].ref = 'refs/temrax//marker'), false],
    ['a tip in upper case', (x) => (x.recordTips[1].ref = 'refs/temrax/Marker'), false],
    ['the bare refs folder', (x) => (x.recordTips[1].ref = 'refs/'), false],
    ['one tip commit of 64 hex digits', (x) => (x.recordTips[0].commit = 'a'.repeat(64)), true],
    ['a short tip commit', (x) => (x.recordTips[0].commit = 'c'.repeat(39)), false],
    ['a tip commit in upper case', (x) => (x.recordTips[0].commit = 'C'.repeat(40)), false],
    ['a run ID with a leading zero', (x) => (x.entries[0].run.id = '04711'), false],
    ['a run ID as a number', (x) => (x.entries[0].run.id = 4711), false],
    ['a run ID of 17 digits', (x) => (x.entries[0].run.id = '1'.repeat(17)), false],
    ['attempt zero', (x) => (x.entries[0].run.attempt = 0), false],
    ['attempt 1000', (x) => (x.entries[0].run.attempt = 1000), true],
    [
      'a finish time with an offset',
      (x) => (x.entries[0].finishedAt = '2026-12-04T09:33:00+01:00'),
      false,
    ],
    [
      'a finish time at a leap second',
      (x) => (x.entries[0].finishedAt = '2026-12-31T23:59:60Z'),
      false,
    ],
    ['a package with a space', (x) => (x.entries[0].package = 'M9 1'), false],
    ['a run in the local run ID form', (x) => (x.entries[0].run = 'd'.repeat(32)), false],
    ['a green record digest too short', (x) => (x.entries[0].green = 'a'.repeat(63)), false],
    ['an entry without steps', (x) => (x.entries[0].steps = []), false],
    ['a step without its cases field', (x) => delete x.entries[0].steps[0].cases, false],
    ['a fractional case count', (x) => (x.entries[0].steps[0].cases = 1.5), false],
    ['a negative case count', (x) => (x.entries[0].steps[0].cases = -1), false],
    ['a case count as text', (x) => (x.entries[0].steps[0].cases = '12'), false],
    ['no cases for a step', (x) => (x.entries[0].steps[0].cases = null), true],
    ['zero cases', (x) => (x.entries[0].steps[0].cases = 0), true],
    ['a repository of another form', (x) => (x.repository = 'toy-owner'), false],
  ];
  for (const [label, change, valid] of twins) {
    const text = variant('history-index', change);
    if (valid) accepted(text, 'history-index', label);
    else refused(text, 'history-index', 'invalid_document', label);
  }
});

test('known failures are unique sorted triples approved by a person', () => {
  const kind = 'known-failing';
  const pair = (order: string[]) =>
    variant(kind, (r) => (r.failures = order.map((d) => ({ ...r.failures[0], case: digest(d) }))));
  accepted(pair(['a', 'b']), kind);
  for (const order of [
    ['b', 'a'],
    ['a', 'a'],
  ])
    refused(pair(order), kind, 'invalid_document');
  refused(
    variant(kind, (r) => (r.approver.account = 'toy[bot]')),
    kind,
    'invalid_document',
  );
});
test('every verify schema declares version 1 and its own kind and is published', async () => {
  for (const kind of verifyRecordKinds) {
    const { default: schema } = await import(`@temrax/schema/verify-${kind}-v1.schema.json`, {
      with: { type: 'json' },
    });
    assert.equal(schema.properties.schemaVersion.const, 1);
    assert.equal(schema.properties.kind.const, kind);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
  }
  // The plan approval's version 2, the confirmation, is published beside its version 1.
  const { default: confirmationSchema } = await import(
    '@temrax/schema/verify-plan-approval-v2.schema.json',
    { with: { type: 'json' } }
  );
  assert.equal(confirmationSchema.properties.schemaVersion.const, 2);
  assert.equal(confirmationSchema.properties.kind.const, 'plan-approval');
  assert.equal(confirmationSchema.additionalProperties, false);
  assert.deepEqual(confirmationSchema.required, Object.keys(confirmationSchema.properties));
});
