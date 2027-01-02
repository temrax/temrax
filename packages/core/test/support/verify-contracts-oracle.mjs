// Counter-test oracle generator for the verify records and configuration version 4.
// The original rows were written from requirement, architecture record and contract texts (design note
// docs/design/verify-contracts.md, packages/schema/README.md, packages/core/CONFIGURATION.md,
// packages/core/README.md, docs/delivery/configuration-contract.md, the requirement tables,
// ADRs 0004, 0005, 0008, 0011, 0013 and the glossary) plus the invented example fixtures named
// in the brief. The original author read no implementation, test or schema file.
// The plan approval v3 rows below use the team accounts design and the original examples.
//
// The counter-test imports the rows; run this file directly to print their counts. Changes made
// after the first comparison are listed in fixtures/verify-contracts-oracle-adjustments.json.

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------------------------
// Text rendering helpers
// ---------------------------------------------------------------------------------------------

const RAW = '@@raw';
/** A raw JSON token inserted verbatim (exact number spellings such as 1.0 or 10e-1). */
const raw = (token) => ({ [RAW]: token });
/** Key prefix stripped after serialization: `${KEY}<n>@@name` becomes "name" (duplicate or prototype keys). */
const key = (n, name) => `@@K@@${n}@@${name}`;

function escapeNonAscii(text) {
  return text.replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function render(value) {
  const raws = [];
  const text = JSON.stringify(value, function replacer(_k, v) {
    if (
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.prototype.hasOwnProperty.call(v, RAW)
    ) {
      raws.push(v[RAW]);
      return `@@RAWTOKEN${raws.length - 1}@@`;
    }
    return v;
  });
  let result = text;
  raws.forEach((token, i) => {
    result = result.split(`"@@RAWTOKEN${i}@@"`).join(token);
  });
  result = result.replace(/"@@K@@\d*@@/g, () => '"');
  return escapeNonAscii(result);
}

const clone = (v) => structuredClone(v);
function m(base, fn) {
  const c = clone(base);
  fn(c);
  return c;
}

const H = (c, n) => c.repeat(n);
const D = (c) => H(c, 64); // digest
const INV = 'invalid_document';
const UNS = 'unsupported_version';
const SEC = 'secret_value';
const JSN = 'invalid_json';
const TOKEN = '<toy-secret:token>';
const CRED_URL = '<toy-secret:credential-url>';
const MAX_SAFE = '9007199254740991';
const OVER_SAFE = '9007199254740992';

// ---------------------------------------------------------------------------------------------
// Step identity as the schema README defines it
// ---------------------------------------------------------------------------------------------

function stepIdentity(s) {
  const fields = [
    'temrax-step-1',
    s.class,
    s.testKind,
    s.runner,
    s.members,
    s.command.tool,
    s.command.args,
    s.command.cwd,
    s.inputs,
    s.outputs,
    s.resources,
  ];
  return createHash('sha256')
    .update(Buffer.from(JSON.stringify(fields), 'utf8'))
    .digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Shared invented values
// ---------------------------------------------------------------------------------------------

const A40 = H('a', 40);
const B40 = H('b', 40);
const C40 = H('c', 40);
const A64 = H('a', 64);
const B64 = H('b', 64);
const C64 = H('c', 64);
const RUN = H('d', 32);
const ACQ = H('e', 32);

const binding40 = {
  head: A40,
  tree: B40,
  base: C40,
  package: 'M9.1',
  contract: D('1'),
  profile: D('2'),
  basePlan: D('3'),
};
const binding64 = { ...binding40, head: A64, tree: B64, base: C64 };

const testBody = {
  label: 'toy-unit',
  class: 'test',
  testKind: 'unit',
  runner: 'toy-runner',
  members: ['packages/toy/test/alpha.test.ts', 'packages/toy/test/beta.test.ts'],
  command: { tool: 'node', args: ['--test', 'packages/toy/test/alpha.test.ts'], cwd: '.' },
  inputs: ['packages/toy/'],
  outputs: ['reports/toy-unit.xml'],
  resources: [],
  needs: { window: false, capture: false },
  fixed: false,
  risks: ['toy-risk'],
  criteria: ['toy-criterion'],
};
const buildBody = {
  label: 'toy-build',
  class: 'build',
  testKind: null,
  runner: null,
  members: [],
  command: { tool: 'toy-compiler', args: ['--project', 'packages/toy'], cwd: 'packages/toy' },
  inputs: 'repository',
  outputs: ['packages/toy/dist/'],
  resources: ['toy-db'],
  needs: { window: false, capture: false },
  fixed: true,
  risks: [],
  criteria: [],
};
const staticBody = {
  label: 'toy-lint',
  class: 'static',
  testKind: null,
  runner: null,
  members: [],
  command: { tool: 'toy-linter', args: ['--check', 'packages/toy/src'], cwd: '.' },
  inputs: ['packages/toy/src/'],
  outputs: [],
  resources: [],
  needs: { window: false, capture: false },
  fixed: true,
  risks: [],
  criteria: [],
};

const withId = (body) => ({ id: stepIdentity(body), ...body });
const T = withId(testBody);
const Bs = withId(buildBody);
const S = withId(staticBody);
if (T.id !== '24b05bad209d293b371dadd8e8fe40ed72face3b22dfb5fdac1d87dfa3c1292f')
  throw new Error('test step identity drift');
if (Bs.id !== 'b0e6a5f3d8a52e1f8f86522c880a360704d2eb9d8f2584f694b60caba1e7178c')
  throw new Error('build step identity drift');

const stepDoc = (body) => ({ schemaVersion: 1, kind: 'step', ...withId(body) });

// ---------------------------------------------------------------------------------------------
// Valid examples per kind (field values follow the invented fixtures)
// ---------------------------------------------------------------------------------------------

const contractHead = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'M9.1',
  scope: ['docs/toy.md', 'packages/toy/'],
  risks: ['toy-risk'],
  criteria: [{ id: 'toy-criterion', tests: ['packages/toy/test/alpha.test.ts'] }],
  protective: true,
};

const step = stepDoc(testBody);

const basePlan = {
  schemaVersion: 1,
  kind: 'base-plan',
  base: C40,
  configuration: D('4'),
  adapter: { name: 'toy-stack', version: 1 },
  changed: ['docs/toy.md', 'packages/toy/src/alpha.ts', 'tools/unmapped.txt'],
  unknown: ['tools/unmapped.txt'],
  selection: 'unknown',
  unknownPolicy: 'broad',
  groups: [
    { group: 'build', steps: [Bs.id], fixed: true },
    { group: 'toy-unit', steps: [T.id], fixed: false },
  ],
  steps: [Bs, T],
};

const scaffold = {
  schemaVersion: 1,
  kind: 'plan-scaffold',
  binding: binding40,
  groups: [
    { group: 'build', members: [], fixed: true, steps: [Bs.id] },
    {
      group: 'toy-unit',
      members: ['packages/toy/test/alpha.test.ts', 'packages/toy/test/beta.test.ts'],
      fixed: false,
      steps: [T.id],
    },
  ],
  inventory: {
    total: 12,
    kinds: [{ testKind: 'unit', cases: 12 }],
    groups: [
      { group: 'build', cases: 0 },
      { group: 'toy-unit', cases: 12 },
    ],
  },
};

const approval = {
  schemaVersion: 1,
  kind: 'plan-approval',
  binding: binding40,
  scaffold: D('5'),
  mode: 'single-user',
  approver: { role: 'architect', profile: 'toy-architect' },
  decisions: [
    {
      group: 'build',
      decision: 'run',
      reason: 'fixed',
      evidence: [{ path: 'docs/toy.md', line: 3 }],
    },
    {
      group: 'toy-unit',
      decision: 'run',
      reason: 'affected',
      evidence: [
        { path: 'packages/toy/src/alpha.ts', line: 1 },
        { path: 'packages/toy/test/alpha.test.ts', line: 7 },
      ],
    },
  ],
  growth: {
    initial: D('5'),
    previous: null,
    decision: 'approved',
    approver: { role: 'owner', profile: null },
  },
  approvedAt: '2026-12-04T09:30:00Z',
};

const dispatch = {
  schemaVersion: 1,
  kind: 'dispatch',
  run: RUN,
  sequence: 0,
  step: T.id,
  attempt: 1,
  binding: binding40,
  approval: D('6'),
  effective: { inputs: D('7'), environment: D('8'), tool: D('9') },
  acquisition: ACQ,
  startedAt: '2026-12-04T09:31:00.250Z',
};

const stepRecord = {
  schemaVersion: 1,
  kind: 'step-record',
  run: RUN,
  step: T.id,
  class: 'test',
  attempt: 1,
  outcome: 'passed',
  origin: 'fresh',
  receipt: {
    dispatch: D('a'),
    endedAt: '2026-12-04T09:32:10Z',
    exit: 0,
    report: D('b'),
    cases: { total: 12, passed: 11, failed: 0, skipped: 1 },
    outputs: null,
  },
  original: null,
};

const green = {
  schemaVersion: 1,
  kind: 'green-record',
  binding: binding40,
  scaffold: D('5'),
  approval: D('6'),
  run: RUN,
  mode: 'observing',
  steps: [
    { step: T.id, record: D('c') },
    { step: Bs.id, record: D('d') },
  ],
  finishedAt: '2026-12-04T09:33:00Z',
};

const marker = {
  schemaVersion: 1,
  kind: 'marker',
  revision: 4,
  lastGreen: C40,
  running: {
    run: H('f', 32),
    candidate: A40,
    since: '2026-12-04T09:00:00Z',
    holder: { pid: 4242, created: '133800000000000001' },
    host: D('e'),
  },
  updatedAt: '2026-12-04T09:00:00Z',
};

const examples = {
  'contract-head': contractHead,
  step,
  'base-plan': basePlan,
  'plan-scaffold': scaffold,
  'plan-approval': approval,
  dispatch,
  'step-record': stepRecord,
  'green-record': green,
  marker,
};
const kindNames = Object.keys(examples);

// ---------------------------------------------------------------------------------------------
// Row collections
// ---------------------------------------------------------------------------------------------

const configs = [];
const layers = [];
const records = [];
const identities = [];
const names = new Set();

function unique(section, name) {
  const k = `${section}:${name}`;
  if (names.has(k)) throw new Error(`duplicate row name ${k}`);
  names.add(k);
}
function cfg(name, value, expect) {
  unique('config', name);
  configs.push({ name, text: typeof value === 'string' ? value : render(value), expect });
}
function layer(name, project, override, expect, evidence) {
  unique('layer', name);
  const t = (v) => (v === null ? null : typeof v === 'string' ? v : render(v));
  const row = { name, project: t(project), override: t(override), expect };
  if (evidence !== undefined) row.evidence = evidence;
  layers.push(row);
}
function rec(name, kind, value, expect) {
  unique('record', `${kind}:${name}`);
  records.push({
    name: `${kind}: ${name}`,
    kind,
    text: typeof value === 'string' ? value : render(value),
    expect,
  });
}
function ident(name, body) {
  unique('identity', name);
  identities.push({ name, step: body, id: stepIdentity(body) });
}

// =============================================================================================
// Configuration version 4 (parseConfig)
// =============================================================================================

const router = {
  route: 'api-first',
  assignments: [{ role: 'reviewer', profiles: ['toy-review'] }],
  maxBudgetUsd: 2.5,
  timeoutMs: 60000,
  effectLevel: 'observing',
};
const models = [
  {
    id: 'toy-review',
    provider: 'toy',
    family: 'toy-family',
    model: 'toy-model',
    effort: 'high',
    credentialName: 'TEMRAX_TOY_TOKEN',
    endpoint: 'https://provider.example.invalid/review',
  },
];
const credentials = { names: [{ provider: 'toy', name: 'TEMRAX_TOY_TOKEN' }] };
const security = {
  exclude: ['private/**'],
  secretPatterns: ['TOY_SECRET_[A-Z0-9]{8}'],
  readProfile: { denyPaths: ['private/**'], allowedTools: ['read', 'search'] },
};
const observation = {
  destination: 'git-ref',
  namespace: 'toy-observation',
  freeText: true,
  paths: 'shorten',
  predicate: 'toy-predicate',
};
const execution = {
  slots: {
    load: 3,
    lanes: 2,
    exclusive: true,
    acquisitionDeadlineMs: 900000,
    runtimeLimitMs: 1800000,
    reportIntervalMs: 30000,
    cancelWaitMs: 60000,
    stateDir: 'toy-pool',
  },
  resources: [
    {
      name: 'toy-db',
      provider: 'postgres-docker',
      container: 'toy-postgres',
      port: 55432,
      image: 'toy-registry.example.invalid/toy-postgres:17',
    },
    { name: 'toy-none', provider: 'none' },
  ],
};
const evidenceFixture = {
  verify: { unknown: 'block', growthApproval: 35, effectLevel: 'required' },
  git: { approvalRef: 'refs/toy/approvals', markerRef: 'refs/toy/marker' },
  collection: { recommendAfter: 7 },
  store: { destination: 'ci-artifact' },
  stack: { adapter: 'toy-stack' },
};

const v1Doc = { schemaVersion: 1, router, models, credentials, security };
const v2Doc = { ...v1Doc, schemaVersion: 2, observation };
const v3Doc = { ...v2Doc, schemaVersion: 3, execution };
const v4Doc = { ...v3Doc, schemaVersion: 4, evidence: evidenceFixture };
const v4 = (fn) => m(v4Doc, fn);

const evidenceDefaults = {
  verify: { unknown: 'broad', growthApproval: 20, effectLevel: 'observing' },
  git: { approvalRef: 'refs/temrax/approvals', markerRef: 'refs/temrax/marker' },
  collection: { recommendAfter: 10 },
  store: { destination: 'local' },
  stack: { adapter: 'node' },
};
const ev = (fn) => m(evidenceDefaults, fn);

// --- version tokens --------------------------------------------------------------------------
cfg('v4 fixture with every evidence field', v4Doc, 'accept');
for (const [tok, exp] of [
  ['4.0', 'accept'],
  ['40e-1', 'accept'],
  ['4e0', 'accept'],
  ['0.4e1', 'accept'],
  ['4.000', 'accept'],
  ['400E-2', 'accept'],
  ['4.5', INV],
  ['4.00000000000000001', INV],
  ['3.99999999999999999', INV],
  ['11', 'accept'],
  ['11.0', 'accept'],
  ['110e-1', 'accept'],
  ['12', 'accept'],
  ['12.0', 'accept'],
  ['120e-1', 'accept'],
  ['13.0', UNS],
  ['130e-1', UNS],
  ['14', UNS],
  ['1e400', UNS],
  ['0', INV],
  ['-0', INV],
  ['-4', INV],
  ['0.5', INV],
  ['"4"', INV],
  ['null', INV],
  ['true', INV],
  ['[4]', INV],
]) {
  cfg(
    `version token ${tok}`,
    v4((d) => (d.schemaVersion = raw(tok))),
    exp,
  );
}
cfg(
  'version absent',
  v4((d) => delete d.schemaVersion),
  INV,
);
cfg(
  'version 13 decides before an unknown section',
  v4((d) => {
    d.schemaVersion = 13;
    d.toyExtra = {};
  }),
  UNS,
);
cfg(
  'version 13 decides before an invalid evidence value',
  v4((d) => {
    d.schemaVersion = 13;
    d.evidence.verify.unknown = 'none';
  }),
  UNS,
);
cfg(
  'fractional version 4.5 with an unknown section',
  v4((d) => {
    d.schemaVersion = raw('4.5');
    d.toyExtra = {};
  }),
  INV,
);
cfg(
  'version 3 sections under version 4 without evidence',
  { ...v3Doc, schemaVersion: 4 },
  'accept',
);

// --- minimal documents ----------------------------------------------------------------------
cfg('minimal version 4 document', { schemaVersion: 4 }, 'accept');
cfg(
  'version 4 router-only document',
  { schemaVersion: 4, router: { route: 'api-first' } },
  'accept',
);
cfg('version 4 empty evidence section', { schemaVersion: 4, evidence: {} }, 'accept');
cfg(
  'version 4 empty evidence subsections',
  { schemaVersion: 4, evidence: { verify: {}, git: {}, collection: {}, store: {}, stack: {} } },
  'accept',
);
cfg(
  'version 4 evidence-only document with every field',
  { schemaVersion: 4, evidence: evidenceFixture },
  'accept',
);
cfg(
  'version 4 evidence section stating the defaults',
  { schemaVersion: 4, evidence: evidenceDefaults },
  'accept',
);

// --- the evidence section is refused in versions 1 to 3 --------------------------------------
cfg('version 1 with empty evidence section', { schemaVersion: 1, evidence: {} }, INV);
cfg('version 2 with empty evidence section', { schemaVersion: 2, evidence: {} }, INV);
cfg('version 3 with empty evidence section', { schemaVersion: 3, evidence: {} }, INV);
cfg('version 3 fixture plus full evidence section', { ...v3Doc, evidence: evidenceFixture }, INV);
cfg(
  'version 2 fixture plus evidence verify',
  { ...v2Doc, evidence: { verify: { unknown: 'broad' } } },
  INV,
);
cfg(
  'version 1 fixture plus evidence stack',
  { ...v1Doc, evidence: { stack: { adapter: 'node' } } },
  INV,
);
cfg(
  'version token 3.0 with evidence section',
  { ...v3Doc, schemaVersion: raw('3.0'), evidence: {} },
  INV,
);
cfg(
  'version token 30e-1 with evidence section',
  { ...v3Doc, schemaVersion: raw('30e-1'), evidence: {} },
  INV,
);
cfg('version 3 fixture unchanged', v3Doc, 'accept');
cfg('version 2 fixture unchanged', v2Doc, 'accept');
cfg('version 1 fixture unchanged', v1Doc, 'accept');
cfg('version 1 still refuses observation', { ...v1Doc, observation }, INV);
cfg('version 2 still refuses execution', { ...v2Doc, execution }, INV);

// --- other reserved and unknown sections stay refused in version 4 ---------------------------
for (const section of ['review', 'mergeGovernance', 'evaluation', 'pricing']) {
  cfg(
    `version 4 reserved section ${section} empty`,
    v4((d) => (d[section] = {})),
    INV,
  );
}
cfg(
  'version 4 reserved section review with a key',
  v4((d) => (d.review = { rounds: 2 })),
  INV,
);
cfg(
  'version 4 unknown top-level section verify',
  v4((d) => (d.verify = { unknown: 'broad' })),
  INV,
);
cfg(
  'version 4 unknown top-level section stack',
  v4((d) => (d.stack = { adapter: 'node' })),
  INV,
);
cfg(
  'version 4 unknown top-level section toyExtra',
  v4((d) => (d.toyExtra = {})),
  INV,
);

// --- evidence structure ---------------------------------------------------------------------
cfg(
  'evidence null',
  v4((d) => (d.evidence = null)),
  INV,
);
cfg(
  'evidence array',
  v4((d) => (d.evidence = [])),
  INV,
);
cfg(
  'evidence string',
  v4((d) => (d.evidence = 'node')),
  INV,
);
cfg(
  'evidence boolean',
  v4((d) => (d.evidence = true)),
  INV,
);
for (const sub of ['verify', 'git', 'collection', 'store', 'stack']) {
  cfg(
    `evidence.${sub} null`,
    v4((d) => (d.evidence[sub] = null)),
    INV,
  );
  cfg(
    `evidence.${sub} array`,
    v4((d) => (d.evidence[sub] = [])),
    INV,
  );
  cfg(
    `evidence.${sub} empty object`,
    v4((d) => (d.evidence[sub] = {})),
    'accept',
  );
}
cfg(
  'evidence unknown subsection paths',
  v4((d) => (d.evidence.paths = {})),
  INV,
);
cfg(
  'evidence unknown subsection review',
  v4((d) => (d.evidence.review = {})),
  INV,
);
cfg(
  'evidence.verify unknown key',
  v4((d) => (d.evidence.verify.selection = 'broad')),
  INV,
);
cfg(
  'evidence.git unknown key noteRef',
  v4((d) => (d.evidence.git.noteRef = 'refs/toy/notes')),
  INV,
);
cfg(
  'evidence.collection unknown key',
  v4((d) => (d.evidence.collection.recommendEvery = 7)),
  INV,
);
cfg(
  'evidence.store unknown key path',
  v4((d) => (d.evidence.store.path = 'toy-store')),
  INV,
);
cfg(
  'evidence.stack command key',
  v4((d) => (d.evidence.stack.command = 'toy-stack')),
  INV,
);
cfg(
  'evidence.stack args key',
  v4((d) => (d.evidence.stack.args = ['--toy'])),
  INV,
);
cfg(
  'evidence.stack path key',
  v4((d) => (d.evidence.stack.path = 'tools/toy-stack')),
  INV,
);
cfg(
  'evidence.stack version key',
  v4((d) => (d.evidence.stack.version = 1)),
  INV,
);

// --- verify.unknown -------------------------------------------------------------------------
for (const [val, exp] of [
  ['broad', 'accept'],
  ['block', 'accept'],
  ['Broad', INV],
  ['BLOCK', INV],
  ['none', INV],
  ['unknown', INV],
  ['', INV],
  [null, INV],
  [1, INV],
  [['broad'], INV],
]) {
  cfg(
    `verify.unknown ${JSON.stringify(val)}`,
    v4((d) => (d.evidence.verify.unknown = val)),
    exp,
  );
}

// --- verify.growthApproval ------------------------------------------------------------------
for (const [tok, exp] of [
  ['0', 'accept'],
  ['20', 'accept'],
  ['100000', 'accept'],
  ['100000.0', 'accept'],
  ['1e5', 'accept'],
  ['2e1', 'accept'],
  ['20.0', 'accept'],
  ['200e-1', 'accept'],
  ['-0', 'accept'],
  ['-1', INV],
  ['100001', INV],
  ['1.00001e5', INV],
  ['20.5', INV],
  ['20.00000000000000001', INV],
  ['99999.99999999999999', INV],
  ['"20"', INV],
  ['null', INV],
  ['true', INV],
  ['1e400', INV],
]) {
  cfg(
    `verify.growthApproval ${tok}`,
    v4((d) => (d.evidence.verify.growthApproval = raw(tok))),
    exp,
  );
}

// --- verify.effectLevel ---------------------------------------------------------------------
for (const [val, exp] of [
  ['observing', 'accept'],
  ['required', 'accept'],
  ['blocking', INV],
  ['Required', INV],
  ['suspended', INV],
  ['accepted', INV],
  [null, INV],
  [true, INV],
]) {
  cfg(
    `verify.effectLevel ${JSON.stringify(val)}`,
    v4((d) => (d.evidence.verify.effectLevel = val)),
    exp,
  );
}

// --- collection.recommendAfter --------------------------------------------------------------
for (const [tok, exp] of [
  ['1', 'accept'],
  ['10', 'accept'],
  ['10000', 'accept'],
  ['1e4', 'accept'],
  ['10.0', 'accept'],
  ['0', INV],
  ['10001', INV],
  ['-1', INV],
  ['1.5', INV],
  ['10.00000000000000001', INV],
  ['"10"', INV],
  ['null', INV],
]) {
  cfg(
    `collection.recommendAfter ${tok}`,
    v4((d) => (d.evidence.collection.recommendAfter = raw(tok))),
    exp,
  );
}

// --- store.destination ----------------------------------------------------------------------
for (const [val, exp] of [
  ['local', 'accept'],
  ['ci-artifact', 'accept'],
  ['ci', INV],
  ['file', INV],
  ['git-ref', INV],
  ['http', INV],
  ['Local', INV],
  ['ci_artifact', INV],
  [null, INV],
]) {
  cfg(
    `store.destination ${JSON.stringify(val)}`,
    v4((d) => (d.evidence.store.destination = val)),
    exp,
  );
}

// --- stack.adapter --------------------------------------------------------------------------
for (const [val, exp, label] of [
  ['node', 'accept'],
  ['python', 'accept'],
  ['a', 'accept'],
  ['toy_stack-2', 'accept'],
  ['a' + H('b', 63), 'accept', '64-character identifier'],
  ['a' + H('b', 64), INV, '65-character identifier'],
  ['Node', INV],
  ['1node', INV],
  ['node.js', INV],
  ['./node', INV],
  ['node --toy', INV],
  ['toy/stack', INV],
  ['tools/toy-stack.mjs', INV],
  ['', INV],
  ['_node', INV],
  ['-node', INV],
  [null, INV],
  [['node'], INV],
]) {
  cfg(
    `stack.adapter ${label ?? JSON.stringify(val)}`,
    v4((d) => (d.evidence.stack.adapter = val)),
    exp,
  );
}

// --- refs -----------------------------------------------------------------------------------
const sixteen = 'refs/' + Array.from({ length: 16 }, (_, i) => `s${i}`).join('/');
const seventeen = 'refs/' + Array.from({ length: 17 }, (_, i) => `s${i}`).join('/');
const ref255 = 'refs/' + H('a', 250);
const ref256 = 'refs/' + H('a', 251);
const refCases = [
  ['refs/toy/approvals', 'accept'],
  ['refs/temrax/approvals', 'accept'],
  ['refs/a', 'accept'],
  ['refs/1', 'accept'],
  ['refs/toy.x', 'accept'],
  ['refs/toy_x', 'accept'],
  ['refs/toy-x', 'accept'],
  ['refs/a.b_c-d/e1', 'accept'],
  [sixteen, 'accept', '16 segments'],
  [seventeen, INV, '17 segments'],
  [ref255, 'accept', '255 characters'],
  [ref256, INV, '256 characters'],
  ['refs/', INV],
  ['refs', INV],
  ['toy/approvals', INV],
  ['/refs/toy/approvals', INV],
  ['refs/toy/approvals/', INV],
  ['refs//toy', INV],
  ['REFS/toy', INV],
  ['refs/Toy/approvals', INV],
  ['refs/toy--x', INV],
  ['refs/toy..x', INV],
  ['refs/toy.-x', INV],
  ['refs/toy._x', INV],
  ['refs/-toy', INV],
  ['refs/toy-', INV],
  ['refs/.toy', INV],
  ['refs/toy.', INV],
  ['refs/_toy', INV],
  ['refs/heads/toy', INV],
  ['refs/tags/toy', INV],
  ['refs/remotes/toy', INV],
  ['refs/notes/toy', INV],
  ['refs/heads/toy/approvals', INV],
  ['refs/heads', 'accept'],
  ['refs/headsx/toy', 'accept'],
  ['refs/toy/heads/x', 'accept'],
  ['refs/toy/notes', 'accept'],
  ['refs/toy.lock', INV],
  ['refs/toy.lock/x', INV],
  ['refs/toy/approvals.lock', INV],
  ['refs/toy.locks', 'accept'],
  ['refs/lock', 'accept'],
  ['refs/toy-lock', 'accept'],
  ['refs/toy_lock', 'accept'],
  ['refs/a.lock.b', 'accept'],
  ['refs/toy x', INV],
  ['refs/toy/approvals ', INV],
  ['refs/toy~1', INV],
  ['refs/toy^x', INV],
  ['refs/toy:x', INV],
  ['refs/toy@{1}', INV],
  ['refs/toy\\x', INV, 'backslash'],
  ['refs/toy*', INV],
  ['refs/toy?', INV],
  ['refs/toy[x]', INV],
  ['refs/tóy', INV, 'non-ASCII letter'],
  ['refs/toy\u0001', INV, 'control character'],
  ['', INV],
  [null, INV],
  [1, INV],
  [['refs/toy/approvals'], INV],
];
for (const [val, exp, label] of refCases) {
  cfg(
    `git.approvalRef ${label ?? JSON.stringify(val)}`,
    v4((d) => (d.evidence.git.approvalRef = val)),
    exp,
  );
}
for (const [val, exp, label] of [
  ['refs/toy/marker', 'accept'],
  ['refs/temrax/marker', 'accept'],
  ['refs/toy-marker/a.b', 'accept'],
  ['refs/heads/toy', INV],
  ['refs/notes/toy-marker', INV],
  ['refs/toy/Marker', INV],
  ['refs/toy/marker.lock', INV],
  ['refs/toy/marker/', INV],
  ['toy/marker', INV],
  [seventeen.replace('refs/s0', 'refs/m0'), INV, '17 segments'],
  [ref256.replace('refs/a', 'refs/m'), INV, '256 characters'],
  [null, INV],
]) {
  cfg(
    `git.markerRef ${label ?? JSON.stringify(val)}`,
    v4((d) => (d.evidence.git.markerRef = val)),
    exp,
  );
}

// --- ref collisions stated in one document ---------------------------------------------------
const refs = (approvalRef, markerRef) => (d) => {
  d.evidence.git = {};
  if (approvalRef !== undefined) d.evidence.git.approvalRef = approvalRef;
  if (markerRef !== undefined) d.evidence.git.markerRef = markerRef;
};
cfg(
  'collision: approval ref equals marker ref',
  v4(refs('refs/toy/shared', 'refs/toy/shared')),
  INV,
);
cfg(
  'collision: marker ref contains approval ref',
  v4(refs('refs/toy/a/approvals', 'refs/toy/a')),
  INV,
);
cfg(
  'collision: approval ref contains marker ref',
  v4(refs('refs/toy/a', 'refs/toy/a/marker')),
  INV,
);
cfg(
  'collision: approval ref contains marker ref two levels down',
  v4(refs('refs/toy', 'refs/toy/x/marker')),
  INV,
);
cfg(
  'no collision: string-prefix siblings a and a-b',
  v4(refs('refs/toy/a', 'refs/toy/a-b')),
  'accept',
);
cfg(
  'no collision: string-prefix siblings a and ab',
  v4(refs('refs/toy/a', 'refs/toy/ab')),
  'accept',
);
cfg(
  'no collision: string-prefix siblings a and a.b',
  v4(refs('refs/toy/a.b', 'refs/toy/a')),
  'accept',
);
cfg(
  'collision: approval ref equals observation ref root',
  v4(refs('refs/temrax/toy-observation', 'refs/toy/marker')),
  INV,
);
cfg(
  'collision: marker ref equals observation ref root',
  v4(refs('refs/toy/approvals', 'refs/temrax/toy-observation')),
  INV,
);
cfg(
  'collision: approval ref inside observation ref root',
  v4(refs('refs/temrax/toy-observation/approvals', 'refs/toy/marker')),
  INV,
);
cfg(
  'collision: marker ref inside observation ref root',
  v4(refs('refs/toy/approvals', 'refs/temrax/toy-observation/operational')),
  INV,
);
cfg(
  'collision: approval ref refs/temrax contains observation ref root',
  v4(refs('refs/temrax', 'refs/toy/marker')),
  INV,
);
cfg(
  'collision: marker ref refs/temrax contains observation ref root',
  v4(refs('refs/toy/approvals', 'refs/temrax')),
  INV,
);
cfg(
  'no collision: sibling of observation ref root',
  v4(refs('refs/temrax/toy-observation-x', 'refs/toy/marker')),
  'accept',
);
cfg(
  'no collision: default refs beside namespace toy-observation',
  v4(refs('refs/temrax/approvals', 'refs/temrax/marker')),
  'accept',
);
cfg(
  'no collision: approval ref is root of the unstated default namespace',
  v4(refs('refs/temrax/observation', 'refs/toy/marker')),
  'accept',
);
cfg(
  'collision: namespace marker and stated marker ref',
  v4((d) => {
    d.observation.namespace = 'marker';
    refs(undefined, 'refs/temrax/marker')(d);
  }),
  INV,
);
cfg(
  'collision: namespace approvals and stated approval ref',
  v4((d) => {
    d.observation.namespace = 'approvals';
    refs('refs/temrax/approvals', undefined)(d);
  }),
  INV,
);
cfg(
  'collision: namespace toy and approval ref below it',
  v4((d) => {
    d.observation.namespace = 'toy';
    refs('refs/temrax/toy/approvals', 'refs/toy/marker')(d);
  }),
  INV,
);
cfg(
  'collision: namespace temrax and approval ref below its root',
  v4((d) => {
    d.observation.namespace = 'temrax';
    refs('refs/temrax/temrax/a', 'refs/toy/marker')(d);
  }),
  INV,
);
cfg(
  'no collision: namespace approvals with approval ref elsewhere',
  v4((d) => {
    d.observation.namespace = 'approvals';
    refs('refs/toy/approvals', 'refs/toy/marker')(d);
  }),
  'accept',
);
cfg(
  'layer check: only approval ref stated, root of default namespace',
  { schemaVersion: 4, evidence: { git: { approvalRef: 'refs/temrax/observation' } } },
  'accept',
);
cfg(
  'layer check: only marker ref stated, equal to default approval ref',
  { schemaVersion: 4, evidence: { git: { markerRef: 'refs/temrax/approvals' } } },
  'accept',
);
cfg(
  'layer check: only namespace approvals stated',
  { schemaVersion: 4, observation: { namespace: 'approvals' } },
  'accept',
);
cfg(
  'layer check: namespace approvals with evidence lacking git',
  {
    schemaVersion: 4,
    observation: { namespace: 'approvals' },
    evidence: { verify: { unknown: 'block' } },
  },
  'accept',
);
cfg(
  'layer check: namespace marker and approval ref stated without collision',
  {
    schemaVersion: 4,
    observation: { namespace: 'marker' },
    evidence: { git: { approvalRef: 'refs/toy/approvals' } },
  },
  'accept',
);
cfg(
  'layer check: namespace and approval ref only, colliding',
  {
    schemaVersion: 4,
    observation: { namespace: 'toy-ns' },
    evidence: { git: { approvalRef: 'refs/temrax/toy-ns' } },
  },
  INV,
);
cfg(
  'layer check: both refs only, colliding',
  {
    schemaVersion: 4,
    evidence: { git: { approvalRef: 'refs/toy', markerRef: 'refs/toy/marker' } },
  },
  INV,
);
cfg(
  'version 3 namespace approvals has no evidence check',
  { ...v3Doc, observation: { ...observation, namespace: 'approvals' } },
  'accept',
);
cfg(
  'version 2 namespace marker has no evidence check',
  { ...v2Doc, observation: { ...observation, namespace: 'marker' } },
  'accept',
);

// --- duplicate and prototype keys -----------------------------------------------------------
cfg(
  'duplicate evidence section key',
  v4((d) => (d[key(1, 'evidence')] = {})),
  INV,
);
cfg(
  'duplicate verify.unknown key',
  v4((d) => (d.evidence.verify[key(1, 'unknown')] = 'block')),
  INV,
);
cfg(
  'duplicate git.approvalRef key with the same value',
  v4((d) => (d.evidence.git[key(1, 'approvalRef')] = 'refs/toy/approvals')),
  INV,
);
cfg(
  'duplicate stack.adapter key',
  v4((d) => (d.evidence.stack[key(1, 'adapter')] = 'node')),
  INV,
);
cfg(
  '__proto__ key inside evidence',
  v4((d) => (d.evidence[key(1, '__proto__')] = {})),
  INV,
);
cfg(
  'constructor key inside evidence.stack',
  v4((d) => (d.evidence.stack[key(1, 'constructor')] = 'node')),
  INV,
);
cfg(
  'duplicate key decides before version 13',
  v4((d) => {
    d.schemaVersion = 13;
    d.evidence.store[key(1, 'destination')] = 'local';
  }),
  INV,
);
cfg(
  '__proto__ key decides before version 13',
  v4((d) => {
    d.schemaVersion = 13;
    d[key(1, '__proto__')] = {};
  }),
  INV,
);
cfg(
  'duplicate key decides before a secret value',
  v4((d) => {
    d.evidence.stack[key(1, 'adapter')] = 'node';
    d.evidence.stack.adapter = TOKEN;
  }),
  INV,
);

// --- secrets --------------------------------------------------------------------------------
cfg(
  'secret token as stack adapter',
  v4((d) => (d.evidence.stack.adapter = TOKEN)),
  SEC,
);
cfg(
  'credential URL as approval ref',
  v4((d) => (d.evidence.git.approvalRef = `${CRED_URL}example.invalid/toy`)),
  SEC,
);
cfg(
  'secret token as evidence key name',
  v4((d) => (d.evidence[TOKEN] = 1)),
  SEC,
);
cfg(
  'secret token decides before version 13',
  v4((d) => {
    d.schemaVersion = 13;
    d.evidence.stack.adapter = TOKEN;
  }),
  SEC,
);
cfg(
  'secret token decides before fractional version',
  v4((d) => {
    d.schemaVersion = raw('4.5');
    d.evidence.store.destination = TOKEN;
  }),
  SEC,
);
cfg(
  'secret token in an evidence section under version 3',
  { ...v3Doc, evidence: { stack: { adapter: TOKEN } } },
  SEC,
);
cfg(
  'secret token in an unknown evidence key',
  v4((d) => (d.evidence.stack.token = TOKEN)),
  SEC,
);

// --- JSON syntax and top-level shape --------------------------------------------------------
const v4Text = render(v4Doc);
cfg('invalid JSON: trailing comma', v4Text.slice(0, -1) + ',}', JSN);
cfg('invalid JSON: truncated', v4Text.slice(0, -1), JSN);
cfg('invalid JSON: empty text', '', JSN);
cfg('invalid JSON: single quotes', "{'schemaVersion':4}", JSN);
cfg(
  'invalid JSON: NaN value',
  '{"schemaVersion":4,"evidence":{"verify":{"growthApproval":NaN}}}',
  JSN,
);
cfg('invalid JSON: comment', '{"schemaVersion":4 /* toy */}', JSN);
cfg(
  'invalid JSON with a secret token',
  '{"schemaVersion":4,"evidence":{"stack":{"adapter":"' + TOKEN + '"}}',
  JSN,
);
cfg('top-level array', '[]', INV);
cfg('top-level number 4', '4', INV);
cfg('top-level null', 'null', INV);
cfg('top-level string', '"toy"', INV);

// --- version-3 rules kept in version 4 ------------------------------------------------------
cfg(
  'v4 lanes above load in one document',
  v4((d) => {
    d.execution.slots.load = 3;
    d.execution.slots.lanes = 4;
  }),
  INV,
);
cfg(
  'v4 lanes equal to load',
  v4((d) => {
    d.execution.slots.load = 3;
    d.execution.slots.lanes = 3;
  }),
  'accept',
);
cfg(
  'v4 lanes alone above the default load',
  v4((d) => (d.execution.slots = { lanes: 3 })),
  'accept',
);
cfg(
  'v4 credential name with the observation prefix',
  v4(
    (d) =>
      (d.credentials = {
        names: [...credentials.names, { provider: 'toy', name: 'TEMRAX_OBS_TOY' }],
      }),
  ),
  INV,
);
cfg(
  'v4 stateDir con',
  v4((d) => (d.execution.slots.stateDir = 'con')),
  INV,
);
cfg(
  'v4 stateDir com5',
  v4((d) => (d.execution.slots.stateDir = 'com5')),
  INV,
);
cfg(
  'v4 stateDir lpt9',
  v4((d) => (d.execution.slots.stateDir = 'lpt9')),
  INV,
);
cfg(
  'v4 stateDir com10',
  v4((d) => (d.execution.slots.stateDir = 'com10')),
  'accept',
);
cfg(
  'v4 resource provider redis',
  v4((d) => (d.execution.resources = [{ name: 'toy-cache', provider: 'redis' }])),
  INV,
);
cfg(
  'v4 duplicate resource names',
  v4(
    (d) =>
      (d.execution.resources = [
        { name: 'toy-none', provider: 'none' },
        { name: 'toy-none', provider: 'none' },
      ]),
  ),
  INV,
);
cfg(
  'v4 resource port 0',
  v4((d) => (d.execution.resources[0].port = 0)),
  INV,
);
cfg(
  'v4 resource port 65536',
  v4((d) => (d.execution.resources[0].port = 65536)),
  INV,
);
cfg(
  'v4 resource port 65535',
  v4((d) => (d.execution.resources[0].port = 65535)),
  'accept',
);
cfg(
  'v4 load 257',
  v4((d) => {
    d.execution.slots.load = 257;
    d.execution.slots.lanes = 1;
  }),
  INV,
);
cfg(
  'v4 acquisitionDeadlineMs token 2.0',
  v4((d) => (d.execution.slots.acquisitionDeadlineMs = raw('2.0'))),
  'accept',
);
cfg(
  'v4 acquisitionDeadlineMs token 2.00000000000000001',
  v4((d) => (d.execution.slots.acquisitionDeadlineMs = raw('2.00000000000000001'))),
  INV,
);
cfg(
  'v4 observation namespace with capital letter',
  v4((d) => (d.observation.namespace = 'Toy-observation')),
  INV,
);
cfg(
  'v4 observation namespace of 33 characters',
  v4((d) => (d.observation.namespace = H('a', 33))),
  INV,
);
cfg(
  'v4 observation namespace of 32 characters',
  v4((d) => (d.observation.namespace = H('a', 32))),
  'accept',
);
cfg(
  'v4 observation namespace with double hyphen',
  v4((d) => (d.observation.namespace = 'toy--observation')),
  INV,
);
cfg(
  'v4 observation namespace with underscore',
  v4((d) => (d.observation.namespace = 'toy_observation')),
  INV,
);
cfg(
  'v4 router effectLevel required',
  v4((d) => (d.router.effectLevel = 'required')),
  'accept',
);
cfg(
  'v4 router effectLevel blocking',
  v4((d) => (d.router.effectLevel = 'blocking')),
  INV,
);
cfg(
  'v4 router null field',
  v4((d) => (d.router.timeoutMs = null)),
  INV,
);

// =============================================================================================
// Layers (resolveConfig)
// =============================================================================================

const evFixture = clone(evidenceFixture);
const routerOverride = (v) => ({ schemaVersion: v, router: { maxBudgetUsd: 1 } });
const LP = (code) => ({ code, layer: 'project' });
const LO = (code) => ({ code, layer: 'override' });
const LE = (code) => ({ code, layer: 'effective' });

layer('no layers: version 1 effective, evidence defaults', null, null, 'accept', evidenceDefaults);
layer(
  'project version 1 router-only',
  { schemaVersion: 1, router: { route: 'api-first' } },
  null,
  'accept',
  evidenceDefaults,
);
layer('project version 1 fixture', v1Doc, null, 'accept', evidenceDefaults);
layer('project version 2 fixture', v2Doc, null, 'accept', evidenceDefaults);
layer('project version 3 fixture', v3Doc, null, 'accept', evidenceDefaults);
layer('project version 4 minimal', { schemaVersion: 4 }, null, 'accept', evidenceDefaults);
layer('project version 4 fixture', v4Doc, null, 'accept', evFixture);
layer(
  'project version 4 with version token 40e-1',
  { ...v4Doc, schemaVersion: raw('40e-1') },
  null,
  'accept',
  evFixture,
);
layer(
  'project version 4 without evidence section',
  { ...v3Doc, schemaVersion: 4 },
  null,
  'accept',
  evidenceDefaults,
);
layer(
  'project version 4 empty evidence section',
  { schemaVersion: 4, evidence: {} },
  null,
  'accept',
  evidenceDefaults,
);
layer(
  'project version 4 empty verify subsection',
  { schemaVersion: 4, evidence: { verify: {} } },
  null,
  'accept',
  evidenceDefaults,
);
layer(
  'partial: verify.unknown block',
  { schemaVersion: 4, evidence: { verify: { unknown: 'block' } } },
  null,
  'accept',
  ev((e) => (e.verify.unknown = 'block')),
);
layer(
  'partial: growthApproval zero is a value',
  { schemaVersion: 4, evidence: { verify: { growthApproval: 0 } } },
  null,
  'accept',
  ev((e) => (e.verify.growthApproval = 0)),
);
layer(
  'partial: growthApproval token 35.0',
  { schemaVersion: 4, evidence: { verify: { growthApproval: raw('35.0') } } },
  null,
  'accept',
  ev((e) => (e.verify.growthApproval = 35)),
);
layer(
  'partial: effectLevel required',
  { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
  null,
  'accept',
  ev((e) => (e.verify.effectLevel = 'required')),
);
layer(
  'partial: approval ref only',
  { schemaVersion: 4, evidence: { git: { approvalRef: 'refs/toy/approvals' } } },
  null,
  'accept',
  ev((e) => (e.git.approvalRef = 'refs/toy/approvals')),
);
layer(
  'partial: marker ref only',
  { schemaVersion: 4, evidence: { git: { markerRef: 'refs/toy/marker' } } },
  null,
  'accept',
  ev((e) => (e.git.markerRef = 'refs/toy/marker')),
);
layer(
  'partial: approval ref below the default approval ref path',
  { schemaVersion: 4, evidence: { git: { approvalRef: 'refs/temrax/approvals/x' } } },
  null,
  'accept',
  ev((e) => (e.git.approvalRef = 'refs/temrax/approvals/x')),
);
layer(
  'partial: collection and store',
  {
    schemaVersion: 4,
    evidence: { collection: { recommendAfter: 10000 }, store: { destination: 'ci-artifact' } },
  },
  null,
  'accept',
  ev((e) => {
    e.collection.recommendAfter = 10000;
    e.store.destination = 'ci-artifact';
  }),
);
layer(
  'partial: stack adapter python',
  { schemaVersion: 4, evidence: { stack: { adapter: 'python' } } },
  null,
  'accept',
  ev((e) => (e.stack.adapter = 'python')),
);
layer(
  'partial: bounds growth 100000 and recommendAfter 1',
  {
    schemaVersion: 4,
    evidence: { verify: { growthApproval: 100000 }, collection: { recommendAfter: 1 } },
  },
  null,
  'accept',
  ev((e) => {
    e.verify.growthApproval = 100000;
    e.collection.recommendAfter = 1;
  }),
);
layer(
  'override version 1 router beside a version 4 project',
  v4Doc,
  routerOverride(1),
  'accept',
  evFixture,
);
layer(
  'override version 2 router route beside a version 4 project',
  v4Doc,
  { schemaVersion: 2, router: { route: 'subscription-only' } },
  'accept',
  evFixture,
);
layer(
  'override version 3 router timeout beside a version 4 project',
  v4Doc,
  { schemaVersion: 3, router: { timeoutMs: 120000 } },
  'accept',
  evFixture,
);
layer(
  'override version 4 router assignments beside a version 4 project',
  v4Doc,
  { schemaVersion: 4, router: { assignments: [{ role: 'reviewer', profiles: ['toy-review'] }] } },
  'accept',
  evFixture,
);
layer(
  'override version 4 router without project: version 1 effective',
  null,
  routerOverride(4),
  'accept',
  evidenceDefaults,
);
layer(
  'override version 4 empty evidence section',
  v4Doc,
  { schemaVersion: 4, evidence: {} },
  LO('protected_override'),
);
layer(
  'override version 4 evidence verify.unknown',
  v4Doc,
  { schemaVersion: 4, evidence: { verify: { unknown: 'broad' } } },
  LO('protected_override'),
);
layer(
  'override version 4 evidence approval ref',
  v4Doc,
  { schemaVersion: 4, evidence: { git: { approvalRef: 'refs/toy/other' } } },
  LO('protected_override'),
);
layer(
  'override version 4 evidence stack adapter without project',
  null,
  { schemaVersion: 4, evidence: { stack: { adapter: 'python' } } },
  LO('protected_override'),
);
layer(
  'override version 4 evidence beside a version 3 project',
  v3Doc,
  { schemaVersion: 4, evidence: { store: { destination: 'local' } } },
  LO('protected_override'),
);
layer(
  'override version 4 observation',
  v4Doc,
  { schemaVersion: 4, observation: { namespace: 'toy-other' } },
  LO('protected_override'),
);
layer(
  'override version 4 execution',
  v4Doc,
  { schemaVersion: 4, execution: { slots: { load: 1, lanes: 1 } } },
  LO('protected_override'),
);
layer(
  'override version 4 router effect level',
  v4Doc,
  { schemaVersion: 4, router: { effectLevel: 'required' } },
  LO('protected_override'),
);
layer(
  'override version 1 carrying an evidence section',
  v4Doc,
  { schemaVersion: 1, evidence: {} },
  LO(INV),
);
layer(
  'override version 4 with an invalid evidence value',
  v4Doc,
  { schemaVersion: 4, evidence: { verify: { unknown: 'none' } } },
  LO(INV),
);
layer('override version 11', v4Doc, routerOverride(11), 'accept', evFixture);
layer('override version 12', v4Doc, routerOverride(12), 'accept', evFixture);
layer('override version 13', v4Doc, routerOverride(13), LO(UNS));
layer('override invalid JSON', v4Doc, '{"schemaVersion":1,', LO(JSN));
layer('override secret token', v4Doc, { schemaVersion: 1, router: { route: TOKEN } }, LO(SEC));
layer(
  'effective: namespace approvals beside default approval ref',
  { schemaVersion: 4, observation: { namespace: 'approvals' } },
  null,
  LE(INV),
);
layer(
  'effective: namespace marker beside default marker ref',
  { schemaVersion: 4, observation: { namespace: 'marker' } },
  null,
  LE(INV),
);
layer(
  'effective: marker ref equal to default approval ref',
  { schemaVersion: 4, evidence: { git: { markerRef: 'refs/temrax/approvals' } } },
  null,
  LE(INV),
);
layer(
  'effective: approval ref equal to default marker ref',
  { schemaVersion: 4, evidence: { git: { approvalRef: 'refs/temrax/marker' } } },
  null,
  LE(INV),
);
layer(
  'effective: approval ref equal to default namespace root',
  { schemaVersion: 4, evidence: { git: { approvalRef: 'refs/temrax/observation' } } },
  null,
  LE(INV),
);
layer(
  'effective: approval ref inside default namespace root',
  { schemaVersion: 4, evidence: { git: { approvalRef: 'refs/temrax/observation/approvals' } } },
  null,
  LE(INV),
);
layer(
  'effective: marker ref refs/temrax contains the defaults',
  { schemaVersion: 4, evidence: { git: { markerRef: 'refs/temrax' } } },
  null,
  LE(INV),
);
layer(
  'effective: marker ref inside default approval ref',
  { schemaVersion: 4, evidence: { git: { markerRef: 'refs/temrax/approvals/marker' } } },
  null,
  LE(INV),
);
layer(
  'effective: namespace approvals beside a version 1 override',
  { schemaVersion: 4, observation: { namespace: 'approvals' } },
  routerOverride(1),
  LE(INV),
);
layer(
  'no collision: namespace approvals with own approval ref',
  {
    schemaVersion: 4,
    observation: { namespace: 'approvals' },
    evidence: { git: { approvalRef: 'refs/toy/approvals' } },
  },
  null,
  'accept',
  ev((e) => (e.git.approvalRef = 'refs/toy/approvals')),
);
layer(
  'no collision: approval ref refs/temrax/observation with namespace toy-ns',
  {
    schemaVersion: 4,
    observation: { namespace: 'toy-ns' },
    evidence: { git: { approvalRef: 'refs/temrax/observation' } },
  },
  null,
  'accept',
  ev((e) => (e.git.approvalRef = 'refs/temrax/observation')),
);
layer(
  'no collision: namespace marker-x beside default marker ref',
  { schemaVersion: 4, observation: { namespace: 'marker-x' } },
  null,
  'accept',
  evidenceDefaults,
);
layer(
  'project layer: approval ref equals marker ref',
  {
    schemaVersion: 4,
    evidence: { git: { approvalRef: 'refs/toy/same', markerRef: 'refs/toy/same' } },
  },
  null,
  LP(INV),
);
layer(
  'project layer: namespace toy with approval ref at its root',
  {
    schemaVersion: 4,
    observation: { namespace: 'toy' },
    evidence: { git: { approvalRef: 'refs/temrax/toy' } },
  },
  null,
  LP(INV),
);
layer(
  'project layer: explicit default namespace with approval ref at its root',
  {
    schemaVersion: 4,
    observation: { namespace: 'observation' },
    evidence: { git: { approvalRef: 'refs/temrax/observation' } },
  },
  null,
  LP(INV),
);
layer(
  'project layer: ref below refs/heads',
  { schemaVersion: 4, evidence: { git: { markerRef: 'refs/heads/toy' } } },
  null,
  LP(INV),
);
layer(
  'project layer: secret token in evidence',
  { schemaVersion: 4, evidence: { stack: { adapter: TOKEN } } },
  null,
  LP(SEC),
);
// The v5 store default still applies (docs/design/config-v5-contract-head-v2.md:35, docs/delivery/contract-heads.md:33).
layer('project layer: version 11', { ...v4Doc, schemaVersion: 11 }, null, 'accept', {
  ...evFixture,
  git: { ...evFixture.git, contractRef: 'refs/temrax/contracts' },
});
layer('project layer: version 12', { ...v4Doc, schemaVersion: 12 }, null, 'accept', {
  ...evFixture,
  git: { ...evFixture.git, contractRef: 'refs/temrax/contracts' },
});
layer('project layer: version 13', { ...v4Doc, schemaVersion: 13 }, null, LP(UNS));
layer('project layer: version 3 with evidence', { ...v3Doc, evidence: {} }, null, LP(INV));
layer(
  'project layer: invalid evidence value with a valid override',
  { schemaVersion: 4, evidence: { store: { destination: 'ci' } } },
  routerOverride(1),
  LP(INV),
);
layer(
  'version 3 project with namespace approvals keeps its meaning',
  { ...v3Doc, observation: { ...observation, namespace: 'approvals' } },
  null,
  'accept',
  evidenceDefaults,
);
layer(
  'version 2 project with namespace marker keeps its meaning',
  { ...v2Doc, observation: { ...observation, namespace: 'marker' } },
  null,
  'accept',
  evidenceDefaults,
);
layer(
  'version 4 project raising lanes alone above the default load',
  { schemaVersion: 4, execution: { slots: { lanes: 3 } } },
  null,
  LE(INV),
);
layer(
  'version 4 project lanes and load 3',
  { schemaVersion: 4, execution: { slots: { lanes: 3, load: 3 } } },
  null,
  'accept',
  evidenceDefaults,
);

// =============================================================================================
// Verify records (parseVerifyRecord)
// =============================================================================================

// --- rows common to every kind --------------------------------------------------------------
for (const k of kindNames) {
  const v = examples[k];
  const other = kindNames[(kindNames.indexOf(k) + 1) % kindNames.length];
  rec('valid example', k, v, 'accept');
  for (const [tok, exp] of [
    ['1.0', 'accept'],
    ['10e-1', 'accept'],
    ['0.1e1', 'accept'],
    ['2', UNS],
    ['2.0', UNS],
    ['3', k === 'plan-approval' ? INV : UNS],
    ['1e400', UNS],
    ['0', INV],
    ['-1', INV],
    ['0.5', INV],
    ['1.5', INV],
    ['1.0000000000000000001', INV],
    ['"1"', INV],
    ['null', INV],
    ['true', INV],
  ]) {
    rec(
      `version token ${tok}`,
      k,
      m(v, (d) => (d.schemaVersion = raw(tok))),
      exp,
    );
  }
  rec(
    'version absent',
    k,
    m(v, (d) => delete d.schemaVersion),
    INV,
  );
  rec(
    `kind names ${other}`,
    k,
    m(v, (d) => (d.kind = other)),
    INV,
  );
  rec(`valid ${k} text asked as ${other}`, other, v, INV);
  rec(
    'kind absent',
    k,
    m(v, (d) => delete d.kind),
    INV,
  );
  rec(
    'kind null',
    k,
    m(v, (d) => (d.kind = null)),
    INV,
  );
  rec(
    'kind in capitals',
    k,
    m(v, (d) => (d.kind = k.toUpperCase())),
    INV,
  );
  rec(
    'version 2 decides before a wrong kind',
    k,
    m(v, (d) => {
      d.schemaVersion = 2;
      d.kind = other;
    }),
    UNS,
  );
  rec(
    'version 2 decides before structure',
    k,
    m(v, (d) => {
      d.schemaVersion = 2;
      d.toy = 1;
    }),
    UNS,
  );
  rec(
    'wrong kind decides before structure',
    k,
    m(v, (d) => {
      d.kind = other;
      d.toy = 1;
    }),
    INV,
  );
  rec(
    'extra top-level field',
    k,
    m(v, (d) => (d.note = 'toy')),
    INV,
  );
  for (const field of Object.keys(v)) {
    if (field === 'schemaVersion' || field === 'kind') continue;
    rec(
      `missing field ${field}`,
      k,
      m(v, (d) => delete d[field]),
      INV,
    );
  }
  rec(
    'duplicate kind key',
    k,
    m(v, (d) => (d[key(1, 'kind')] = k)),
    INV,
  );
  rec(
    'duplicate schemaVersion key',
    k,
    m(v, (d) => (d[key(1, 'schemaVersion')] = 1)),
    INV,
  );
  rec(
    '__proto__ key',
    k,
    m(v, (d) => (d[key(1, '__proto__')] = {})),
    INV,
  );
  rec(
    'constructor key',
    k,
    m(v, (d) => (d[key(1, 'constructor')] = 1)),
    INV,
  );
  rec(
    '__proto__ key decides before version 2',
    k,
    m(v, (d) => {
      d.schemaVersion = 2;
      d[key(1, '__proto__')] = {};
    }),
    INV,
  );
  rec(
    'duplicate key decides before version 2',
    k,
    m(v, (d) => {
      d.schemaVersion = 2;
      d[key(1, 'kind')] = k;
    }),
    INV,
  );
  rec(
    'secret token in an extra field',
    k,
    m(v, (d) => (d.toy = TOKEN)),
    SEC,
  );
  rec(
    'secret token as a key name',
    k,
    m(v, (d) => (d[TOKEN] = 1)),
    SEC,
  );
  rec(
    'credential URL in an extra field',
    k,
    m(v, (d) => (d.toy = `${CRED_URL}example.invalid/toy`)),
    SEC,
  );
  rec(
    'secret token decides before version 2',
    k,
    m(v, (d) => {
      d.schemaVersion = 2;
      d.toy = TOKEN;
    }),
    SEC,
  );
  rec(
    'secret token decides before a wrong kind',
    k,
    m(v, (d) => {
      d.kind = other;
      d.toy = TOKEN;
    }),
    SEC,
  );
  rec(
    'duplicate key decides before a secret token',
    k,
    m(v, (d) => {
      d[key(1, 'kind')] = k;
      d.toy = TOKEN;
    }),
    INV,
  );
  const text = render(v);
  rec('invalid JSON: truncated', k, text.slice(0, -1), JSN);
  rec('invalid JSON: trailing comma', k, text.slice(0, -1) + ',}', JSN);
  rec('invalid JSON with a secret token', k, text.slice(0, -1) + `,"toy":"${TOKEN}"`, JSN);
  rec('top-level array', k, `[${text}]`, INV);
  rec('top-level null', k, 'null', INV);
  rec('empty text', k, '', JSN);
}

// --- timestamps (plan-approval approvedAt) ---------------------------------------------------
const timestampCases = [
  ['2026-12-04T09:30:00Z', 'accept'],
  ['2026-12-04T09:30:00.1Z', 'accept'],
  ['2026-12-04T09:30:00.123456789Z', 'accept'],
  ['2026-12-31T23:59:59.999999999Z', 'accept'],
  ['2028-02-29T00:00:00Z', 'accept'],
  ['2000-02-29T00:00:00Z', 'accept'],
  ['2026-12-04T09:30:00.1234567890Z', INV],
  ['2026-12-04T09:30:00.Z', INV],
  ['2026-12-04T09:30:00', INV],
  ['2026-12-04T09:30:00+00:00', INV],
  ['2026-12-04T09:30:00z', INV],
  ['2026-12-04t09:30:00Z', INV],
  ['2026-12-04 09:30:00Z', INV],
  ['2026-12-04', INV],
  ['2026-12-04T09:30Z', INV],
  ['2026-02-29T00:00:00Z', INV],
  ['2100-02-29T00:00:00Z', INV],
  ['1900-02-29T00:00:00Z', INV],
  ['2026-04-31T00:00:00Z', INV],
  ['2026-13-01T00:00:00Z', INV],
  ['2026-00-10T00:00:00Z', INV],
  ['2026-12-00T00:00:00Z', INV],
  ['2026-12-04T24:00:00Z', INV],
  ['2026-12-04T09:60:00Z', INV],
  ['2026-12-31T23:59:60Z', INV],
  ['2026-06-30T23:59:60Z', INV],
  ['26-12-04T09:30:00Z', INV],
  ['+02026-12-04T09:30:00Z', INV],
  ['2026-12-4T09:30:00Z', INV],
  [1764840600, INV],
  [null, INV],
];
for (const [val, exp] of timestampCases) {
  rec(
    `approvedAt ${JSON.stringify(val)}`,
    'plan-approval',
    m(approval, (d) => (d.approvedAt = val)),
    exp,
  );
}
rec(
  'startedAt leap second',
  'dispatch',
  m(dispatch, (d) => (d.startedAt = '2026-12-31T23:59:60Z')),
  INV,
);
rec(
  'startedAt 2026-02-29',
  'dispatch',
  m(dispatch, (d) => (d.startedAt = '2026-02-29T09:31:00Z')),
  INV,
);
rec(
  'startedAt nine fraction digits',
  'dispatch',
  m(dispatch, (d) => (d.startedAt = '2026-12-04T09:31:00.000000001Z')),
  'accept',
);
rec(
  'receipt endedAt with offset',
  'step-record',
  m(stepRecord, (d) => (d.receipt.endedAt = '2026-12-04T10:32:10+01:00')),
  INV,
);
rec(
  'receipt endedAt 2026-11-31',
  'step-record',
  m(stepRecord, (d) => (d.receipt.endedAt = '2026-11-31T09:32:10Z')),
  INV,
);
rec(
  'finishedAt hour 24',
  'green-record',
  m(green, (d) => (d.finishedAt = '2026-12-04T24:00:00Z')),
  INV,
);
rec(
  'finishedAt ten fraction digits',
  'green-record',
  m(green, (d) => (d.finishedAt = '2026-12-04T09:33:00.0000000000Z')),
  INV,
);
rec(
  'updatedAt leap second',
  'marker',
  m(marker, (d) => (d.updatedAt = '2026-06-30T23:59:60Z')),
  INV,
);
rec(
  'running since 2026-02-29',
  'marker',
  m(marker, (d) => (d.running.since = '2026-02-29T09:00:00Z')),
  INV,
);
rec(
  'updatedAt with fraction',
  'marker',
  m(marker, (d) => (d.updatedAt = '2026-12-04T09:00:00.5Z')),
  'accept',
);

// --- contract-head --------------------------------------------------------------------------
const CH = 'contract-head';
const ch = (fn) => m(contractHead, fn);
rec(
  'scope repository',
  CH,
  ch((d) => (d.scope = 'repository')),
  'accept',
);
rec(
  'scope empty list',
  CH,
  ch((d) => (d.scope = [])),
  INV,
);
rec(
  'scope Repository',
  CH,
  ch((d) => (d.scope = 'Repository')),
  INV,
);
rec(
  'scope all',
  CH,
  ch((d) => (d.scope = 'all')),
  INV,
);
rec(
  'scope null',
  CH,
  ch((d) => (d.scope = null)),
  INV,
);
rec(
  'scope single folder',
  CH,
  ch((d) => (d.scope = ['packages/'])),
  'accept',
);
rec(
  'scope unsorted',
  CH,
  ch((d) => (d.scope = ['packages/toy/', 'docs/toy.md'])),
  INV,
);
rec(
  'scope duplicate',
  CH,
  ch((d) => (d.scope = ['docs/toy.md', 'docs/toy.md'])),
  INV,
);
rec(
  'scope path and folder of the same name',
  CH,
  ch((d) => (d.scope = ['packages/toy', 'packages/toy/'])),
  'accept',
);
rec(
  'scope folder with empty segment',
  CH,
  ch((d) => (d.scope = ['packages//'])),
  INV,
);
rec(
  'scope bare slash',
  CH,
  ch((d) => (d.scope = ['/'])),
  INV,
);
rec(
  'scope leading slash',
  CH,
  ch((d) => (d.scope = ['/packages/toy/'])),
  INV,
);
rec(
  'scope with dot-dot segment',
  CH,
  ch((d) => (d.scope = ['packages/../toy/'])),
  INV,
);
rec(
  'scope with dot segment',
  CH,
  ch((d) => (d.scope = ['packages/./toy/'])),
  INV,
);
rec(
  'scope with backslash',
  CH,
  ch((d) => (d.scope = ['packages\\toy/'])),
  INV,
);
rec(
  'scope 1024 entries',
  CH,
  ch((d) => (d.scope = Array.from({ length: 1024 }, (_, i) => `p${String(i).padStart(4, '0')}/`))),
  'accept',
);
rec(
  'scope 1025 entries',
  CH,
  ch((d) => (d.scope = Array.from({ length: 1025 }, (_, i) => `p${String(i).padStart(4, '0')}/`))),
  INV,
);
rec(
  'scope prefix of a 1024-character path plus slash',
  CH,
  ch((d) => (d.scope = [H('a', 1024) + '/'])),
  'accept',
);
rec(
  'scope sorted by UTF-16 code units',
  CH,
  ch((d) => (d.scope = ['docs/\u{1F600}/', 'docs/！/'])),
  'accept',
);
rec(
  'scope sorted by code points only',
  CH,
  ch((d) => (d.scope = ['docs/！/', 'docs/\u{1F600}/'])),
  INV,
);
rec(
  'scope capital before lowercase',
  CH,
  ch((d) => (d.scope = ['Docs/', 'docs/'])),
  'accept',
);
rec(
  'scope lowercase before capital',
  CH,
  ch((d) => (d.scope = ['docs/', 'Docs/'])),
  INV,
);
rec(
  'risks empty',
  CH,
  ch((d) => (d.risks = [])),
  'accept',
);
rec(
  'risks unsorted',
  CH,
  ch((d) => (d.risks = ['toy-risk', 'alpha-risk'])),
  INV,
);
rec(
  'risks sorted pair',
  CH,
  ch((d) => (d.risks = ['alpha-risk', 'toy-risk'])),
  'accept',
);
rec(
  'risks duplicate',
  CH,
  ch((d) => (d.risks = ['toy-risk', 'toy-risk'])),
  INV,
);
rec(
  'risks capital identifier',
  CH,
  ch((d) => (d.risks = ['Toy-risk'])),
  INV,
);
rec(
  'risks identifier starting with a digit',
  CH,
  ch((d) => (d.risks = ['1risk'])),
  INV,
);
rec(
  'risks identifier with dot',
  CH,
  ch((d) => (d.risks = ['toy.risk'])),
  INV,
);
rec(
  'risks 64-character identifier',
  CH,
  ch((d) => (d.risks = ['r' + H('x', 63)])),
  'accept',
);
rec(
  'risks 65-character identifier',
  CH,
  ch((d) => (d.risks = ['r' + H('x', 64)])),
  INV,
);
rec(
  'risks 256 entries',
  CH,
  ch((d) => (d.risks = Array.from({ length: 256 }, (_, i) => `r${String(i).padStart(3, '0')}`))),
  'accept',
);
rec(
  'risks 257 entries',
  CH,
  ch((d) => (d.risks = Array.from({ length: 257 }, (_, i) => `r${String(i).padStart(3, '0')}`))),
  INV,
);
rec(
  'criteria empty',
  CH,
  ch((d) => (d.criteria = [])),
  'accept',
);
rec(
  'criteria sorted by id',
  CH,
  ch(
    (d) =>
      (d.criteria = [
        { id: 'alpha', tests: ['a.test.ts'] },
        { id: 'beta', tests: ['b.test.ts'] },
      ]),
  ),
  'accept',
);
rec(
  'criteria unsorted by id',
  CH,
  ch(
    (d) =>
      (d.criteria = [
        { id: 'beta', tests: ['b.test.ts'] },
        { id: 'alpha', tests: ['a.test.ts'] },
      ]),
  ),
  INV,
);
rec(
  'criteria tests empty',
  CH,
  ch((d) => (d.criteria[0].tests = [])),
  INV,
);
rec(
  'criteria tests unsorted',
  CH,
  ch(
    (d) =>
      (d.criteria[0].tests = ['packages/toy/test/beta.test.ts', 'packages/toy/test/alpha.test.ts']),
  ),
  INV,
);
rec(
  'criteria tests duplicate',
  CH,
  ch(
    (d) =>
      (d.criteria[0].tests = [
        'packages/toy/test/alpha.test.ts',
        'packages/toy/test/alpha.test.ts',
      ]),
  ),
  INV,
);
rec(
  'criteria tests folder',
  CH,
  ch((d) => (d.criteria[0].tests = ['packages/toy/test/'])),
  INV,
);
rec(
  'criteria tests repository',
  CH,
  ch((d) => (d.criteria[0].tests = 'repository')),
  INV,
);
rec(
  'criteria id capital',
  CH,
  ch((d) => (d.criteria[0].id = 'Toy-criterion')),
  INV,
);
rec(
  'criteria id null',
  CH,
  ch((d) => (d.criteria[0].id = null)),
  INV,
);
rec(
  'criteria entry extra field',
  CH,
  ch((d) => (d.criteria[0].note = 'toy')),
  INV,
);
rec(
  'criteria entry missing tests',
  CH,
  ch((d) => delete d.criteria[0].tests),
  INV,
);
rec(
  'protective false',
  CH,
  ch((d) => (d.protective = false)),
  'accept',
);
rec(
  'protective string',
  CH,
  ch((d) => (d.protective = 'true')),
  INV,
);
rec(
  'protective null',
  CH,
  ch((d) => (d.protective = null)),
  INV,
);
rec(
  'protective number',
  CH,
  ch((d) => (d.protective = 1)),
  INV,
);
for (const [val, exp, label] of [
  ['9', 'accept'],
  ['m-9_1.x', 'accept'],
  ['A' + H('b', 63), 'accept', '64 characters'],
  ['A' + H('b', 64), INV, '65 characters'],
  ['.M9', INV],
  ['-M9', INV],
  ['M9/1', INV],
  ['M9 1', INV],
  ['M9:1', INV],
  ['', INV],
  [null, INV],
  [9, INV],
]) {
  rec(
    `package ${label ?? JSON.stringify(val)}`,
    CH,
    ch((d) => (d.package = val)),
    exp,
  );
}
rec(
  'secret token as package',
  CH,
  ch((d) => (d.package = TOKEN)),
  SEC,
);

// --- step -----------------------------------------------------------------------------------
const ST = 'step';
const sv = (fn) => stepDoc(m(testBody, fn)); // mutate, recompute id
const stale = (fn, id = T.id) => ({ ...stepDoc(m(testBody, fn)), id });
rec('build example', ST, stepDoc(buildBody), 'accept');
rec('static example', ST, stepDoc(staticBody), 'accept');
rec('id of another step', ST, { ...step, id: Bs.id }, INV);
rec('id all f', ST, { ...step, id: D('f') }, INV);
rec('id in capitals', ST, { ...step, id: T.id.toUpperCase() }, INV);
rec('id 63 digits', ST, { ...step, id: T.id.slice(1) }, INV);
rec('id null', ST, { ...step, id: null }, INV);
rec(
  'label changed, identity kept',
  ST,
  stale((s) => (s.label = 'toy-renamed')),
  'accept',
);
rec(
  'fixed, risks and criteria changed, identity kept',
  ST,
  stale((s) => {
    s.fixed = true;
    s.risks = [];
    s.criteria = ['other-criterion'];
  }),
  'accept',
);
rec(
  'needs window changed, identity kept',
  ST,
  stale((s) => (s.needs.window = true)),
  'accept',
);
rec(
  'needs capture on a test, identity kept',
  ST,
  stale((s) => (s.needs.capture = true)),
  'accept',
);
rec(
  'stale id after members change',
  ST,
  stale((s) => (s.members = ['packages/toy/test/alpha.test.ts'])),
  INV,
);
rec(
  'stale id after runner change',
  ST,
  stale((s) => (s.runner = 'other-runner')),
  INV,
);
rec(
  'stale id after testKind change',
  ST,
  stale((s) => (s.testKind = 'browser')),
  INV,
);
rec(
  'stale id after tool change',
  ST,
  stale((s) => (s.command.tool = 'deno')),
  INV,
);
rec(
  'stale id after args change',
  ST,
  stale((s) => (s.command.args = ['--test'])),
  INV,
);
rec(
  'stale id after args order change',
  ST,
  stale((s) => (s.command.args = ['packages/toy/test/alpha.test.ts', '--test'])),
  INV,
);
rec(
  'stale id after cwd change',
  ST,
  stale((s) => (s.command.cwd = 'packages/toy')),
  INV,
);
rec(
  'stale id after inputs change',
  ST,
  stale((s) => (s.inputs = 'repository')),
  INV,
);
rec(
  'stale id after outputs change',
  ST,
  stale((s) => (s.outputs = [])),
  INV,
);
rec(
  'stale id after resources change',
  ST,
  stale((s) => (s.resources = ['toy-db'])),
  INV,
);
rec(
  'stale id after class change',
  ST,
  stale((s) => {
    s.class = 'build';
    s.testKind = null;
    s.runner = null;
    s.members = [];
  }),
  INV,
);
rec(
  'test without testKind',
  ST,
  sv((s) => (s.testKind = null)),
  INV,
);
rec(
  'test without runner',
  ST,
  sv((s) => (s.runner = null)),
  INV,
);
rec(
  'test without members',
  ST,
  sv((s) => (s.members = [])),
  INV,
);
rec(
  'test with one member',
  ST,
  sv((s) => (s.members = ['packages/toy/test/alpha.test.ts'])),
  'accept',
);
rec('build with testKind', ST, stepDoc(m(buildBody, (s) => (s.testKind = 'unit'))), INV);
rec('build with runner', ST, stepDoc(m(buildBody, (s) => (s.runner = 'toy-runner'))), INV);
rec('static with testKind', ST, stepDoc(m(staticBody, (s) => (s.testKind = 'unit'))), INV);
rec('static with runner', ST, stepDoc(m(staticBody, (s) => (s.runner = 'toy-runner'))), INV);
rec('build needing capture', ST, stepDoc(m(buildBody, (s) => (s.needs.capture = true))), INV);
rec('static needing capture', ST, stepDoc(m(staticBody, (s) => (s.needs.capture = true))), INV);
rec(
  'build needing the window',
  ST,
  stepDoc(m(buildBody, (s) => (s.needs.window = true))),
  'accept',
);
rec(
  'test needing capture and window',
  ST,
  sv((s) => {
    s.needs.capture = true;
    s.needs.window = true;
  }),
  'accept',
);
rec(
  'build with members',
  ST,
  stepDoc(m(buildBody, (s) => (s.members = ['packages/toy/src/alpha.ts']))),
  'accept',
);
rec(
  'class lint',
  ST,
  sv((s) => (s.class = 'lint')),
  INV,
);
rec(
  'class null',
  ST,
  sv((s) => (s.class = null)),
  INV,
);
rec(
  'class Test',
  ST,
  sv((s) => (s.class = 'Test')),
  INV,
);
rec(
  'label capital',
  ST,
  sv((s) => (s.label = 'Toy-unit')),
  INV,
);
rec(
  'label null',
  ST,
  sv((s) => (s.label = null)),
  INV,
);
rec(
  'label with space',
  ST,
  sv((s) => (s.label = 'toy unit')),
  INV,
);
rec(
  'label 64 characters',
  ST,
  sv((s) => (s.label = 't' + H('x', 63))),
  'accept',
);
rec(
  'label 65 characters',
  ST,
  sv((s) => (s.label = 't' + H('x', 64))),
  INV,
);
rec(
  'testKind capital',
  ST,
  sv((s) => (s.testKind = 'Unit')),
  INV,
);
rec(
  'runner with space',
  ST,
  sv((s) => (s.runner = 'toy runner')),
  INV,
);
rec(
  'secret token as label',
  ST,
  sv((s) => (s.label = TOKEN)),
  SEC,
);
rec(
  'secret token in args',
  ST,
  sv((s) => (s.command.args = [TOKEN])),
  SEC,
);
rec(
  'credential URL in args',
  ST,
  sv((s) => (s.command.args = [`--url=${CRED_URL}example.invalid`])),
  SEC,
);
// path value forms through a single test member
const pathCases = [
  ['docs/toy file.md', 'accept', 'space'],
  ['docs/über.md', 'accept', 'non-ASCII letter'],
  ['docs/toy\u0085.md', 'accept', 'C1 control U+0085'],
  ['docs/.hidden', 'accept', 'dot file'],
  ['docs/...', 'accept', 'three dots segment'],
  ['docs/..toy', 'accept', 'segment starting with two dots'],
  ['repository', 'accept', 'file named repository'],
  ['docs/toy\\x.md', INV, 'backslash'],
  ['docs/toy:x.md', INV, 'colon'],
  ['docs/toy*.md', INV, 'asterisk'],
  ['docs/toy?.md', INV, 'question mark'],
  ['docs/toy".md', INV, 'double quote'],
  ['docs/toy<.md', INV, 'less-than'],
  ['docs/toy>.md', INV, 'greater-than'],
  ['docs/toy|.md', INV, 'pipe'],
  ['docs/toy\u0000.md', INV, 'U+0000'],
  ['docs/toy\u0001.md', INV, 'U+0001'],
  ['docs/toy\u001f.md', INV, 'U+001F'],
  ['docs/toy\u007f.md', INV, 'U+007F'],
  ['docs/toy\t.md', INV, 'tab'],
  ['docs/toy\n.md', INV, 'line feed'],
  ['/docs/toy.md', INV, 'leading slash'],
  ['docs/toy/', INV, 'trailing slash'],
  ['docs//toy.md', INV, 'empty segment'],
  ['docs/./toy.md', INV, 'dot segment'],
  ['docs/../toy.md', INV, 'dot-dot segment'],
  ['./docs/toy.md', INV, 'leading dot segment'],
  ['.', INV, 'single dot'],
  ['..', INV, 'double dot'],
  ['', INV, 'empty'],
  [H('a', 1024), 'accept', '1024 characters'],
  [H('a', 1025), INV, '1025 characters'],
  [H('a', 1023) + '\u{1F600}', 'accept', '1023 characters plus one astral character'],
  ['docs/\ud800.md', INV, 'lone high surrogate'],
  ['docs/\udc00x.md', INV, 'lone low surrogate'],
  ['docs/\u{1F600}.md', 'accept', 'astral character'],
];
for (const [val, exp, label] of pathCases) {
  rec(
    `member path ${label}`,
    ST,
    sv((s) => (s.members = [val])),
    exp,
  );
}
rec(
  'members unsorted',
  ST,
  sv((s) => (s.members = ['packages/toy/test/beta.test.ts', 'packages/toy/test/alpha.test.ts'])),
  INV,
);
rec(
  'members duplicate',
  ST,
  sv((s) => (s.members = ['packages/toy/test/alpha.test.ts', 'packages/toy/test/alpha.test.ts'])),
  INV,
);
rec(
  'members sorted by UTF-16 code units',
  ST,
  sv((s) => (s.members = ['docs/\u{1F600}.md', 'docs/！.md'])),
  'accept',
);
rec(
  'members sorted by code points only',
  ST,
  sv((s) => (s.members = ['docs/！.md', 'docs/\u{1F600}.md'])),
  INV,
);
rec(
  'members repository string',
  ST,
  sv((s) => (s.members = 'repository')),
  INV,
);
rec(
  'tool capital',
  ST,
  sv((s) => (s.command.tool = 'Node')),
  INV,
);
rec(
  'tool with slash',
  ST,
  sv((s) => (s.command.tool = 'toy/tool')),
  INV,
);
rec(
  'tool with dot',
  ST,
  sv((s) => (s.command.tool = 'node.exe')),
  INV,
);
rec(
  'tool null',
  ST,
  sv((s) => (s.command.tool = null)),
  INV,
);
rec(
  'args empty',
  ST,
  sv((s) => (s.command.args = [])),
  'accept',
);
rec(
  'args unsorted and repeated',
  ST,
  sv((s) => (s.command.args = ['--z', '--a', '--z'])),
  'accept',
);
rec(
  'args with space, quote and backslash',
  ST,
  sv((s) => (s.command.args = ['--name=toy run', 'say "hi"', 'a\\b'])),
  'accept',
);
rec(
  'args empty string',
  ST,
  sv((s) => (s.command.args = [''])),
  'accept',
);
rec(
  'args with line separator U+2028',
  ST,
  sv((s) => (s.command.args = ['toy line'])),
  'accept',
);
rec(
  'args with line feed',
  ST,
  sv((s) => (s.command.args = ['toy\nline'])),
  INV,
);
rec(
  'args with carriage return',
  ST,
  sv((s) => (s.command.args = ['toy\rline'])),
  INV,
);
rec(
  'args with tab',
  ST,
  sv((s) => (s.command.args = ['toy\tcol'])),
  INV,
);
rec(
  'args with U+007F',
  ST,
  sv((s) => (s.command.args = ['toy\u007f'])),
  INV,
);
rec(
  'args with U+0000',
  ST,
  sv((s) => (s.command.args = ['toy\u0000'])),
  INV,
);
rec(
  'args with lone surrogate',
  ST,
  sv((s) => (s.command.args = ['toy\ud800'])),
  INV,
);
rec(
  'args number',
  ST,
  sv((s) => (s.command.args = [1])),
  INV,
);
rec(
  'args null entry',
  ST,
  sv((s) => (s.command.args = [null])),
  INV,
);
rec(
  'args string instead of list',
  ST,
  sv((s) => (s.command.args = '--test')),
  INV,
);
rec(
  'args 4096-character entry',
  ST,
  sv((s) => (s.command.args = [H('x', 4096)])),
  'accept',
);
rec(
  'args 4097-character entry',
  ST,
  sv((s) => (s.command.args = [H('x', 4097)])),
  INV,
);
rec(
  'args 1024 entries',
  ST,
  sv((s) => (s.command.args = Array.from({ length: 1024 }, (_, i) => `--a${i}`))),
  'accept',
);
rec(
  'args 1025 entries',
  ST,
  sv((s) => (s.command.args = Array.from({ length: 1025 }, (_, i) => `--a${i}`))),
  INV,
);
for (const [val, exp, label] of [
  ['.', 'accept'],
  ['packages/toy', 'accept'],
  ['./packages', INV],
  ['/toy-root', INV, 'absolute'],
  ['packages/toy/', INV],
  ['..', INV],
  ['toy:dir', INV],
  ['', INV],
  [null, INV],
]) {
  rec(
    `cwd ${label ?? JSON.stringify(val)}`,
    ST,
    sv((s) => (s.command.cwd = val)),
    exp,
  );
}
rec(
  'command extra key env',
  ST,
  sv((s) => (s.command.env = {})),
  INV,
);
rec(
  'command missing cwd',
  ST,
  sv((s) => delete s.command.cwd),
  INV,
);
rec('command null', ST, { ...step, command: null }, INV);
rec(
  'inputs repository',
  ST,
  sv((s) => (s.inputs = 'repository')),
  'accept',
);
rec(
  'inputs empty list',
  ST,
  sv((s) => (s.inputs = [])),
  'accept',
);
rec(
  'inputs list holding the path repository',
  ST,
  sv((s) => (s.inputs = ['repository'])),
  'accept',
);
rec(
  'inputs Repository',
  ST,
  sv((s) => (s.inputs = 'Repository')),
  INV,
);
rec(
  'inputs unsorted',
  ST,
  sv((s) => (s.inputs = ['packages/toy/', 'docs/'])),
  INV,
);
rec(
  'inputs duplicate',
  ST,
  sv((s) => (s.inputs = ['docs/', 'docs/'])),
  INV,
);
rec(
  'inputs null',
  ST,
  sv((s) => (s.inputs = null)),
  INV,
);
rec(
  'inputs folder with empty segment',
  ST,
  sv((s) => (s.inputs = ['packages//'])),
  INV,
);
rec(
  'outputs empty',
  ST,
  sv((s) => (s.outputs = [])),
  'accept',
);
rec(
  'outputs repository',
  ST,
  sv((s) => (s.outputs = 'repository')),
  INV,
);
rec(
  'outputs unsorted',
  ST,
  sv((s) => (s.outputs = ['reports/b.xml', 'reports/a.xml'])),
  INV,
);
rec(
  'outputs duplicate',
  ST,
  sv((s) => (s.outputs = ['reports/a.xml', 'reports/a.xml'])),
  INV,
);
rec(
  'outputs folder',
  ST,
  sv((s) => (s.outputs = ['reports/'])),
  'accept',
);
rec(
  'resources sorted pair',
  ST,
  sv((s) => (s.resources = ['toy-cache', 'toy-db'])),
  'accept',
);
rec(
  'resources unsorted',
  ST,
  sv((s) => (s.resources = ['toy-db', 'toy-cache'])),
  INV,
);
rec(
  'resources duplicate',
  ST,
  sv((s) => (s.resources = ['toy-db', 'toy-db'])),
  INV,
);
rec(
  'resources capital',
  ST,
  sv((s) => (s.resources = ['Toy-db'])),
  INV,
);
rec(
  'resources 256 entries',
  ST,
  sv(
    (s) => (s.resources = Array.from({ length: 256 }, (_, i) => `r${String(i).padStart(3, '0')}`)),
  ),
  'accept',
);
rec(
  'resources 257 entries',
  ST,
  sv(
    (s) => (s.resources = Array.from({ length: 257 }, (_, i) => `r${String(i).padStart(3, '0')}`)),
  ),
  INV,
);
rec(
  'needs extra key',
  ST,
  sv((s) => (s.needs.exclusive = true)),
  INV,
);
rec(
  'needs missing capture',
  ST,
  sv((s) => delete s.needs.capture),
  INV,
);
rec(
  'needs window null',
  ST,
  sv((s) => (s.needs.window = null)),
  INV,
);
rec(
  'needs null',
  ST,
  sv((s) => (s.needs = null)),
  INV,
);
rec(
  'fixed null',
  ST,
  sv((s) => (s.fixed = null)),
  INV,
);
rec(
  'risks unsorted',
  ST,
  sv((s) => (s.risks = ['toy-risk', 'alpha-risk'])),
  INV,
);
rec(
  'criteria duplicate',
  ST,
  sv((s) => (s.criteria = ['toy-criterion', 'toy-criterion'])),
  INV,
);
rec(
  'criteria 257 entries',
  ST,
  sv((s) => (s.criteria = Array.from({ length: 257 }, (_, i) => `c${String(i).padStart(3, '0')}`))),
  INV,
);

// --- base-plan ------------------------------------------------------------------------------
const BP = 'base-plan';
const bp = (fn) => m(basePlan, fn);
const bothSelection = (d) => {
  d.unknown = [];
  d.selection = 'complete';
};
rec('complete selection without unknown paths', BP, bp(bothSelection), 'accept');
rec(
  'unknown path with selection complete',
  BP,
  bp((d) => (d.selection = 'complete')),
  INV,
);
rec(
  'unknown path outside changed',
  BP,
  bp((d) => (d.unknown = ['tools/other.txt'])),
  INV,
);
rec(
  'selection unknown without unknown paths',
  BP,
  bp((d) => (d.unknown = [])),
  'accept',
);
rec(
  'every changed path unknown',
  BP,
  bp((d) => (d.unknown = [...d.changed])),
  'accept',
);
rec(
  'selection empty string',
  BP,
  bp((d) => (d.selection = '')),
  INV,
);
rec(
  'selection UNKNOWN in capitals',
  BP,
  bp((d) => (d.selection = 'UNKNOWN')),
  INV,
);
rec(
  'unknownPolicy block',
  BP,
  bp((d) => (d.unknownPolicy = 'block')),
  'accept',
);
rec(
  'unknownPolicy none',
  BP,
  bp((d) => (d.unknownPolicy = 'none')),
  INV,
);
rec(
  'unknownPolicy null',
  BP,
  bp((d) => (d.unknownPolicy = null)),
  INV,
);
rec(
  'changed unsorted',
  BP,
  bp((d) => (d.changed = ['tools/unmapped.txt', 'docs/toy.md', 'packages/toy/src/alpha.ts'])),
  INV,
);
rec(
  'changed duplicate',
  BP,
  bp(
    (d) =>
      (d.changed = [
        'docs/toy.md',
        'docs/toy.md',
        'packages/toy/src/alpha.ts',
        'tools/unmapped.txt',
      ]),
  ),
  INV,
);
rec(
  'changed folder entry',
  BP,
  bp((d) => (d.changed = ['docs/', 'tools/unmapped.txt'])),
  INV,
);
rec(
  'unknown unsorted',
  BP,
  bp((d) => (d.unknown = ['tools/unmapped.txt', 'docs/toy.md'])),
  INV,
);
rec(
  'unknown duplicate',
  BP,
  bp((d) => (d.unknown = ['tools/unmapped.txt', 'tools/unmapped.txt'])),
  INV,
);
rec(
  'empty plan',
  BP,
  bp((d) => {
    d.changed = [];
    d.unknown = [];
    d.selection = 'complete';
    d.groups = [];
    d.steps = [];
  }),
  'accept',
);
rec(
  'groups in reverse order',
  BP,
  bp((d) => d.groups.reverse()),
  'accept',
);
rec(
  'steps in reverse order',
  BP,
  bp((d) => d.steps.reverse()),
  'accept',
);
rec(
  'group with both steps in descending digest order',
  BP,
  bp((d) => (d.groups = [{ group: 'all', steps: [Bs.id, T.id], fixed: true }])),
  'accept',
);
rec(
  'non-fixed step in two groups',
  BP,
  bp((d) => (d.groups[0].steps = [Bs.id, T.id])),
  'accept',
);
rec(
  'fixed step also in a non-fixed group',
  BP,
  bp((d) => (d.groups[1].steps = [T.id, Bs.id])),
  INV,
);
rec(
  'fixed step in two fixed groups',
  BP,
  bp((d) => {
    d.groups[1].steps = [T.id, Bs.id];
    d.groups[1].fixed = true;
  }),
  'accept',
);
rec(
  'duplicate group names',
  BP,
  bp((d) => (d.groups[1].group = 'build')),
  INV,
);
rec(
  'group naming an unknown step',
  BP,
  bp((d) => (d.groups[1].steps = [T.id, D('f')])),
  INV,
);
rec(
  'group naming a step twice',
  BP,
  bp((d) => (d.groups[1].steps = [T.id, T.id])),
  INV,
);
rec(
  'group without steps',
  BP,
  bp((d) => d.groups.push({ group: 'empty', steps: [], fixed: false })),
  INV,
);
rec(
  'step in no group',
  BP,
  bp((d) => d.groups.pop()),
  INV,
);
rec(
  'group holding a fixed step not fixed',
  BP,
  bp((d) => (d.groups[0].fixed = false)),
  INV,
);
rec(
  'fixed group without a fixed step',
  BP,
  bp((d) => (d.groups[1].fixed = true)),
  'accept',
);
rec(
  'duplicate step bodies',
  BP,
  bp((d) => d.steps.push(clone(T))),
  INV,
);
rec(
  'same identity under another label',
  BP,
  bp((d) => d.steps.push({ ...clone(T), label: 'toy-unit-again' })),
  INV,
);
rec(
  'plan step with a wrong id',
  BP,
  bp((d) => {
    d.steps[1] = { ...d.steps[1], id: D('f') };
    d.groups[1].steps = [D('f')];
  }),
  INV,
);
rec(
  'plan step carrying schemaVersion and kind',
  BP,
  bp((d) => (d.steps[1] = { schemaVersion: 1, kind: 'step', ...d.steps[1] })),
  INV,
);
{
  const bad = withId(m(testBody, (s) => (s.runner = null)));
  rec(
    'plan test step without runner',
    BP,
    bp((d) => {
      d.steps[1] = bad;
      d.groups[1].steps = [bad.id];
    }),
    INV,
  );
  const capBuild = withId(m(buildBody, (s) => (s.needs.capture = true)));
  rec(
    'plan build step needing capture',
    BP,
    bp((d) => {
      d.steps[0] = capBuild;
      d.groups[0].steps = [capBuild.id];
    }),
    INV,
  );
  const relabelled = { ...clone(T), label: 'toy-unit-renamed' };
  rec(
    'plan step relabelled with identity kept',
    BP,
    bp((d) => (d.steps[1] = relabelled)),
    'accept',
  );
  const third = withId(staticBody);
  rec(
    'third step in its own fixed group',
    BP,
    bp((d) => {
      d.steps.push(third);
      d.groups.push({ group: 'lint', steps: [third.id], fixed: true });
    }),
    'accept',
  );
  rec(
    'third fixed step in a non-fixed group',
    BP,
    bp((d) => {
      d.steps.push(third);
      d.groups.push({ group: 'lint', steps: [third.id], fixed: false });
    }),
    INV,
  );
}
for (const [tok, exp] of [
  ['1', 'accept'],
  ['1.0', 'accept'],
  ['2147483647', 'accept'],
  ['2147483648', INV],
  ['0', INV],
  ['-1', INV],
  ['1.5', INV],
  ['"1"', INV],
  ['null', INV],
]) {
  rec(
    `adapter version ${tok}`,
    BP,
    bp((d) => (d.adapter.version = raw(tok))),
    exp,
  );
}
rec(
  'adapter name capital',
  BP,
  bp((d) => (d.adapter.name = 'Toy-stack')),
  INV,
);
rec(
  'adapter name with slash',
  BP,
  bp((d) => (d.adapter.name = 'toy/stack')),
  INV,
);
rec(
  'adapter extra key',
  BP,
  bp((d) => (d.adapter.command = 'toy')),
  INV,
);
rec(
  'adapter missing version',
  BP,
  bp((d) => delete d.adapter.version),
  INV,
);
rec(
  'configuration 63 digits',
  BP,
  bp((d) => (d.configuration = H('4', 63))),
  INV,
);
rec(
  'configuration 65 digits',
  BP,
  bp((d) => (d.configuration = H('4', 65))),
  INV,
);
rec(
  'configuration capitals',
  BP,
  bp((d) => (d.configuration = H('A', 64))),
  INV,
);
rec(
  'configuration non-hex',
  BP,
  bp((d) => (d.configuration = H('g', 64))),
  INV,
);
rec(
  'configuration null',
  BP,
  bp((d) => (d.configuration = null)),
  INV,
);
rec(
  'base 64 digits',
  BP,
  bp((d) => (d.base = C64)),
  'accept',
);
rec(
  'base 41 digits',
  BP,
  bp((d) => (d.base = H('c', 41))),
  INV,
);
rec(
  'base capitals',
  BP,
  bp((d) => (d.base = H('C', 40))),
  INV,
);
rec(
  'base null',
  BP,
  bp((d) => (d.base = null)),
  INV,
);
rec(
  'group name capital',
  BP,
  bp((d) => (d.groups[1].group = 'Toy-unit')),
  INV,
);
rec(
  'group fixed null',
  BP,
  bp((d) => (d.groups[1].fixed = null)),
  INV,
);
rec(
  'group extra key',
  BP,
  bp((d) => (d.groups[1].members = [])),
  INV,
);
rec(
  'group step 40-digit id',
  BP,
  bp((d) => (d.groups[1].steps = [H('2', 40)])),
  INV,
);

// --- plan-scaffold --------------------------------------------------------------------------
const SC = 'plan-scaffold';
const sc = (fn) => m(scaffold, fn);
rec(
  'binding with 64-digit object IDs',
  SC,
  sc((d) => (d.binding = binding64)),
  'accept',
);
rec(
  'binding head 64 digits, others 40',
  SC,
  sc((d) => (d.binding.head = A64)),
  INV,
);
rec(
  'binding base 64 digits, others 40',
  SC,
  sc((d) => (d.binding.base = C64)),
  INV,
);
rec(
  'binding tree 39 digits',
  SC,
  sc((d) => (d.binding.tree = H('b', 39))),
  INV,
);
rec(
  'binding contract 40 digits',
  SC,
  sc((d) => (d.binding.contract = H('1', 40))),
  INV,
);
rec(
  'binding profile null',
  SC,
  sc((d) => (d.binding.profile = null)),
  INV,
);
rec(
  'binding basePlan missing',
  SC,
  sc((d) => delete d.binding.basePlan),
  INV,
);
rec(
  'binding extra key scope',
  SC,
  sc((d) => (d.binding.scope = 'repository')),
  INV,
);
rec(
  'binding package with slash',
  SC,
  sc((d) => (d.binding.package = 'M9/1')),
  INV,
);
rec(
  'binding null',
  SC,
  sc((d) => (d.binding = null)),
  INV,
);
rec(
  'groups empty',
  SC,
  sc((d) => {
    d.groups = [];
    d.inventory.groups = [];
    d.inventory.total = 0;
    d.inventory.kinds = [];
  }),
  INV,
);
rec(
  'groups duplicate names',
  SC,
  sc((d) => {
    d.groups[1].group = 'build';
    d.inventory.groups[1].group = 'build';
  }),
  INV,
);
rec(
  'groups in reverse order',
  SC,
  sc((d) => d.groups.reverse()),
  'accept',
);
rec(
  'group members unsorted',
  SC,
  sc((d) => d.groups[1].members.reverse()),
  INV,
);
rec(
  'group members duplicate',
  SC,
  sc(
    (d) =>
      (d.groups[1].members = [
        'packages/toy/test/alpha.test.ts',
        'packages/toy/test/alpha.test.ts',
      ]),
  ),
  INV,
);
rec(
  'group member folder',
  SC,
  sc((d) => (d.groups[1].members = ['packages/toy/test/'])),
  INV,
);
rec(
  'group steps empty',
  SC,
  sc((d) => (d.groups[1].steps = [])),
  INV,
);
rec(
  'group steps duplicate',
  SC,
  sc((d) => (d.groups[1].steps = [T.id, T.id])),
  INV,
);
rec(
  'group steps in descending digest order',
  SC,
  sc((d) => (d.groups[1].steps = [Bs.id, T.id])),
  'accept',
);
rec(
  'group fixed null',
  SC,
  sc((d) => (d.groups[0].fixed = null)),
  INV,
);
rec(
  'group extra key',
  SC,
  sc((d) => (d.groups[0].cases = 0)),
  INV,
);
rec(
  'kinds sum below total',
  SC,
  sc((d) => (d.inventory.total = 13)),
  INV,
);
rec(
  'kinds sum above total',
  SC,
  sc((d) => (d.inventory.kinds[0].cases = 13)),
  INV,
);
rec(
  'kinds empty with total 12',
  SC,
  sc((d) => (d.inventory.kinds = [])),
  INV,
);
rec(
  'kinds empty with total 0',
  SC,
  sc((d) => {
    d.inventory.kinds = [];
    d.inventory.total = 0;
    d.inventory.groups[1].cases = 0;
  }),
  'accept',
);
rec(
  'two kinds sorted adding up',
  SC,
  sc(
    (d) =>
      (d.inventory.kinds = [
        { testKind: 'browser', cases: 2 },
        { testKind: 'unit', cases: 10 },
      ]),
  ),
  'accept',
);
rec(
  'two kinds unsorted adding up',
  SC,
  sc(
    (d) =>
      (d.inventory.kinds = [
        { testKind: 'unit', cases: 10 },
        { testKind: 'browser', cases: 2 },
      ]),
  ),
  INV,
);
rec(
  'kind with zero cases',
  SC,
  sc(
    (d) =>
      (d.inventory.kinds = [
        { testKind: 'browser', cases: 0 },
        { testKind: 'unit', cases: 12 },
      ]),
  ),
  'accept',
);
rec(
  'kind testKind capital',
  SC,
  sc((d) => (d.inventory.kinds[0].testKind = 'Unit')),
  INV,
);
rec(
  'kind cases negative',
  SC,
  sc((d) => {
    d.inventory.kinds = [
      { testKind: 'browser', cases: -1 },
      { testKind: 'unit', cases: 13 },
    ];
  }),
  INV,
);
rec(
  'kind extra key',
  SC,
  sc((d) => (d.inventory.kinds[0].files = 1)),
  INV,
);
rec(
  'inventory groups missing one',
  SC,
  sc((d) => d.inventory.groups.shift()),
  INV,
);
rec(
  'inventory groups naming an unknown group',
  SC,
  sc((d) => d.inventory.groups.push({ group: 'other', cases: 0 })),
  INV,
);
rec(
  'inventory groups naming a group twice',
  SC,
  sc((d) => d.inventory.groups.push({ group: 'build', cases: 0 })),
  INV,
);
rec(
  'inventory groups in reverse order',
  SC,
  sc((d) => d.inventory.groups.reverse()),
  'accept',
);
rec(
  'inventory groups empty',
  SC,
  sc((d) => (d.inventory.groups = [])),
  INV,
);
rec(
  'inventory group cases not adding up to total',
  SC,
  sc((d) => (d.inventory.groups[0].cases = 5)),
  'accept',
);
rec(
  'inventory group cases null',
  SC,
  sc((d) => (d.inventory.groups[0].cases = null)),
  INV,
);
rec(
  'inventory extra key',
  SC,
  sc((d) => (d.inventory.files = [])),
  INV,
);
rec(
  'inventory null',
  SC,
  sc((d) => (d.inventory = null)),
  INV,
);
for (const [tok, exp] of [
  ['12.0', 'accept'],
  ['1.2e1', 'accept'],
  ['12.5', INV],
  ['-12', INV],
  ['"12"', INV],
  ['null', INV],
]) {
  rec(
    `inventory total token ${tok}`,
    SC,
    sc((d) => (d.inventory.total = raw(tok))),
    exp,
  );
}
rec(
  'total and kind at the safe-integer bound',
  SC,
  sc((d) => {
    d.inventory.total = raw(MAX_SAFE);
    d.inventory.kinds[0].cases = raw(MAX_SAFE);
  }),
  'accept',
);
rec(
  'total and kind above the safe-integer bound',
  SC,
  sc((d) => {
    d.inventory.total = raw(OVER_SAFE);
    d.inventory.kinds[0].cases = raw(OVER_SAFE);
  }),
  INV,
);

// --- plan-approval --------------------------------------------------------------------------
const PA = 'plan-approval';
const pa = (fn) => m(approval, fn);

// Team accounts, from docs/design/team-accounts.md and the account form in governance-records.md.
// The existing approval supplies the frozen fields. Only a confirmation has a merge subject.
const teamApproval = {
  ...approval,
  schemaVersion: 3,
  mode: 'team',
  approver: { role: 'architect', profile: 'toy-architect', account: 'A.user_1-2' },
  growth: { initial: approval.scaffold, previous: null, decision: 'within', approver: null },
  subject: null,
};
const teamConfirmation = {
  ...teamApproval,
  subject: { base: C40, head: H('d', 40), tree: B40 },
};
rec('v3 ordinary approval', PA, teamApproval, 'accept');
rec('v3 confirmation', PA, teamConfirmation, 'accept');
for (const [name, change] of [
  ['single-user mode', (d) => (d.mode = 'single-user')],
  ['missing account', (d) => delete d.approver.account],
  ['empty account', (d) => (d.approver.account = '')],
  ['leading punctuation', (d) => (d.approver.account = '-owner')],
  ['invalid account character', (d) => (d.approver.account = 'two words')],
  ['account too long', (d) => (d.approver.account = H('a', 101))],
  ['wrong role', (d) => (d.approver.role = 'owner')],
  ['null profile', (d) => (d.approver.profile = null)],
  ['missing subject', (d) => delete d.subject],
  ['incomplete subject', (d) => delete d.subject.head],
  ['open subject', (d) => (d.subject.extra = A40)],
  ['different base', (d) => (d.subject.base = A40)],
  ['different tree', (d) => (d.subject.tree = A40)],
  ['mixed object ID lengths', (d) => (d.subject.head = A64)],
  ['duplicate decision', (d) => d.decisions.push(d.decisions[0])],
  ['short scaffold digest', (d) => (d.scaffold = A40)],
  ['missing growth basis', (d) => delete d.growth.initial],
  ['unknown field', (d) => (d.extra = true)],
])
  rec(`v3 ${name}`, PA, m(teamConfirmation, change), INV);
const teamGrowth = {
  ...teamApproval,
  growth: {
    ...teamApproval.growth,
    decision: 'approved',
    approver: { ...teamApproval.approver, account: 'a.user_1-2' },
  },
};
rec('v3 same growth account ignoring case', PA, teamGrowth, 'accept');
rec(
  'v3 different growth account',
  PA,
  m(teamGrowth, (d) => (d.growth.approver.account = 'another')),
  INV,
);
rec(
  'v3 missing growth account',
  PA,
  m(teamGrowth, (d) => delete d.growth.approver.account),
  INV,
);
rec(
  'v3 maximum account',
  PA,
  m(teamApproval, (d) => (d.approver.account = H('a', 100))),
  'accept',
);
rec(
  'v3 one-character account',
  PA,
  m(teamApproval, (d) => (d.approver.account = '7')),
  'accept',
);
rec(
  'v3 next version',
  PA,
  m(teamApproval, (d) => (d.schemaVersion = 4)),
  UNS,
);

rec(
  'binding with 64-digit object IDs',
  PA,
  pa((d) => (d.binding = binding64)),
  'accept',
);
rec(
  'binding mixed object ID lengths',
  PA,
  pa((d) => (d.binding.tree = B64)),
  INV,
);
rec(
  'team mode with approver profile',
  PA,
  pa((d) => (d.mode = 'team')),
  'accept',
);
rec(
  'team mode without approver profile',
  PA,
  pa((d) => {
    d.mode = 'team';
    d.approver.profile = null;
  }),
  INV,
);
rec(
  'single-user mode without approver profile',
  PA,
  pa((d) => (d.approver.profile = null)),
  'accept',
);
rec(
  'mode solo',
  PA,
  pa((d) => (d.mode = 'solo')),
  INV,
);
rec(
  'mode null',
  PA,
  pa((d) => (d.mode = null)),
  INV,
);
rec(
  'approver role capital',
  PA,
  pa((d) => (d.approver.role = 'Architect')),
  INV,
);
rec(
  'approver profile capital',
  PA,
  pa((d) => (d.approver.profile = 'Toy-architect')),
  INV,
);
rec(
  'approver missing profile',
  PA,
  pa((d) => delete d.approver.profile),
  INV,
);
rec(
  'approver extra key',
  PA,
  pa((d) => (d.approver.session = 'toy')),
  INV,
);
rec(
  'approver null',
  PA,
  pa((d) => (d.approver = null)),
  INV,
);
rec(
  'scaffold null',
  PA,
  pa((d) => (d.scaffold = null)),
  INV,
);
rec(
  'scaffold 40 digits',
  PA,
  pa((d) => (d.scaffold = H('5', 40))),
  INV,
);
rec(
  'decisions empty',
  PA,
  pa((d) => (d.decisions = [])),
  INV,
);
rec(
  'decisions naming a group twice',
  PA,
  pa((d) => (d.decisions[1].group = 'build')),
  INV,
);
rec(
  'decisions in reverse order',
  PA,
  pa((d) => d.decisions.reverse()),
  'accept',
);
rec(
  'decision group capital',
  PA,
  pa((d) => (d.decisions[1].group = 'Toy-unit')),
  INV,
);
for (const reason of ['fixed', 'affected', 'risk', 'criterion', 'changed_test', 'broad']) {
  rec(
    `run decision with reason ${reason}`,
    PA,
    pa((d) => (d.decisions[1].reason = reason)),
    'accept',
  );
}
for (const reason of ['unaffected', 'covered']) {
  rec(
    `exclude decision with reason ${reason}`,
    PA,
    pa((d) => {
      d.decisions[1].decision = 'exclude';
      d.decisions[1].reason = reason;
    }),
    'accept',
  );
  rec(
    `run decision with exclude reason ${reason}`,
    PA,
    pa((d) => (d.decisions[1].reason = reason)),
    INV,
  );
}
for (const reason of ['fixed', 'affected', 'risk', 'criterion', 'changed_test', 'broad']) {
  rec(
    `exclude decision with run reason ${reason}`,
    PA,
    pa((d) => {
      d.decisions[1].decision = 'exclude';
      d.decisions[1].reason = reason;
    }),
    INV,
  );
}
rec(
  'reason other',
  PA,
  pa((d) => (d.decisions[1].reason = 'other')),
  INV,
);
rec(
  'reason null',
  PA,
  pa((d) => (d.decisions[1].reason = null)),
  INV,
);
rec(
  'decision skip',
  PA,
  pa((d) => (d.decisions[1].decision = 'skip')),
  INV,
);
rec(
  'decision extra key note',
  PA,
  pa((d) => (d.decisions[1].note = 'toy')),
  INV,
);
rec(
  'evidence empty',
  PA,
  pa((d) => (d.decisions[0].evidence = [])),
  INV,
);
rec(
  'evidence 64 entries',
  PA,
  pa(
    (d) =>
      (d.decisions[0].evidence = Array.from({ length: 64 }, (_, i) => ({
        path: 'docs/toy.md',
        line: i + 1,
      }))),
  ),
  'accept',
);
rec(
  'evidence 65 entries',
  PA,
  pa(
    (d) =>
      (d.decisions[0].evidence = Array.from({ length: 65 }, (_, i) => ({
        path: 'docs/toy.md',
        line: i + 1,
      }))),
  ),
  INV,
);
rec(
  'evidence duplicate entry',
  PA,
  pa((d) => d.decisions[0].evidence.push({ path: 'docs/toy.md', line: 3 })),
  INV,
);
rec(
  'evidence same path, other line',
  PA,
  pa((d) => d.decisions[0].evidence.push({ path: 'docs/toy.md', line: 4 })),
  'accept',
);
rec(
  'evidence same line, other path',
  PA,
  pa((d) => d.decisions[0].evidence.push({ path: 'docs/toy-other.md', line: 3 })),
  'accept',
);
rec(
  'evidence entries unsorted',
  PA,
  pa((d) => d.decisions[1].evidence.reverse()),
  'accept',
);
rec(
  'evidence same entry in two decisions',
  PA,
  pa((d) => (d.decisions[1].evidence = [{ path: 'docs/toy.md', line: 3 }])),
  'accept',
);
for (const [tok, exp] of [
  ['1', 'accept'],
  ['1.0', 'accept'],
  ['2147483647', 'accept'],
  ['2147483648', INV],
  ['0', INV],
  ['-1', INV],
  ['2.5', INV],
  ['"3"', INV],
  ['null', INV],
]) {
  rec(
    `evidence line ${tok}`,
    PA,
    pa((d) => (d.decisions[0].evidence[0].line = raw(tok))),
    exp,
  );
}
rec(
  'evidence path folder',
  PA,
  pa((d) => (d.decisions[0].evidence[0].path = 'docs/')),
  INV,
);
rec(
  'evidence path absolute',
  PA,
  pa((d) => (d.decisions[0].evidence[0].path = '/docs/toy.md')),
  INV,
);
rec(
  'evidence path with colon',
  PA,
  pa((d) => (d.decisions[0].evidence[0].path = 'docs/toy:3')),
  INV,
);
rec(
  'evidence entry extra key',
  PA,
  pa((d) => (d.decisions[0].evidence[0].column = 1)),
  INV,
);
rec(
  'evidence entry missing line',
  PA,
  pa((d) => delete d.decisions[0].evidence[0].line),
  INV,
);
rec(
  'growth approved without approver',
  PA,
  pa((d) => (d.growth.approver = null)),
  INV,
);
rec(
  'growth within without approver',
  PA,
  pa((d) => {
    d.growth.decision = 'within';
    d.growth.approver = null;
  }),
  'accept',
);
rec(
  'growth within with approver',
  PA,
  pa((d) => (d.growth.decision = 'within')),
  INV,
);
rec(
  'growth approved with approver profile',
  PA,
  pa((d) => (d.growth.approver.profile = 'toy-architect')),
  'accept',
);
rec(
  'growth previous digest',
  PA,
  pa((d) => (d.growth.previous = D('7'))),
  'accept',
);
rec(
  'growth previous 40 digits',
  PA,
  pa((d) => (d.growth.previous = H('7', 40))),
  INV,
);
rec(
  'growth initial null',
  PA,
  pa((d) => (d.growth.initial = null)),
  INV,
);
rec(
  'growth decision rejected',
  PA,
  pa((d) => (d.growth.decision = 'rejected')),
  INV,
);
rec(
  'growth decision null',
  PA,
  pa((d) => (d.growth.decision = null)),
  INV,
);
rec(
  'growth approver role capital',
  PA,
  pa((d) => (d.growth.approver.role = 'Owner')),
  INV,
);
rec(
  'growth approver extra key',
  PA,
  pa((d) => (d.growth.approver.account = 'toy')),
  INV,
);
rec(
  'growth extra key percent',
  PA,
  pa((d) => (d.growth.percent = 35)),
  INV,
);
rec(
  'growth missing previous',
  PA,
  pa((d) => delete d.growth.previous),
  INV,
);
rec(
  'team mode with growth within',
  PA,
  pa((d) => {
    d.mode = 'team';
    d.growth.decision = 'within';
    d.growth.approver = null;
  }),
  'accept',
);

// --- dispatch -------------------------------------------------------------------------------
const DI = 'dispatch';
const di = (fn) => m(dispatch, fn);
rec(
  'approval null',
  DI,
  di((d) => (d.approval = null)),
  'accept',
);
rec(
  'acquisition null',
  DI,
  di((d) => (d.acquisition = null)),
  'accept',
);
rec(
  'approval 63 digits',
  DI,
  di((d) => (d.approval = H('6', 63))),
  INV,
);
for (const [tok, exp] of [
  ['2', 'accept'],
  ['2.0', 'accept'],
  ['3', INV],
  ['0', INV],
  ['1.5', INV],
  ['"1"', INV],
  ['null', INV],
]) {
  rec(
    `attempt ${tok}`,
    DI,
    di((d) => (d.attempt = raw(tok))),
    exp,
  );
}
for (const [val, exp, label] of [
  [H('d', 31), INV, '31 digits'],
  [H('d', 33), INV, '33 digits'],
  [H('D', 32), INV, 'capitals'],
  [D('d'), INV, '64 digits'],
  [H('g', 32), INV, 'non-hex'],
  [null, INV, 'null'],
]) {
  rec(
    `run ${label}`,
    DI,
    di((d) => (d.run = val)),
    exp,
  );
}
for (const [tok, exp] of [
  ['0', 'accept'],
  ['1e3', 'accept'],
  [MAX_SAFE, 'accept'],
  [OVER_SAFE, INV],
  ['-1', INV],
  ['1.5', INV],
  ['null', INV],
]) {
  rec(
    `sequence ${tok}`,
    DI,
    di((d) => (d.sequence = raw(tok))),
    exp,
  );
}
rec(
  'step 40 digits',
  DI,
  di((d) => (d.step = H('2', 40))),
  INV,
);
rec(
  'step null',
  DI,
  di((d) => (d.step = null)),
  INV,
);
rec(
  'binding with 64-digit object IDs',
  DI,
  di((d) => (d.binding = binding64)),
  'accept',
);
rec(
  'binding mixed object ID lengths',
  DI,
  di((d) => (d.binding.base = C64)),
  INV,
);
rec(
  'binding missing contract',
  DI,
  di((d) => delete d.binding.contract),
  INV,
);
rec(
  'effective missing tool',
  DI,
  di((d) => delete d.effective.tool),
  INV,
);
rec(
  'effective extra key',
  DI,
  di((d) => (d.effective.data = D('a'))),
  INV,
);
rec(
  'effective environment 63 digits',
  DI,
  di((d) => (d.effective.environment = H('8', 63))),
  INV,
);
rec(
  'effective environment null',
  DI,
  di((d) => (d.effective.environment = null)),
  INV,
);
rec(
  'effective null',
  DI,
  di((d) => (d.effective = null)),
  INV,
);
rec(
  'acquisition 31 digits',
  DI,
  di((d) => (d.acquisition = H('e', 31))),
  INV,
);
rec(
  'acquisition capitals',
  DI,
  di((d) => (d.acquisition = H('E', 32))),
  INV,
);
rec(
  'acquisition as a slot hold object',
  DI,
  di((d) => (d.acquisition = { acquisition: ACQ })),
  INV,
);

// --- step-record ----------------------------------------------------------------------------
const SR = 'step-record';
const sr = (fn) => m(stepRecord, fn);
const receiptBuild = {
  dispatch: D('a'),
  endedAt: '2026-12-04T09:32:10Z',
  exit: 0,
  report: null,
  cases: null,
  outputs: D('f'),
};
const srBuild = m(stepRecord, (d) => {
  d.step = Bs.id;
  d.class = 'build';
  d.receipt = clone(receiptBuild);
});
const srStatic = m(srBuild, (d) => {
  d.step = S.id;
  d.class = 'static';
  d.receipt.outputs = null;
});
const original40 = { record: D('e'), run: H('c', 32), head: A40, tree: B40, base: C40 };
const srReused = m(stepRecord, (d) => {
  d.origin = 'reused';
  d.receipt = null;
  d.original = clone(original40);
});
const srb = (fn) => m(srBuild, fn);
const srr = (fn) => m(srReused, fn);
rec('fresh passed build', SR, srBuild, 'accept');
rec('fresh passed static', SR, srStatic, 'accept');
rec('reused passed test', SR, srReused, 'accept');
rec(
  'reused passed build',
  SR,
  srr((d) => {
    d.step = Bs.id;
    d.class = 'build';
  }),
  'accept',
);
rec(
  'reused on attempt 2',
  SR,
  srr((d) => (d.attempt = 2)),
  'accept',
);
rec(
  'reused failed',
  SR,
  srr((d) => (d.outcome = 'failed')),
  INV,
);
rec(
  'reused with a receipt',
  SR,
  srr((d) => (d.receipt = clone(stepRecord.receipt))),
  INV,
);
rec(
  'reused without original',
  SR,
  srr((d) => (d.original = null)),
  INV,
);
rec(
  'fresh without receipt',
  SR,
  sr((d) => (d.receipt = null)),
  INV,
);
rec(
  'fresh with original',
  SR,
  sr((d) => (d.original = clone(original40))),
  INV,
);
rec(
  'fresh failed with neither receipt nor original',
  SR,
  sr((d) => {
    d.outcome = 'failed';
    d.receipt = null;
  }),
  INV,
);
rec(
  'original with 64-digit object IDs',
  SR,
  srr((d) => {
    d.original.head = A64;
    d.original.tree = B64;
    d.original.base = C64;
  }),
  'accept',
);
rec(
  'original with mixed object ID lengths',
  SR,
  srr((d) => (d.original.head = A64)),
  INV,
);
rec(
  'original run 31 digits',
  SR,
  srr((d) => (d.original.run = H('c', 31))),
  INV,
);
rec(
  'original record null',
  SR,
  srr((d) => (d.original.record = null)),
  INV,
);
rec(
  'original extra key',
  SR,
  srr((d) => (d.original.host = D('a'))),
  INV,
);
rec(
  'original missing tree',
  SR,
  srr((d) => delete d.original.tree),
  INV,
);
rec(
  'fresh failed test with exit 1 and a failed case',
  SR,
  sr((d) => {
    d.outcome = 'failed';
    d.receipt.exit = 1;
    d.receipt.cases = { total: 12, passed: 10, failed: 1, skipped: 1 };
  }),
  'accept',
);
rec(
  'fresh failed test with exit null and no cases',
  SR,
  sr((d) => {
    d.outcome = 'failed';
    d.receipt.exit = null;
    d.receipt.report = null;
    d.receipt.cases = null;
  }),
  'accept',
);
rec(
  'fresh failed test with exit 0',
  SR,
  sr((d) => (d.outcome = 'failed')),
  'accept',
);
rec(
  'fresh failed build with exit 2',
  SR,
  srb((d) => {
    d.outcome = 'failed';
    d.receipt.exit = 2;
  }),
  'accept',
);
rec(
  'fresh passed build with exit 1',
  SR,
  srb((d) => (d.receipt.exit = 1)),
  INV,
);
rec(
  'fresh passed build with exit null',
  SR,
  srb((d) => (d.receipt.exit = null)),
  INV,
);
rec(
  'fresh passed static with exit 3',
  SR,
  m(srStatic, (d) => (d.receipt.exit = 3)),
  INV,
);
rec(
  'fresh passed test with exit 3',
  SR,
  sr((d) => (d.receipt.exit = 3)),
  INV,
);
rec(
  'fresh passed test with exit null',
  SR,
  sr((d) => (d.receipt.exit = null)),
  INV,
);
rec(
  'fresh passed test without report',
  SR,
  sr((d) => (d.receipt.report = null)),
  INV,
);
rec(
  'fresh passed test without cases',
  SR,
  sr((d) => (d.receipt.cases = null)),
  INV,
);
rec(
  'fresh passed test with no passed case',
  SR,
  sr((d) => (d.receipt.cases = { total: 1, passed: 0, failed: 0, skipped: 1 })),
  INV,
);
rec(
  'fresh passed test with zero cases',
  SR,
  sr((d) => (d.receipt.cases = { total: 0, passed: 0, failed: 0, skipped: 0 })),
  INV,
);
rec(
  'fresh passed test with a failed case',
  SR,
  sr((d) => (d.receipt.cases = { total: 12, passed: 10, failed: 1, skipped: 1 })),
  INV,
);
rec(
  'fresh passed test with one passed case',
  SR,
  sr((d) => (d.receipt.cases = { total: 1, passed: 1, failed: 0, skipped: 0 })),
  'accept',
);
rec(
  'fresh passed test with outputs digest',
  SR,
  sr((d) => (d.receipt.outputs = D('f'))),
  'accept',
);
rec(
  'cases not adding up on a passed test',
  SR,
  sr((d) => (d.receipt.cases.total = 13)),
  INV,
);
rec(
  'cases not adding up on a failed test',
  SR,
  sr((d) => {
    d.outcome = 'failed';
    d.receipt.exit = 1;
    d.receipt.cases = { total: 5, passed: 1, failed: 1, skipped: 1 };
  }),
  INV,
);
rec(
  'cases above the safe-integer sum on a failed test',
  SR,
  sr((d) => {
    d.outcome = 'failed';
    d.receipt.exit = 1;
    d.receipt.cases = { total: raw(MAX_SAFE), passed: raw(MAX_SAFE), failed: 0, skipped: 1 };
  }),
  INV,
);
rec(
  'cases at the safe-integer bound',
  SR,
  sr(
    (d) =>
      (d.receipt.cases = { total: raw(MAX_SAFE), passed: raw(MAX_SAFE), failed: 0, skipped: 0 }),
  ),
  'accept',
);
rec(
  'cases total token 12.0',
  SR,
  sr((d) => (d.receipt.cases.total = raw('12.0'))),
  'accept',
);
rec(
  'cases passed negative',
  SR,
  sr((d) => (d.receipt.cases = { total: 12, passed: 13, failed: 0, skipped: -1 })),
  INV,
);
rec(
  'build with cases',
  SR,
  srb((d) => (d.receipt.cases = { total: 1, passed: 1, failed: 0, skipped: 0 })),
  INV,
);
rec(
  'failed static with cases',
  SR,
  m(srStatic, (d) => {
    d.outcome = 'failed';
    d.receipt.exit = 1;
    d.receipt.cases = { total: 1, passed: 0, failed: 1, skipped: 0 };
  }),
  INV,
);
rec(
  'build with a report digest',
  SR,
  srb((d) => (d.receipt.report = D('b'))),
  'accept',
);
for (const [tok, exp] of [
  ['4294967295', 'accept'],
  ['1.0', 'accept'],
  ['4294967296', INV],
  ['-1', INV],
  ['1.5', INV],
  ['"1"', INV],
]) {
  rec(
    `failed build exit ${tok}`,
    SR,
    srb((d) => {
      d.outcome = 'failed';
      d.receipt.exit = raw(tok);
    }),
    exp,
  );
}
rec(
  'attempt 2',
  SR,
  sr((d) => (d.attempt = 2)),
  'accept',
);
rec(
  'attempt 3',
  SR,
  sr((d) => (d.attempt = 3)),
  INV,
);
rec(
  'attempt 0',
  SR,
  sr((d) => (d.attempt = 0)),
  INV,
);
rec(
  'outcome skipped',
  SR,
  sr((d) => (d.outcome = 'skipped')),
  INV,
);
rec(
  'outcome null',
  SR,
  sr((d) => (d.outcome = null)),
  INV,
);
rec(
  'origin cached',
  SR,
  sr((d) => (d.origin = 'cached')),
  INV,
);
rec(
  'origin null',
  SR,
  sr((d) => (d.origin = null)),
  INV,
);
rec(
  'class lint',
  SR,
  sr((d) => (d.class = 'lint')),
  INV,
);
rec(
  'class null',
  SR,
  sr((d) => (d.class = null)),
  INV,
);
rec(
  'run capitals',
  SR,
  sr((d) => (d.run = H('D', 32))),
  INV,
);
rec(
  'step 63 digits',
  SR,
  sr((d) => (d.step = T.id.slice(1))),
  INV,
);
rec(
  'receipt dispatch 40 digits',
  SR,
  sr((d) => (d.receipt.dispatch = H('a', 40))),
  INV,
);
rec(
  'receipt dispatch null',
  SR,
  sr((d) => (d.receipt.dispatch = null)),
  INV,
);
rec(
  'receipt report 63 digits',
  SR,
  sr((d) => (d.receipt.report = H('b', 63))),
  INV,
);
rec(
  'receipt extra key',
  SR,
  sr((d) => (d.receipt.log = D('c'))),
  INV,
);
rec(
  'receipt missing outputs',
  SR,
  sr((d) => delete d.receipt.outputs),
  INV,
);
rec(
  'receipt missing endedAt',
  SR,
  sr((d) => delete d.receipt.endedAt),
  INV,
);
rec(
  'cases extra key',
  SR,
  sr((d) => (d.receipt.cases.flaky = 0)),
  INV,
);
rec(
  'cases missing skipped',
  SR,
  sr((d) => (d.receipt.cases = { total: 11, passed: 11, failed: 0 })),
  INV,
);

// --- green-record ---------------------------------------------------------------------------
const GR = 'green-record';
const gr = (fn) => m(green, fn);
rec(
  'mode required',
  GR,
  gr((d) => (d.mode = 'required')),
  'accept',
);
rec(
  'mode blocking',
  GR,
  gr((d) => (d.mode = 'blocking')),
  INV,
);
rec(
  'mode null',
  GR,
  gr((d) => (d.mode = null)),
  INV,
);
rec(
  'single step',
  GR,
  gr((d) => d.steps.pop()),
  'accept',
);
rec(
  'steps empty',
  GR,
  gr((d) => (d.steps = [])),
  INV,
);
rec(
  'steps unsorted',
  GR,
  gr((d) => d.steps.reverse()),
  INV,
);
rec(
  'steps naming a step twice',
  GR,
  gr((d) => (d.steps[1].step = T.id)),
  INV,
);
rec(
  'steps naming a record twice',
  GR,
  gr((d) => (d.steps[1].record = D('c'))),
  INV,
);
rec(
  'step digest 40 digits',
  GR,
  gr((d) => (d.steps[0].step = H('2', 40))),
  INV,
);
rec(
  'record digest null',
  GR,
  gr((d) => (d.steps[0].record = null)),
  INV,
);
rec(
  'steps entry extra key',
  GR,
  gr((d) => (d.steps[0].outcome = 'passed')),
  INV,
);
rec(
  'steps entry missing record',
  GR,
  gr((d) => delete d.steps[0].record),
  INV,
);
rec(
  'approval null',
  GR,
  gr((d) => (d.approval = null)),
  INV,
);
rec(
  'scaffold null',
  GR,
  gr((d) => (d.scaffold = null)),
  INV,
);
rec(
  'binding with 64-digit object IDs',
  GR,
  gr((d) => (d.binding = binding64)),
  'accept',
);
rec(
  'binding mixed object ID lengths',
  GR,
  gr((d) => (d.binding.head = A64)),
  INV,
);
rec(
  'run 64 digits',
  GR,
  gr((d) => (d.run = D('d'))),
  INV,
);

// --- marker ---------------------------------------------------------------------------------
const MK = 'marker';
const mk = (fn) => m(marker, fn);
rec(
  'running null',
  MK,
  mk((d) => (d.running = null)),
  'accept',
);
rec(
  'lastGreen null',
  MK,
  mk((d) => (d.lastGreen = null)),
  'accept',
);
rec(
  'lastGreen and running null',
  MK,
  mk((d) => {
    d.lastGreen = null;
    d.running = null;
  }),
  'accept',
);
rec(
  '64-digit object IDs',
  MK,
  mk((d) => {
    d.lastGreen = C64;
    d.running.candidate = A64;
  }),
  'accept',
);
rec(
  'lastGreen 40 and candidate 64 digits',
  MK,
  mk((d) => (d.running.candidate = A64)),
  INV,
);
rec(
  'lastGreen 64 and candidate 40 digits',
  MK,
  mk((d) => (d.lastGreen = C64)),
  INV,
);
rec(
  'lastGreen null and candidate 64 digits',
  MK,
  mk((d) => {
    d.lastGreen = null;
    d.running.candidate = A64;
  }),
  'accept',
);
rec(
  'lastGreen 64 digits and running null',
  MK,
  mk((d) => {
    d.lastGreen = C64;
    d.running = null;
  }),
  'accept',
);
rec(
  'lastGreen capitals',
  MK,
  mk((d) => (d.lastGreen = H('C', 40))),
  INV,
);
for (const [tok, exp] of [
  ['0', 'accept'],
  ['1.0', 'accept'],
  [MAX_SAFE, 'accept'],
  [OVER_SAFE, INV],
  ['-1', INV],
  ['4.5', INV],
  ['null', INV],
]) {
  rec(
    `revision ${tok}`,
    MK,
    mk((d) => (d.revision = raw(tok))),
    exp,
  );
}
for (const [tok, exp] of [
  ['1', 'accept'],
  ['4294967295', 'accept'],
  ['0', INV],
  ['4294967296', INV],
  ['-1', INV],
  ['"4242"', INV],
]) {
  rec(
    `holder pid ${tok}`,
    MK,
    mk((d) => (d.running.holder.pid = raw(tok))),
    exp,
  );
}
for (const [val, exp, label] of [
  ['10000000000000000', 'accept', 'Windows 17 digits'],
  ['133800000000000001', 'accept', 'Windows 18 digits'],
  ['1000000000000000', INV, 'Windows 16 digits'],
  ['1338000000000000011', INV, 'Windows 19 digits'],
  ['033800000000000001', INV, 'Windows leading zero'],
  ['13380000000000000x', INV, 'Windows non-digit'],
  ['<toy-uuid:a>:42', 'accept', 'POSIX boot id and ticks'],
  ['<toy-uuid:b>:1', 'accept', 'POSIX one tick digit'],
  ['<toy-uuid:c>:' + H('9', 20), 'accept', 'POSIX 20 tick digits'],
  ['<toy-uuid:c>:' + H('9', 21), INV, 'POSIX 21 tick digits'],
  ['<toy-uuid:d>:', INV, 'POSIX no tick digits'],
  ['<toy-uuid:d>', INV, 'POSIX boot id only'],
  ['<toy-uuid:e>:12x', INV, 'POSIX non-digit tick'],
  ['<toy-uuid:e>;42', INV, 'POSIX wrong separator'],
  ['', INV, 'empty'],
  [133800000000000001, INV, 'number'],
  [null, INV, 'null'],
]) {
  rec(
    `holder created ${label}`,
    MK,
    mk((d) => (d.running.holder.created = val)),
    exp,
  );
}
rec(
  'holder extra key',
  MK,
  mk((d) => (d.running.holder.host = 'toy')),
  INV,
);
rec(
  'holder missing created',
  MK,
  mk((d) => delete d.running.holder.created),
  INV,
);
rec(
  'holder null',
  MK,
  mk((d) => (d.running.holder = null)),
  INV,
);
rec(
  'host 32 digits',
  MK,
  mk((d) => (d.running.host = H('e', 32))),
  INV,
);
rec(
  'host null',
  MK,
  mk((d) => (d.running.host = null)),
  INV,
);
rec(
  'host name instead of digest',
  MK,
  mk((d) => (d.running.host = 'toy-host.example.invalid')),
  INV,
);
rec(
  'running run 64 digits',
  MK,
  mk((d) => (d.running.run = D('f'))),
  INV,
);
rec(
  'running candidate null',
  MK,
  mk((d) => (d.running.candidate = null)),
  INV,
);
rec(
  'running extra key',
  MK,
  mk((d) => (d.running.scope = 'repository')),
  INV,
);
rec(
  'running missing host',
  MK,
  mk((d) => delete d.running.host),
  INV,
);
rec(
  'running missing since',
  MK,
  mk((d) => delete d.running.since),
  INV,
);
rec(
  'running empty object',
  MK,
  mk((d) => (d.running = {})),
  INV,
);

// =============================================================================================
// Step identities
// =============================================================================================

ident('fixture test step', clone(testBody));
ident('fixture build step', clone(buildBody));
ident('static step', clone(staticBody));
ident(
  'test step with display fields changed (same identity as the fixture test step)',
  m(testBody, (s) => {
    s.label = 'toy-renamed';
    s.needs = { window: true, capture: true };
    s.fixed = true;
    s.risks = ['alpha-risk', 'toy-risk'];
    s.criteria = [];
  }),
);
ident('test step with object keys in another order', {
  criteria: ['toy-criterion'],
  risks: ['toy-risk'],
  fixed: false,
  needs: { capture: false, window: false },
  resources: [],
  outputs: ['reports/toy-unit.xml'],
  inputs: ['packages/toy/'],
  command: { cwd: '.', args: ['--test', 'packages/toy/test/alpha.test.ts'], tool: 'node' },
  members: ['packages/toy/test/alpha.test.ts', 'packages/toy/test/beta.test.ts'],
  runner: 'toy-runner',
  testKind: 'unit',
  class: 'test',
  label: 'toy-unit',
});
ident(
  'test step with inputs repository',
  m(testBody, (s) => (s.inputs = 'repository')),
);
ident(
  'test step with inputs list holding the path repository',
  m(testBody, (s) => (s.inputs = ['repository'])),
);
ident(
  'test step with non-ASCII member',
  m(testBody, (s) => (s.members = ['docs/über.test.ts'])),
);
ident(
  'test step with astral member',
  m(testBody, (s) => (s.members = ['docs/\u{1F600}.test.ts'])),
);
ident(
  'static step with quote and backslash arguments',
  m(staticBody, (s) => (s.command.args = ['say "hi"', 'a\\b', ''])),
);
ident(
  'static step with line separator argument',
  m(staticBody, (s) => (s.command.args = ['toy line'])),
);
ident(
  'build step with empty arguments and no outputs',
  m(buildBody, (s) => {
    s.command.args = [];
    s.outputs = [];
    s.resources = [];
  }),
);
ident(
  'build step with resources and folder outputs',
  m(buildBody, (s) => {
    s.resources = ['toy-cache', 'toy-db'];
    s.outputs = ['packages/toy/dist/', 'reports/'];
  }),
);
ident(
  'test step with another runner',
  m(testBody, (s) => (s.runner = 'other-runner')),
);
ident(
  'test step with arguments in another order',
  m(testBody, (s) => (s.command.args = ['packages/toy/test/alpha.test.ts', '--test'])),
);

// =============================================================================================
// Ambiguities and output
// =============================================================================================

const ambiguities = [
  'Configuration: a document with only schemaVersion 4, a router-only document and an evidence-only document are assumed acceptable to parseConfig, because every section and field is described as optional and a router-only document needs no other context.',
  'Configuration: verify.growthApproval written as -0 is assumed to read as the integer 0 by its exact decimal value and to be accepted; as a schemaVersion token -0 is zero and therefore invalid_document.',
  'Configuration: the version token 1e400 is assumed to be unsupported_version (an integer of 5 or more), as the verify records README states explicitly for its reader; the configuration texts only say "version 5 and above".',
  'Configuration: the ref refs/heads (no further segment) is assumed accepted, because the texts forbid refs that start with refs/heads/ (the design note: "never below heads/"), and refs/heads is not below it.',
  'Configuration: "equal or contain one another" is read as ref-path containment (one ref equals the other or the other starts with it followed by /). String-prefix siblings such as refs/toy/a and refs/toy/a-b, or the namespace root refs/temrax/marker-x beside refs/temrax/marker, are assumed not to collide.',
  'Configuration: a ref needs at least one segment after refs/ (refs/ alone refused); a segment may consist of digits only (refs/1); the segment grammar is read as [a-z0-9]+ with single . _ or - between such runs; refs/a.lock.b is accepted because only a segment ending in .lock is refused.',
  'Configuration: the observation ref root refs/temrax/<namespace> is assumed to take part in the collision check whatever observation.destination says (file or git-ref).',
  'Configuration: "checked where a layer states them" is read as: parseConfig compares only the values the document itself states (approval ref, marker ref, observation namespace); a stated value is not compared with a default of an unstated one. Such defaults are compared only in the effective result of resolveConfig.',
  'Configuration: with both a duplicate key and a secret shape in one document, invalid_document (duplicate keys) is assumed to win, following the order "duplicate/reserved keys and fixed secret shapes" in the loader text and the explicit record order.',
  'Layers: an override of version 1 carrying an evidence section, and a version-4 override with an invalid evidence value, are assumed refused invalid_document at layer override (each layer is validated by its own version before merging), not protected_override.',
  'Layers: the expected evidence object is assumed to have the nested shape of the configuration section (verify, git, collection, store, stack), both for evidenceDefaults and for a version-4 section.',
  'Layers: an override of any version that changes only router route, assignments, maxBudgetUsd or timeoutMs beside a version-4 project is accepted and leaves the evidence section unchanged; without a project the effective version is 1 and evidenceSettings gives the defaults.',
  'Layers: a project of version 2 or 3 whose observation namespace is approvals or marker is accepted (versions 1 to 3 keep their meaning), and evidenceSettings then returns the defaults although the default approval or marker ref equals that namespace root; no text refuses it.',
  'Records: criteria entries with a repeated id (contract head) and inventory kinds with a repeated testKind (plan scaffold) are not decided by the texts ("sorted by id/testKind"); no rows were written for them.',
  'Records: lists of objects are taken as unordered unless a text names an order: base-plan groups, base-plan steps, group step digests, scaffold groups and their step digests, approval decisions and a decision\'s evidence entries are accepted in any order; inventory groups are explicitly "in any order".',
  'Records: base-plan selection unknown with an empty unknown list is accepted (the text only requires that a non-empty unknown makes selection unknown).',
  'Records: plan-scaffold inventory group case counts are not required to add up to the total (only the kinds must).',
  'Records: a build or static step with members is accepted; the texts only forbid testKind and runner on them.',
  'Records: an empty string argument and an argument holding U+2028 are accepted (the README defines control characters as U+0000 to U+001F and U+007F; the design note says "single-line strings").',
  'Records: path length is counted as JSON Schema maxLength counts it (code points), so 1023 ASCII characters plus one astral character is accepted; C1 characters (U+0080 to U+009F) are not control characters by the README definition and are accepted in paths.',
  'Records: a path prefix is a path of up to 1024 characters optionally followed by /, so a 1025-character folder prefix is accepted.',
  'Records: integer fields given as enumerations (attempt 1 or 2) read their token by exact decimal value, so attempt 2.0 is accepted.',
  'Records: a lone surrogate (JSON escape) in a string is syntactically valid JSON and is refused as invalid_document by the well-formed Unicode rule, not invalid_json.',
  'Records: a fresh failed record may carry exit 0, may lack cases and report, and a build or static receipt may carry a report digest; the texts restrict only passed records and case counts.',
  'Records: step bodies inside a base plan obey every step rule (id recomputation, test-step fields, capture only on tests).',
  'Records: a base-plan group that is fixed without holding a fixed step is accepted; the rule is one-directional.',
  'Records: the scope list ["packages/toy", "packages/toy/"] is accepted as two distinct sorted entries; overlap between entries is not a stated rule.',
  'Records: a step may lie in more than one base-plan group ("at least one group"); a fixed step placed also in a non-fixed group is refused because that group holds a fixed step.',
  'Records: prototype keys are taken to be __proto__ and constructor, refused invalid_document and checked before the version.',
  'Records: a marker whose running.since is later than updatedAt, or a running candidate equal to lastGreen, is not refused by any text; no rows were written for them.',
  'Records: an absolute path or command line inside step args is not refused by the value forms (args are strings of at most 4096 characters without control characters); no rows were written for it.',
  'Records: size rows (more than 8 MiB, invalid_document) and non-string text (invalid_json) are not representable in this fixture and were left out.',
  'Records: the POSIX holder identity is written with the <toy-uuid:X> placeholder; the filled form is assumed lowercase hex, so an uppercase boot identifier was not tested.',
];

const oracle = {
  about:
    'Counter-test oracle for the verify records and configuration version 4, written from requirement, architecture record and contract texts only, without reading the implementation, its tests or its schema files.',
  adjustments: [],
  ambiguities,
  configs,
  layers,
  records,
  identities,
};

export default oracle;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const byKind = {};
  for (const r of records) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
  const tally = (rows, f) => rows.reduce((acc, r) => ((acc[f(r)] = (acc[f(r)] ?? 0) + 1), acc), {});
  console.log(
    JSON.stringify(
      {
        configs: configs.length,
        configExpect: tally(configs, (r) => r.expect),
        layers: layers.length,
        layerExpect: tally(layers, (r) =>
          typeof r.expect === 'string' ? r.expect : `${r.expect.code}@${r.expect.layer}`,
        ),
        records: records.length,
        recordsByKind: byKind,
        recordExpect: tally(records, (r) => r.expect),
        identities: identities.length,
        ambiguities: ambiguities.length,
      },
      null,
      2,
    ),
  );
}
