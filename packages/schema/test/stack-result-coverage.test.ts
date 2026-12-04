// Claim 8 coverage of every field of the stack-adapter protocol and the verify result: the
// structural walker of the verify records over every example message and result, and a bounds
// table whose twins are refused in isolation or name the stated rule that also refuses them,
// checked for completeness against the published schema files.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  parseStackRequest,
  parseStackResponse,
  stackRequestDigest,
  StackProtocolRefusal,
  type StackOperation,
} from '@temrax/schema/stack-protocol';
import { parseVerifyResult, VerifyResultRefusal } from '@temrax/schema/verify-result';
import { stepIdentity } from '@temrax/schema/verify';
import requestSchema from '@temrax/schema/stack-request-v1.schema.json' with { type: 'json' };
import responseSchema from '@temrax/schema/stack-response-v1.schema.json' with { type: 'json' };
import resultSchema from '@temrax/schema/verify-result-v1.schema.json' with { type: 'json' };
import {
  applyMutation,
  assertBoundsComplete,
  checkBounds,
  declaredBounds,
  structuralMutations,
  type Bound,
  type Json,
} from './support/coverage.ts';
import { body, draft, inputs, operations, outputs, tree } from './support/stack-examples.ts';

const json = JSON.stringify;
const B = 2 ** 53 - 1;
const I32 = 2147483647;
const U32 = 4294967295;
const pad = (index: number) => String(index).padStart(6, '0');
const paths = (count: number) => Array.from({ length: count }, (_, i) => `f/${pad(i)}.ts`);
const prefixes = (count: number) => Array.from({ length: count }, (_, i) => `f${pad(i)}/`);
const identifiers = (count: number) => Array.from({ length: count }, (_, i) => `x${pad(i)}`);
const digests = (count: number) =>
  Array.from({ length: count }, (_, i) => i.toString(16).padStart(64, '0'));
const identify = (step: Json) => {
  const { id: _id, ...rest } = step;
  return { ...rest, id: stepIdentity(rest as never) };
};
function code(read: () => unknown): string {
  try {
    read();
    return 'accept';
  } catch (error) {
    if (error instanceof StackProtocolRefusal || error instanceof VerifyResultRefusal)
      return error.code;
    throw error;
  }
}

// A message pair: the request object and the output of its answer.
interface Pair {
  readonly request: Json;
  readonly output: Json;
}
const requestOf = (operation: StackOperation, input: Json = inputs[operation]) => ({
  protocol: 'temrax-stack',
  version: 1,
  operation,
  tree,
  input: structuredClone(input),
});
const answerText = (pair: Pair) => {
  const request = json(pair.request);
  return json({
    protocol: 'temrax-stack',
    version: 1,
    operation: pair.request.operation,
    request: stackRequestDigest(request),
    outcome: 'answered',
    output: pair.output,
  });
};
const answer = (pair: Pair) => parseStackResponse(answerText(pair), json(pair.request));
const resultExample = (name: string): Json =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/verify-result-v1/${name}.json`, import.meta.url), 'utf8'),
  );

test('claim 8 structure: every node of every request, answer and result refuses a wrong form', () => {
  let mutations = 0;
  const fixedHeader = (path: (string | number)[]) => path.length === 1 && path[0] === 'version';
  for (const operation of operations) {
    const request = requestOf(operation);
    for (const mutation of structuralMutations(request, fixedHeader)) {
      mutations++;
      assert.equal(
        code(() => parseStackRequest(json(applyMutation(request, mutation)))),
        'invalid_document',
        `${operation} request ${mutation.label}`,
      );
    }
    const message = JSON.parse(answerText({ request, output: outputs[operation] }));
    for (const mutation of structuralMutations(message, fixedHeader)) {
      mutations++;
      // The echo of operation and request digest binds the answer; changing it is a mismatch.
      const echo = ['operation', 'request'].includes(String(mutation.path[0]));
      assert.equal(
        code(() => parseStackResponse(json(applyMutation(message, mutation)), json(request))),
        echo && mutation.path.length === 1 ? 'mismatched_answer' : 'invalid_document',
        `${operation} answer ${mutation.label}`,
      );
    }
  }
  for (const name of ['passed', 'failed', 'blocked']) {
    const result = resultExample(name);
    // A null count may hold a count, and a null gate state a boolean, in another result.
    const permitted = (path: (string | number)[], value: Json, replaced: unknown) =>
      value === null &&
      ((path.at(-1) === 'cases' && Number.isInteger(replaced) && (replaced as number) >= 0) ||
        (path.at(-1) === 'gateValid' && typeof replaced === 'boolean'));
    for (const mutation of structuralMutations(
      result,
      (path) => path[0] === 'schemaVersion' || path[0] === 'kind',
    )) {
      const value = mutation.path.reduce((node: Json, key) => node?.[key], result);
      const replacement = applyMutation(result, mutation);
      const replaced = mutation.path.reduce((node: Json, key) => node?.[key], replacement);
      if (permitted(mutation.path, value, replaced)) continue;
      mutations++;
      assert.equal(
        code(() => parseVerifyResult(json(replacement))),
        'invalid_document',
        `${name} ${mutation.label}`,
      );
    }
  }
  assert.ok(mutations > 1500, String(mutations));
});

type Kind = string;
const draftLists: [string, number, number, (step: Json, n: number) => void][] = [
  [
    'members',
    0,
    4096,
    (step, n) => {
      if (n === 0) Object.assign(step, { class: 'build', testKind: null, runner: null });
      step.members = paths(n);
      step.command.args = [];
    },
  ],
  [
    'command.args',
    0,
    1024,
    (step, n) => (step.command.args = Array.from({ length: n }, (_, i) => `--a${i}`)),
  ],
  ['inputs', 0, 1024, (step, n) => (step.inputs = prefixes(n))],
  ['outputs', 0, 1024, (step, n) => (step.outputs = prefixes(n))],
  ['resources', 0, 256, (step, n) => (step.resources = identifiers(n))],
  ['risks', 0, 256, (step, n) => (step.risks = identifiers(n))],
  ['criteria', 0, 256, (step, n) => (step.criteria = identifiers(n))],
];
/** Rows for every list of a step body placed at `at` in a request or an answer. */
function draftRows(
  kind: Kind,
  prefix: string,
  place: (change: (step: Json) => void) => Json,
  extra: Partial<Record<string, Partial<Bound<Kind>>>> = {},
): Bound<Kind>[] {
  return draftLists.map(([field, min, max, change]) => ({
    kind,
    path: prefix + field,
    min,
    max,
    at: (n) => place((step) => change(step, n)),
    ...extra[field],
  }));
}
const requestRow = (
  operation: StackOperation,
  path: string,
  min: number,
  max: number,
  change: (input: Json, n: number) => void,
  extra: Partial<Bound<Kind>> = {},
): Bound<Kind> => ({
  kind: 'request ' + operation,
  path,
  min,
  max,
  at: (n) => {
    const request = requestOf(operation);
    change(request.input, n);
    return request;
  },
  ...extra,
});
const answerRow = (
  operation: StackOperation,
  path: string,
  min: number,
  max: number,
  change: (pair: { request: Json; output: Json }, n: number) => void,
  extra: Partial<Bound<Kind>> = {},
): Bound<Kind> => ({
  kind: 'answer ' + operation,
  path,
  min,
  max,
  at: (n) => {
    const pair = { request: requestOf(operation), output: structuredClone(outputs[operation]) };
    change(pair, n);
    return pair;
  },
  ...extra,
});
const testSteps = (count: number) =>
  Array.from({ length: count }, (_, i) => identify({ ...body, members: [`t/${pad(i)}.test.ts`] }));
const [M1, M2] = body.members as [string, string];
const imageStep = identify({ ...body, needs: { window: false, capture: true } });
const casesOf = (total: number, passed: number, failed: number, skipped: number) => ({
  total,
  passed,
  failed,
  skipped,
});

const bounds: Bound<Kind>[] = [
  requestRow('layout', 'input.paths', 1, 32768, (input, n) => (input.paths = paths(n))),
  requestRow('affected', 'input.changed', 0, 32768, (input, n) => (input.changed = paths(n))),
  requestRow(
    'steps',
    'input.groups',
    1,
    1024,
    (input, n) => (input.groups = identifiers(n).map((group) => ({ group, members: [] }))),
  ),
  requestRow('steps', 'input.groups[].members', 0, 4096, (input, n) => {
    input.groups[0].members = paths(n);
  }),
  requestRow('inventory', 'input.steps', 1, 4096, (input, n) => {
    input.steps = testSteps(n);
    input.reports = [];
  }),
  requestRow(
    'inventory',
    'input.reports',
    0,
    4096,
    (input, n) => {
      input.steps = testSteps(Math.max(n, 1));
      input.reports = input.steps
        .slice(0, n)
        .map((step: Json) => ({ step: step.id, report: 'r.json' }));
    },
    {
      impliedAbove:
        'each report names a different requested step, and a request names at most 4096',
    },
  ),
  ...draftRows('request inventory', 'input.steps[].', (change) => {
    const request = requestOf('inventory');
    const step = structuredClone(body);
    change(step);
    request.input.steps = [identify(step)];
    request.input.reports = [];
    return request;
  }),
  ...draftRows('request evidence', 'input.step.', (change) => {
    const request = requestOf('evidence');
    const step = structuredClone(body);
    change(step);
    request.input.step = identify(step);
    return request;
  }),
  requestRow('evidence', 'input.exit', 0, U32, (input, n) => (input.exit = n)),
  answerRow('describe', 'output.adapterVersion', 1, I32, (p, n) => (p.output.adapterVersion = n)),
  answerRow(
    'describe',
    'output.pathClasses',
    0,
    256,
    (p, n) => (p.output.pathClasses = identifiers(n)),
  ),
  answerRow('describe', 'output.testKinds', 0, 256, (p, n) => {
    // The fixed draft is a build step, so no test kind has to be listed.
    p.output.fixed = [
      {
        ...draft,
        class: 'build',
        testKind: null,
        runner: null,
        members: [],
        fixed: true,
        command: { ...draft.command, args: [] },
      },
    ];
    p.output.testKinds = identifiers(n);
  }),
  answerRow('describe', 'output.runners', 0, 64, (p, n) => {
    p.output.fixed = [
      {
        ...draft,
        class: 'build',
        testKind: null,
        runner: null,
        members: [],
        fixed: true,
        command: { ...draft.command, args: [] },
      },
    ];
    p.output.runners = identifiers(n).map((runner) => ({ runner, runnerVersion: 1 }));
  }),
  answerRow('describe', 'output.runners[].runnerVersion', 1, I32, (p, n) => {
    p.output.runners[0].runnerVersion = n;
  }),
  answerRow('describe', 'output.riskClasses', 0, 256, (p, n) => {
    p.output.fixed = [{ ...draft, fixed: true, risks: [] }];
    p.output.riskClasses = identifiers(n);
  }),
  answerRow('describe', 'output.fixed', 0, 1024, (p, n) => {
    p.output.fixed = Array.from({ length: n }, () => ({ ...draft, fixed: true }));
  }),
  ...draftRows(
    'answer describe',
    'output.fixed[].',
    (change) => {
      const pair = { request: requestOf('describe'), output: structuredClone(outputs.describe) };
      const fixed = { ...structuredClone(draft), fixed: true };
      change(fixed);
      pair.output.fixed = [fixed];
      // A fixed draft names only listed risk classes.
      pair.output.riskClasses = fixed.risks;
      return pair;
    },
    {
      risks: {
        partners: ['output.riskClasses'],
        impliedAbove:
          "a fixed draft's risks are listed risk classes, of which there are at most 256",
      },
    },
  ),
  answerRow(
    'layout',
    'output.classes',
    1,
    32768,
    (p, n) => {
      p.request.input.paths = paths(n);
      p.output.classes = paths(n).map((path) => ({ path, class: null }));
    },
    {
      impliedAbove:
        "the classes name the request's paths in order, and a request has at most 32768",
      impliedBelow: "the classes name the request's paths in order, and a request has at least one",
    },
  ),
  answerRow('affected', 'output.tests', 0, 32768, (p, n) => {
    p.output.tests = paths(n).map((path) => ({ path, testKind: 'unit' }));
  }),
  answerRow('affected', 'output.groups', 0, 1024, (p, n) => {
    p.output.groups = identifiers(n).map((group) => ({ group, members: [] }));
  }),
  answerRow('affected', 'output.groups[].members', 0, 4096, (p, n) => {
    p.output.groups[0].members = paths(n);
  }),
  answerRow(
    'affected',
    'output.unknown',
    0,
    32768,
    (p, n) => {
      p.request.input.changed = paths(32768);
      p.output.unknown = paths(n);
    },
    { impliedAbove: "unknown paths lie within the request's changed paths, at most 32768" },
  ),
  answerRow('steps', 'output.steps', 0, 4096, (p, n) => {
    p.output.steps = Array.from({ length: n }, () => structuredClone(outputs.steps.steps[0]));
  }),
  answerRow('steps', 'output.steps[].listing.args', 0, 1024, (p, n) => {
    p.output.steps[0].listing = {
      tool: 'toy-list',
      args: Array.from({ length: n }, (_, i) => `--a${i}`),
      cwd: '.',
      report: 'r.json',
      stdout: false,
    };
  }),
  ...draftRows(
    'answer steps',
    'output.steps[].step.',
    (change) => {
      const pair = { request: requestOf('steps'), output: structuredClone(outputs.steps) };
      change(pair.output.steps[0].step);
      pair.request.input.groups[0].members = pair.output.steps[0].step.members;
      // A stdout report needs no output, so every list of the step may change on its own.
      pair.output.steps[0].report = { path: 'reports/toy.xml', stdout: true };
      return pair;
    },
    {
      members: {
        impliedAbove: "a proposed step's members are members of the requested group, at most 4096",
      },
    },
  ),
  answerRow(
    'inventory',
    'output.steps',
    1,
    4096,
    (p, n) => {
      p.request.input.steps = testSteps(n);
      p.request.input.reports = [];
      p.output.steps = p.request.input.steps.map((step: Json) => ({
        step: step.id,
        outcome: 'not_listable',
        files: null,
      }));
    },
    {
      impliedAbove: 'one entry per requested step in order, and a request names at most 4096',
      impliedBelow: 'one entry per requested step in order, and a request names at least one',
    },
  ),
  answerRow(
    'inventory',
    'output.steps[].files',
    0,
    4096,
    (p, n) => {
      const step = identify({ ...body, members: paths(4096) });
      p.request.input.steps = [step];
      p.request.input.reports = [{ step: step.id, report: 'r.json' }];
      p.output.steps = [
        {
          step: step.id,
          outcome: 'listed',
          files: paths(n).map((path) => ({ path, testKind: 'unit', cases: 0 })),
        },
      ];
    },
    { impliedAbove: "a listed file is one of the step's members, which are at most 4096" },
  ),
  answerRow('inventory', 'output.steps[].files[].cases', 0, B, (p, n) => {
    p.output.steps[0].files[0].cases = n;
  }),
  answerRow(
    'evidence',
    'output.cases.total',
    0,
    B,
    (p, n) => {
      // Above the bound a second file and one skipped case complete the sums.
      p.output.cases = n <= B ? casesOf(n, n, 0, 0) : casesOf(n, B, 0, n - B);
      p.output.files =
        n <= B
          ? [{ path: M1, testKind: 'unit', cases: n, failed: 0 }]
          : [
              { path: M1, testKind: 'unit', cases: B, failed: 0 },
              { path: M2, testKind: 'unit', cases: n - B, failed: 0 },
            ];
    },
    {
      partners: ['output.cases.skipped', 'output.files'],
      impliedBelow: 'passed, failed and skipped, each at least 0, add up to the total',
    },
  ),
  ...(['passed', 'skipped'] as const).map((field) =>
    answerRow(
      'evidence',
      'output.cases.' + field,
      0,
      B,
      (p, n) => {
        // Below the bound another count balances the sum, so the total stays a valid count.
        const partner = field === 'passed' ? 'skipped' : 'passed';
        p.output.cases = {
          ...casesOf(Math.max(n, 0), 0, 0, 0),
          [field]: n,
          ...(n < 0 ? { [partner]: -n } : {}),
        };
        p.output.files = [{ path: M1, testKind: 'unit', cases: Math.max(n, 0), failed: 0 }];
      },
      {
        partners: [
          'output.cases.' + (field === 'passed' ? 'skipped' : 'passed'),
          'output.cases.total',
          'output.files',
        ],
        impliedAbove: 'passed, failed and skipped add up to the total, which is at most 2^53 − 1',
      },
    ),
  ),
  answerRow(
    'evidence',
    'output.cases.failed',
    0,
    B,
    (p, n) => {
      p.output.cases = casesOf(n, 0, n, 0);
      p.output.files = [{ path: M1, testKind: 'unit', cases: n, failed: n }];
    },
    {
      partners: ['output.cases.total', 'output.files'],
      impliedAbove: 'passed, failed and skipped add up to the total, which is at most 2^53 − 1',
      impliedBelow: "the files' failed counts, each at least 0, add up to the failed cases",
    },
  ),
  answerRow(
    'evidence',
    'output.files',
    0,
    4096,
    (p, n) => {
      const step = identify({ ...body, members: paths(4096) });
      p.request.input.step = step;
      p.output.step = step.id;
      p.output.cases = casesOf(0, 0, 0, 0);
      p.output.files = paths(n).map((path) => ({ path, testKind: 'unit', cases: 0, failed: 0 }));
    },
    { impliedAbove: "a file is one of the step's members, which are at most 4096" },
  ),
  answerRow(
    'evidence',
    'output.files[].cases',
    0,
    B,
    (p, n) => {
      // Below the bound a second file balances the sum of cases.
      p.output.cases = casesOf(Math.max(n, 0), Math.max(n, 0), 0, 0);
      p.output.files =
        n >= 0
          ? [{ path: M1, testKind: 'unit', cases: n, failed: 0 }]
          : [
              { path: M1, testKind: 'unit', cases: n, failed: 0 },
              { path: M2, testKind: 'unit', cases: -n, failed: 0 },
            ];
    },
    {
      partners: ['output.cases', 'output.files'],
      impliedAbove: "the files' cases add up to the total, which is at most 2^53 − 1",
    },
  ),
  answerRow(
    'evidence',
    'output.files[].failed',
    0,
    B,
    (p, n) => {
      // Below the bound a second file balances the sum of failed cases.
      p.output.cases = n >= 0 ? casesOf(n, 0, n, 0) : casesOf(1, 0, 0, 1);
      p.output.files =
        n >= 0
          ? [{ path: M1, testKind: 'unit', cases: n, failed: n }]
          : [
              { path: M1, testKind: 'unit', cases: 0, failed: n },
              { path: M2, testKind: 'unit', cases: 1, failed: -n },
            ];
    },
    {
      partners: ['output.cases', 'output.files'],
      impliedAbove: "a file's failed cases are at most its cases, which add up to at most 2^53 − 1",
    },
  ),
  answerRow('evidence', 'output.images', 0, 4096, (p, n) => {
    p.request.input.step = imageStep;
    p.output.step = imageStep.id;
    p.output.fingerprint = 'c'.repeat(64);
    p.output.images = digests(n).map((image) => ({ case: image, capture: 'd'.repeat(64) }));
  }),
];

const resultRow = (
  path: string,
  change: (counts: Json, n: number) => void,
  extra: Partial<Bound<Kind>> = {},
): Bound<Kind> => ({
  kind: 'verify-result',
  path,
  min: 0,
  max: B,
  at: (n) => {
    const result = resultExample('blocked');
    change(result.counts, n);
    return result;
  },
  ...extra,
});
const resultBounds: Bound<Kind>[] = [
  resultRow(
    'counts.obligations',
    (c, n) =>
      Object.assign(
        c,
        n <= B ? { obligations: n, blocked: n } : { obligations: n, blocked: B, failed: n - B },
      ),
    {
      partners: ['counts.blocked', 'counts.failed'],
      impliedBelow: 'passed, failed and blocked, each at least 0, add up to the obligations',
    },
  ),
  ...(['fresh', 'reused'] as const).map((field) =>
    resultRow(
      'counts.' + field,
      (c, n) => Object.assign(c, { obligations: B, blocked: B, [field]: n }),
      {
        impliedAbove: 'fresh and reused are at most the obligations, which are at most 2^53 − 1',
      },
    ),
  ),
  ...(['passed', 'failed', 'blocked'] as const).map((field) => {
    const partner = field === 'blocked' ? 'passed' : 'blocked';
    return resultRow(
      'counts.' + field,
      (c, n) =>
        Object.assign(
          c,
          { obligations: Math.max(n, 0), passed: 0, failed: 0, blocked: 0, [field]: n },
          n < 0 ? { [partner]: -n } : {},
        ),
      {
        partners: ['counts.' + partner, 'counts.obligations'],
        impliedAbove: 'passed, failed and blocked add up to the obligations, at most 2^53 − 1',
      },
    );
  }),
  resultRow('counts.cases', (c, n) => (c.cases = n)),
];

function branchBounds(schema: Json, prefix: string) {
  return new Map(
    schema.oneOf
      .filter((branch: Json) => branch.properties.operation.const !== undefined)
      .map((branch: Json) => [
        prefix + branch.properties.operation.const,
        declaredBounds(schema, branch),
      ]),
  ) as Map<string, Map<string, [number, number, 'array' | 'integer']>>;
}
const declared = new Map([
  ...branchBounds(requestSchema, 'request '),
  ...branchBounds(responseSchema, 'answer '),
  ['verify-result', declaredBounds(resultSchema)],
]);
const all = [...bounds, ...resultBounds];

test('the bounds tables name every bound the protocol and result schemas declare', () => {
  for (const [kind, found] of declared) assertBoundsComplete(all, kind, found);
});

test('claim 8 bounds of the protocol and the result: each limit refused in isolation', () => {
  const types = new Map(
    [...declared].flatMap(([kind, found]) =>
      [...found].map(([path, [, , type]]) => [kind + ' ' + path, type] as const),
    ),
  );
  const outcome = (document: Json, kind: Kind) =>
    kind === 'verify-result'
      ? code(() => parseVerifyResult(json(document)))
      : kind.startsWith('request ')
        ? code(() => parseStackRequest(json(document)))
        : code(() => answer(document));
  // A changed step changes its identity; an answer's request digest follows its request.
  const consequences = (kind: Kind) =>
    kind.startsWith('request ') ? ['input.steps[].id', 'input.step.id'] : [];
  const view = (document: Json, kind: Kind) =>
    kind.startsWith('answer ') ? { output: document.output } : document;
  const isolated = checkBounds(all, types, outcome, consequences, view);
  const implied = all.flatMap((row) =>
    [row.impliedAbove, row.impliedBelow].filter((text) => text !== undefined),
  );
  assert.ok(implied.every((text) => text.length > 20));
  assert.ok(
    implied.length <= 23 && isolated >= 66,
    `${implied.length} implied, ${isolated} isolated`,
  );
});
