// Counter-test oracle for the stack-adapter protocol `temrax-stack` version 1 and the verify result
// format version 1. Written from the requirement, architecture record and contract texts only: no
// implementation, test or JSON Schema file of the repository was read.
//
// Rows:
//   requests:  parseStackRequest(text)              -> 'accept' or a refusal code
//   responses: parseStackResponse(response, request) -> 'accept' or a refusal code
//   results:   parseVerifyResult(text)              -> 'accept' or a refusal code
// The placeholders <toy-secret:token> and <toy-secret:credential-url> are filled by the test.

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ACC = 'accept';
const JSN = 'invalid_json';
const INV = 'invalid_document';
const UNS = 'unsupported_version';
const SEC = 'secret_value';
const MIS = 'mismatched_answer';

const TOKEN = '<toy-secret:token>';
const CRED = '<toy-secret:credential-url>';
const PROTOCOL_LIMIT = 16 * 1024 * 1024;
const RESULT_LIMIT = 64 * 1024;
const MAX_COUNT = 9007199254740991;

// ---------------------------------------------------------------------------------------------
// Helpers

const sha256 = (text, encoding = 'utf8') =>
  createHash('sha256').update(Buffer.from(text, encoding)).digest('hex');
const rep = (s, n) => s.repeat(n);
const pad = (i, n = 5) => String(i).padStart(n, '0');
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const oid = (c, n = 40) => rep(c, n);
const dig = (c) => rep(c, 64);
const omit = (o, ...keys) => {
  const c = { ...o };
  for (const k of keys) delete c[k];
  return c;
};
const byteLength = (t) => Buffer.byteLength(t, 'utf8');
const padTo = (t, bytes) => {
  const n = bytes - byteLength(t);
  if (n < 0) throw new Error('padTo: text already longer than the target');
  return t + rep(' ', n);
};
const swap = (t, from, to) => {
  if (!t.includes(from)) throw new Error(`swap: ${from} not found`);
  return t.split(from).join(to);
};

class Raw {
  constructor(token) {
    this.token = token;
  }
}
// A raw JSON token placed verbatim in the text (version tokens, exact numbers, broken values).
const raw = (token) => new Raw(token);
const jtext = (value, space) => {
  const tokens = [];
  let out = JSON.stringify(
    value,
    (_k, v) => (v instanceof Raw ? `@@RAW${tokens.push(v.token) - 1}@@` : v),
    space,
  );
  tokens.forEach((token, i) => {
    out = out.split(`"@@RAW${i}@@"`).join(token);
  });
  return out;
};
// Insert a key before the existing keys of the top-level object (a duplicate when the key exists).
const dupTop = (t, key, rawValue) => `{${JSON.stringify(key)}:${rawValue},${t.slice(1)}`;
const dupTopRawKey = (t, rawKey, rawValue) => `{${rawKey}:${rawValue},${t.slice(1)}`;

// ---------------------------------------------------------------------------------------------
// Step drafts, steps and identity (schema README, "Verify records")

const DRAFTS = {
  unit: () => ({
    label: 'toy-unit',
    class: 'test',
    testKind: 'unit',
    runner: 'toy-runner',
    members: ['toy/a.test.ts'],
    command: { tool: 'toy-tool', args: ['--reporter=junit', 'toy/a.test.ts'], cwd: '.' },
    inputs: ['toy/'],
    outputs: ['toy-out/'],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  }),
  image: () => ({
    label: 'toy-image',
    class: 'test',
    testKind: 'image',
    runner: 'toy-shot',
    members: ['toy/view.spec.ts'],
    command: { tool: 'toy-shot', args: ['--project=toy-engine', 'toy/view.spec.ts'], cwd: '.' },
    inputs: ['toy/'],
    outputs: ['toy-shots/'],
    resources: ['toy-browser'],
    needs: { window: true, capture: true },
    fixed: false,
    risks: ['toy-hazard'],
    criteria: ['toy-look'],
  }),
  build: () => ({
    label: 'toy-build',
    class: 'build',
    testKind: null,
    runner: null,
    members: [],
    command: { tool: 'toy-build', args: ['-O2', '--out=toy-out/'], cwd: '.' },
    inputs: 'repository',
    outputs: ['toy-out/'],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  }),
  static: () => ({
    label: 'toy-lint',
    class: 'static',
    testKind: null,
    runner: null,
    members: ['toy/a.ts', 'toy/b.ts'],
    command: { tool: 'toy-lint', args: ['--max-warnings=0', 'toy/a.ts', 'toy/b.ts'], cwd: '.' },
    inputs: ['toy/a.ts', 'toy/b.ts'],
    outputs: [],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  }),
};

const draft = (kind, edit) => {
  const d = DRAFTS[kind]();
  if (edit) edit(d);
  return d;
};
const identityArray = (d) => [
  'temrax-step-1',
  d.class,
  d.testKind,
  d.runner,
  d.members,
  d.command?.tool,
  d.command?.args,
  d.command?.cwd,
  d.inputs,
  d.outputs,
  d.resources,
];
const identity = (d) => sha256(JSON.stringify(identityArray(d)));
const withId = (d) => ({ id: identity(d), ...d });
const step = (kind, edit) => withId(draft(kind, edit));
const fixedDraft = (kind, edit) =>
  draft(kind, (d) => {
    d.fixed = true;
    if (edit) edit(d);
  });

// ---------------------------------------------------------------------------------------------
// Requests

const reqObj = (operation, input, over = {}) => ({
  protocol: 'temrax-stack',
  version: 1,
  operation,
  tree: oid('a'),
  input,
  ...over,
});
const reqText = (operation, input, over) => jtext(reqObj(operation, input, over));
const layoutReq = (paths, over) => reqText('layout', { paths }, over);
const invReq = (steps, over, reports = []) => reqText('inventory', { steps, reports }, over);
const listingReport = (s, report = 'toy-out/list.json') => ({ step: s.id, report });
const evReq = (stepBody, report = 'toy-out/report.xml', exit = 0, over) =>
  reqText('evidence', { step: stepBody, report, exit }, over);

const UNIT = step('unit');
const IMAGE = step('image');
const UNIT2 = step('unit', (d) => {
  d.members = ['toy/a.test.ts', 'toy/b.test.ts'];
  d.command.args = ['--reporter=junit', 'toy/a.test.ts', 'toy/b.test.ts'];
});
const BIG = step('unit', (d) => {
  d.members = range(4096, (i) => `toy/t${pad(i)}.test.ts`);
  d.command.args = ['--reporter=junit'];
});

const RQ = {
  describe: reqText('describe', {}),
  layout: layoutReq(['toy/a.ts', 'toy/b.ts', 'toy/c.ts']),
  affected: reqText('affected', { changed: ['toy/a.test.ts', 'toy/a.ts', 'toy/c.ts'] }),
  steps: reqText('steps', {
    groups: [
      { group: 'toy-core', members: ['toy/a.test.ts', 'toy/a.ts', 'toy/b.ts'] },
      { group: 'toy-view', members: ['toy/view.spec.ts'] },
    ],
  }),
  inventory: invReq([UNIT, IMAGE], undefined, [listingReport(UNIT)]),
  evidence: evReq(UNIT2, 'toy-out/report.xml', 1),
};
const RQ_EV_IMAGE = evReq(IMAGE, 'toy-shots/report.xml', 0);
const OPS = ['describe', 'layout', 'affected', 'steps', 'inventory', 'evidence'];
const OTHER = {
  describe: 'layout',
  layout: 'affected',
  affected: 'steps',
  steps: 'inventory',
  inventory: 'evidence',
  evidence: 'describe',
};

const requests = [];
const R = (name, text, expect) => requests.push({ name, text, expect });

// --- valid example per operation
R('describe: valid, 40-digit tree', RQ.describe, ACC);
R('describe: valid, 64-digit tree', reqText('describe', {}, { tree: oid('a', 64) }), ACC);
R(
  'describe: pretty-printed with CRLF line ends',
  jtext(reqObj('describe', {}), 2).split('\n').join('\r\n'),
  ACC,
);
R('layout: valid three paths', RQ.layout, ACC);
R('layout: single path', layoutReq(['toy/a.ts']), ACC);
R('affected: valid', RQ.affected, ACC);
R('affected: empty changed list', reqText('affected', { changed: [] }), ACC);
R('steps: valid two groups', RQ.steps, ACC);
R(
  'steps: group without members',
  reqText('steps', { groups: [{ group: 'toy-core', members: [] }] }),
  ACC,
);
R('inventory: valid two test steps', RQ.inventory, ACC);
R('inventory: build, static and test step', invReq([step('build'), step('static'), UNIT]), ACC);
R('evidence: valid test step, exit 1', RQ.evidence, ACC);
R('evidence: image step, exit 0', RQ_EV_IMAGE, ACC);
R('evidence: build step', evReq(step('build'), 'toy-out/report.xml', 0), ACC);

// --- evidence input fields
R('evidence: exit null', evReq(UNIT, 'toy-out/report.xml', null), ACC);
R('evidence: exit 4294967295', evReq(UNIT, 'toy-out/report.xml', 4294967295), ACC);
R('evidence: exit 4294967296', evReq(UNIT, 'toy-out/report.xml', 4294967296), INV);
R('evidence: exit -1', evReq(UNIT, 'toy-out/report.xml', -1), INV);
R('evidence: exit 1.5', evReq(UNIT, 'toy-out/report.xml', raw('1.5')), INV);
R('evidence: exit as string', evReq(UNIT, 'toy-out/report.xml', '0'), INV);
R('evidence: exit 3.0 read as 3', evReq(UNIT, 'toy-out/report.xml', raw('3.0')), ACC);
R('evidence: exit missing', reqText('evidence', { step: UNIT, report: 'toy-out/report.xml' }), INV);
R('evidence: report missing', reqText('evidence', { step: UNIT, exit: 0 }), INV);
R('evidence: step missing', reqText('evidence', { report: 'toy-out/report.xml', exit: 0 }), INV);
R('evidence: report absolute', evReq(UNIT, '/toy-out/report.xml', 0), INV);
R('evidence: report with trailing slash', evReq(UNIT, 'toy-out/', 0), INV);
R('evidence: report with parent segment', evReq(UNIT, 'toy-out/../report.xml', 0), INV);
R('evidence: report with colon', evReq(UNIT, 'toy-out/report:1.xml', 0), INV);
R('evidence: report null', evReq(UNIT, null, 0), INV);
R('evidence: report with a space', evReq(UNIT, 'toy-out/toy report.xml', 0), ACC);
R(
  'evidence: extra input key',
  reqText('evidence', { step: UNIT, report: 'toy-out/report.xml', exit: 0, runner: 'toy-runner' }),
  INV,
);
R('evidence: step without id', evReq(omit(UNIT, 'id')), INV);
R('evidence: step with wrong id', evReq({ ...UNIT, id: dig('a') }), INV);
R(
  'evidence: step given as a list',
  reqText('evidence', { step: [UNIT], report: 'toy-out/report.xml', exit: 0 }),
  INV,
);
R(
  'evidence: step given as its id',
  reqText('evidence', { step: UNIT.id, report: 'toy-out/report.xml', exit: 0 }),
  INV,
);

// --- version tokens
const vReq = (token) => layoutReq(['toy/a.ts'], { version: raw(token) });
for (const t of ['1.0', '10e-1', '1E0', '1e0', '0.1e1', '100e-2', '1.000'])
  R(`version: token ${t} reads as 1`, vReq(t), ACC);
for (const t of [
  '0',
  '-1',
  '-0',
  '0.5',
  '1.5',
  '1.0000000000000000001',
  '0.99999999999999999999',
  '2.00000000000000000001',
  '1e-400',
  '"1"',
  'null',
  'true',
  '[1]',
  '{}',
])
  R(`version: token ${t} is invalid`, vReq(t), INV);
for (const t of ['2', '2.0', '20e-1', '3', '1e400', '9007199254740993', '99999999999999999999'])
  R(`version: token ${t} is unsupported`, vReq(t), UNS);
R('version: absent', jtext(omit(reqObj('layout', { paths: ['toy/a.ts'] }), 'version')), INV);
R(
  'version: 2 before a missing tree',
  jtext(omit(reqObj('layout', { paths: ['toy/a.ts'] }, { version: 2 }), 'tree')),
  UNS,
);
R(
  'version: 2 before a wrong protocol',
  layoutReq(['toy/a.ts'], { version: 2, protocol: 'toy-protocol' }),
  UNS,
);
R('version: 2 before an unknown operation', reqText('build', {}, { version: 2 }), UNS);
R('version: 2 before an invalid path', layoutReq(['/toy/a.ts'], { version: 2 }), UNS);
R('version: absent with an unknown operation', jtext(omit(reqObj('build', {}), 'version')), INV);
R(
  'version: schemaVersion instead of version',
  jtext({ ...omit(reqObj('describe', {}), 'version'), schemaVersion: 1 }),
  INV,
);

// --- JSON syntax
R('json: empty text', '', JSN);
R('json: whitespace only', '  \n', JSN);
R('json: truncated', RQ.describe.slice(0, -1), JSN);
R('json: trailing comma', `${RQ.describe.slice(0, -1)},}`, JSN);
R('json: single quotes', "{'protocol':'temrax-stack'}", JSN);
R('json: unquoted key', swap(RQ.describe, '"tree":', 'tree:'), JSN);
R('json: comment', `/* toy */${RQ.describe}`, JSN);
R('json: two documents', RQ.describe + RQ.describe, JSN);
R('json: NaN as version', vReq('NaN'), JSN);
R('json: leading zero in version', vReq('01'), JSN);
R('json: version with trailing dot', vReq('1.'), JSN);
R('json: version with leading dot', vReq('.5'), JSN);
R('json: version with plus sign', vReq('+1'), JSN);
R('json: leading and trailing whitespace', `\n  ${RQ.layout}\n`, ACC);

// --- duplicate and prototype keys
R('keys: duplicate version', dupTop(RQ.layout, 'version', '1'), INV);
R(
  'keys: duplicate version spelled with an escape',
  dupTopRawKey(RQ.layout, '"vers\\u0069on"', '1'),
  INV,
);
R('keys: duplicate operation with the same value', dupTop(RQ.layout, 'operation', '"layout"'), INV);
R(
  'keys: duplicate key inside input',
  swap(RQ.layout, '"input":{', '"input":{"paths":["toy/a.ts"],'),
  INV,
);
R(
  'keys: duplicate key inside a step command',
  swap(RQ.inventory, '"cwd":"."', '"cwd":".","cwd":"."'),
  INV,
);
R('keys: __proto__ at top level', dupTop(RQ.layout, '__proto__', '{}'), INV);
R('keys: __proto__ inside input', swap(RQ.layout, '"input":{', '"input":{"__proto__":{},'), INV);
R(
  'keys: __proto__ spelled with an escape',
  dupTopRawKey(RQ.layout, '"__pro\\u0074o__"', '{}'),
  INV,
);
R('keys: duplicate version holding 2', dupTop(RQ.layout, 'version', '2'), INV);

// --- secrets
R('secret: token as a path', layoutReq([TOKEN]), SEC);
R('secret: token as a path segment', layoutReq([`toy/${TOKEN}`]), SEC);
R('secret: credential URL as a path', layoutReq([`${CRED}toy.invalid/a`]), SEC);
R('secret: token as tree', reqText('describe', {}, { tree: TOKEN }), SEC);
R('secret: token as an input key', reqText('describe', { [TOKEN]: 1 }), SEC);
R('secret: token as protocol', reqText('describe', {}, { protocol: TOKEN }), SEC);
R('secret: token as operation', reqText(TOKEN, {}), SEC);
R('secret: with version 2', layoutReq([TOKEN], { version: 2 }), SEC);
R('secret: with version absent', jtext(omit(reqObj('layout', { paths: [TOKEN] }), 'version')), SEC);
R(
  'secret: in a step argument',
  invReq([
    step('unit', (d) => {
      d.command.args = [TOKEN];
    }),
  ]),
  SEC,
);
R('secret: in the evidence report path', evReq(UNIT, `toy-out/${TOKEN}`, 0), SEC);
R(
  'secret: credential URL as a step label',
  invReq([
    step('unit', (d) => {
      d.label = `${CRED}toy.invalid`;
    }),
  ]),
  SEC,
);
R('secret: with a duplicate key', dupTop(layoutReq([TOKEN]), 'version', '1'), INV);
R('secret: with broken JSON', layoutReq([TOKEN]).slice(0, -1), JSN);

// --- protocol, operation, tree and input forms
R('protocol: other name', reqText('describe', {}, { protocol: 'temrax-stack-v1' }), INV);
R('protocol: upper case', reqText('describe', {}, { protocol: 'Temrax-Stack' }), INV);
R('protocol: missing', jtext(omit(reqObj('describe', {}), 'protocol')), INV);
R('protocol: null', reqText('describe', {}, { protocol: null }), INV);
R('operation: unknown build', reqText('build', {}), INV);
R('operation: capitalised', reqText('Describe', {}), INV);
R('operation: missing', jtext(omit(reqObj('describe', {}), 'operation')), INV);
R('operation: number', reqText(1, {}), INV);
R('operation: layout with empty input', reqText('layout', {}), INV);
R('operation: describe with layout input', reqText('describe', { paths: ['toy/a.ts'] }), INV);
R('operation: affected with layout input', reqText('affected', { paths: ['toy/a.ts'] }), INV);
for (const [name, tree] of [
  ['39 digits', oid('a', 39)],
  ['41 digits', oid('a', 41)],
  ['63 digits', oid('a', 63)],
  ['65 digits', oid('a', 65)],
  ['upper case', oid('A')],
  ['upper case, 64 digits', oid('A', 64)],
  ['non-hex letter', oid('g')],
  ['empty', ''],
  ['null', null],
  ['number', 1],
])
  R(`tree: ${name}`, reqText('describe', {}, { tree }), INV);
R('tree: missing', jtext(omit(reqObj('describe', {}), 'tree')), INV);
R('input: missing', jtext(omit(reqObj('describe', {}), 'input')), INV);
R('input: null', reqText('describe', null), INV);
R('input: list', reqText('describe', []), INV);
R('input: string', reqText('describe', 'toy'), INV);
R('describe input: extra key', reqText('describe', { toy: 1 }), INV);
R('top level: extra key', reqText('describe', {}, { adapter: 'toy-stack' }), INV);
R('top level: request digest field', reqText('describe', {}, { request: dig('a') }), INV);
R('top level: list', '[]', INV);
R('top level: string', '"temrax-stack"', INV);
R('top level: null', 'null', INV);
R('top level: number', '1', INV);

// --- layout input and paths
R('layout input: changed instead of paths', reqText('layout', { changed: ['toy/a.ts'] }), INV);
R('layout input: paths empty', layoutReq([]), INV);
R('layout input: paths null', layoutReq(null), INV);
R('layout input: path not a string', layoutReq([1]), INV);
R('layout input: extra key', reqText('layout', { paths: ['toy/a.ts'], classes: [] }), INV);
const P1024 = `toy/${rep('p', 1020)}`;
R('path: 1024 characters', layoutReq([P1024]), ACC);
R('path: 1025 characters', layoutReq([`${P1024}p`]), INV);
for (const [name, p] of [
  ['space inside', 'toy/a b.ts'],
  ['non-ASCII letter', 'toy/\u00fc.ts'],
  ['astral symbol as a surrogate pair', 'toy/\u{1F600}.ts'],
  ['allowed punctuation', "toy/#=$%@~'&(),;+!.ts"],
  ['segment of three dots', 'toy/...'],
  ['hidden first segment', '.toy/a'],
  ['single segment', 'toy'],
  ['next-line character U+0085', 'toy/a\u0085b'],
])
  R(`path: ${name}`, layoutReq([p]), ACC);
for (const [name, p] of [
  ['empty string', ''],
  ['dot segment inside', 'toy/./a'],
  ['parent segment inside', 'toy/../a'],
  ['leading dot segment', './toy'],
  ['only a dot', '.'],
  ['only a parent', '..'],
  ['empty segment', 'toy//a'],
  ['leading slash', '/toy/a'],
  ['trailing slash', 'toy/a/'],
  ['backslash', 'toy\\a'],
  ['colon', 'toy:a'],
  ['asterisk', 'toy*a'],
  ['question mark', 'toy?a'],
  ['double quote', 'toy"a'],
  ['less-than', 'toy<a'],
  ['greater-than', 'toy>a'],
  ['pipe', 'toy|a'],
  ['tab', 'toy\ta'],
  ['newline', 'toy\na'],
  ['NUL', 'toy\u0000a'],
  ['unit separator U+001F', 'toy\u001fa'],
  ['DEL U+007F', 'toy\u007fa'],
  ['line separator U+2028', 'toy\u2028a'],
  ['paragraph separator U+2029', 'toy\u2029a'],
  ['lone high surrogate', 'toy/\ud800a'],
  ['lone low surrogate', 'toy/\udc00a'],
])
  R(`path: ${name}`, layoutReq([p]), INV);
R('paths: unsorted pair', layoutReq(['toy/b.ts', 'toy/a.ts']), INV);
R('paths: duplicate', layoutReq(['toy/a.ts', 'toy/a.ts']), INV);
R('paths: upper case sorts before lower case', layoutReq(['toy/B.ts', 'toy/a.ts']), ACC);
R('paths: lower case before upper case', layoutReq(['toy/a.ts', 'toy/B.ts']), INV);
R(
  'paths: UTF-16 order puts the astral symbol before U+FF5E',
  layoutReq(['toy/\u{1F600}', 'toy/\uff5e']),
  ACC,
);
R('paths: code point order puts U+FF5E first', layoutReq(['toy/\uff5e', 'toy/\u{1F600}']), INV);
R('paths: prefix sorts first', layoutReq(['toy', 'toy/a']), ACC);
R('paths: hyphen sorts before slash', layoutReq(['toy-a', 'toy/a']), ACC);
R('paths: slash before hyphen', layoutReq(['toy/a', 'toy-a']), INV);
const PATHS32768 = range(32768, (i) => `toy/p${pad(i)}`);
R('paths: 32768 paths', layoutReq(PATHS32768), ACC);
R('paths: 32769 paths', layoutReq([...PATHS32768, 'toy/p32768']), INV);

// --- affected input
R('changed: 32768 paths', reqText('affected', { changed: PATHS32768 }), ACC);
R('changed: 32769 paths', reqText('affected', { changed: [...PATHS32768, 'toy/p32768'] }), INV);
R('changed: unsorted', reqText('affected', { changed: ['toy/b.ts', 'toy/a.ts'] }), INV);
R('changed: duplicate', reqText('affected', { changed: ['toy/a.ts', 'toy/a.ts'] }), INV);
R('changed: invalid path', reqText('affected', { changed: ['toy/../a.ts'] }), INV);
R('changed: null', reqText('affected', { changed: null }), INV);
R('changed: missing', reqText('affected', {}), INV);
R('changed: extra unknown key', reqText('affected', { changed: [], unknown: [] }), INV);

// --- steps input
const grp = (group, members = []) => ({ group, members });
const stepsReq = (groups) => reqText('steps', { groups });
const G1024 = range(1024, (i) => grp(`g${pad(i, 4)}`));
R('groups: 1024 groups', stepsReq(G1024), ACC);
R('groups: 1025 groups', stepsReq([...G1024, grp('g1024')]), INV);
R('groups: empty list', stepsReq([]), INV);
R('groups: missing', reqText('steps', {}), INV);
R('groups: not a list', reqText('steps', { groups: grp('toy-core') }), INV);
R('groups: duplicate group name', stepsReq([grp('toy-core'), grp('toy-core', ['toy/a.ts'])]), INV);
R('groups: not sorted by name', stepsReq([grp('toy-view'), grp('toy-core')]), ACC);
R('groups: name upper case', stepsReq([grp('Toy-core')]), INV);
R('groups: name starting with a digit', stepsReq([grp('1toy')]), INV);
R('groups: name of 64 characters', stepsReq([grp(`t${rep('o', 63)}`)]), ACC);
R('groups: name of 65 characters', stepsReq([grp(`t${rep('o', 64)}`)]), INV);
R('groups: name null', stepsReq([grp(null)]), INV);
R('groups: members unsorted', stepsReq([grp('toy-core', ['toy/b.ts', 'toy/a.ts'])]), INV);
R('groups: members duplicate', stepsReq([grp('toy-core', ['toy/a.ts', 'toy/a.ts'])]), INV);
R('groups: member invalid path', stepsReq([grp('toy-core', ['/toy/a.ts'])]), INV);
const M4096 = range(4096, (i) => `toy/m${pad(i)}.ts`);
R('groups: 4096 members', stepsReq([grp('toy-core', M4096)]), ACC);
R('groups: 4097 members', stepsReq([grp('toy-core', [...M4096, 'toy/m04096.ts'])]), INV);
R('groups: entry without members', stepsReq([{ group: 'toy-core' }]), INV);
R('groups: entry with extra key', stepsReq([{ group: 'toy-core', members: [], fixed: true }]), INV);

// --- inventory input
const S4096 = range(4096, (i) =>
  step('unit', (d) => {
    d.members = [`toy/t${pad(i)}.test.ts`];
    d.command.args = ['--reporter=junit', d.members[0]];
  }),
);
R('inventory: 4096 steps', invReq(S4096), ACC);
R(
  'inventory: 4097 steps',
  invReq([
    ...S4096,
    step('unit', (d) => {
      d.members = ['toy/t04096.test.ts'];
      d.command.args = ['--reporter=junit', 'toy/t04096.test.ts'];
    }),
  ]),
  INV,
);
R('inventory: empty step list', invReq([]), INV);
R('inventory: steps missing', reqText('inventory', { reports: [] }), INV);
R('inventory: steps not a list', reqText('inventory', { steps: UNIT, reports: [] }), INV);
R('inventory: step drafts without ids', invReq([draft('unit')]), INV);
R(
  'inventory: extra input key',
  reqText('inventory', { steps: [UNIT], reports: [], listing: null }),
  INV,
);

// --- inventory listing reports
R('reports: none', invReq([UNIT, IMAGE]), ACC);
R(
  'reports: one per step',
  invReq([UNIT, IMAGE], undefined, [
    listingReport(UNIT),
    listingReport(IMAGE, 'toy-shots/list.json'),
  ]),
  ACC,
);
R(
  'reports: not in step order',
  invReq([UNIT, IMAGE], undefined, [
    listingReport(IMAGE, 'toy-shots/list.json'),
    listingReport(UNIT),
  ]),
  ACC,
);
R(
  'reports: two steps sharing one report path',
  invReq([UNIT, IMAGE], undefined, [listingReport(UNIT), listingReport(IMAGE)]),
  ACC,
);
R(
  'reports: report path with a space',
  invReq([UNIT], undefined, [listingReport(UNIT, 'toy-out/toy list.json')]),
  ACC,
);
R(
  'reports: two for one step',
  invReq([UNIT, IMAGE], undefined, [
    listingReport(UNIT),
    listingReport(UNIT, 'toy-out/list2.json'),
  ]),
  INV,
);
R('reports: for a step not in the request', invReq([UNIT], undefined, [listingReport(IMAGE)]), INV);
R(
  'reports: report path absolute',
  invReq([UNIT], undefined, [listingReport(UNIT, '/toy-out/list.json')]),
  INV,
);
R(
  'reports: report path with trailing slash',
  invReq([UNIT], undefined, [listingReport(UNIT, 'toy-out/')]),
  INV,
);
R(
  'reports: report path with parent segment',
  invReq([UNIT], undefined, [listingReport(UNIT, 'toy-out/../list.json')]),
  INV,
);
R('reports: report null', invReq([UNIT], undefined, [listingReport(UNIT, null)]), INV);
R(
  'reports: step id upper case',
  invReq([UNIT], undefined, [{ step: UNIT.id.toUpperCase(), report: 'toy-out/list.json' }]),
  INV,
);
R(
  'reports: step given as a label',
  invReq([UNIT], undefined, [{ step: 'toy-unit', report: 'toy-out/list.json' }]),
  INV,
);
R('reports: entry without report', invReq([UNIT], undefined, [{ step: UNIT.id }]), INV);
R('reports: entry without step', invReq([UNIT], undefined, [{ report: 'toy-out/list.json' }]), INV);
R(
  'reports: entry with extra key',
  invReq([UNIT], undefined, [{ ...listingReport(UNIT), outcome: 'listed' }]),
  INV,
);
R('reports: null', reqText('inventory', { steps: [UNIT], reports: null }), INV);
R('reports: missing', reqText('inventory', { steps: [UNIT] }), INV);
R(
  'reports: one for each of 4096 steps',
  invReq(
    S4096,
    undefined,
    S4096.map((s, i) => listingReport(s, `toy-out/l${pad(i)}.json`)),
  ),
  ACC,
);

// --- step identity
const unitBody = draft('unit');
const NONASCII = draft('unit', (d) => {
  d.members = ['toy/\u00fc.test.ts'];
  d.command.args = ['--reporter=junit'];
});
R('identity: wrong id', invReq([{ ...UNIT, id: dig('a') }]), INV);
R('identity: upper-case id', invReq([{ ...UNIT, id: UNIT.id.toUpperCase() }]), INV);
R('identity: missing id', invReq([omit(UNIT, 'id')]), INV);
R('identity: id null', invReq([{ ...UNIT, id: null }]), INV);
R(
  'identity: id without the temrax-step-1 tag',
  invReq([{ id: sha256(JSON.stringify(identityArray(unitBody).slice(1))), ...unitBody }]),
  INV,
);
R(
  'identity: id that includes the label',
  invReq([
    { id: sha256(JSON.stringify([...identityArray(unitBody), unitBody.label])), ...unitBody },
  ]),
  INV,
);
R(
  'identity: id over pretty-printed JSON',
  invReq([{ id: sha256(JSON.stringify(identityArray(unitBody), null, 2)), ...unitBody }]),
  INV,
);
R(
  'identity: id over the draft object',
  invReq([{ id: sha256(JSON.stringify(unitBody)), ...unitBody }]),
  INV,
);
R('identity: id over UTF-8 bytes with a non-ASCII member', invReq([withId(NONASCII)]), ACC);
R(
  'identity: id over UTF-16 bytes with a non-ASCII member',
  invReq([{ id: sha256(JSON.stringify(identityArray(NONASCII)), 'utf16le'), ...NONASCII }]),
  INV,
);
const buildBody = draft('build');
R(
  'identity: whole-repository inputs hashed as a list',
  invReq([
    {
      id: sha256(JSON.stringify(identityArray({ ...buildBody, inputs: ['repository'] }))),
      ...buildBody,
    },
  ]),
  INV,
);
R(
  'identity: same identity, different label',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.label = 'toy-other';
    }),
  ]),
  INV,
);
R(
  'identity: same identity, different fixed flag',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.fixed = true;
    }),
  ]),
  INV,
);
R(
  'identity: same identity, different risks',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.risks = ['toy-hazard'];
    }),
  ]),
  INV,
);
R(
  'identity: same identity, different criteria',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.criteria = ['toy-look'];
    }),
  ]),
  INV,
);
R(
  'identity: same identity, different window need',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.needs.window = true;
    }),
  ]),
  INV,
);
R(
  'identity: same identity, different capture need',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.needs.capture = true;
    }),
  ]),
  INV,
);
R('identity: same step twice', invReq([UNIT, UNIT]), INV);
R('identity: different members', invReq([UNIT, UNIT2]), ACC);
R(
  'identity: different working folder',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.command.cwd = 'toy';
    }),
  ]),
  ACC,
);
R(
  'identity: different argument order',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.command.args.reverse();
    }),
  ]),
  ACC,
);
R(
  'identity: different resources',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.resources = ['toy-db'];
    }),
  ]),
  ACC,
);
R(
  'identity: different outputs',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.outputs = ['toy-out2/'];
    }),
  ]),
  ACC,
);
R(
  'identity: different tool',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.command.tool = 'toy-tool2';
    }),
  ]),
  ACC,
);
R(
  'identity: different test kind',
  invReq([
    UNIT,
    step('unit', (d) => {
      d.testKind = 'toy-kind';
    }),
  ]),
  ACC,
);
R(
  'identity: build and static with otherwise equal fields',
  invReq([
    step('build'),
    step('build', (d) => {
      d.class = 'static';
    }),
  ]),
  ACC,
);
R('identity: steps not sorted', invReq([IMAGE, UNIT2, UNIT]), ACC);

// --- step body fields
const B = (name, kind, edit, expect) => R(`step body: ${name}`, invReq([step(kind, edit)]), expect);
B(
  'test step needing capture',
  'unit',
  (d) => {
    d.needs.capture = true;
  },
  ACC,
);
B(
  'build step needing the window',
  'build',
  (d) => {
    d.needs.window = true;
  },
  ACC,
);
B(
  'class unknown',
  'unit',
  (d) => {
    d.class = 'unit';
  },
  INV,
);
B(
  'class missing',
  'unit',
  (d) => {
    delete d.class;
  },
  INV,
);
B(
  'test without testKind',
  'unit',
  (d) => {
    d.testKind = null;
  },
  INV,
);
B(
  'test without runner',
  'unit',
  (d) => {
    d.runner = null;
  },
  INV,
);
B(
  'test without members',
  'unit',
  (d) => {
    d.members = [];
    d.command.args = ['--reporter=junit'];
  },
  INV,
);
B(
  'build with testKind',
  'build',
  (d) => {
    d.testKind = 'unit';
  },
  INV,
);
B(
  'build with runner',
  'build',
  (d) => {
    d.runner = 'toy-runner';
  },
  INV,
);
B(
  'static with testKind and runner',
  'static',
  (d) => {
    d.testKind = 'unit';
    d.runner = 'toy-runner';
  },
  INV,
);
B(
  'static needing capture',
  'static',
  (d) => {
    d.needs.capture = true;
  },
  INV,
);
B(
  'build needing capture',
  'build',
  (d) => {
    d.needs.capture = true;
  },
  INV,
);
B(
  'label upper case',
  'unit',
  (d) => {
    d.label = 'Toy-unit';
  },
  INV,
);
B(
  'label of 64 characters',
  'unit',
  (d) => {
    d.label = `t${rep('o', 63)}`;
  },
  ACC,
);
B(
  'label of 65 characters',
  'unit',
  (d) => {
    d.label = `t${rep('o', 64)}`;
  },
  INV,
);
B(
  'label null',
  'unit',
  (d) => {
    d.label = null;
  },
  INV,
);
B(
  'label missing',
  'unit',
  (d) => {
    delete d.label;
  },
  INV,
);
B(
  'testKind upper case',
  'unit',
  (d) => {
    d.testKind = 'Unit';
  },
  INV,
);
B(
  'runner starting with a digit',
  'unit',
  (d) => {
    d.runner = '9runner';
  },
  INV,
);
B(
  'members unsorted',
  'static',
  (d) => {
    d.members = ['toy/b.ts', 'toy/a.ts'];
  },
  INV,
);
B(
  'members duplicate',
  'static',
  (d) => {
    d.members = ['toy/a.ts', 'toy/a.ts'];
  },
  INV,
);
B(
  'member invalid path',
  'unit',
  (d) => {
    d.members = ['toy/../a.test.ts'];
    d.command.args = [];
  },
  INV,
);
B(
  '4096 members',
  'unit',
  (d) => {
    d.members = range(4096, (i) => `toy/m${pad(i)}.test.ts`);
    d.command.args = [];
  },
  ACC,
);
B(
  '4097 members',
  'unit',
  (d) => {
    d.members = range(4097, (i) => `toy/m${pad(i)}.test.ts`);
    d.command.args = [];
  },
  INV,
);
B(
  'tool upper case',
  'unit',
  (d) => {
    d.command.tool = 'Toy-tool';
  },
  INV,
);
B(
  'tool with a slash',
  'unit',
  (d) => {
    d.command.tool = 'toy/tool';
  },
  INV,
);
B(
  'tool missing',
  'unit',
  (d) => {
    delete d.command.tool;
  },
  INV,
);
B(
  'command with extra key env',
  'unit',
  (d) => {
    d.command.env = [];
  },
  INV,
);
B(
  'command without args',
  'unit',
  (d) => {
    delete d.command.args;
  },
  INV,
);
B(
  'working folder is a folder path',
  'unit',
  (d) => {
    d.command.cwd = 'toy';
  },
  ACC,
);
B(
  'working folder is a nested path',
  'unit',
  (d) => {
    d.command.cwd = 'toy/sub';
  },
  ACC,
);
B(
  'working folder with trailing slash',
  'unit',
  (d) => {
    d.command.cwd = 'toy/';
  },
  INV,
);
B(
  'working folder with leading dot-slash',
  'unit',
  (d) => {
    d.command.cwd = './toy';
  },
  INV,
);
B(
  'working folder parent',
  'unit',
  (d) => {
    d.command.cwd = '..';
  },
  INV,
);
B(
  'working folder absolute',
  'unit',
  (d) => {
    d.command.cwd = '/toy';
  },
  INV,
);
B(
  'working folder empty',
  'unit',
  (d) => {
    d.command.cwd = '';
  },
  INV,
);
B(
  'working folder null',
  'unit',
  (d) => {
    d.command.cwd = null;
  },
  INV,
);
B(
  'inputs whole repository',
  'unit',
  (d) => {
    d.inputs = 'repository';
  },
  ACC,
);
B(
  'inputs list holding the path repository',
  'unit',
  (d) => {
    d.inputs = ['repository'];
  },
  ACC,
);
B(
  'inputs empty list',
  'unit',
  (d) => {
    d.inputs = [];
  },
  ACC,
);
B(
  'inputs other word',
  'unit',
  (d) => {
    d.inputs = 'all';
  },
  INV,
);
B(
  'inputs unsorted',
  'unit',
  (d) => {
    d.inputs = ['toy/b/', 'toy/a/'];
  },
  INV,
);
B(
  'inputs duplicate',
  'unit',
  (d) => {
    d.inputs = ['toy/', 'toy/'];
  },
  INV,
);
B(
  'inputs prefix with empty segment',
  'unit',
  (d) => {
    d.inputs = ['toy//'];
  },
  INV,
);
B(
  'inputs 1024 prefixes',
  'unit',
  (d) => {
    d.inputs = range(1024, (i) => `toy/i${pad(i, 4)}/`);
  },
  ACC,
);
B(
  'inputs 1025 prefixes',
  'unit',
  (d) => {
    d.inputs = range(1025, (i) => `toy/i${pad(i, 4)}/`);
  },
  INV,
);
B(
  'inputs folder prefix of 1024 characters',
  'unit',
  (d) => {
    d.inputs = [`toy/${rep('p', 1019)}/`];
  },
  ACC,
);
B(
  'inputs folder prefix of 1025 characters',
  'unit',
  (d) => {
    d.inputs = [`toy/${rep('p', 1020)}/`];
  },
  INV,
);
B(
  'inputs null',
  'unit',
  (d) => {
    d.inputs = null;
  },
  INV,
);
B(
  'outputs whole repository',
  'unit',
  (d) => {
    d.outputs = 'repository';
  },
  INV,
);
B(
  'outputs unsorted',
  'unit',
  (d) => {
    d.outputs = ['toy-out/b/', 'toy-out/a/'];
  },
  INV,
);
B(
  'outputs empty',
  'unit',
  (d) => {
    d.outputs = [];
  },
  ACC,
);
B(
  'resources unsorted',
  'unit',
  (d) => {
    d.resources = ['toy-db', 'toy-cache'];
  },
  INV,
);
B(
  'resources upper case',
  'unit',
  (d) => {
    d.resources = ['Toy-db'];
  },
  INV,
);
B(
  'resources 256',
  'unit',
  (d) => {
    d.resources = range(256, (i) => `toy-r${pad(i, 3)}`);
  },
  ACC,
);
B(
  'resources 257',
  'unit',
  (d) => {
    d.resources = range(257, (i) => `toy-r${pad(i, 3)}`);
  },
  INV,
);
B(
  'risks unsorted',
  'unit',
  (d) => {
    d.risks = ['toy-safety', 'toy-hazard'];
  },
  INV,
);
B(
  'risks 257',
  'unit',
  (d) => {
    d.risks = range(257, (i) => `toy-k${pad(i, 3)}`);
  },
  INV,
);
B(
  'criteria duplicate',
  'unit',
  (d) => {
    d.criteria = ['toy-look', 'toy-look'];
  },
  INV,
);
B(
  'criteria 256',
  'unit',
  (d) => {
    d.criteria = range(256, (i) => `toy-c${pad(i, 3)}`);
  },
  ACC,
);
B(
  'needs without capture',
  'unit',
  (d) => {
    d.needs = { window: false };
  },
  INV,
);
B(
  'needs window as string',
  'unit',
  (d) => {
    d.needs.window = 'yes';
  },
  INV,
);
B(
  'needs null',
  'unit',
  (d) => {
    d.needs = null;
  },
  INV,
);
B(
  'fixed as string',
  'unit',
  (d) => {
    d.fixed = 'true';
  },
  INV,
);
B(
  'fixed missing',
  'unit',
  (d) => {
    delete d.fixed;
  },
  INV,
);
B(
  'extra key timeout',
  'unit',
  (d) => {
    d.timeout = 1;
  },
  INV,
);
R(
  'step body: record header schemaVersion and kind',
  invReq([{ schemaVersion: 1, kind: 'step', ...UNIT }]),
  INV,
);

// --- argument rule
const argStep = (args) =>
  step('unit', (d) => {
    d.command.args = args;
  });
const A = (name, args, expect) => R(`argument: ${name}`, invReq([argStep(args)]), expect);
for (const [name, a] of [
  ['single hyphen', '-'],
  ['double hyphen', '--'],
  ['short flag', '-k'],
  ['short flag with digit', '-O2'],
  ['short flag of a digit', '-0'],
  ['short flag with underscore and hyphen', '-x_y-z'],
  ['long flag', '--watch'],
  ['long flag with dot, underscore and hyphen', '--a.b_c-d'],
  ['long flag starting with a digit', '--9lives'],
  ['option with value', '--reporter=junit'],
  ['option with folder path', '--out=toy-out/'],
  ['option with dot-slash path', '--config=./toy/c.json'],
  ['option with value list', '--list=a,b,c'],
  ['option with value starting with plus', '--level=+1'],
  ['option with at sign inside the value', '--name=toy@1'],
  ['option with dot as path', '--root=.'],
  ['plain value', 'value'],
  ['value starting with a dot', '.hidden'],
  ['value starting with underscore', '_x'],
  ['value starting with plus', '+x'],
  ['value with at sign inside', 'a@b'],
  ['version-like value', '1.2.3'],
  ['value list', 'a,b'],
  ['value with hyphen inside', 'toy-x'],
  ['dot', '.'],
  ['dot-slash path', './toy/a.ts'],
  ['folder path', 'toy/sub/'],
  ['dot-slash folder', './toy/'],
  ['path with plus', 'toy/a+b.ts'],
  ['path with hidden segment', 'toy/.hidden'],
  ['value of 512 characters', rep('x', 512)],
])
  A(name, [a], ACC);
for (const [name, a] of [
  ['empty string', ''],
  ['value of 513 characters', rep('x', 513)],
  ['short flag with a dot', '-x.y'],
  ['triple hyphen', '---x'],
  ['option without a name', '--=x'],
  ['option with empty value', '--x='],
  ['option value holding =', '--x=a=b'],
  ['option value with parent path', '--x=../y'],
  ['option value with absolute path', '--x=/y'],
  ['option value starting with @', '--x=@y'],
  ['option value with tilde', '--x=~/y'],
  ['option value with a space', '--x=a b'],
  ['short option with =', '-k=v'],
  ['variable assignment', 'TOY=1'],
  ['dollar variable', '$TOY'],
  ['percent variable', '%TOY%'],
  ['tilde path', '~/toy'],
  ['bare tilde', '~'],
  ['response file', '@toy-args.txt'],
  ['absolute path', '/toy-abs/x'],
  ['parent', '..'],
  ['parent path', '../toy'],
  ['inner parent segment', 'toy/../x'],
  ['inner dot segment', 'toy/./x'],
  ['empty segment', 'toy//x'],
  ['space', 'a b'],
  ['colon', 'toy:x'],
  ['double quotes', '"q"'],
  ['single quotes', "'q'"],
  ['backslash', 'toy\\x'],
  ['tab', 'a\tb'],
  ['value list with a parent part', 'a,..'],
  ['value list with a dot part', '.,x'],
  ['path starting with plus', '+x/y'],
  ['path starting with hyphen', '-x/y'],
  ['path with a comma', 'x/y,z'],
  ['glob', '*.ts'],
  ['semicolon', 'x;y'],
  ['pipe', 'x|y'],
  ['ampersand', 'x&y'],
  ['parentheses', '(x)'],
  ['short flag with dollar', '-k$'],
  ['hyphen then dot', '-.x'],
  ['value starting with @', '@x'],
])
  A(name, [a], INV);
A(
  '1024 arguments',
  range(1024, () => '-k'),
  ACC,
);
A(
  '1025 arguments',
  range(1025, () => '-k'),
  INV,
);
A('empty argument list', [], ACC);
A('number entry', [1], INV);
A('null entry', [null], INV);
R('argument: args null', invReq([argStep(null)]), INV);
R('argument: args as a string', invReq([argStep('--watch')]), INV);

// --- own paths as arguments
const ownReq = (members, args, outputs, inputs) =>
  invReq([
    step('unit', (d) => {
      d.members = members;
      d.command.args = args;
      if (outputs) d.outputs = outputs;
      if (inputs) d.inputs = inputs;
    }),
  ]);
const LONG_MEMBER = `toy/${rep('m', 596)}`;
for (const [name, m] of [
  ['member with parentheses', 'toy/a(1).test.ts'],
  ['member of 600 characters', LONG_MEMBER],
  ['member with a single quote', "toy/a'b.test.ts"],
  ['member with an ampersand', 'toy/a&b.test.ts'],
  ['member with a non-ASCII letter', 'toy/\u00fc.test.ts'],
])
  R(`own path: ${name}`, ownReq([m], [m]), ACC);
R(
  'own path: output folder with parentheses',
  ownReq(['toy/a.test.ts'], ['toy(out)/'], ['toy(out)/']),
  ACC,
);
for (const [name, m] of [
  ['member with a space', 'toy/a b.test.ts'],
  ['member with a comma', 'toy/a,b.test.ts'],
  ['member with =', 'toy/x=y.test.ts'],
  ['member with $', 'toy/$x.test.ts'],
  ['member with %', 'toy/%x.test.ts'],
  ['member with ;', 'toy/x;y.test.ts'],
  ['member starting with @', '@toy/x.test.ts'],
  ['member starting with ~', '~toy/x.test.ts'],
  ['member starting with -', '-toy/x.test.ts'],
  ['member starting with +', '+toy/x.test.ts'],
])
  R(`own path: ${name}`, ownReq([m], [m]), INV);
R(
  'own path: input prefix that is no member or output',
  ownReq(['toy/a.test.ts'], ['toy(in)/'], null, ['toy(in)/']),
  INV,
);
R(
  'own path: output without its trailing slash',
  ownReq(['toy/a.test.ts'], ['toy(out)'], ['toy(out)/']),
  INV,
);
R('own path: truncated member', ownReq(['toy/a(1).test.ts'], ['toy/a(1).test']), INV);
R('own path: path that is no member', ownReq(['toy/a.test.ts'], ['toy/b(2).test.ts']), INV);
R(
  'own path: member of another step in the request',
  invReq([
    step('unit', (d) => {
      d.members = ['toy/a(1).test.ts'];
      d.command.args = ['toy/a(1).test.ts'];
    }),
    step('unit', (d) => {
      d.members = ['toy/b.test.ts'];
      d.command.args = ['toy/a(1).test.ts'];
    }),
  ]),
  INV,
);

// --- size
const sizeBase = layoutReq(['toy/a.ts']);
R('size: request of exactly 16 MiB', padTo(sizeBase, PROTOCOL_LIMIT), ACC);
R('size: request one byte over 16 MiB', padTo(sizeBase, PROTOCOL_LIMIT + 1), INV);
R(
  'size: oversize request with version 2',
  padTo(layoutReq(['toy/a.ts'], { version: 2 }), PROTOCOL_LIMIT + 1),
  INV,
);
R('size: oversize request with broken JSON', padTo(sizeBase.slice(0, -1), PROTOCOL_LIMIT + 1), INV);
R('size: oversize request with a secret', padTo(layoutReq([TOKEN]), PROTOCOL_LIMIT + 4096), INV);
// Multi-byte paths: fewer than 16 Mi characters but more than 16 MiB of UTF-8.
const euroPath = (i) => `toy${pad(i)}/${rep('\u20ac', 1015)}`;
const euroLayout = (n) => layoutReq(range(n, euroPath));
const euroBase = byteLength(layoutReq([]));
const euroPer = byteLength(JSON.stringify(euroPath(0))) + 1;
const EURO_N = Math.floor((PROTOCOL_LIMIT - euroBase + 1) / euroPer) + 1;
const EURO_OVER = euroLayout(EURO_N);
const EURO_UNDER = euroLayout(EURO_N - 1);
if (!(byteLength(EURO_OVER) > PROTOCOL_LIMIT && EURO_OVER.length < PROTOCOL_LIMIT))
  throw new Error('euro over');
if (!(byteLength(EURO_UNDER) <= PROTOCOL_LIMIT)) throw new Error('euro under');
R('size: multi-byte request over 16 MiB of UTF-8 but under 16 Mi characters', EURO_OVER, INV);
R('size: multi-byte request just under 16 MiB of UTF-8', EURO_UNDER, ACC);

// ---------------------------------------------------------------------------------------------
// Responses

const opOf = (t) => JSON.parse(t).operation;
const ansObj = (reqT, output, over = {}) => ({
  protocol: 'temrax-stack',
  version: 1,
  operation: opOf(reqT),
  request: sha256(reqT),
  outcome: 'answered',
  output,
  ...over,
});
const refObj = (reqT, reason, over = {}) => ({
  protocol: 'temrax-stack',
  version: 1,
  operation: opOf(reqT),
  request: sha256(reqT),
  outcome: 'refused',
  reason,
  ...over,
});

const responses = [];
const P = (name, request, response, expect) => responses.push({ name, request, response, expect });
const PA = (name, reqT, output, expect, over) =>
  P(name, reqT, jtext(ansObj(reqT, output, over)), expect);
const PR = (name, reqT, reason, expect, over) =>
  P(name, reqT, jtext(refObj(reqT, reason, over)), expect);

const QUAL = () => ({ outcome: 'qualified', reason: null });
const BLOCK = (reason) => ({ outcome: 'blocked', reason });
const LISTING = () => ({
  tool: 'toy-tool',
  args: ['--list', '--reporter=json', 'toy/a.test.ts'],
  cwd: '.',
  report: 'toy-out/list.json',
  stdout: false,
});
const REPORT = (path = 'toy-out/report.xml', stdout = false) => ({ path, stdout });
const RUNNERS = () => [
  { runner: 'toy-runner', runnerVersion: 1 },
  { runner: 'toy-shot', runnerVersion: 2 },
];

const OUT = {
  describe: () => ({
    adapter: 'toy-stack',
    adapterVersion: 1,
    pathClasses: ['toy-source', 'toy-test'],
    testKinds: ['image', 'unit'],
    riskClasses: ['toy-hazard'],
    runners: [],
    fixed: [fixedDraft('build'), fixedDraft('static')],
  }),
  layout: () => ({
    classes: [
      { path: 'toy/a.ts', class: 'toy-source' },
      { path: 'toy/b.ts', class: null },
      { path: 'toy/c.ts', class: 'toy-test' },
    ],
  }),
  affected: () => ({
    tests: [{ path: 'toy/a.test.ts', testKind: 'unit' }],
    groups: [{ group: 'toy-core', members: ['toy/a.test.ts', 'toy/a.ts'] }],
    unknown: ['toy/c.ts'],
  }),
  steps: () => ({
    steps: [
      {
        group: 'toy-core',
        step: draft('unit'),
        qualification: QUAL(),
        listing: LISTING(),
        report: REPORT(),
      },
      {
        group: 'toy-core',
        step: draft('static'),
        qualification: QUAL(),
        listing: null,
        report: null,
      },
      {
        group: 'toy-view',
        step: draft('image'),
        qualification: BLOCK('capture_unproven'),
        listing: null,
        report: REPORT('toy-shots/report.xml'),
      },
    ],
  }),
  inventory: () => ({
    steps: [
      {
        step: UNIT.id,
        outcome: 'listed',
        files: [{ path: 'toy/a.test.ts', testKind: 'unit', cases: 3 }],
      },
      { step: IMAGE.id, outcome: 'not_listable', files: null },
    ],
  }),
  evidence: () => ({
    step: UNIT2.id,
    cases: { total: 5, passed: 3, failed: 1, skipped: 1 },
    files: [
      { path: 'toy/a.test.ts', testKind: 'unit', cases: 3, failed: 1 },
      { path: 'toy/b.test.ts', testKind: 'unit', cases: 2, failed: 0 },
    ],
    fingerprint: null,
    images: [],
  }),
};
const out = (op, edit) => {
  const o = OUT[op]();
  if (edit) edit(o);
  return o;
};
const REFUSALS = [
  'unsupported_operation',
  'invalid_request',
  'unreadable_tree',
  'tool_failed',
  'unavailable',
];

// --- per operation: valid answer, refusals, mismatches, versions, secrets, outcome forms
for (const op of OPS) {
  const q = RQ[op];
  PA(`${op}: valid answer`, q, out(op), ACC);
  for (const reason of REFUSALS) PR(`${op}: refused with ${reason}`, q, reason, ACC);
  PR(`${op}: refused with reason null`, q, null, INV);
  PR(`${op}: refused with the inventory outcome not_listable`, q, 'not_listable', INV);
  PR(
    `${op}: refused with the qualification reason runner_unqualified`,
    q,
    'runner_unqualified',
    INV,
  );
  PA(`${op}: answered with output null`, q, null, INV);
  PA(`${op}: answered with an extra output key`, q, { ...out(op), note: 'toy' }, INV);
  P(`${op}: answered without output`, q, jtext(omit(ansObj(q, out(op)), 'output')), INV);
  PA(`${op}: answered with the output of ${OTHER[op]}`, q, out(OTHER[op]), INV);
  PA(`${op}: operation of another request`, q, out(op), MIS, { operation: OTHER[op] });
  PA(`${op}: digest of another request`, q, out(op), MIS, { request: sha256(RQ[OTHER[op]]) });
  PR(`${op}: refused answer with the operation of another request`, q, 'unavailable', MIS, {
    operation: OTHER[op],
  });
  PA(`${op}: secret beside a valid answer`, q, out(op), SEC, { 'toy-note': TOKEN });
  PA(`${op}: version 2`, q, out(op), UNS, { version: 2 });
  PR(`${op}: refused answer with version token 1.0`, q, 'unavailable', ACC, {
    version: raw('1.0'),
  });
}

// --- common response rules, on the layout request
const LQ = RQ.layout;
const LO = () => out('layout');
for (const t of ['1.0', '10e-1', '1E0', '100e-2'])
  PA(`response version: token ${t} reads as 1`, LQ, LO(), ACC, { version: raw(t) });
for (const t of [
  '0',
  '-1',
  '0.5',
  '1.5',
  '0.99999999999999999999',
  '1.00000000000000000001',
  '"1"',
  'null',
])
  PA(`response version: token ${t} is invalid`, LQ, LO(), INV, { version: raw(t) });
for (const t of ['2', '2.0', '1e400', '3'])
  PA(`response version: token ${t} is unsupported`, LQ, LO(), UNS, { version: raw(t) });
P('response version: absent', LQ, jtext(omit(ansObj(LQ, LO()), 'version')), INV);

const pretty = jtext(reqObj('layout', { paths: ['toy/a.ts', 'toy/b.ts', 'toy/c.ts'] }), 2);
PA('digest: exact bytes of a pretty-printed request', pretty, LO(), ACC);
PA('digest: compact form of a pretty-printed request', pretty, LO(), MIS, { request: sha256(LQ) });
PA('digest: request with a trailing newline, exact bytes', `${LQ}\n`, LO(), ACC);
PA('digest: request with a trailing newline, digest without it', `${LQ}\n`, LO(), MIS, {
  request: sha256(LQ),
});
const LQU = layoutReq(['toy/\u00fc.ts']);
const LQU_OUT = { classes: [{ path: 'toy/\u00fc.ts', class: 'toy-source' }] };
PA('digest: UTF-8 bytes of a non-ASCII request', LQU, LQU_OUT, ACC);
PA('digest: Latin-1 bytes of a non-ASCII request', LQU, LQU_OUT, MIS, {
  request: sha256(LQU, 'latin1'),
});
PA('digest: UTF-16 bytes of a non-ASCII request', LQU, LQU_OUT, MIS, {
  request: sha256(LQU, 'utf16le'),
});
const LQV = layoutReq(['toy/a.ts', 'toy/b.ts', 'toy/c.ts'], { version: raw('1.0') });
PA('digest: request with version token 1.0, exact bytes', LQV, LO(), ACC);
PA('digest: upper case', LQ, LO(), MIS, { request: sha256(LQ).toUpperCase() });
PA('digest: null', LQ, LO(), MIS, { request: null });
PA('digest: 63 digits', LQ, LO(), MIS, { request: sha256(LQ).slice(0, 63) });
PA('digest: with a trailing space', LQ, LO(), MIS, { request: `${sha256(LQ)} ` });
PA('digest: SHA-256 of the input only', LQ, LO(), MIS, {
  request: sha256(JSON.stringify({ paths: ['toy/a.ts', 'toy/b.ts', 'toy/c.ts'] })),
});
P('digest: missing', LQ, jtext(omit(ansObj(LQ, LO()), 'request')), MIS);
P('operation: missing', LQ, jtext(omit(ansObj(LQ, LO()), 'operation')), MIS);
PA('operation: capitalised', LQ, LO(), MIS, { operation: 'Layout' });
PA('operation: null', LQ, LO(), MIS, { operation: null });
P(
  'mismatch before structure: digest wrong and outcome missing',
  LQ,
  jtext(omit(ansObj(LQ, LO(), { request: dig('0') }), 'outcome')),
  MIS,
);
PA('mismatch before structure: digest wrong and protocol wrong', LQ, LO(), MIS, {
  request: dig('0'),
  protocol: 'toy-protocol',
});
PA('mismatch before structure: digest wrong and extra key', LQ, LO(), MIS, {
  request: dig('0'),
  toy: 1,
});
PA('mismatch before structure: digest wrong and output invalid', LQ, { classes: [] }, MIS, {
  request: dig('0'),
});
PA('version before mismatch: version 2 and digest wrong', LQ, LO(), UNS, {
  request: dig('0'),
  version: 2,
});
P(
  'version before mismatch: version absent and operation wrong',
  LQ,
  jtext(omit(ansObj(LQ, LO(), { operation: 'describe' }), 'version')),
  INV,
);
PA('version before mismatch: version 1.5 and digest wrong', LQ, LO(), INV, {
  request: dig('0'),
  version: raw('1.5'),
});
PA('secret before mismatch: digest wrong', LQ, LO(), SEC, { request: dig('0'), 'toy-note': TOKEN });
P(
  'keys before mismatch: duplicate key and digest wrong',
  LQ,
  dupTop(jtext(ansObj(LQ, LO(), { request: dig('0') })), 'outcome', '"answered"'),
  INV,
);
P(
  'syntax before mismatch: broken JSON and digest wrong',
  LQ,
  jtext(ansObj(LQ, LO(), { request: dig('0') })).slice(0, -1),
  JSN,
);
PA('protocol: other name with the right digest', LQ, LO(), INV, { protocol: 'temrax-stack-v1' });
P('protocol: missing with the right digest', LQ, jtext(omit(ansObj(LQ, LO()), 'protocol')), INV);
PA('top level: extra key', LQ, LO(), INV, { toy: 1 });
P('top level: list', LQ, '[]', INV);
P('top level: string', LQ, '"answered"', INV);
P('top level: null', LQ, 'null', INV);
P('json: empty text', LQ, '', JSN);
P('json: truncated', LQ, jtext(ansObj(LQ, LO())).slice(0, -2), JSN);
P('json: trailing comma', LQ, `${jtext(ansObj(LQ, LO())).slice(0, -1)},}`, JSN);
P('json: leading zero in version', LQ, jtext(ansObj(LQ, LO(), { version: raw('01') })), JSN);
P('json: surrounding whitespace', LQ, `\r\n ${jtext(ansObj(LQ, LO()))} \n`, ACC);
P('json: pretty-printed answer', LQ, jtext(ansObj(LQ, LO()), 2), ACC);
P(
  'keys: duplicate request field',
  LQ,
  dupTop(jtext(ansObj(LQ, LO())), 'request', JSON.stringify(sha256(LQ))),
  INV,
);
P(
  'keys: duplicate outcome spelled with an escape',
  LQ,
  dupTopRawKey(jtext(ansObj(LQ, LO())), '"outc\\u006fme"', '"answered"'),
  INV,
);
P('keys: __proto__ at top level', LQ, dupTop(jtext(ansObj(LQ, LO())), '__proto__', '{}'), INV);
P(
  'keys: duplicate key inside output',
  LQ,
  swap(jtext(ansObj(LQ, LO())), '"output":{', '"output":{"classes":[],'),
  INV,
);
P(
  'keys: __proto__ inside an output entry',
  LQ,
  swap(jtext(ansObj(LQ, LO())), '{"path":"toy/a.ts"', '{"__proto__":{},"path":"toy/a.ts"'),
  INV,
);
PA(
  'secret: token as a class',
  LQ,
  out('layout', (o) => {
    o.classes[0].class = TOKEN;
  }),
  SEC,
);
PA(
  'secret: credential URL as a class',
  LQ,
  out('layout', (o) => {
    o.classes[0].class = `${CRED}toy.invalid`;
  }),
  SEC,
);
PA('secret: token as an output key', LQ, { ...LO(), [TOKEN]: 1 }, SEC);
PR('secret: token as a refusal reason', LQ, TOKEN, SEC);
PA(
  'secret: with version 2',
  LQ,
  out('layout', (o) => {
    o.classes[0].class = TOKEN;
  }),
  SEC,
  { version: 2 },
);
PA('outcome: answered with reason null beside output', LQ, LO(), INV, { reason: null });
PR('outcome: refused with output null beside reason', LQ, 'unavailable', INV, { output: null });
PR('outcome: refused with output beside reason', LQ, 'unavailable', INV, { output: LO() });
PA('outcome: unknown value', LQ, LO(), INV, { outcome: 'ok' });
PA('outcome: null', LQ, LO(), INV, { outcome: null });
P('outcome: missing', LQ, jtext(omit(ansObj(LQ, LO()), 'outcome')), INV);
P('outcome: refused without reason', LQ, jtext(omit(refObj(LQ, 'unavailable'), 'reason')), INV);
PA('outcome: answered with a refusal reason instead of output', LQ, LO(), INV, {
  output: undefined,
  reason: 'unavailable',
});
for (const reason of ['Unavailable', 'timeout', '', 'blocked', 'capture_unproven'])
  PR(`refusal reason: ${reason || 'empty string'}`, LQ, reason, INV);

// --- size
const LA = jtext(ansObj(LQ, LO()));
P('size: response of exactly 16 MiB', LQ, padTo(LA, PROTOCOL_LIMIT), ACC);
P('size: response one byte over 16 MiB', LQ, padTo(LA, PROTOCOL_LIMIT + 1), INV);
P(
  'size: oversize response with a wrong digest',
  LQ,
  padTo(jtext(ansObj(LQ, LO(), { request: dig('0') })), PROTOCOL_LIMIT + 1),
  INV,
);
{
  const classes = range(EURO_N - 1, (i) => ({ path: euroPath(i), class: null }));
  const big = jtext(ansObj(EURO_UNDER, { classes }));
  if (!(byteLength(big) > PROTOCOL_LIMIT && big.length < PROTOCOL_LIMIT))
    throw new Error('euro response');
  P(
    'size: multi-byte answer over 16 MiB of UTF-8 but under 16 Mi characters',
    EURO_UNDER,
    big,
    INV,
  );
}

// --- describe
{
  const q = RQ.describe;
  const d = (edit) => out('describe', edit);
  PA(
    'describe: minimal answer with empty lists',
    q,
    {
      adapter: 'toy-stack',
      adapterVersion: 1,
      pathClasses: [],
      testKinds: [],
      riskClasses: [],
      runners: [],
      fixed: [],
    },
    ACC,
  );
  PA(
    'describe: runners and fixed test drafts',
    q,
    d((o) => {
      o.runners = RUNNERS();
      o.fixed.push(fixedDraft('unit'), fixedDraft('image'));
    }),
    ACC,
  );
  PA(
    'describe: fixed draft criteria are free identifiers',
    q,
    d((o) => {
      o.fixed[0].criteria = ['toy-criterion'];
    }),
    ACC,
  );
  PA(
    'describe: fixed drafts not sorted',
    q,
    d((o) => {
      o.fixed.reverse();
    }),
    ACC,
  );
  PA(
    'describe: adapterVersion 2147483647',
    q,
    d((o) => {
      o.adapterVersion = 2147483647;
    }),
    ACC,
  );
  PA(
    'describe: adapterVersion 2.0 read as 2',
    q,
    d((o) => {
      o.adapterVersion = raw('2.0');
    }),
    ACC,
  );
  PA(
    'describe: adapterVersion 0',
    q,
    d((o) => {
      o.adapterVersion = 0;
    }),
    INV,
  );
  PA(
    'describe: adapterVersion 2147483648',
    q,
    d((o) => {
      o.adapterVersion = 2147483648;
    }),
    INV,
  );
  PA(
    'describe: adapterVersion 1.5',
    q,
    d((o) => {
      o.adapterVersion = raw('1.5');
    }),
    INV,
  );
  PA(
    'describe: adapterVersion as string',
    q,
    d((o) => {
      o.adapterVersion = '1';
    }),
    INV,
  );
  PA(
    'describe: adapterVersion null',
    q,
    d((o) => {
      o.adapterVersion = null;
    }),
    INV,
  );
  PA(
    'describe: adapter upper case',
    q,
    d((o) => {
      o.adapter = 'Toy-stack';
    }),
    INV,
  );
  PA(
    'describe: adapter starting with a digit',
    q,
    d((o) => {
      o.adapter = '1toy';
    }),
    INV,
  );
  PA(
    'describe: adapter of 64 characters',
    q,
    d((o) => {
      o.adapter = `t${rep('o', 63)}`;
    }),
    ACC,
  );
  PA(
    'describe: adapter of 65 characters',
    q,
    d((o) => {
      o.adapter = `t${rep('o', 64)}`;
    }),
    INV,
  );
  PA(
    'describe: adapter null',
    q,
    d((o) => {
      o.adapter = null;
    }),
    INV,
  );
  PA(
    'describe: pathClasses unsorted',
    q,
    d((o) => {
      o.pathClasses = ['toy-test', 'toy-source'];
    }),
    INV,
  );
  PA(
    'describe: pathClasses duplicate',
    q,
    d((o) => {
      o.pathClasses = ['toy-test', 'toy-test'];
    }),
    INV,
  );
  PA(
    'describe: pathClasses 256',
    q,
    d((o) => {
      o.pathClasses = range(256, (i) => `toy-p${pad(i, 3)}`);
    }),
    ACC,
  );
  PA(
    'describe: pathClasses 257',
    q,
    d((o) => {
      o.pathClasses = range(257, (i) => `toy-p${pad(i, 3)}`);
    }),
    INV,
  );
  PA(
    'describe: testKinds unsorted',
    q,
    d((o) => {
      o.testKinds = ['unit', 'image'];
    }),
    INV,
  );
  PA(
    'describe: testKinds upper-case entry',
    q,
    d((o) => {
      o.testKinds = ['Image', 'unit'];
    }),
    INV,
  );
  PA(
    'describe: riskClasses duplicate',
    q,
    d((o) => {
      o.riskClasses = ['toy-hazard', 'toy-hazard'];
    }),
    INV,
  );
  PA(
    'describe: riskClasses 257',
    q,
    d((o) => {
      o.riskClasses = range(257, (i) => `toy-k${pad(i, 3)}`);
    }),
    INV,
  );
  PA(
    'describe: runners unsorted',
    q,
    d((o) => {
      o.runners = RUNNERS().reverse();
    }),
    INV,
  );
  PA(
    'describe: runners duplicate runner',
    q,
    d((o) => {
      o.runners = [
        { runner: 'toy-runner', runnerVersion: 1 },
        { runner: 'toy-runner', runnerVersion: 2 },
      ];
    }),
    INV,
  );
  PA(
    'describe: runners 64',
    q,
    d((o) => {
      o.runners = range(64, (i) => ({ runner: `toy-r${pad(i, 2)}`, runnerVersion: 1 }));
    }),
    ACC,
  );
  PA(
    'describe: runners 65',
    q,
    d((o) => {
      o.runners = range(65, (i) => ({ runner: `toy-r${pad(i, 2)}`, runnerVersion: 1 }));
    }),
    INV,
  );
  PA(
    'describe: runner name upper case',
    q,
    d((o) => {
      o.runners = [{ runner: 'Toy-runner', runnerVersion: 1 }];
    }),
    INV,
  );
  PA(
    'describe: runnerVersion 0',
    q,
    d((o) => {
      o.runners = [{ runner: 'toy-runner', runnerVersion: 0 }];
    }),
    INV,
  );
  PA(
    'describe: runner entry without runnerVersion',
    q,
    d((o) => {
      o.runners = [{ runner: 'toy-runner' }];
    }),
    INV,
  );
  PA(
    'describe: runner entry with extra key',
    q,
    d((o) => {
      o.runners = [{ runner: 'toy-runner', runnerVersion: 1, toy: 1 }];
    }),
    INV,
  );
  PA(
    'describe: fixed draft not fixed',
    q,
    d((o) => {
      o.fixed[0].fixed = false;
    }),
    INV,
  );
  PA(
    'describe: fixed draft with unlisted test kind',
    q,
    d((o) => {
      o.testKinds = ['image'];
      o.runners = RUNNERS();
      o.fixed.push(fixedDraft('unit'));
    }),
    INV,
  );
  PA(
    'describe: fixed draft with unlisted runner',
    q,
    d((o) => {
      o.runners = [{ runner: 'toy-shot', runnerVersion: 2 }];
      o.fixed.push(fixedDraft('unit'));
    }),
    INV,
  );
  PA(
    'describe: fixed draft with unlisted risk class',
    q,
    d((o) => {
      o.fixed[0].risks = ['toy-safety'];
    }),
    INV,
  );
  PA(
    'describe: fixed draft with listed risk class',
    q,
    d((o) => {
      o.fixed[0].risks = ['toy-hazard'];
    }),
    ACC,
  );
  PA(
    'describe: fixed draft with runner and no runners listed',
    q,
    d((o) => {
      o.fixed.push(fixedDraft('unit'));
    }),
    INV,
  );
  PA(
    'describe: fixed draft carrying an id',
    q,
    d((o) => {
      o.fixed[0] = withId(fixedDraft('build'));
    }),
    INV,
  );
  PA(
    'describe: fixed draft with unsorted members',
    q,
    d((o) => {
      o.fixed[1].members = ['toy/b.ts', 'toy/a.ts'];
    }),
    INV,
  );
  PA(
    'describe: fixed test draft without members',
    q,
    d((o) => {
      o.runners = RUNNERS();
      o.fixed.push(
        fixedDraft('unit', (x) => {
          x.members = [];
          x.command.args = [];
        }),
      );
    }),
    INV,
  );
  PA(
    'describe: fixed build draft with a listed runner',
    q,
    d((o) => {
      o.runners = RUNNERS();
      o.fixed[0].runner = 'toy-runner';
    }),
    INV,
  );
  PA(
    'describe: fixed static draft needing capture',
    q,
    d((o) => {
      o.fixed[1].needs.capture = true;
    }),
    INV,
  );
  PA(
    'describe: fixed draft with an assignment argument',
    q,
    d((o) => {
      o.fixed[0].command.args = ['TOY=1'];
    }),
    INV,
  );
  PA(
    'describe: 1024 fixed drafts',
    q,
    d((o) => {
      o.fixed = range(1024, (i) =>
        fixedDraft('build', (x) => {
          x.command.args = [`--part=p${pad(i)}`];
        }),
      );
    }),
    ACC,
  );
  PA(
    'describe: 1025 fixed drafts',
    q,
    d((o) => {
      o.fixed = range(1025, (i) =>
        fixedDraft('build', (x) => {
          x.command.args = [`--part=p${pad(i)}`];
        }),
      );
    }),
    INV,
  );
  PA('describe: missing fixed', q, omit(OUT.describe(), 'fixed'), INV);
  PA('describe: missing riskClasses', q, omit(OUT.describe(), 'riskClasses'), INV);
  PA('describe: missing runners', q, omit(OUT.describe(), 'runners'), INV);
}

// --- layout
{
  const q = RQ.layout;
  const l = (edit) => out('layout', edit);
  PA(
    'layout: every path unmapped',
    q,
    l((o) => {
      for (const c of o.classes) c.class = null;
    }),
    ACC,
  );
  PA(
    'layout: missing last entry',
    q,
    l((o) => {
      o.classes.pop();
    }),
    INV,
  );
  PA(
    'layout: extra entry for an unrequested path',
    q,
    l((o) => {
      o.classes.push({ path: 'toy/d.ts', class: null });
    }),
    INV,
  );
  PA(
    'layout: two entries swapped',
    q,
    l((o) => {
      o.classes = [o.classes[1], o.classes[0], o.classes[2]];
    }),
    INV,
  );
  PA(
    'layout: unrequested path in place of a requested one',
    q,
    l((o) => {
      o.classes[2].path = 'toy/d.ts';
    }),
    INV,
  );
  PA(
    'layout: duplicate entry in place of the third',
    q,
    l((o) => {
      o.classes[2] = { ...o.classes[1] };
    }),
    INV,
  );
  PA(
    'layout: entry path differs in case',
    q,
    l((o) => {
      o.classes[0].path = 'toy/A.ts';
    }),
    INV,
  );
  PA(
    'layout: class upper case',
    q,
    l((o) => {
      o.classes[0].class = 'Toy-source';
    }),
    INV,
  );
  PA(
    'layout: class empty string',
    q,
    l((o) => {
      o.classes[0].class = '';
    }),
    INV,
  );
  PA(
    'layout: class of 64 characters',
    q,
    l((o) => {
      o.classes[0].class = `t${rep('o', 63)}`;
    }),
    ACC,
  );
  PA(
    'layout: class of 65 characters',
    q,
    l((o) => {
      o.classes[0].class = `t${rep('o', 64)}`;
    }),
    INV,
  );
  PA(
    'layout: entry without class',
    q,
    l((o) => {
      delete o.classes[0].class;
    }),
    INV,
  );
  PA(
    'layout: entry with extra key',
    q,
    l((o) => {
      o.classes[0].testKind = 'unit';
    }),
    INV,
  );
  PA('layout: classes null', q, { classes: null }, INV);
  PA('layout: classes missing', q, {}, INV);
  PA('layout: empty classes', q, { classes: [] }, INV);
  const q2 = layoutReq(['toy/\u{1F600}', 'toy/\uff5e']);
  PA(
    'layout: UTF-16 request order kept',
    q2,
    {
      classes: [
        { path: 'toy/\u{1F600}', class: null },
        { path: 'toy/\uff5e', class: null },
      ],
    },
    ACC,
  );
  PA(
    'layout: answer in code point order',
    q2,
    {
      classes: [
        { path: 'toy/\uff5e', class: null },
        { path: 'toy/\u{1F600}', class: null },
      ],
    },
    INV,
  );
  const q3 = layoutReq(['toy/a b.ts', 'toy/\u00fc.ts']);
  PA(
    'layout: paths with a space and a non-ASCII letter',
    q3,
    {
      classes: [
        { path: 'toy/a b.ts', class: 'toy-source' },
        { path: 'toy/\u00fc.ts', class: null },
      ],
    },
    ACC,
  );
  const q4 = layoutReq(PATHS32768);
  const c4 = PATHS32768.map((p) => ({ path: p, class: null }));
  PA('layout: 32768 entries', q4, { classes: c4 }, ACC);
  PA('layout: 32767 entries for 32768 paths', q4, { classes: c4.slice(0, -1) }, INV);
}

// --- affected
{
  const q = RQ.affected;
  const a = (edit) => out('affected', edit);
  PA('affected: empty lists', q, { tests: [], groups: [], unknown: [] }, ACC);
  PA(
    'affected: every changed path unknown',
    q,
    a((o) => {
      o.unknown = ['toy/a.test.ts', 'toy/a.ts', 'toy/c.ts'];
    }),
    ACC,
  );
  PA(
    'affected: tests and group members outside the changed paths',
    q,
    a((o) => {
      o.tests = [{ path: 'toy/z.test.ts', testKind: 'unit' }];
      o.groups[0].members = ['toy/z.test.ts'];
    }),
    ACC,
  );
  PA(
    'affected: groups not sorted by name',
    q,
    a((o) => {
      o.groups = [
        { group: 'toy-view', members: [] },
        { group: 'toy-core', members: ['toy/a.ts'] },
      ];
    }),
    ACC,
  );
  PA(
    'affected: group without members',
    q,
    a((o) => {
      o.groups[0].members = [];
    }),
    ACC,
  );
  PA(
    'affected: unknown not in changed',
    q,
    a((o) => {
      o.unknown = ['toy/d.ts'];
    }),
    INV,
  );
  PA(
    'affected: unknown unsorted',
    q,
    a((o) => {
      o.unknown = ['toy/c.ts', 'toy/a.ts'];
    }),
    INV,
  );
  PA(
    'affected: unknown duplicate',
    q,
    a((o) => {
      o.unknown = ['toy/c.ts', 'toy/c.ts'];
    }),
    INV,
  );
  PA(
    'affected: unknown with a parent segment',
    q,
    a((o) => {
      o.unknown = ['toy/../c.ts'];
    }),
    INV,
  );
  PA(
    'affected: unknown null',
    q,
    a((o) => {
      o.unknown = null;
    }),
    INV,
  );
  PA('affected: unknown missing', q, omit(OUT.affected(), 'unknown'), INV);
  PA(
    'affected: tests unsorted',
    q,
    a((o) => {
      o.tests = [
        { path: 'toy/a.ts', testKind: 'unit' },
        { path: 'toy/a.test.ts', testKind: 'unit' },
      ];
    }),
    INV,
  );
  PA(
    'affected: tests duplicate path',
    q,
    a((o) => {
      o.tests = [
        { path: 'toy/a.test.ts', testKind: 'unit' },
        { path: 'toy/a.test.ts', testKind: 'unit' },
      ];
    }),
    INV,
  );
  PA(
    'affected: tests duplicate path with two kinds',
    q,
    a((o) => {
      o.tests = [
        { path: 'toy/a.test.ts', testKind: 'image' },
        { path: 'toy/a.test.ts', testKind: 'unit' },
      ];
    }),
    INV,
  );
  PA(
    'affected: test kind upper case',
    q,
    a((o) => {
      o.tests[0].testKind = 'Unit';
    }),
    INV,
  );
  PA(
    'affected: test kind null',
    q,
    a((o) => {
      o.tests[0].testKind = null;
    }),
    INV,
  );
  PA(
    'affected: test path with a parent segment',
    q,
    a((o) => {
      o.tests[0].path = 'toy/../a.test.ts';
    }),
    INV,
  );
  PA(
    'affected: test entry with extra key',
    q,
    a((o) => {
      o.tests[0].runner = 'toy-runner';
    }),
    INV,
  );
  PA(
    'affected: groups duplicate name',
    q,
    a((o) => {
      o.groups.push({ group: 'toy-core', members: [] });
    }),
    INV,
  );
  PA(
    'affected: group members unsorted',
    q,
    a((o) => {
      o.groups[0].members = ['toy/a.ts', 'toy/a.test.ts'];
    }),
    INV,
  );
  PA(
    'affected: group members duplicate',
    q,
    a((o) => {
      o.groups[0].members = ['toy/a.ts', 'toy/a.ts'];
    }),
    INV,
  );
  PA(
    'affected: group name upper case',
    q,
    a((o) => {
      o.groups[0].group = 'Toy-core';
    }),
    INV,
  );
  PA(
    'affected: group entry with extra key',
    q,
    a((o) => {
      o.groups[0].fixed = true;
    }),
    INV,
  );
  PA('affected: tests missing', q, omit(OUT.affected(), 'tests'), INV);
  PA(
    'affected: 1024 groups',
    q,
    a((o) => {
      o.groups = range(1024, (i) => ({ group: `g${pad(i, 4)}`, members: [] }));
    }),
    ACC,
  );
  PA(
    'affected: 1025 groups',
    q,
    a((o) => {
      o.groups = range(1025, (i) => ({ group: `g${pad(i, 4)}`, members: [] }));
    }),
    INV,
  );
  const q0 = reqText('affected', { changed: [] });
  PA(
    'affected: empty changed request with an empty answer',
    q0,
    { tests: [], groups: [], unknown: [] },
    ACC,
  );
  PA(
    'affected: empty changed request with an unknown path',
    q0,
    { tests: [], groups: [], unknown: ['toy/a.ts'] },
    INV,
  );
  const qm = reqText('affected', { changed: M4096 });
  PA(
    'affected: group with 4096 members',
    qm,
    { tests: [], groups: [{ group: 'toy-core', members: M4096 }], unknown: [] },
    ACC,
  );
  PA(
    'affected: group with 4097 members',
    qm,
    {
      tests: [],
      groups: [{ group: 'toy-core', members: [...M4096, 'toy/m04096.ts'] }],
      unknown: [],
    },
    INV,
  );
  const qb = reqText('affected', { changed: PATHS32768 });
  const t32768 = PATHS32768.map((p) => ({ path: p, testKind: 'unit' }));
  PA('affected: 32768 tests', qb, { tests: t32768, groups: [], unknown: [] }, ACC);
  PA(
    'affected: 32769 tests',
    qb,
    { tests: [...t32768, { path: 'toy/p32768', testKind: 'unit' }], groups: [], unknown: [] },
    INV,
  );
  PA('affected: 32768 unknown paths', qb, { tests: [], groups: [], unknown: PATHS32768 }, ACC);
}

// --- steps
{
  const q = RQ.steps;
  const s = (edit) => out('steps', edit);
  PA('steps: empty answer', q, { steps: [] }, ACC);
  PA(
    'steps: all qualified',
    q,
    s((o) => {
      o.steps[2].qualification = QUAL();
    }),
    ACC,
  );
  PA(
    'steps: blocked with runner_unqualified',
    q,
    s((o) => {
      o.steps[0].qualification = BLOCK('runner_unqualified');
    }),
    ACC,
  );
  PA(
    'steps: blocked with window_required',
    q,
    s((o) => {
      o.steps[2].qualification = BLOCK('window_required');
    }),
    ACC,
  );
  PA(
    'steps: group not in the request',
    q,
    s((o) => {
      o.steps[0].group = 'toy-other';
    }),
    INV,
  );
  PA(
    'steps: group name upper case',
    q,
    s((o) => {
      o.steps[0].group = 'Toy-core';
    }),
    INV,
  );
  PA(
    'steps: blocked with reason null',
    q,
    s((o) => {
      o.steps[0].qualification = BLOCK(null);
    }),
    INV,
  );
  PA(
    'steps: qualified with a reason',
    q,
    s((o) => {
      o.steps[0].qualification = { outcome: 'qualified', reason: 'runner_unqualified' };
    }),
    INV,
  );
  PA(
    'steps: blocked with not_listable',
    q,
    s((o) => {
      o.steps[0].qualification = BLOCK('not_listable');
    }),
    INV,
  );
  PA(
    'steps: blocked with unavailable',
    q,
    s((o) => {
      o.steps[0].qualification = BLOCK('unavailable');
    }),
    INV,
  );
  PA(
    'steps: outcome unqualified',
    q,
    s((o) => {
      o.steps[0].qualification = { outcome: 'unqualified', reason: null };
    }),
    INV,
  );
  PA(
    'steps: qualification without reason',
    q,
    s((o) => {
      o.steps[0].qualification = { outcome: 'qualified' };
    }),
    INV,
  );
  PA(
    'steps: qualification null',
    q,
    s((o) => {
      o.steps[0].qualification = null;
    }),
    INV,
  );
  PA(
    'steps: draft carrying an id',
    q,
    s((o) => {
      o.steps[0].step = withId(draft('unit'));
    }),
    INV,
  );
  PA(
    'steps: draft members unsorted',
    q,
    s((o) => {
      o.steps[1].step.members = ['toy/b.ts', 'toy/a.ts'];
    }),
    INV,
  );
  PA(
    'steps: test draft without runner',
    q,
    s((o) => {
      o.steps[0].step.runner = null;
    }),
    INV,
  );
  PA(
    'steps: build draft with testKind',
    q,
    s((o) => {
      o.steps[1].step = draft('build', (x) => {
        x.testKind = 'unit';
      });
    }),
    INV,
  );
  PA(
    'steps: static draft needing capture',
    q,
    s((o) => {
      o.steps[1].step.needs.capture = true;
    }),
    INV,
  );
  PA(
    'steps: draft with an assignment argument',
    q,
    s((o) => {
      o.steps[0].step.command.args = ['TOY=1'];
    }),
    INV,
  );
  PA(
    'steps: draft with an absolute path argument',
    q,
    s((o) => {
      o.steps[0].step.command.args = ['/toy-abs/a'];
    }),
    INV,
  );
  PA(
    'steps: draft label upper case',
    q,
    s((o) => {
      o.steps[0].step.label = 'Toy-unit';
    }),
    INV,
  );
  PA(
    'steps: draft inputs unsorted',
    q,
    s((o) => {
      o.steps[1].step.inputs = ['toy/b.ts', 'toy/a.ts'];
    }),
    INV,
  );
  PA(
    'steps: draft without needs',
    q,
    s((o) => {
      delete o.steps[0].step.needs;
    }),
    INV,
  );
  PA(
    'steps: entry with extra key',
    q,
    s((o) => {
      o.steps[0].fixed = true;
    }),
    INV,
  );
  PA(
    'steps: entry without qualification',
    q,
    s((o) => {
      delete o.steps[0].qualification;
    }),
    INV,
  );
  PA(
    'steps: entry without group',
    q,
    s((o) => {
      delete o.steps[0].group;
    }),
    INV,
  );
  PA(
    'steps: entry without listing',
    q,
    s((o) => {
      delete o.steps[1].listing;
    }),
    INV,
  );
  PA(
    'steps: draft member outside its group',
    q,
    s((o) => {
      o.steps[0].step.members = ['toy/z.test.ts'];
      o.steps[0].step.command.args = ['--reporter=junit', 'toy/z.test.ts'];
    }),
    INV,
  );
  PA(
    'steps: image draft proposed for the core group',
    q,
    s((o) => {
      o.steps[2].group = 'toy-core';
    }),
    INV,
  );
  PA(
    'steps: build draft without members proposed for a group',
    q,
    s((o) => {
      o.steps.push({
        group: 'toy-view',
        step: draft('build'),
        qualification: QUAL(),
        listing: null,
        report: null,
      });
    }),
    ACC,
  );
  PA(
    'steps: every listing null',
    q,
    s((o) => {
      o.steps[0].listing = null;
    }),
    ACC,
  );
  PA(
    'steps: listing in a folder',
    q,
    s((o) => {
      o.steps[0].listing.cwd = 'toy';
    }),
    ACC,
  );
  PA(
    'steps: listing without arguments',
    q,
    s((o) => {
      o.steps[0].listing.args = [];
    }),
    ACC,
  );
  PA(
    'steps: listing with 1024 arguments',
    q,
    s((o) => {
      o.steps[0].listing.args = range(1024, () => '--list');
    }),
    ACC,
  );
  PA(
    'steps: listing with 1025 arguments',
    q,
    s((o) => {
      o.steps[0].listing.args = range(1025, () => '--list');
    }),
    INV,
  );
  PA(
    'steps: blocked step that carries a listing',
    q,
    s((o) => {
      o.steps[0].qualification = BLOCK('runner_unqualified');
    }),
    ACC,
  );
  PA(
    'steps: listing tool upper case',
    q,
    s((o) => {
      o.steps[0].listing.tool = 'Toy-tool';
    }),
    INV,
  );
  PA(
    'steps: listing without tool',
    q,
    s((o) => {
      delete o.steps[0].listing.tool;
    }),
    INV,
  );
  PA(
    'steps: listing with an assignment argument',
    q,
    s((o) => {
      o.steps[0].listing.args = ['TOY=1'];
    }),
    INV,
  );
  PA(
    'steps: listing with an absolute path argument',
    q,
    s((o) => {
      o.steps[0].listing.args = ['/toy-abs/a'];
    }),
    INV,
  );
  PA(
    'steps: listing with a response file argument',
    q,
    s((o) => {
      o.steps[0].listing.args = ['@toy-list.txt'];
    }),
    INV,
  );
  PA(
    'steps: listing with a parent path argument',
    q,
    s((o) => {
      o.steps[0].listing.args = ['--out=../list.json'];
    }),
    INV,
  );
  PA(
    'steps: listing working folder with trailing slash',
    q,
    s((o) => {
      o.steps[0].listing.cwd = 'toy/';
    }),
    INV,
  );
  PA(
    'steps: listing report absolute',
    q,
    s((o) => {
      o.steps[0].listing.report = '/toy-out/list.json';
    }),
    INV,
  );
  PA(
    'steps: listing report is a folder',
    q,
    s((o) => {
      o.steps[0].listing.report = 'toy-out/';
    }),
    INV,
  );
  PA(
    'steps: listing report null',
    q,
    s((o) => {
      o.steps[0].listing.report = null;
    }),
    INV,
  );
  PA(
    'steps: listing without report',
    q,
    s((o) => {
      delete o.steps[0].listing.report;
    }),
    INV,
  );
  PA(
    'steps: listing with extra key',
    q,
    s((o) => {
      o.steps[0].listing.env = [];
    }),
    INV,
  );
  PA(
    'steps: listing as empty object',
    q,
    s((o) => {
      o.steps[0].listing = {};
    }),
    INV,
  );
  PA(
    'steps: listing as a command line string',
    q,
    s((o) => {
      o.steps[0].listing = 'toy-tool --list';
    }),
    INV,
  );
  const qOwn = reqText('steps', { groups: [{ group: 'toy-core', members: ['toy/a(1).test.ts'] }] });
  const ownEntry = (listingArgs) => ({
    steps: [
      {
        group: 'toy-core',
        step: draft('unit', (x) => {
          x.members = ['toy/a(1).test.ts'];
          x.command.args = ['toy/a(1).test.ts'];
        }),
        qualification: QUAL(),
        listing: {
          tool: 'toy-tool',
          args: listingArgs,
          cwd: '.',
          report: 'toy-out/list.json',
          stdout: false,
        },
        report: REPORT(),
      },
    ],
  });
  PA(
    'steps: listing argument is an own member with parentheses',
    qOwn,
    ownEntry(['--list', 'toy/a(1).test.ts']),
    ACC,
  );
  PA(
    'steps: listing argument with parentheses that is no own path',
    qOwn,
    ownEntry(['--list', 'toy/b(2).test.ts']),
    INV,
  );
  // listing stdout
  PA(
    'steps: listing writing to stdout',
    q,
    s((o) => {
      o.steps[0].listing.stdout = true;
    }),
    ACC,
  );
  PA(
    'steps: listing to stdout saved outside the outputs',
    q,
    s((o) => {
      o.steps[0].listing.stdout = true;
      o.steps[0].listing.report = 'toy-lists/list.json';
    }),
    ACC,
  );
  PA(
    'steps: listing file report outside the outputs',
    q,
    s((o) => {
      o.steps[0].listing.report = 'toy-lists/list.json';
    }),
    ACC,
  );
  PA(
    'steps: listing without stdout',
    q,
    s((o) => {
      delete o.steps[0].listing.stdout;
    }),
    INV,
  );
  PA(
    'steps: listing stdout as string',
    q,
    s((o) => {
      o.steps[0].listing.stdout = 'true';
    }),
    INV,
  );
  PA(
    'steps: listing stdout null',
    q,
    s((o) => {
      o.steps[0].listing.stdout = null;
    }),
    INV,
  );
  // step report source
  const r0 = (edit) => s((o) => edit(o.steps[0]));
  PA(
    'steps: report file inside an output folder',
    q,
    r0((e) => {
      e.report = REPORT('toy-out/report.xml');
    }),
    ACC,
  );
  PA(
    'steps: report file in a subfolder of an output folder',
    q,
    r0((e) => {
      e.report = REPORT('toy-out/sub/report.xml');
    }),
    ACC,
  );
  PA(
    'steps: report file equal to an output file',
    q,
    r0((e) => {
      e.step.outputs = ['toy-out/report.xml'];
      e.report = REPORT('toy-out/report.xml');
    }),
    ACC,
  );
  PA(
    'steps: report file equal to one of two outputs',
    q,
    r0((e) => {
      e.step.outputs = ['toy-cov/', 'toy-out/report.xml'];
      e.report = REPORT('toy-out/report.xml');
    }),
    ACC,
  );
  PA(
    'steps: report from stdout saved outside the outputs',
    q,
    r0((e) => {
      e.report = REPORT('toy-reports/unit.xml', true);
    }),
    ACC,
  );
  PA(
    'steps: report from stdout for a step without outputs',
    q,
    r0((e) => {
      e.step.outputs = [];
      e.report = REPORT('toy-reports/unit.xml', true);
    }),
    ACC,
  );
  PA(
    'steps: static step with a stdout report',
    q,
    s((o) => {
      o.steps[1].report = REPORT('toy-reports/lint.txt', true);
    }),
    ACC,
  );
  PA(
    'steps: build step with a report file in its outputs',
    q,
    s((o) => {
      o.steps.push({
        group: 'toy-view',
        step: draft('build'),
        qualification: QUAL(),
        listing: null,
        report: REPORT('toy-out/build.json'),
      });
    }),
    ACC,
  );
  PA(
    'steps: test step without report',
    q,
    r0((e) => {
      e.report = null;
    }),
    INV,
  );
  PA(
    'steps: blocked test step without report',
    q,
    s((o) => {
      o.steps[2].report = null;
    }),
    INV,
  );
  PA(
    'steps: entry without report',
    q,
    r0((e) => {
      delete e.report;
    }),
    INV,
  );
  PA(
    'steps: report file outside the outputs',
    q,
    r0((e) => {
      e.report = REPORT('toy-other/report.xml');
    }),
    INV,
  );
  PA(
    'steps: report file beside an output folder with the same prefix',
    q,
    r0((e) => {
      e.report = REPORT('toy-out2/report.xml');
    }),
    INV,
  );
  PA(
    'steps: report file below an output without trailing slash',
    q,
    r0((e) => {
      e.step.outputs = ['toy-out'];
      e.report = REPORT('toy-out/report.xml');
    }),
    INV,
  );
  PA(
    'steps: report file in the inputs but not the outputs',
    q,
    r0((e) => {
      e.report = REPORT('toy/report.xml');
    }),
    INV,
  );
  PA(
    'steps: report file for a step without outputs',
    q,
    r0((e) => {
      e.step.outputs = [];
      e.report = REPORT('toy-out/report.xml');
    }),
    INV,
  );
  PA(
    'steps: static step with a report file and no outputs',
    q,
    s((o) => {
      o.steps[1].report = REPORT('toy-out/lint.txt');
    }),
    INV,
  );
  PA(
    'steps: report path is the output folder itself',
    q,
    r0((e) => {
      e.report = REPORT('toy-out/');
    }),
    INV,
  );
  PA(
    'steps: report path absolute',
    q,
    r0((e) => {
      e.report = REPORT('/toy-out/report.xml', true);
    }),
    INV,
  );
  PA(
    'steps: report path with a parent segment',
    q,
    r0((e) => {
      e.report = REPORT('toy-out/../report.xml', true);
    }),
    INV,
  );
  PA(
    'steps: report path null',
    q,
    r0((e) => {
      e.report = { path: null, stdout: true };
    }),
    INV,
  );
  PA(
    'steps: report without path',
    q,
    r0((e) => {
      e.report = { stdout: true };
    }),
    INV,
  );
  PA(
    'steps: report without stdout',
    q,
    r0((e) => {
      e.report = { path: 'toy-out/report.xml' };
    }),
    INV,
  );
  PA(
    'steps: report stdout as string',
    q,
    r0((e) => {
      e.report = { path: 'toy-out/report.xml', stdout: 'false' };
    }),
    INV,
  );
  PA(
    'steps: report with extra key',
    q,
    r0((e) => {
      e.report = { ...REPORT(), format: 'junit' };
    }),
    INV,
  );
  PA(
    'steps: report as a path string',
    q,
    r0((e) => {
      e.report = 'toy-out/report.xml';
    }),
    INV,
  );
  PA(
    'steps: report as empty object',
    q,
    r0((e) => {
      e.report = {};
    }),
    INV,
  );
  const many = (n) => ({
    steps: range(n, (i) => ({
      group: 'toy-core',
      step: draft('unit', (x) => {
        x.command.args = ['--reporter=junit', `--shard=${i}`];
      }),
      qualification: QUAL(),
      listing: null,
      report: REPORT(),
    })),
  });
  PA('steps: 4096 entries', q, many(4096), ACC);
  PA('steps: 4097 entries', q, many(4097), INV);
}

// --- inventory
{
  const q = RQ.inventory;
  const v = (edit) => out('inventory', edit);
  PA(
    'inventory: second step failed',
    q,
    v((o) => {
      o.steps[1].outcome = 'failed';
    }),
    ACC,
  );
  PA(
    'inventory: listing of the first step failed',
    q,
    v((o) => {
      o.steps[0] = { step: UNIT.id, outcome: 'failed', files: null };
    }),
    ACC,
  );
  PA(
    'inventory: not_listable despite a listing report',
    q,
    v((o) => {
      o.steps[0] = { step: UNIT.id, outcome: 'not_listable', files: null };
    }),
    ACC,
  );
  PA(
    'inventory: listed with no files',
    q,
    v((o) => {
      o.steps[0].files = [];
    }),
    ACC,
  );
  PA(
    'inventory: listed without a listing report',
    q,
    v((o) => {
      o.steps[1] = {
        step: IMAGE.id,
        outcome: 'listed',
        files: [{ path: 'toy/view.spec.ts', testKind: 'image', cases: 1 }],
      };
    }),
    INV,
  );
  PA(
    'inventory: listed empty without a listing report',
    q,
    v((o) => {
      o.steps[1] = { step: IMAGE.id, outcome: 'listed', files: [] };
    }),
    INV,
  );
  PA(
    'inventory: listed file that is no member of the step',
    q,
    v((o) => {
      o.steps[0].files[0].path = 'toy/z.test.ts';
    }),
    INV,
  );
  PA(
    'inventory: listed file of another test kind',
    q,
    v((o) => {
      o.steps[0].files[0].testKind = 'image';
    }),
    INV,
  );
  PA(
    'inventory: listed with files null',
    q,
    v((o) => {
      o.steps[0].files = null;
    }),
    INV,
  );
  PA(
    'inventory: not_listable with an empty file list',
    q,
    v((o) => {
      o.steps[1].files = [];
    }),
    INV,
  );
  PA(
    'inventory: failed with files',
    q,
    v((o) => {
      o.steps[0].outcome = 'failed';
    }),
    INV,
  );
  PA(
    'inventory: outcome tool_failed',
    q,
    v((o) => {
      o.steps[1].outcome = 'tool_failed';
    }),
    INV,
  );
  PA(
    'inventory: outcome unavailable',
    q,
    v((o) => {
      o.steps[1].outcome = 'unavailable';
    }),
    INV,
  );
  PA(
    'inventory: outcome null',
    q,
    v((o) => {
      o.steps[1].outcome = null;
    }),
    INV,
  );
  PA(
    'inventory: entry without outcome',
    q,
    v((o) => {
      delete o.steps[1].outcome;
    }),
    INV,
  );
  PA(
    'inventory: entry with a reason field',
    q,
    v((o) => {
      o.steps[1].reason = 'not_listable';
    }),
    INV,
  );
  PA(
    'inventory: entry in the reason form',
    q,
    v((o) => {
      o.steps[1] = { step: IMAGE.id, files: null, reason: 'not_listable' };
    }),
    INV,
  );
  PA(
    'inventory: file with zero cases',
    q,
    v((o) => {
      o.steps[0].files[0].cases = 0;
    }),
    ACC,
  );
  PA(
    'inventory: cases 2^53 - 1',
    q,
    v((o) => {
      o.steps[0].files[0].cases = MAX_COUNT;
    }),
    ACC,
  );
  PA(
    'inventory: cases 2.0 read as 2',
    q,
    v((o) => {
      o.steps[0].files[0].cases = raw('2.0');
    }),
    ACC,
  );
  PA(
    'inventory: cases 9.007199254740991e15 read exactly',
    q,
    v((o) => {
      o.steps[0].files[0].cases = raw('9.007199254740991e15');
    }),
    ACC,
  );
  PA(
    'inventory: cases 2^53',
    q,
    v((o) => {
      o.steps[0].files[0].cases = raw('9007199254740992');
    }),
    INV,
  );
  PA(
    'inventory: cases 9007199254740993',
    q,
    v((o) => {
      o.steps[0].files[0].cases = raw('9007199254740993');
    }),
    INV,
  );
  PA(
    'inventory: cases 3.0000000000000001',
    q,
    v((o) => {
      o.steps[0].files[0].cases = raw('3.0000000000000001');
    }),
    INV,
  );
  PA(
    'inventory: cases -1',
    q,
    v((o) => {
      o.steps[0].files[0].cases = -1;
    }),
    INV,
  );
  PA(
    'inventory: cases 1.5',
    q,
    v((o) => {
      o.steps[0].files[0].cases = raw('1.5');
    }),
    INV,
  );
  PA(
    'inventory: cases as string',
    q,
    v((o) => {
      o.steps[0].files[0].cases = '3';
    }),
    INV,
  );
  PA(
    'inventory: cases null',
    q,
    v((o) => {
      o.steps[0].files[0].cases = null;
    }),
    INV,
  );
  PA(
    'inventory: outcome runner_unqualified',
    q,
    v((o) => {
      o.steps[1].outcome = 'runner_unqualified';
    }),
    INV,
  );
  PA(
    'inventory: missing entry for the second step',
    q,
    v((o) => {
      o.steps.pop();
    }),
    INV,
  );
  PA(
    'inventory: extra entry repeating the first step',
    q,
    v((o) => {
      o.steps.push({ ...o.steps[0] });
    }),
    INV,
  );
  PA(
    'inventory: entries in reverse order',
    q,
    v((o) => {
      o.steps.reverse();
    }),
    INV,
  );
  PA(
    'inventory: step id not in the request',
    q,
    v((o) => {
      o.steps[1].step = dig('a');
    }),
    INV,
  );
  PA(
    'inventory: step id upper case',
    q,
    v((o) => {
      o.steps[0].step = UNIT.id.toUpperCase();
    }),
    INV,
  );
  PA(
    'inventory: step body instead of its id',
    q,
    v((o) => {
      o.steps[0].step = UNIT;
    }),
    INV,
  );
  PA(
    'inventory: entry without files',
    q,
    v((o) => {
      delete o.steps[1].files;
    }),
    INV,
  );
  PA(
    'inventory: entry with extra key',
    q,
    v((o) => {
      o.steps[0].group = 'toy-core';
    }),
    INV,
  );
  PA(
    'inventory: file testKind upper case',
    q,
    v((o) => {
      o.steps[0].files[0].testKind = 'Unit';
    }),
    INV,
  );
  PA(
    'inventory: file without cases',
    q,
    v((o) => {
      delete o.steps[0].files[0].cases;
    }),
    INV,
  );
  PA(
    'inventory: file with extra key failed',
    q,
    v((o) => {
      o.steps[0].files[0].failed = 0;
    }),
    INV,
  );
  PA(
    'inventory: file path with a parent segment',
    q,
    v((o) => {
      o.steps[0].files[0].path = 'toy/../a.test.ts';
    }),
    INV,
  );
  const q2 = invReq([UNIT2], undefined, [listingReport(UNIT2)]);
  const two = (files) => ({ steps: [{ step: UNIT2.id, outcome: 'listed', files }] });
  PA(
    'inventory: two files sorted',
    q2,
    two([
      { path: 'toy/a.test.ts', testKind: 'unit', cases: 1 },
      { path: 'toy/b.test.ts', testKind: 'unit', cases: 2 },
    ]),
    ACC,
  );
  PA(
    'inventory: files unsorted',
    q2,
    two([
      { path: 'toy/b.test.ts', testKind: 'unit', cases: 2 },
      { path: 'toy/a.test.ts', testKind: 'unit', cases: 1 },
    ]),
    INV,
  );
  PA(
    'inventory: files duplicate path',
    q2,
    two([
      { path: 'toy/a.test.ts', testKind: 'unit', cases: 1 },
      { path: 'toy/a.test.ts', testKind: 'unit', cases: 2 },
    ]),
    INV,
  );
  PA(
    'inventory: single step answered with two entries',
    q2,
    {
      steps: [
        { step: UNIT2.id, outcome: 'failed', files: null },
        { step: UNIT2.id, outcome: 'failed', files: null },
      ],
    },
    INV,
  );
  const q3 = invReq([IMAGE, UNIT], undefined, [listingReport(UNIT)]);
  const eImage = { step: IMAGE.id, outcome: 'not_listable', files: null };
  const eUnit = {
    step: UNIT.id,
    outcome: 'listed',
    files: [{ path: 'toy/a.test.ts', testKind: 'unit', cases: 3 }],
  };
  PA(
    'inventory: entries follow the order of a second request',
    q3,
    { steps: [eImage, eUnit] },
    ACC,
  );
  PA(
    'inventory: entries in the first request order for the second request',
    q3,
    { steps: [eUnit, eImage] },
    INV,
  );
  const q4 = invReq([UNIT], undefined, []);
  PA(
    'inventory: no listing reports, step not listable',
    q4,
    { steps: [{ step: UNIT.id, outcome: 'not_listable', files: null }] },
    ACC,
  );
  PA(
    'inventory: no listing reports, step listed',
    q4,
    {
      steps: [
        {
          step: UNIT.id,
          outcome: 'listed',
          files: [{ path: 'toy/a.test.ts', testKind: 'unit', cases: 3 }],
        },
      ],
    },
    INV,
  );
  const q5 = invReq([UNIT, IMAGE], undefined, [
    listingReport(UNIT),
    listingReport(IMAGE, 'toy-shots/list.json'),
  ]);
  PA(
    'inventory: both steps listed with their reports',
    q5,
    {
      steps: [
        eUnit,
        {
          step: IMAGE.id,
          outcome: 'listed',
          files: [{ path: 'toy/view.spec.ts', testKind: 'image', cases: 2 }],
        },
      ],
    },
    ACC,
  );
  const qb = invReq([BIG], undefined, [listingReport(BIG)]);
  const f4096 = BIG.members.map((p) => ({ path: p, testKind: 'unit', cases: 1 }));
  PA(
    'inventory: 4096 files',
    qb,
    { steps: [{ step: BIG.id, outcome: 'listed', files: f4096 }] },
    ACC,
  );
  PA(
    'inventory: 4097 files',
    qb,
    {
      steps: [
        {
          step: BIG.id,
          outcome: 'listed',
          files: [...f4096, { path: 'toy/t04096.test.ts', testKind: 'unit', cases: 1 }],
        },
      ],
    },
    INV,
  );
}

// --- evidence
{
  const q = RQ.evidence;
  const e = (edit) => out('evidence', edit);
  PA(
    'evidence: zero cases and no files',
    q,
    e((o) => {
      o.cases = { total: 0, passed: 0, failed: 0, skipped: 0 };
      o.files = [];
    }),
    ACC,
  );
  PA(
    'evidence: file failed equals its cases',
    q,
    e((o) => {
      o.cases = { total: 5, passed: 2, failed: 3, skipped: 0 };
      o.files[0].failed = 3;
    }),
    ACC,
  );
  PA(
    'evidence: fingerprint without images',
    q,
    e((o) => {
      o.fingerprint = dig('f');
    }),
    ACC,
  );
  PA(
    'evidence: answer for a request with exit null',
    evReq(UNIT2, 'toy-out/report.xml', null),
    e(),
    ACC,
  );
  PA(
    'evidence: cases at 2^53 - 1',
    q,
    e((o) => {
      o.cases = { total: MAX_COUNT, passed: MAX_COUNT - 1, failed: 1, skipped: 0 };
      o.files = [
        { path: 'toy/a.test.ts', testKind: 'unit', cases: MAX_COUNT - 2, failed: 1 },
        { path: 'toy/b.test.ts', testKind: 'unit', cases: 2, failed: 0 },
      ];
    }),
    ACC,
  );
  PA(
    'evidence: step id of another step',
    q,
    e((o) => {
      o.step = UNIT.id;
    }),
    INV,
  );
  PA(
    'evidence: step id not of the request',
    q,
    e((o) => {
      o.step = dig('a');
    }),
    INV,
  );
  PA(
    'evidence: step id upper case',
    q,
    e((o) => {
      o.step = UNIT2.id.toUpperCase();
    }),
    INV,
  );
  PA(
    'evidence: step body instead of its id',
    q,
    e((o) => {
      o.step = UNIT2;
    }),
    INV,
  );
  PA(
    'evidence: cases do not add up',
    q,
    e((o) => {
      o.cases.skipped = 2;
    }),
    INV,
  );
  PA(
    'evidence: file cases do not sum to total',
    q,
    e((o) => {
      o.files[1].cases = 3;
    }),
    INV,
  );
  PA(
    'evidence: file failed does not sum to failed',
    q,
    e((o) => {
      o.files[1].failed = 1;
    }),
    INV,
  );
  PA(
    'evidence: file failed above its cases',
    q,
    e((o) => {
      o.cases = { total: 4, passed: 1, failed: 2, skipped: 1 };
      o.files = [
        { path: 'toy/a.test.ts', testKind: 'unit', cases: 1, failed: 2 },
        { path: 'toy/b.test.ts', testKind: 'unit', cases: 3, failed: 0 },
      ];
    }),
    INV,
  );
  PA(
    'evidence: cases but no files',
    q,
    e((o) => {
      o.files = [];
    }),
    INV,
  );
  PA(
    'evidence: files unsorted',
    q,
    e((o) => {
      o.files.reverse();
    }),
    INV,
  );
  PA(
    'evidence: files duplicate path',
    q,
    e((o) => {
      o.files[1].path = 'toy/a.test.ts';
    }),
    INV,
  );
  PA(
    'evidence: file testKind upper case',
    q,
    e((o) => {
      o.files[0].testKind = 'Unit';
    }),
    INV,
  );
  PA(
    'evidence: file that is no member of the step',
    q,
    e((o) => {
      o.files[1].path = 'toy/c.test.ts';
    }),
    INV,
  );
  PA(
    'evidence: file of another test kind',
    q,
    e((o) => {
      o.files[1].testKind = 'image';
    }),
    INV,
  );
  PA(
    'evidence: answer for a step with one of two members',
    q,
    e((o) => {
      o.cases = { total: 3, passed: 2, failed: 1, skipped: 0 };
      o.files = [o.files[0]];
    }),
    ACC,
  );
  PA(
    'evidence: file failed negative',
    q,
    e((o) => {
      o.files[0].failed = -1;
      o.files[1].failed = 2;
    }),
    INV,
  );
  PA(
    'evidence: file path absolute',
    q,
    e((o) => {
      o.files[0].path = '/toy/a.test.ts';
    }),
    INV,
  );
  PA(
    'evidence: file with extra key',
    q,
    e((o) => {
      o.files[0].skipped = 0;
    }),
    INV,
  );
  PA(
    'evidence: file without failed',
    q,
    e((o) => {
      delete o.files[0].failed;
    }),
    INV,
  );
  PA(
    'evidence: cases without skipped',
    q,
    e((o) => {
      delete o.cases.skipped;
    }),
    INV,
  );
  PA(
    'evidence: cases total 2^53',
    q,
    e((o) => {
      o.cases = {
        total: raw('9007199254740992'),
        passed: raw('9007199254740991'),
        failed: 1,
        skipped: 0,
      };
      o.files = [
        { path: 'toy/a.test.ts', testKind: 'unit', cases: raw('9007199254740990'), failed: 1 },
        { path: 'toy/b.test.ts', testKind: 'unit', cases: 2, failed: 0 },
      ];
    }),
    INV,
  );
  PA(
    'evidence: fingerprint of 63 digits',
    q,
    e((o) => {
      o.fingerprint = rep('f', 63);
    }),
    INV,
  );
  PA(
    'evidence: fingerprint upper case',
    q,
    e((o) => {
      o.fingerprint = dig('F');
    }),
    INV,
  );
  PA('evidence: images missing', q, omit(OUT.evidence(), 'images'), INV);
  PA('evidence: fingerprint missing', q, omit(OUT.evidence(), 'fingerprint'), INV);
  PA(
    'evidence: images null',
    q,
    e((o) => {
      o.images = null;
    }),
    INV,
  );
  PA(
    'evidence: images for a step that needs no capture',
    q,
    e((o) => {
      o.fingerprint = dig('f');
      o.images = [{ case: dig('1'), capture: dig('2') }];
    }),
    INV,
  );
  const qi = RQ_EV_IMAGE;
  const im = (edit) => {
    const o = {
      step: IMAGE.id,
      cases: { total: 2, passed: 2, failed: 0, skipped: 0 },
      files: [{ path: 'toy/view.spec.ts', testKind: 'image', cases: 2, failed: 0 }],
      fingerprint: dig('f'),
      images: [
        { case: dig('1'), capture: dig('2') },
        { case: dig('3'), capture: dig('4') },
      ],
    };
    if (edit) edit(o);
    return o;
  };
  PA('evidence: images with a fingerprint for a capture step', qi, im(), ACC);
  PA(
    'evidence: images not sorted by case',
    qi,
    im((o) => {
      o.images.reverse();
    }),
    ACC,
  );
  PA(
    'evidence: capture step without images',
    qi,
    im((o) => {
      o.images = [];
    }),
    ACC,
  );
  PA(
    'evidence: capture step without fingerprint or images',
    qi,
    im((o) => {
      o.images = [];
      o.fingerprint = null;
    }),
    ACC,
  );
  PA(
    'evidence: images without a fingerprint',
    qi,
    im((o) => {
      o.fingerprint = null;
    }),
    INV,
  );
  PA(
    'evidence: images duplicate case',
    qi,
    im((o) => {
      o.images[1].case = dig('1');
    }),
    INV,
  );
  PA(
    'evidence: image case upper case',
    qi,
    im((o) => {
      o.images[0].case = dig('A');
    }),
    INV,
  );
  PA(
    'evidence: image without capture',
    qi,
    im((o) => {
      delete o.images[0].capture;
    }),
    INV,
  );
  PA(
    'evidence: image with extra key',
    qi,
    im((o) => {
      o.images[0].path = 'toy/view.png';
    }),
    INV,
  );
  const caseDig = (i) => `${rep('e', 59)}${pad(i)}`;
  PA(
    'evidence: 4096 images',
    qi,
    im((o) => {
      o.images = range(4096, (i) => ({ case: caseDig(i), capture: dig('2') }));
    }),
    ACC,
  );
  PA(
    'evidence: 4097 images',
    qi,
    im((o) => {
      o.images = range(4097, (i) => ({ case: caseDig(i), capture: dig('2') }));
    }),
    INV,
  );
  const qb = evReq(BIG, 'toy-out/report.xml', 0);
  const fb = BIG.members.map((p) => ({ path: p, testKind: 'unit', cases: 1, failed: 0 }));
  const big = (files, total) => ({
    step: BIG.id,
    cases: { total, passed: total, failed: 0, skipped: 0 },
    files,
    fingerprint: null,
    images: [],
  });
  PA('evidence: 4096 files', qb, big(fb, 4096), ACC);
  PA(
    'evidence: 4097 files',
    qb,
    big([...fb, { path: 'toy/t04096.test.ts', testKind: 'unit', cases: 1, failed: 0 }], 4097),
    INV,
  );
}

// ---------------------------------------------------------------------------------------------
// Verify results

const results = [];
const V = (name, text, expect) => results.push({ name, text, expect });
const RES = () => ({
  schemaVersion: 1,
  kind: 'verify-result',
  run: dig('c'),
  verdict: 'passed',
  reason: null,
  mode: 'observing',
  gateValid: true,
  candidate: oid('a'),
  tree: oid('b'),
  base: oid('c'),
  timing: { startedAt: '2026-12-04T10:00:00Z', endedAt: '2026-12-04T10:05:00.5Z' },
  counts: { obligations: 3, fresh: 2, reused: 1, passed: 3, failed: 0, blocked: 0, cases: 12 },
  plan: { basePlan: dig('d'), scaffold: dig('e'), approval: dig('f'), bound: true },
});
const resObj = (edit) => {
  const o = RES();
  if (edit) edit(o);
  return o;
};
const res = (edit, space) => jtext(resObj(edit), space);
const ZERO = () => ({
  obligations: 0,
  fresh: 0,
  reused: 0,
  passed: 0,
  failed: 0,
  blocked: 0,
  cases: null,
});
const UNBOUND = () => ({ basePlan: null, scaffold: null, approval: null, bound: false });
const failedEdit = (o) => {
  o.verdict = 'failed';
  o.reason = 'red_evidence';
  o.counts = { obligations: 3, fresh: 2, reused: 0, passed: 1, failed: 1, blocked: 1, cases: 7 };
};
const blockedEdit = (reason) => (o) => {
  o.verdict = 'blocked';
  o.reason = reason;
  if (reason === 'unbound_plan' || reason === 'stale_plan') {
    o.counts = ZERO();
    o.plan = UNBOUND();
    o.gateValid = null;
  } else {
    o.counts = { obligations: 2, fresh: 1, reused: 0, passed: 1, failed: 0, blocked: 1, cases: 4 };
  }
};
const BLOCKED_REASONS = [
  'unbound_plan',
  'stale_plan',
  'uncovered',
  'selection_unknown',
  'runner_unqualified',
  'no_results',
  'inventory_missing',
  'growth_unapproved',
  'window_missing',
  'interrupted',
  'adapter_refused',
];

// --- valid results
V('valid: passed', res(), ACC);
V('valid: failed', res(failedEdit), ACC);
for (const r of BLOCKED_REASONS) V(`valid: blocked with ${r}`, res(blockedEdit(r)), ACC);
V(
  'valid: passed with 64-digit object IDs',
  res((o) => {
    o.candidate = oid('a', 64);
    o.tree = oid('b', 64);
    o.base = oid('c', 64);
  }),
  ACC,
);
V(
  'valid: passed in mode required with gateValid false',
  res((o) => {
    o.mode = 'required';
    o.gateValid = false;
  }),
  ACC,
);
V(
  'valid: passed with gateValid null',
  res((o) => {
    o.gateValid = null;
  }),
  ACC,
);
V(
  'valid: passed with one case',
  res((o) => {
    o.counts.cases = 1;
  }),
  ACC,
);
V(
  'valid: passed with every obligation reused',
  res((o) => {
    o.counts.fresh = 0;
    o.counts.reused = 3;
  }),
  ACC,
);
V(
  'valid: passed with fresh plus reused below obligations',
  res((o) => {
    o.counts.fresh = 1;
    o.counts.reused = 0;
  }),
  ACC,
);
V(
  'valid: failed with cases null',
  res((o) => {
    failedEdit(o);
    o.counts.cases = null;
  }),
  ACC,
);
V(
  'valid: failed with zero cases',
  res((o) => {
    failedEdit(o);
    o.counts.cases = 0;
  }),
  ACC,
);
V(
  'valid: failed with every obligation failed',
  res((o) => {
    failedEdit(o);
    o.counts = { obligations: 2, fresh: 2, reused: 0, passed: 0, failed: 2, blocked: 0, cases: 5 };
  }),
  ACC,
);
V(
  'valid: blocked stale plan still naming its digests',
  res((o) => {
    blockedEdit('stale_plan')(o);
    o.plan = { basePlan: dig('d'), scaffold: dig('e'), approval: dig('f'), bound: false };
  }),
  ACC,
);
V('valid: pretty-printed with CRLF line ends', res(undefined, 2).split('\n').join('\r\n'), ACC);
V(
  'valid: keys in another order',
  JSON.stringify(Object.fromEntries(Object.entries(RES()).reverse())),
  ACC,
);

// --- version tokens
const vRes = (token) =>
  res((o) => {
    o.schemaVersion = raw(token);
  });
for (const t of ['1.0', '10e-1', '1E0', '100e-2'])
  V(`version: token ${t} reads as 1`, vRes(t), ACC);
for (const t of [
  '0',
  '-1',
  '0.5',
  '1.5',
  '"1"',
  'null',
  'true',
  '0.99999999999999999999',
  '1.00000000000000000001',
])
  V(`version: token ${t} is invalid`, vRes(t), INV);
// Format 2 can only describe an unbound checkout refusal.
for (const token of ['2', '2.0', '20e-1']) {
  V('version: ' + token + ' with a passing result', vRes(token), INV);
  for (const reason of ['dirty_tree', 'dirty_tree_line_endings']) {
    const refusal = {
      ...RES(),
      verdict: 'blocked',
      reason,
      gateValid: null,
      counts: ZERO(),
      plan: UNBOUND(),
    };
    V(
      'version: ' + token + ' permits ' + reason,
      jtext({ ...refusal, schemaVersion: raw(token) }),
      ACC,
    );
  }
}
for (const t of ['3', '3.0', '30e-1', '1e400', '99999999999999999999'])
  V(`version: token ${t} is unsupported`, vRes(t), UNS);
V('version: absent', jtext(omit(RES(), 'schemaVersion')), INV);
V(
  'version: version instead of schemaVersion',
  jtext({ version: 1, ...omit(RES(), 'schemaVersion') }),
  INV,
);
V(
  'version: 3 before a wrong kind',
  res((o) => {
    o.schemaVersion = 3;
    o.kind = 'verify-record';
  }),
  UNS,
);
V('version: 3 before missing fields', jtext({ schemaVersion: 3, kind: 'verify-result' }), UNS);
V(
  'version: 3 before a broken rule',
  res((o) => {
    o.schemaVersion = 3;
    o.counts.passed = 9;
  }),
  UNS,
);

// --- kind
V(
  'kind: other kind',
  res((o) => {
    o.kind = 'verify-record';
  }),
  INV,
);
V(
  'kind: green-record',
  res((o) => {
    o.kind = 'green-record';
  }),
  INV,
);
V(
  'kind: upper case',
  res((o) => {
    o.kind = 'Verify-Result';
  }),
  INV,
);
V(
  'kind: null',
  res((o) => {
    o.kind = null;
  }),
  INV,
);
V('kind: missing', jtext(omit(RES(), 'kind')), INV);

// --- field forms
for (const [name, edit] of [
  [
    'run of 63 digits',
    (o) => {
      o.run = rep('c', 63);
    },
  ],
  [
    'run of 65 digits',
    (o) => {
      o.run = rep('c', 65);
    },
  ],
  [
    'run upper case',
    (o) => {
      o.run = dig('C');
    },
  ],
  [
    'run as a raw 32-digit run ID',
    (o) => {
      o.run = rep('c', 32);
    },
  ],
  [
    'run null',
    (o) => {
      o.run = null;
    },
  ],
  [
    'verdict unknown',
    (o) => {
      o.verdict = 'success';
    },
  ],
  [
    'verdict upper case',
    (o) => {
      o.verdict = 'PASSED';
    },
  ],
  [
    'verdict null',
    (o) => {
      o.verdict = null;
    },
  ],
  [
    'mode unknown',
    (o) => {
      o.mode = 'enforcing';
    },
  ],
  [
    'mode null',
    (o) => {
      o.mode = null;
    },
  ],
  [
    'gateValid as string',
    (o) => {
      o.gateValid = 'true';
    },
  ],
  [
    'gateValid as number',
    (o) => {
      o.gateValid = 1;
    },
  ],
  [
    'candidate 64 digits, others 40',
    (o) => {
      o.candidate = oid('a', 64);
    },
  ],
  [
    'base 64 digits, others 40',
    (o) => {
      o.base = oid('c', 64);
    },
  ],
  [
    'tree 40 digits, others 64',
    (o) => {
      o.candidate = oid('a', 64);
      o.base = oid('c', 64);
    },
  ],
  [
    'candidate of 39 digits',
    (o) => {
      o.candidate = oid('a', 39);
    },
  ],
  [
    'tree of 41 digits',
    (o) => {
      o.tree = oid('b', 41);
    },
  ],
  [
    'base upper case',
    (o) => {
      o.base = oid('C');
    },
  ],
  [
    'tree null',
    (o) => {
      o.tree = null;
    },
  ],
  [
    'candidate as a path',
    (o) => {
      o.candidate = 'toy/branch';
    },
  ],
  [
    'candidate non-hex',
    (o) => {
      o.candidate = oid('g');
    },
  ],
  [
    'timing without endedAt',
    (o) => {
      delete o.timing.endedAt;
    },
  ],
  [
    'timing with extra key',
    (o) => {
      o.timing.duration = 300;
    },
  ],
  [
    'timing null',
    (o) => {
      o.timing = null;
    },
  ],
  [
    'plan basePlan upper case',
    (o) => {
      o.plan.basePlan = dig('D');
    },
  ],
  [
    'plan scaffold of 63 digits',
    (o) => {
      o.plan.scaffold = rep('e', 63);
    },
  ],
  [
    'plan approval as a word',
    (o) => {
      o.plan.approval = 'toy-approval';
    },
  ],
  [
    'plan bound as string',
    (o) => {
      o.plan.bound = 'true';
    },
  ],
  [
    'plan without bound',
    (o) => {
      delete o.plan.bound;
    },
  ],
  [
    'plan with extra key',
    (o) => {
      o.plan.green = dig('a');
    },
  ],
  [
    'plan null',
    (o) => {
      o.plan = null;
    },
  ],
  [
    'counts null',
    (o) => {
      o.counts = null;
    },
  ],
])
  V(`form: ${name}`, res(edit), INV);
for (const key of [
  'run',
  'verdict',
  'reason',
  'mode',
  'gateValid',
  'candidate',
  'tree',
  'base',
  'timing',
  'counts',
  'plan',
])
  V(`form: ${key} missing`, jtext(omit(RES(), key)), INV);

// --- reasons by verdict
for (const [name, edit] of [
  [
    'passed with red_evidence',
    (o) => {
      o.reason = 'red_evidence';
    },
  ],
  [
    'passed with interrupted',
    (o) => {
      o.reason = 'interrupted';
    },
  ],
  [
    'failed with reason null',
    (o) => {
      failedEdit(o);
      o.reason = null;
    },
  ],
  [
    'failed with stale_plan',
    (o) => {
      failedEdit(o);
      o.reason = 'stale_plan';
    },
  ],
  [
    'failed with adapter_refused',
    (o) => {
      failedEdit(o);
      o.reason = 'adapter_refused';
    },
  ],
  [
    'failed with free text',
    (o) => {
      failedEdit(o);
      o.reason = 'tests failed';
    },
  ],
  [
    'blocked with reason null',
    (o) => {
      blockedEdit('uncovered')(o);
      o.reason = null;
    },
  ],
  [
    'blocked with red_evidence',
    (o) => {
      blockedEdit('uncovered')(o);
      o.reason = 'red_evidence';
    },
  ],
  [
    'blocked with an unknown reason',
    (o) => {
      blockedEdit('uncovered')(o);
      o.reason = 'timeout';
    },
  ],
  [
    'blocked with an upper-case reason',
    (o) => {
      blockedEdit('uncovered')(o);
      o.reason = 'UNCOVERED';
    },
  ],
  [
    'blocked with a qualification reason',
    (o) => {
      blockedEdit('uncovered')(o);
      o.reason = 'capture_unproven';
    },
  ],
  [
    'blocked with an adapter refusal reason',
    (o) => {
      blockedEdit('uncovered')(o);
      o.reason = 'unavailable';
    },
  ],
])
  V(`reason: ${name}`, res(edit), INV);

// --- count and plan rules
for (const [name, edit, expect] of [
  [
    'sum above obligations',
    (o) => {
      o.counts.passed = 4;
    },
    INV,
  ],
  [
    'sum below obligations',
    (o) => {
      o.counts.obligations = 4;
    },
    INV,
  ],
  [
    'fresh plus reused above obligations',
    (o) => {
      o.counts.fresh = 3;
    },
    INV,
  ],
  [
    'passed with one failed obligation',
    (o) => {
      o.counts.passed = 2;
      o.counts.failed = 1;
    },
    INV,
  ],
  [
    'passed with one blocked obligation',
    (o) => {
      o.counts.passed = 2;
      o.counts.blocked = 1;
    },
    INV,
  ],
  [
    'passed with zero cases',
    (o) => {
      o.counts.cases = 0;
    },
    INV,
  ],
  [
    'passed with cases null',
    (o) => {
      o.counts.cases = null;
    },
    INV,
  ],
  [
    'passed with an unbound plan naming digests',
    (o) => {
      o.plan.bound = false;
    },
    INV,
  ],
  [
    'passed with an unbound plan without digests',
    (o) => {
      o.plan = UNBOUND();
    },
    INV,
  ],
  [
    'passed with a bound plan lacking approval',
    (o) => {
      o.plan.approval = null;
    },
    INV,
  ],
  [
    'failed without a failed obligation',
    (o) => {
      failedEdit(o);
      o.counts = {
        obligations: 3,
        fresh: 1,
        reused: 0,
        passed: 1,
        failed: 0,
        blocked: 2,
        cases: 3,
      };
    },
    INV,
  ],
  [
    'failed with a bound plan lacking scaffold',
    (o) => {
      failedEdit(o);
      o.plan.scaffold = null;
    },
    INV,
  ],
  [
    'blocked with a bound plan lacking basePlan',
    (o) => {
      blockedEdit('uncovered')(o);
      o.plan.basePlan = null;
    },
    INV,
  ],
  [
    'blocked sum above obligations',
    (o) => {
      blockedEdit('uncovered')(o);
      o.counts.blocked = 2;
    },
    INV,
  ],
  [
    'blocked fresh plus reused above obligations',
    (o) => {
      blockedEdit('uncovered')(o);
      o.counts.reused = 2;
    },
    INV,
  ],
  [
    'obligations at 2^53 - 1',
    (o) => {
      o.counts = {
        obligations: MAX_COUNT,
        fresh: MAX_COUNT,
        reused: 0,
        passed: MAX_COUNT,
        failed: 0,
        blocked: 0,
        cases: MAX_COUNT,
      };
    },
    ACC,
  ],
  [
    'obligations at 2^53',
    (o) => {
      o.counts = {
        obligations: raw('9007199254740992'),
        fresh: 0,
        reused: 0,
        passed: raw('9007199254740992'),
        failed: 0,
        blocked: 0,
        cases: 1,
      };
    },
    INV,
  ],
  [
    'fresh plus reused one above 2^53 - 1',
    (o) => {
      o.counts = {
        obligations: MAX_COUNT,
        fresh: MAX_COUNT,
        reused: 1,
        passed: MAX_COUNT,
        failed: 0,
        blocked: 0,
        cases: 1,
      };
    },
    INV,
  ],
  [
    'obligations 3.0 read as 3',
    (o) => {
      o.counts.obligations = raw('3.0');
    },
    ACC,
  ],
  [
    'cases 10e-1 read as 1',
    (o) => {
      o.counts.cases = raw('10e-1');
    },
    ACC,
  ],
  [
    'passed 3.0000000000000001 is fractional',
    (o) => {
      o.counts.passed = raw('3.0000000000000001');
    },
    INV,
  ],
  [
    'obligations 1e400',
    (o) => {
      o.counts.obligations = raw('1e400');
    },
    INV,
  ],
  [
    'obligations -1',
    (o) => {
      o.counts.obligations = -1;
    },
    INV,
  ],
  [
    'fresh 1.5',
    (o) => {
      o.counts.fresh = raw('1.5');
    },
    INV,
  ],
  [
    'reused as string',
    (o) => {
      o.counts.reused = '1';
    },
    INV,
  ],
  [
    'passed null',
    (o) => {
      o.counts.passed = null;
    },
    INV,
  ],
  [
    'blocked missing',
    (o) => {
      delete o.counts.blocked;
    },
    INV,
  ],
  [
    'cases missing',
    (o) => {
      delete o.counts.cases;
    },
    INV,
  ],
  [
    'cases -1',
    (o) => {
      o.counts.cases = -1;
    },
    INV,
  ],
  [
    'cases 1.5',
    (o) => {
      o.counts.cases = raw('1.5');
    },
    INV,
  ],
  [
    'cases at 2^53 - 1',
    (o) => {
      o.counts.cases = MAX_COUNT;
    },
    ACC,
  ],
  [
    'cases at 2^53',
    (o) => {
      o.counts.cases = raw('9007199254740992');
    },
    INV,
  ],
  [
    'extra count skipped',
    (o) => {
      o.counts.skipped = 0;
    },
    INV,
  ],
])
  V(`counts: ${name}`, res(edit), expect);

// --- timing
const T = (name, s, e, expect) =>
  V(
    `timing: ${name}`,
    res((o) => {
      o.timing = { startedAt: s, endedAt: e };
    }),
    expect,
  );
T('equal instants', '2026-12-04T10:00:00Z', '2026-12-04T10:00:00Z', ACC);
T('end one second before start', '2026-12-04T10:00:01Z', '2026-12-04T10:00:00Z', INV);
T(
  'equal instants, zero fraction only on the end',
  '2026-12-04T10:00:00Z',
  '2026-12-04T10:00:00.000Z',
  ACC,
);
T(
  'equal instants, nine zero digits only on the start',
  '2026-12-04T10:00:00.000000000Z',
  '2026-12-04T10:00:00Z',
  ACC,
);
T('equal instants .1 and .10', '2026-12-04T10:00:00.1Z', '2026-12-04T10:00:00.10Z', ACC);
T(
  'start one nanosecond after end',
  '2026-12-04T10:00:00.123456789Z',
  '2026-12-04T10:00:00.12345678Z',
  INV,
);
T(
  'end one nanosecond after start',
  '2026-12-04T10:00:00.12345678Z',
  '2026-12-04T10:00:00.123456789Z',
  ACC,
);
T('start .5 after end .45', '2026-12-04T10:00:00.5Z', '2026-12-04T10:00:00.45Z', INV);
T('start .45 before end .5', '2026-12-04T10:00:00.45Z', '2026-12-04T10:00:00.5Z', ACC);
T('start .9 before end at the next second', '2026-12-04T10:00:00.9Z', '2026-12-04T10:00:01Z', ACC);
T('across a year end', '2026-12-31T23:59:59.999999999Z', '2027-01-01T00:00:00Z', ACC);
T(
  'start a day after end with an earlier clock time',
  '2026-12-05T00:00:00Z',
  '2026-12-04T23:59:59Z',
  INV,
);
T('ten fraction digits', '2026-12-04T10:00:00.1234567891Z', '2026-12-04T10:00:01Z', INV);
T('leap day 2028', '2028-02-29T10:00:00Z', '2028-02-29T10:00:01Z', ACC);
T('leap day 2000', '2000-02-29T10:00:00Z', '2000-02-29T10:00:01Z', ACC);
T('no leap day in 2026', '2026-02-29T10:00:00Z', '2026-03-01T10:00:00Z', INV);
T('no leap day in 2100', '2100-02-28T10:00:00Z', '2100-02-29T10:00:00Z', INV);
T('leap second', '2026-12-31T23:59:59Z', '2026-12-31T23:59:60Z', INV);
T('April 31', '2026-04-30T10:00:00Z', '2026-04-31T10:00:00Z', INV);
T('month 13', '2026-13-01T10:00:00Z', '2026-13-01T10:00:01Z', INV);
T('month 00', '2026-00-01T10:00:00Z', '2026-12-04T10:00:00Z', INV);
T('day 00', '2026-12-00T10:00:00Z', '2026-12-04T10:00:00Z', INV);
T('hour 24', '2026-12-04T10:00:00Z', '2026-12-04T24:00:00Z', INV);
T('minute 60', '2026-12-04T10:60:00Z', '2026-12-04T11:00:00Z', INV);
T('lower-case z', '2026-12-04T10:00:00z', '2026-12-04T10:00:01Z', INV);
T('lower-case t', '2026-12-04t10:00:00Z', '2026-12-04T10:00:01Z', INV);
T('offset instead of Z', '2026-12-04T10:00:00+00:00', '2026-12-04T10:00:01Z', INV);
T('missing Z', '2026-12-04T10:00:00', '2026-12-04T10:00:01Z', INV);
T('space instead of T', '2026-12-04 10:00:00Z', '2026-12-04T10:00:01Z', INV);
T('dot without fraction digits', '2026-12-04T10:00:00.Z', '2026-12-04T10:00:01Z', INV);
T('date only', '2026-12-04', '2026-12-05', INV);
T('start null', null, '2026-12-04T10:00:01Z', INV);
T('end as number', '2026-12-04T10:00:00Z', 1, INV);

// --- free text, paths, raw identifiers
V(
  'free text: extra note field',
  res((o) => {
    o.note = 'toy';
  }),
  INV,
);
V(
  'free text: extra paths field',
  res((o) => {
    o.paths = ['toy/a.ts'];
  }),
  INV,
);
V(
  'free text: extra raw run ID',
  res((o) => {
    o.runId = rep('c', 32);
  }),
  INV,
);
V(
  'free text: mode as a sentence',
  res((o) => {
    o.mode = 'observing for toy';
  }),
  INV,
);
V(
  'free text: verdict with trailing space',
  res((o) => {
    o.verdict = 'passed ';
  }),
  INV,
);

// --- secrets
V(
  'secret: token as reason',
  res((o) => {
    failedEdit(o);
    o.reason = TOKEN;
  }),
  SEC,
);
V(
  'secret: credential URL as mode',
  res((o) => {
    o.mode = `${CRED}toy.invalid`;
  }),
  SEC,
);
V(
  'secret: token as an extra key',
  res((o) => {
    o[TOKEN] = 1;
  }),
  SEC,
);
V(
  'secret: with version 2',
  res((o) => {
    o.schemaVersion = 2;
    o.reason = TOKEN;
  }),
  SEC,
);
V(
  'secret: with a wrong kind',
  res((o) => {
    o.kind = TOKEN;
  }),
  SEC,
);
V(
  'secret: with a duplicate key',
  dupTop(
    res((o) => {
      o.reason = TOKEN;
    }),
    'verdict',
    '"passed"',
  ),
  INV,
);

// --- JSON syntax and keys
V('json: empty text', '', JSN);
V('json: truncated', res().slice(0, -1), JSN);
V('json: trailing comma', `${res().slice(0, -1)},}`, JSN);
V(
  'json: NaN as cases',
  res((o) => {
    o.counts.cases = raw('NaN');
  }),
  JSN,
);
V(
  'json: leading zero in a count',
  res((o) => {
    o.counts.passed = raw('03');
  }),
  JSN,
);
V('json: single quotes', "{'schemaVersion':1}", JSN);
V('keys: duplicate schemaVersion', dupTop(res(), 'schemaVersion', '1'), INV);
V('keys: duplicate verdict with another value', dupTop(res(), 'verdict', '"failed"'), INV);
V(
  'keys: duplicate verdict spelled with an escape',
  dupTopRawKey(res(), '"verd\\u0069ct"', '"passed"'),
  INV,
);
V('keys: __proto__ at top level', dupTop(res(), '__proto__', '{}'), INV);
V('keys: __proto__ inside counts', swap(res(), '"counts":{', '"counts":{"__proto__":{},'), INV);
V('keys: duplicate key inside plan', swap(res(), '"plan":{', '"plan":{"bound":true,'), INV);
V('top level: list', '[]', INV);
V('top level: string', '"verify-result"', INV);
V('top level: null', 'null', INV);

// --- size
V('size: exactly 64 KiB', padTo(res(), RESULT_LIMIT), ACC);
V('size: one byte over 64 KiB', padTo(res(), RESULT_LIMIT + 1), INV);
V(
  'size: over 64 KiB with version 2',
  padTo(
    res((o) => {
      o.schemaVersion = 2;
    }),
    RESULT_LIMIT + 1,
  ),
  INV,
);
V('size: over 64 KiB with broken JSON', padTo(res().slice(0, -1), RESULT_LIMIT + 1), INV);
V(
  'size: over 64 KiB with a secret',
  padTo(
    res((o) => {
      failedEdit(o);
      o.reason = TOKEN;
    }),
    RESULT_LIMIT + 4096,
  ),
  INV,
);

// ---------------------------------------------------------------------------------------------
// Ambiguities: points the texts did not decide, and what this oracle assumes.

const ambiguities = [
  'Size refusal code of the protocol readers: the README names the 16 MiB limit but not its code; assumed invalid_document as in the verify record and slot-state readers. The limit is 16777216 bytes of UTF-8 counted after encoding; only the response text is measured by parseStackResponse, never the request text.',
  'Result size: 64 KiB is taken as 65536 bytes of UTF-8; whitespace counts.',
  'Duplicate and prototype keys: the protocol and result texts name the check but not its code; assumed invalid_document as in the observer event reader. Keys are compared after JSON unescaping, so "vers\\u0069on" duplicates "version". Prototype keys are tested only with __proto__ (at the top and nested, also escaped); constructor and prototype are not tested.',
  'Secret shapes are only the two placeholder shapes (a token with the sk prefix, a URL with user and password). Detection is assumed over every decoded key and string, also as a substring (a path segment toy/<token>, a credential URL followed by a host). A secret wins over every later check, including version, mismatch and structure, but not over size, syntax or duplicate keys.',
  'Version token: a JSON string "1", null, true, a list or an object counts as absent or non-numeric and is invalid_document. A value below 1 written with an exponent (1e-400) or with more digits than a double holds (0.99999999999999999999) is invalid_document; 2.00000000000000000001 is fractional and invalid_document, not unsupported_version. Large integers (1e400, 9007199254740993, 99999999999999999999) are unsupported_version.',
  'Invalid number syntax in the version or a count (01, 1., .5, +1, NaN) is invalid_json, since JSON syntax is checked before the version.',
  'Top-level shape of a response: assumed exclusive. outcome answered carries output and no reason key; outcome refused carries reason and no output key; no null placeholder for the absent one. Basis: the README says "either outcome answered with output, or outcome refused with reason", while nested qualification and inventory entries say "with reason null" explicitly. Rows "answered with reason null beside output" and "refused with output null beside reason" are therefore invalid_document.',
  'mismatched_answer is used only when the response operation differs from the request operation or the request field is not exactly stackRequestDigest(request) (also when either is missing, null, upper case or of another length). Violations of answer-against-request rules (layout entries and order, unknown within changed, steps groups from the request, draft members within their group, inventory entries per requested step, listed only with a listing report, files within the requested step and of its test kind, the evidence step id, images needing a capture step) are assumed invalid_document, because the README checks them as rules after the mismatch step and the records reader refuses its rules with invalid_document.',
  'Order inside the response reader: size, JSON syntax, duplicate keys, secrets, version token, then the mismatch check, then structure and rules. A non-object response (list, string, null) is invalid_document, because the version check (absent version) comes before the mismatch check, although the mismatch sentence says "unless the response is an object".',
  'parseStackResponse is only given valid request texts here; the behaviour for an invalid request text is not tested.',
  'The request digest is over the exact request text as given (pretty printing, a trailing newline, a version token 1.0 all change the digest); Latin-1 or UTF-16 bytes give another digest.',
  'runnerVersion form is not stated; assumed an integer from 1 to 2147483647 like adapterVersion. Rows with non-empty runners depend on this; the base describe answer has no runners to keep the other describe rows independent of it.',
  'Integers other than the version token (exit, adapterVersion, runnerVersion, counts, cases) are assumed read by the exact decimal value of their token, as the records README says for counts and the configuration text for integers: 2.0, 3.0, 10e-1 and 9.007199254740991e15 are accepted as integers; 1.5 and 3.0000000000000001 are refused; 9007199254740992 and above are out of the count range.',
  'Lists of objects described only as "unique by X" (request groups, affected output groups, evidence images, inventory request steps and reports, steps output entries, describe fixed drafts) are assumed to be in any order; only lists of paths, path prefixes and identifiers and the lists the README calls "sorted" (runners, affected tests, inventory files, evidence files) must be sorted.',
  'affected: only unknown must lie within changed; tests and group members may name paths outside changed (affected tests are naturally other files). The base valid affected answer keeps all paths within changed so that only one row depends on this.',
  'affected: groups in the answer need not repeat the request groups (the affected request has none).',
  'evidence: files must sum to cases.total and cases.failed even when files is empty, so a non-zero total with no files is refused.',
  'evidence: a fingerprint without images is allowed, also for a step that needs no capture; images need a non-null fingerprint and a requested step with needs.capture true.',
  'Files of a listed inventory and of an evidence answer must be members of the requested step and carry exactly its testKind (current README). A step with no testKind (build, static) can therefore only be listed with an empty file list; not tested. No rule ties exit to the case counts.',
  'steps output: a draft member must be a member of the group the step is proposed for (a draft without members fits any group); a requested group need not receive a step; drafts need not be unique; the order of entries is free.',
  'steps output listing: the field is required on every entry, null when there is none. A listing is tool (identifier), args (the step command argument rule with the draft members and outputs as own paths, 0 to 1024 arguments assumed), cwd ("." or a path), report (a path, never a folder) and stdout (a required boolean). The text ties no listing report to the step outputs, so a listing report outside the outputs is accepted with stdout false or true. The listing report path is not an own path for the listing arguments (not tested). A listing is allowed whatever the step class or qualification.',
  'steps output report: a required field on every entry, null or exactly path and stdout. A test step needs a non-null report whatever its qualification (a blocked test step without report is refused); a build or static step may have null or a report. With stdout false the path lies within the step outputs, read as the coordinator defined it: equal to an output, or below an output that ends in "/" (so "toy-out2/x" is not within "toy-out/", and "toy-out/x" is not within an output "toy-out" without slash). With stdout true the path may lie anywhere, also for a step without outputs. The report path is a path, never a folder.',
  'inventory input: reports is a required field (an empty list when the core ran no listing), entries are step (the digest of a requested step) and report (a path), unique by step, in any order; a report for a step not in the request is refused; two steps may name the same report path.',
  'inventory output: entries are step, outcome and files, with no reason field. listed needs a listing report for that step in the request; not_listable and failed are allowed with or without a report.',
  'describe: fixed drafts must have fixed true and use only listed testKinds, runners and riskClasses; their criteria and resources are not checked against any list; drafts need not be unique.',
  'Paths: the forbidden control set is exactly U+0000 to U+001F, U+007F, U+2028 and U+2029, so U+0085 is accepted. Length is counted in characters; astral characters at the length limit are not tested. Space, #, =, $, %, @, ~, quote, &, parentheses, comma, semicolon, plus and ! are allowed in a path.',
  'Argument grammar: "letters" and "digits" are read as ASCII; a non-ASCII argument that is no own path is not tested. Empty comma parts (a,,b) and a bare ./ are not tested. "Does not start with - or +" is applied to the whole token. An own path (member or output, compared exactly) may exceed 512 characters and may hold characters outside the token grammar (parentheses, quote, ampersand, non-ASCII) unless it starts with -, +, @ or ~ or holds =, $, %, comma, semicolon or whitespace. Inputs are not own paths.',
  'Step bodies in protocol requests (inventory steps, evidence step) carry an id that must equal stepIdentity; step drafts (describe fixed, steps output) carry no id key. Two steps that differ only in label, needs, fixed, risks or criteria share an id and so break "unique by id".',
  'stepIdentity hashes inputs as given: the string repository and the list ["repository"] are different values with different ids. ["repository"] is a valid list holding the path repository; outputs have no whole-tree form, so outputs "repository" is refused.',
  'Working folder cwd is "." or a path: toy is accepted, toy/, ./toy, .., /toy and the empty string are refused.',
  'Result: fresh + reused may be below obligations, also for passed; blocked needs no blocked obligation (zero obligations allowed); an unbound plan may still name its digests; gateValid and mode are independent of the verdict; failed may have zero or null cases. A passed result with zero obligations is not tested.',
  'Result timing: compared as instants with up to nine fraction digits (nanoseconds), so trailing fraction zeros do not change the instant and a one-nanosecond difference counts. Lower-case t and z, offsets and a dot without digits are refused, as the form is written YYYY-MM-DDTHH:MM:SS, fraction, Z.',
  'Result reason codes are closed per verdict: a refusal reason of the adapter (unavailable) or a qualification reason (capture_unproven) is not a blocked reason.',
  'The protocol request has no object ID besides tree, so the "one length per record" rule has no request row.',
  'A lone surrogate written as a JSON escape (\\ud800) is valid JSON syntax, so it is refused as invalid_document by the well-formed Unicode rule, not as invalid_json.',
];

const about =
  'Counter-test oracle for the stack-adapter protocol and the verify result, written from requirement, architecture record and contract texts only, without reading the implementation, its tests or its schema files.';

// ---------------------------------------------------------------------------------------------
// Self-checks of the generator (no implementation involved)

for (const [section, rows] of [
  ['requests', requests],
  ['responses', responses],
  ['results', results],
]) {
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.name)) throw new Error(`${section}: duplicate row name ${row.name}`);
    seen.add(row.name);
    if (![ACC, JSN, INV, UNS, SEC, MIS].includes(row.expect))
      throw new Error(`${section}: bad expectation ${row.name}`);
    if (row.expect === MIS && section !== 'responses')
      throw new Error(`${section}: mismatch outside responses`);
  }
}

export default { about, ambiguities, requests, responses, results };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const count = (rows) => {
    const by = {};
    for (const r of rows) by[r.expect] = (by[r.expect] ?? 0) + 1;
    return `${rows.length} (${Object.entries(by)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')})`;
  };
  console.log(`requests:    ${count(requests)}`);
  console.log(`responses:   ${count(responses)}`);
  console.log(`results:     ${count(results)}`);
  console.log(`ambiguities: ${ambiguities.length}`);
}
