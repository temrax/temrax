import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseStackRequest,
  parseStackResponse,
  stackRequestDigest,
  stackRequestText,
  StackProtocolRefusal,
  type StackOperation,
} from '@temrax/schema/stack-protocol';
import { stepIdentity } from '@temrax/schema/verify';
import {
  body,
  draft,
  inputs,
  operations,
  outputs,
  tree,
  type Json,
} from './support/stack-examples.ts';
import requestSchema from '@temrax/schema/stack-request-v1.schema.json' with { type: 'json' };
import responseSchema from '@temrax/schema/stack-response-v1.schema.json' with { type: 'json' };

const json = JSON.stringify;
const request = (operation: StackOperation) =>
  stackRequestText(operation, tree, inputs[operation] as never);
function response(operation: StackOperation, change: (message: Json) => void = () => {}): string {
  const message: Json = {
    protocol: 'temrax-stack',
    version: 1,
    operation,
    request: stackRequestDigest(request(operation)),
    outcome: 'answered',
    output: structuredClone(outputs[operation]),
  };
  change(message);
  return json(message);
}
function refused(read: () => unknown, code: string, label: string): void {
  assert.throws(
    read,
    (error) => error instanceof StackProtocolRefusal && error.code === code,
    label.slice(0, 300),
  );
}
const answer = (operation: StackOperation, text: string) =>
  parseStackResponse(text, request(operation));

test('claim 8 on an adapter response: every operation answers, unknown versions refuse', () => {
  for (const operation of operations) {
    const text = response(operation);
    assert.deepEqual(answer(operation, text), JSON.parse(text), operation);
    refused(
      () => answer(operation, text.replace('"version":1', '"version":3')),
      'unsupported_version',
      operation,
    );
    for (const token of ['1.5', '0', '"1"', 'null', '1.00000000000000001'])
      refused(
        () => answer(operation, text.replace('"version":1', '"version":' + token)),
        'invalid_document',
        operation + token,
      );
    for (const token of ['1.0', '10e-1'])
      assert.doesNotThrow(() =>
        answer(operation, text.replace('"version":1', '"version":' + token)),
      );
    refused(
      () => answer(operation, text.replace('"version":1,', '')),
      'invalid_document',
      operation,
    );
    refused(
      () =>
        answer(
          operation,
          response(operation, (m) => (m.protocol = 'other')),
        ),
      'invalid_document',
      operation,
    );
    refused(
      () =>
        answer(
          operation,
          response(operation, (m) => (m.output.extra = 1)),
        ),
      'invalid_document',
      operation,
    );
    refused(
      () =>
        answer(
          operation,
          response(operation, (m) => (m.callback = 'verify')),
        ),
      'invalid_document',
      operation,
    );
    refused(
      () =>
        answer(
          operation,
          response(operation, (m) => delete m.output),
        ),
      'invalid_document',
      operation,
    );
  }
});

test('an answer is bound to its request: operation and request digest must echo', () => {
  for (const operation of operations) {
    refused(
      () =>
        answer(
          operation,
          response(operation, (m) => (m.request = '0'.repeat(64))),
        ),
      'mismatched_answer',
      operation,
    );
    refused(
      () =>
        answer(
          operation,
          response(
            operation,
            (m) => (m.operation = operation === 'layout' ? 'describe' : 'layout'),
          ),
        ),
      'mismatched_answer',
      operation,
    );
    // An answer to the same operation for another tree is an answer to another request.
    refused(
      () =>
        parseStackResponse(
          response(operation),
          stackRequestText(operation, 'c'.repeat(40), inputs[operation] as never),
        ),
      'mismatched_answer',
      operation,
    );
  }
});

test('a refused answer is data with a reason from the list, never an empty success', () => {
  const refusal = (reason: string) =>
    response('affected', (m) => {
      delete m.output;
      Object.assign(m, { outcome: 'refused', reason });
    });
  for (const reason of [
    'unsupported_operation',
    'invalid_request',
    'unreadable_tree',
    'tool_failed',
    'unavailable',
  ])
    assert.deepEqual(answer('affected', refusal(reason)).outcome, 'refused');
  refused(() => answer('affected', refusal('busy')), 'invalid_document', 'busy');
  refused(
    () =>
      answer(
        'affected',
        response('affected', (m) => (m.outcome = 'refused')),
      ),
    'invalid_document',
    'refused with output',
  );
});

test('syntax, keys, secrets and size refuse before the echo', () => {
  const text = response('describe');
  refused(() => answer('describe', text.slice(0, -1)), 'invalid_json', 'truncated');
  refused(
    () => answer('describe', text.replace('{', '{"version":1,')),
    'invalid_document',
    'duplicate',
  );
  refused(
    () => answer('describe', text.replace('{', '{"__proto__":1,')),
    'invalid_document',
    'proto',
  );
  const token = ['sk', 'invented'.repeat(5)].join('-');
  refused(
    () => answer('describe', text.replace('"toy-stack"', json(token))),
    'secret_value',
    'secret',
  );
  refused(
    () => answer('describe', text + ' '.repeat(16 * 1024 * 1024)),
    'invalid_document',
    'size',
  );
});

test('answers stay within their request: paths, groups, steps and counts', () => {
  const twins: [StackOperation, (m: Json) => void, boolean][] = [
    ['layout', (m) => m.output.classes.reverse(), false],
    ['layout', (m) => m.output.classes.pop(), false],
    ['layout', (m) => m.output.classes.push({ path: 'other.ts', class: null }), false],
    ['layout', (m) => (m.output.classes[0].class = null), true],
    ['affected', (m) => (m.output.unknown = ['other.md']), false],
    ['affected', (m) => (m.output.unknown = []), true],
    ['affected', (m) => m.output.tests.push(m.output.tests[0]), false],
    ['affected', (m) => m.output.groups.push(m.output.groups[0]), false],
    ['affected', (m) => (m.output.groups[0].members = ['b.ts', 'a.ts']), false],
    ['steps', (m) => (m.output.steps[0].group = 'other'), false],
    [
      'steps',
      (m) => (m.output.steps[0].qualification = { outcome: 'blocked', reason: 'capture_unproven' }),
      true,
    ],
    [
      'steps',
      (m) => (m.output.steps[0].qualification = { outcome: 'blocked', reason: null }),
      false,
    ],
    [
      'steps',
      (m) =>
        (m.output.steps[0].qualification = { outcome: 'qualified', reason: 'runner_unqualified' }),
      false,
    ],
    ['steps', (m) => (m.output.steps[0].step.id = body.id), false],
    ['steps', (m) => (m.output.steps[0].step.runner = null), false],
    ['steps', (m) => (m.output.steps[0].step.command.args = ['line\nbreak']), false],
    ['steps', (m) => (m.output.steps = []), true],
    ['inventory', (m) => (m.output.steps[0].step = '0'.repeat(64)), false],
    ['inventory', (m) => m.output.steps.push(m.output.steps[0]), false],
    [
      'inventory',
      (m) => Object.assign(m.output.steps[0], { files: null, outcome: 'not_listable' }),
      true,
    ],
    [
      'inventory',
      (m) => Object.assign(m.output.steps[0], { files: null, outcome: 'listed' }),
      false,
    ],
    [
      'inventory',
      (m) => Object.assign(m.output.steps[0], { files: null, outcome: 'failed' }),
      true,
    ],
    ['inventory', (m) => (m.output.steps[0].outcome = 'not_listable'), false],
    ['inventory', (m) => (m.output.steps[0].outcome = 'unknown'), false],
    ['inventory', (m) => (m.output.steps[0].reason = 'tool_failed'), false],
    ['inventory', (m) => m.output.steps[0].files.reverse(), false],
    ['evidence', (m) => (m.output.step = '0'.repeat(64)), false],
    ['evidence', (m) => (m.output.cases.total = 13), false],
    ['evidence', (m) => (m.output.files[0].cases = 8), false],
    ['evidence', (m) => (m.output.files[0].failed = 8), false],
    [
      'evidence',
      (m) => (
        (m.output.files[0].failed = 1),
        (m.output.cases.failed = 1),
        (m.output.cases.passed = 10)
      ),
      true,
    ],
    [
      'evidence',
      (m) => m.output.images.push({ case: 'a'.repeat(64), capture: 'b'.repeat(64) }),
      false,
    ],
    ['evidence', (m) => (m.output.fingerprint = 'c'.repeat(64)), true],
    ['describe', (m) => (m.output.fixed[0].fixed = false), false],
    ['describe', (m) => (m.output.fixed[0].testKind = 'browser'), false],
    ['describe', (m) => (m.output.fixed[0].runner = 'other-runner'), false],
    ['describe', (m) => (m.output.fixed[0].risks = ['other-risk']), false],
    ['describe', (m) => (m.output.pathClasses = ['test', 'source']), false],
    ['describe', (m) => m.output.runners.push(m.output.runners[0]), false],
    ['describe', (m) => (m.output.fixed[0].id = body.id), false],
    ['describe', (m) => (m.output.adapterVersion = 0), false],
  ];
  for (const [operation, change, valid] of twins) {
    const text = response(operation, change);
    if (valid) assert.doesNotThrow(() => answer(operation, text), `${operation} ${change}`);
    else refused(() => answer(operation, text), 'invalid_document', `${operation} ${change}`);
  }
});

test('a listing is command data under the argument rule; inventory takes its reports', () => {
  const listing = {
    tool: 'toy-list',
    args: ['--list', '--reporter=json', 'packages/toy/test/alpha.test.ts'],
    cwd: '.',
    report: 'reports/toy-list.json',
    stdout: false,
  };
  const withListing = (change: (entry: Json) => void = () => {}) =>
    response('steps', (m) => {
      m.output.steps[0].listing = structuredClone(listing);
      change(m.output.steps[0].listing);
    });
  assert.doesNotThrow(() => answer('steps', withListing()));
  for (const [change, label] of [
    [(l: Json) => (l.args = ['--out=/toy/x']), 'absolute option value'],
    [(l: Json) => (l.args = ['@args.txt']), 'response file'],
    [(l: Json) => (l.args = ['a,/toy']), 'list value'],
    [(l: Json) => (l.report = '/toy/list.json'), 'absolute report'],
    [(l: Json) => (l.report = '../list.json'), 'parent report'],
    [(l: Json) => (l.cwd = '/'), 'absolute folder'],
    [(l: Json) => (l.tool = 'C:/toy/list.exe'), 'tool path'],
    [(l: Json) => delete l.report, 'missing report'],
    [(l: Json) => (l.extra = true), 'extra field'],
  ] as const)
    refused(() => answer('steps', withListing(change)), 'invalid_document', label);
  // The step's own member may be a listing argument, as in its command.
  assert.doesNotThrow(() =>
    answer(
      'steps',
      withListing((l) => (l.args = ['test/alpha.test.ts'])),
    ),
  );
  const reports = (entries: Json[]) =>
    stackRequestText('inventory', tree, { steps: [body], reports: entries } as never);
  assert.doesNotThrow(() => reports([{ step: body.id, report: 'reports/toy-list.json' }]));
  refused(
    () => reports([{ step: '0'.repeat(64), report: 'r.json' }]),
    'invalid_document',
    'unknown step',
  );
  refused(
    () =>
      reports([
        { step: body.id, report: 'r.json' },
        { step: body.id, report: 's.json' },
      ]),
    'invalid_document',
    'two reports for one step',
  );
  refused(
    () => reports([{ step: body.id, report: '/toy/r.json' }]),
    'invalid_document',
    'absolute',
  );
});

test('T1: an answer stays within its request: group members, step members and test kinds', () => {
  const twins: [StackOperation, (m: Json) => void, boolean][] = [
    // A proposed step runs only members of the group it was asked for.
    [
      'steps',
      (m) => (m.output.steps[0].step.members = [...draft.members, 'zz/other.test.ts']),
      false,
    ],
    ['steps', (m) => (m.output.steps[0].step.members = [draft.members[0]]), true],
    // Listed files and evidence files are members of the requested step, of its test kind.
    [
      'inventory',
      (m) => (m.output.steps[0].files[0].path = 'packages/toy/test/other.test.ts'),
      false,
    ],
    ['inventory', (m) => (m.output.steps[0].files[0].testKind = 'integration'), false],
    ['inventory', (m) => m.output.steps[0].files.pop(), true],
    ['evidence', (m) => (m.output.files[0].path = 'packages/toy/test/other.test.ts'), false],
    ['evidence', (m) => (m.output.files[0].testKind = 'integration'), false],
  ];
  for (const [operation, change, valid] of twins) {
    const text = response(operation, change);
    if (valid) assert.doesNotThrow(() => answer(operation, text), `${operation} ${change}`);
    else refused(() => answer(operation, text), 'invalid_document', `${operation} ${change}`);
  }
  // Listed cases need the report of a listing the core ran for that step.
  const unreported = stackRequestText('inventory', tree, { steps: [body], reports: [] } as never);
  const reply = (entry: Json) =>
    json({
      protocol: 'temrax-stack',
      version: 1,
      operation: 'inventory',
      request: stackRequestDigest(unreported),
      outcome: 'answered',
      output: { steps: [{ step: body.id, ...entry }] },
    });
  refused(
    () => parseStackResponse(reply({ outcome: 'listed', files: [] }), unreported),
    'invalid_document',
    'listed without a report',
  );
  for (const outcome of ['not_listable', 'failed'])
    assert.doesNotThrow(() => parseStackResponse(reply({ outcome, files: null }), unreported));
});

test("a step's report is a file among its outputs, or its stdout the core saves", () => {
  const twins: [(entry: Json) => void, boolean][] = [
    [(e) => (e.report = null), false],
    [(e) => (e.report = { path: 'reports/elsewhere.xml', stdout: false }), false],
    [(e) => (e.report = { path: 'reports/elsewhere.xml', stdout: true }), true],
    [(e) => (e.report = { path: '/toy/report.xml', stdout: true }), false],
    [(e) => (e.report = { path: e.step.outputs[0], stdout: 'yes' }), false],
    [
      (e) => (
        (e.step.outputs = ['reports/']),
        (e.report = { path: 'reports/a/b.xml', stdout: false })
      ),
      true,
    ],
    [
      (e) =>
        Object.assign(e, {
          step: {
            ...e.step,
            class: 'build',
            testKind: null,
            runner: null,
            members: [],
            command: { ...e.step.command, args: [] },
          },
          report: null,
        }),
      true,
    ],
    [
      (e) =>
        (e.listing = {
          tool: 'toy-list',
          args: ['--list'],
          cwd: '.',
          report: 'r.json',
          stdout: true,
        }),
      true,
    ],
    [
      (e) => (e.listing = { tool: 'toy-list', args: ['--list'], cwd: '.', report: 'r.json' }),
      false,
    ],
  ];
  for (const [change, valid] of twins) {
    const text = response('steps', (m) => change(m.output.steps[0]));
    if (valid) assert.doesNotThrow(() => answer('steps', text), String(change));
    else refused(() => answer('steps', text), 'invalid_document', String(change));
  }
});

test('image evidence needs capture conditions and covers only an image obligation', () => {
  const imageStep = { ...draft, needs: { window: false, capture: true } };
  const imageBody = { id: stepIdentity(imageStep as never), ...imageStep };
  const sent = stackRequestText('evidence', tree, {
    step: imageBody,
    report: 'reports/x.xml',
    exit: 0,
  } as never);
  const reply = (fingerprint: string | null) =>
    json({
      protocol: 'temrax-stack',
      version: 1,
      operation: 'evidence',
      request: stackRequestDigest(sent),
      outcome: 'answered',
      output: {
        ...outputs.evidence,
        step: imageBody.id,
        fingerprint,
        images: [{ case: 'a'.repeat(64), capture: 'b'.repeat(64) }],
      },
    });
  assert.doesNotThrow(() => parseStackResponse(reply('c'.repeat(64)), sent));
  refused(() => parseStackResponse(reply(null), sent), 'invalid_document', 'no fingerprint');
});

test('claim 8 on a request, as an adapter reads its stdin', () => {
  for (const operation of operations) {
    const text = request(operation);
    assert.equal(parseStackRequest(text).operation, operation);
    refused(
      () => parseStackRequest(text.replace('"version":1', '"version":3')),
      'unsupported_version',
      operation,
    );
    refused(
      () => parseStackRequest(text.replace('"protocol":"temrax-stack"', '"protocol":"other"')),
      'invalid_document',
      operation,
    );
    refused(
      () => parseStackRequest(text.replace(`"tree":"${tree}"`, '"tree":"HEAD"')),
      'invalid_document',
      operation,
    );
  }
  refused(
    () => stackRequestText('layout', tree, { paths: ['b.ts', 'a.ts'] }),
    'invalid_document',
    'unsorted',
  );
  refused(() => stackRequestText('layout', tree, { paths: [] }), 'invalid_document', 'empty');
  refused(
    () =>
      stackRequestText('inventory', tree, {
        steps: [{ ...body, members: ['other.test.ts'] }],
        reports: [],
      }),
    'invalid_document',
    'stale id',
  );
  refused(
    () => stackRequestText('evidence', tree, { step: body, report: '/abs.xml', exit: 0 } as never),
    'invalid_document',
    'abs',
  );
  refused(
    () => stackRequestText('describe', tree, { extra: 1 } as never),
    'invalid_document',
    'extra',
  );
  assert.equal(requestSchema.$defs.stepDraft.additionalProperties, false);
  assert.equal(responseSchema.oneOf.length, operations.length + 1);
});

test('v2 matches request, report, members, identities and outcomes independently of totals', () => {
  const reportDigest = 'a'.repeat(64);
  const text = stackRequestText(
    'evidence',
    tree,
    { step: body, report: 'reports/toy-unit.xml', exit: 1, reportDigest },
    2,
  );
  const first = { id: 'b'.repeat(64), outcome: 'passed' };
  const second = { id: 'c'.repeat(64), outcome: 'failed' };
  const output = {
    step: body.id,
    reportDigest,
    cases: { total: 2, passed: 1, failed: 1, skipped: 0 },
    files: [
      {
        path: body.members[0],
        testKind: body.testKind,
        cases: 2,
        failed: 1,
        detail: [first, second],
      },
    ],
    fingerprint: null,
    images: [],
  };
  const message = {
    protocol: 'temrax-stack',
    version: 2,
    operation: 'evidence',
    request: stackRequestDigest(text),
    outcome: 'answered',
    output,
  };
  const read = (row: Json) => parseStackResponse(json(row), text);
  assert.doesNotThrow(() => read(message));
  const unavailable: Json = structuredClone(message);
  unavailable.output.files[0].detail = null;
  assert.doesNotThrow(() => read(unavailable));
  unavailable.output.files[0].unlistedNonPassing = 1;
  assert.doesNotThrow(() => read(unavailable));
  // The second case passed. Neither a failure nor a skip can explain it.
  unavailable.output.files[0].unlistedNonPassing = 2;
  assert.throws(() => read(unavailable), StackProtocolRefusal);
  unavailable.output.files[0].unlistedNonPassing = 1;
  unavailable.output.files[0].failed = 0;
  assert.throws(() => read(unavailable), StackProtocolRefusal);
  for (const change of [
    (m: Json) => delete m.output.files[0].detail,
    (m: Json) => (m.output.files[0].unlistedNonPassing = 1),
    (m: Json) => (m.version = 1),
    (m: Json) => (m.request = reportDigest),
    (m: Json) => (m.output.reportDigest = first.id),
    (m: Json) => (m.output.files[0].detail[1].id = first.id),
    (m: Json) => (m.output.files[0].path = 'other.ts'),
    (m: Json) => m.output.files[0].detail.pop(),
    (m: Json) => (m.output.files[0].detail[0].outcome = 'skipped'),
    (m: Json) => (m.output.files[0].detail[1].outcome = 'passed'),
  ]) {
    const row = structuredClone(message);
    change(row);
    assert.throws(() => read(row), StackProtocolRefusal);
  }
  const listing = stackRequestText(
    'inventory',
    tree,
    { steps: [body], reports: [{ step: body.id, report: 'reports/list.json' }] },
    2,
  );
  const listed = {
    ...message,
    operation: 'inventory',
    request: stackRequestDigest(listing),
    output: {
      steps: [
        {
          step: body.id,
          outcome: 'listed',
          files: [
            {
              path: body.members[0],
              testKind: body.testKind,
              cases: 1,
              detail: [{ id: first.id, outcome: null }],
            },
          ],
        },
      ],
    },
  };
  assert.doesNotThrow(() => parseStackResponse(json(listed), listing));
  const countsOnly: Json = structuredClone(listed);
  countsOnly.output.steps[0].files[0].detail = null;
  assert.doesNotThrow(() => parseStackResponse(json(countsOnly), listing));
  delete countsOnly.output.steps[0].files[0].detail;
  assert.throws(() => parseStackResponse(json(countsOnly), listing), StackProtocolRefusal);
  listed.output.steps[0]!.files[0]!.cases = 2;
  assert.throws(() => parseStackResponse(json(listed), listing), StackProtocolRefusal);
});
