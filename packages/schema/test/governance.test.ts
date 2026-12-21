// Claim 8 at the four governance record boundaries: the exact reader takes each kind's example,
// refuses an unknown version, every structural mutation, every bound one past its limit and every
// stated rule of the design note, and names a record by the digest of its canonical text.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  canonicalGovernanceText,
  collidingGovernanceRefs,
  governanceRecordDigest,
  governanceRecordKinds,
  governanceRefs,
  GovernanceRecordRefusal,
  parseGovernanceRecord,
  parseRoundGrant,
  type RoundGrant,
  type GovernanceRecordKind,
} from '@temrax/schema/governance';
import {
  contractRefDefault,
  evidenceDefaults,
  observationDefaults,
  refsCollide,
} from '@temrax/schema/config';
import {
  applyMutation,
  assertBoundsComplete,
  checkBounds,
  declaredBounds,
  structuralMutations,
  type Bound,
  type Json,
} from './support/coverage.ts';
import { contractChoiceV1 } from '../src/published-schemas.ts';

type Kind = GovernanceRecordKind;
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const example = (kind: Kind): Json => JSON.parse(read(`./fixtures/governance-v1/${kind}.json`));
const schemaFiles: Record<Exclude<Kind, 'contract-choice'>, string> = {
  verdict: 'review-verdict-v1.schema.json',
  'role-result': 'review-role-result-v1.schema.json',
  acceptance: 'gate-acceptance-v1.schema.json',
  'gate-decision': 'gate-decision-v1.schema.json',
};
// The contract choice's schema is compiled from the sources (`published-schemas.ts`).
const schema = (kind: Kind): Json =>
  kind === 'contract-choice'
    ? JSON.parse(JSON.stringify(contractChoiceV1))
    : JSON.parse(read('../' + schemaFiles[kind]));
const json = JSON.stringify;
function outcomeOfText(text: string, kind: Kind): string {
  try {
    parseGovernanceRecord(text, kind);
    return 'accept';
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal) return error.code;
    throw error;
  }
}
const outcome = (record: Json, kind: Kind) => outcomeOfText(json(record), kind);
function variant(kind: Kind, change: (record: Json) => void): Json {
  const record = example(kind);
  change(record);
  return record;
}
function expectAll(kind: Kind, cases: readonly [string, (record: Json) => void, string][]) {
  for (const [label, change, expected] of cases)
    assert.equal(outcome(variant(kind, change), kind), expected, `${kind}: ${label}`);
}

test('a grant is a closed document with distinct links and exact version', () => {
  const grant: RoundGrant = {
    schemaVersion: 1,
    kind: 'review-round-grant',
    repository: 'org/example',
    role: 'code-review',
    operation: 'review',
    order: 'a'.repeat(64),
    links: ['b'.repeat(64), 'c'.repeat(64)],
    subject: 'd'.repeat(64),
    account: 'reader',
    provenance: 'interactive-text-rule',
    authorizedAt: '2026-12-21T12:34:56Z',
    claim: null,
  };

  assert.deepEqual(parseRoundGrant(JSON.stringify(grant)), grant);
  const rejected = (value: unknown, code = 'invalid_document') =>
    assert.throws(
      () => parseRoundGrant(JSON.stringify(value)),
      (e) => e instanceof GovernanceRecordRefusal && e.code === code,
    );
  rejected({ ...grant, schemaVersion: 2 }, 'unsupported_version');
  for (const key of Object.keys(grant)) rejected({ ...grant, [key]: undefined });
  for (const bad of [
    { ...grant, extra: 1 },
    { ...grant, claim: 'bad' },
    { ...grant, links: [] },
    { ...grant, links: [...grant.links, ...grant.links] },
    { ...grant, authorizedAt: '2026-12-33T12:34:56Z' },
  ])
    rejected(bad);
});

test('a version 4 verdict requires a canonical, unambiguous content key', () => {
  const hex = 'a'.repeat(64);
  const unit = { path: 'a.ts', base: null, candidate: hex };
  const key = { judged: [unit], imports: [], order: hex, profile: hex, rules: hex };
  const record = { ...example('verdict'), schemaVersion: 4, toolRevision: '1.0.0', team: null };
  assert.equal(outcome({ ...record, contentKey: key }, 'verdict'), 'accept');
  const role = {
    ...example('role-result'),
    schemaVersion: 4,
    operation: 'role',
    team: null,
    contentKey: key,
  };
  assert.deepEqual(parseGovernanceRecord(json(role), 'role-result'), role);
  assert.equal(outcome({ ...role, extra: true }, 'role-result'), 'invalid_document');
  assert.equal(
    outcome({ ...role, contentKey: { ...key, extra: true } }, 'role-result'),
    'invalid_document',
  );
  assert.equal(outcome({ ...role, contentKey: undefined }, 'role-result'), 'invalid_document');
  assert.equal(outcome({ ...role, operation: 'qa' }, 'role-result'), 'invalid_document');
  assert.equal(
    outcome({ ...role, contentKey: { ...key, order: 'invalid' } }, 'role-result'),
    'invalid_document',
  );
  assert.equal(outcome(record, 'verdict'), 'invalid_document');
  for (const fields of [
    { profile: 'bad' },
    { extra: true },
    { judged: [unit, unit] },
    { imports: [unit] },
    { judged: [{ ...unit, candidate: null }] },
    { judged: [{ ...unit, path: 'b.ts' }, unit] },
  ]) {
    assert.equal(
      outcome({ ...record, contentKey: { ...key, ...fields } }, 'verdict'),
      'invalid_document',
    );
  }
});

test('claim 8: each kind reads its example and refuses an unknown version beside it', () => {
  assert.deepEqual(governanceRecordKinds, [
    'verdict',
    'role-result',
    'acceptance',
    'gate-decision',
    'contract-choice',
  ]);
  for (const kind of governanceRecordKinds) {
    const record = example(kind);
    assert.deepEqual(parseGovernanceRecord(json(record), kind), record, kind);
    const next = {
      verdict: 5,
      'role-result': 5,
      acceptance: 3,
      'gate-decision': 2,
      'contract-choice': 2,
    }[kind];
    assert.equal(outcome({ ...record, schemaVersion: next }, kind), 'unsupported_version', kind);
    assert.equal(outcome({ ...record, schemaVersion: 0 }, kind), 'invalid_document', kind);
    assert.equal(outcome({ ...record, schemaVersion: '1' }, kind), 'invalid_document', kind);
    const fraction = json(record).replace('"schemaVersion":1', '"schemaVersion":1.5');
    assert.equal(outcomeOfText(fraction, kind), 'invalid_document', kind);
    // The exact token 1.0 is the integer 1; a version is never rounded to a known one.
    const exact = json(record).replace('"schemaVersion":1', '"schemaVersion":1.0');
    assert.equal(outcomeOfText(exact, kind), 'accept', kind);
    const near = json(record).replace('"schemaVersion":1', '"schemaVersion":1.0000000000000001');
    assert.equal(outcomeOfText(near, kind), 'invalid_document', kind);
    // A record of one kind is never read as another.
    for (const other of governanceRecordKinds.filter((name) => name !== kind))
      assert.equal(outcome(record, other), 'invalid_document', `${kind} as ${other}`);
  }
});

test('claim 8 text: syntax, duplicate and reserved keys, secrets and size refuse before structure', () => {
  for (const kind of governanceRecordKinds) {
    const text = json(example(kind));
    assert.equal(outcomeOfText(text.slice(0, -1), kind), 'invalid_json', kind);
    assert.equal(outcomeOfText(undefined as unknown as string, kind), 'invalid_json', kind);
    assert.equal(
      outcomeOfText(text.replace('{', '{"schemaVersion":1,'), kind),
      'invalid_document',
      kind,
    );
    assert.equal(outcomeOfText(text.replace('{', '{"__proto__":{},'), kind), 'invalid_document');
    const token = ['ghp', 'A'.repeat(36)].join('_');
    assert.equal(outcomeOfText(text.replace('{', `{"x":"${token}",`), kind), 'secret_value');
    // Above 8 MiB of UTF-8 (multi-byte characters count by their bytes) the text is refused.
    const padding = 'é'.repeat(4 * 1024 * 1024);
    assert.equal(outcomeOfText(text.replace('{', `{"x":"${padding}",`), kind), 'invalid_document');
  }
  // A lone surrogate is no string of a record.
  assert.equal(
    outcomeOfText(
      json(example('verdict')).replace('"claude-toy-1"', '"claude-toy-\\ud800"'),
      'verdict',
    ),
    'invalid_document',
  );
});

test('claim 8 structure: every node of each example refuses a missing key, an extra key and a wrong type', () => {
  for (const kind of governanceRecordKinds) {
    let mutations = 0;
    for (const mutation of structuralMutations(
      example(kind),
      (path) => path[0] === 'schemaVersion' || path[0] === 'kind',
    )) {
      mutations++;
      assert.equal(
        outcome(applyMutation(example(kind), mutation), kind),
        'invalid_document',
        `${kind}: ${mutation.label}`,
      );
    }
    // The contract choice has six flat fields; every other kind nests far more.
    assert.ok(mutations > (kind === 'contract-choice' ? 25 : 60), `${kind}: ${mutations}`);
  }
});

const SAFE = 2 ** 53 - 1;
const pad = (index: number) => String(index).padStart(6, '0');
const paths = (count: number) => Array.from({ length: count }, (_, i) => `f/${pad(i)}.ts`);
const identifiers = (count: number) => Array.from({ length: count }, (_, i) => `x${pad(i)}`);
const digests = (count: number) =>
  Array.from({ length: count }, (_, i) => (i + 1).toString(16).padStart(64, '0'));
const at =
  <K extends Kind>(kind: K, change: (record: Json, n: number) => void) =>
  (n: number) =>
    variant(kind, (r) => change(r, n));
// A chain of `n` model switches between two profiles, ending at the profile used.
function switches(record: Json, n: number): void {
  const names = ['toy-even', 'toy-odd'];
  record.profile.requested = names[0];
  record.profile.switches = Array.from({ length: n }, (_, i) => ({
    kind: 'model',
    reason: 'unavailable',
    from: { profile: names[i % 2], billing: 'api' },
    to: { profile: names[(i + 1) % 2], billing: 'api' },
  }));
  record.profile.used.id = names[n % 2];
}
function reviewBounds<K extends 'verdict' | 'role-result'>(kind: K): Bound<K>[] {
  return [
    {
      kind,
      path: 'binding.pullRequest',
      min: 1,
      max: SAFE,
      at: at(kind, (r, n) => (r.binding.pullRequest = n)),
    },
    {
      kind,
      path: 'binding.view.paths',
      min: 0,
      max: 50000,
      at: at(kind, (r, n) => (r.binding.view.paths = paths(n))),
    },
    {
      kind,
      path: 'binding.attachments',
      min: 0,
      max: 256,
      at: at(kind, (r, n) => (r.binding.attachments = digests(n))),
    },
    {
      kind,
      path: 'binding.omissions',
      min: 0,
      max: 50000,
      at: at(
        kind,
        (r, n) =>
          (r.binding.omissions = paths(n).map((path) => ({
            item: 'base:' + path,
            reason: 'excluded',
          }))),
      ),
    },
    {
      kind,
      path: 'binding.authors',
      min: 1,
      max: 64,
      at: at(
        kind,
        (r, n) =>
          (r.binding.authors = identifiers(n).map((model) => ({
            kind: 'author',
            family: 'claude',
            model,
          }))),
      ),
    },
    {
      kind,
      path: 'binding.assignment.round',
      min: 1,
      max: SAFE,
      at: at(kind, (r, n) => (r.binding.assignment.round = n)),
    },
    {
      kind,
      path: 'profile.switches',
      min: 0,
      max: 64,
      at: at(kind, switches),
      // The chain ends at the profile used, which goes with it.
      partners: ['profile.requested', 'profile.used'],
    },
  ];
}
const verdictBounds: Bound<'verdict'>[] = [
  ...reviewBounds('verdict'),
  ...(['blocker', 'major', 'minor'] as const).map((level) => ({
    kind: 'verdict' as const,
    path: `findings.${level}`,
    min: 0,
    max: SAFE,
    at: at('verdict', (r, n) => (r.findings[level] = n)),
  })),
];
const acceptanceBounds: Bound<'acceptance'>[] = [
  {
    kind: 'acceptance',
    path: 'accepted.surfaces',
    min: 0,
    max: 256,
    at: at(
      'acceptance',
      (r, n) =>
        (r.accepted.surfaces = identifiers(n).map((id, i) => ({ id, image: digests(n)[i] }))),
    ),
  },
];
const disclosureValues = [
  'non-strict-read-review',
  'observing-no-merge-guarantee',
  'same-family-review',
];
const decisionBounds: Bound<'gate-decision'>[] = [
  {
    kind: 'gate-decision',
    path: 'subject.pullRequest',
    min: 1,
    max: SAFE,
    at: at('gate-decision', (r, n) => (r.subject.pullRequest = n)),
  },
  ...(['verdicts', 'results', 'acceptances'] as const).map((field) => ({
    kind: 'gate-decision' as const,
    path: `inputs.${field}`,
    min: 0,
    max: 1024,
    at: at('gate-decision', (r, n) => (r.inputs[field] = digests(n))),
  })),
  {
    kind: 'gate-decision',
    path: 'required.assignments',
    min: 0,
    max: 256,
    at: at(
      'gate-decision',
      (r, n) =>
        (r.required.assignments = identifiers(n).map((role) => ({ role, paths: true, tags: [] }))),
    ),
  },
  {
    kind: 'gate-decision',
    path: 'required.assignments[].tags',
    min: 0,
    max: 256,
    at: at('gate-decision', (r, n) => (r.required.assignments[0].tags = identifiers(n))),
  },
  {
    kind: 'gate-decision',
    path: 'required.acceptances',
    min: 0,
    max: 256,
    at: at('gate-decision', (r, n) => (r.required.acceptances = identifiers(n))),
  },
  {
    kind: 'gate-decision',
    path: 'disclosures',
    min: 0,
    max: 3,
    // The observing disclosure goes with the effect level and the decision; a fourth value can
    // only repeat one.
    at: at('gate-decision', (r, n) => {
      r.disclosures = [...disclosureValues, disclosureValues[2]].slice(0, n);
      const observing = r.disclosures.includes('observing-no-merge-guarantee');
      r.effectLevel = observing ? 'observing' : 'required';
      r.decision = observing ? 'would-block' : 'block';
    }),
    partners: ['effectLevel', 'decision'],
  },
  {
    kind: 'gate-decision',
    path: 'reasons',
    min: 0,
    max: 1024,
    // No reason is a merge; one or more a block.
    at: at('gate-decision', (r, n) => {
      r.reasons = identifiers(n).map((code) => ({
        code,
        role: null,
        surface: null,
        record: null,
      }));
      r.decision = n === 0 ? 'would-merge' : 'would-block';
    }),
    partners: ['decision'],
  },
];
const choiceBounds: Bound<'contract-choice'>[] = [
  {
    kind: 'contract-choice',
    path: 'pullRequest',
    min: 1,
    max: SAFE,
    at: at('contract-choice', (r, n) => (r.pullRequest = n)),
  },
];
const bounds = {
  verdict: verdictBounds,
  'role-result': reviewBounds('role-result'),
  acceptance: acceptanceBounds,
  'gate-decision': decisionBounds,
  'contract-choice': choiceBounds,
} as const;

test('the bounds tables name every bound each schema declares, with the same limits', () => {
  for (const kind of governanceRecordKinds)
    assertBoundsComplete<Kind>(bounds[kind], kind, declaredBounds(schema(kind)));
});

test('claim 8 bounds: each limit refuses one past it and accepts the limit', () => {
  for (const kind of governanceRecordKinds) {
    const types = new Map(
      [...declaredBounds(schema(kind))].map(([path, [, , type]]) => [kind + ' ' + path, type]),
    );
    const isolated = checkBounds<Kind>(bounds[kind], types, outcome);
    assert.ok(isolated >= bounds[kind].length, `${kind}: ${isolated}`);
  }
});

test('claim 8 forms: object IDs, digests, names, paths, items, jobs and models', () => {
  const sha1 = (c: string) => c.repeat(40);
  const sha256 = (c: string) => c.repeat(64);
  // The line and paragraph separators: the path form of the verify records refuses them, a model
  // name may hold them.
  const separators = [String.fromCharCode(0x2028), String.fromCharCode(0x2029)];
  for (const separator of separators)
    expectAll('verdict', [
      [
        'a separator in a view path',
        (r) => (r.binding.view.paths = [`a${separator}b.ts`]),
        'invalid_document',
      ],
      [
        'a separator in an omitted item',
        (r) => (r.binding.omissions = [{ item: `base:a${separator}b`, reason: 'excluded' }]),
        'invalid_document',
      ],
      ['a separator in a model', (r) => (r.profile.used.model = `toy${separator}model`), 'accept'],
    ]);
  expectAll('verdict', [
    [
      'SHA-256 object IDs',
      (r) => ((r.binding.base = sha256('1')), (r.binding.head = sha256('2'))),
      'accept',
    ],
    ['mixed object ID lengths', (r) => (r.binding.head = sha256('2')), 'invalid_document'],
    ['an uppercase object ID', (r) => (r.binding.base = sha1('A')), 'invalid_document'],
    [
      'an object ID of 41 characters',
      (r) => (r.binding.base = sha1('1') + '1'),
      'invalid_document',
    ],
    ['an uppercase digest', (r) => (r.binding.diff = sha256('A')), 'invalid_document'],
    ['an object ID as digest', (r) => (r.binding.request = sha1('5')), 'invalid_document'],
    ['a repository of one segment', (r) => (r.binding.repository = 'toy'), 'accept'],
    ['a repository with dots and dashes', (r) => (r.binding.repository = 'a.b/c-d_e/f'), 'accept'],
    [
      'a repository with a leading slash',
      (r) => (r.binding.repository = '/toy'),
      'invalid_document',
    ],
    [
      'a repository with a trailing slash',
      (r) => (r.binding.repository = 'toy/'),
      'invalid_document',
    ],
    [
      'a repository with an empty segment',
      (r) => (r.binding.repository = 'a//b'),
      'invalid_document',
    ],
    [
      'a repository segment starting with a dot',
      (r) => (r.binding.repository = 'a/..'),
      'invalid_document',
    ],
    ['a repository of 200 characters', (r) => (r.binding.repository = 'a'.repeat(200)), 'accept'],
    [
      'a repository of 201 characters',
      (r) => (r.binding.repository = 'a'.repeat(201)),
      'invalid_document',
    ],
    ['a repository with a space', (r) => (r.binding.repository = 'toy org/x'), 'invalid_document'],
    ['a parent path in the view', (r) => (r.binding.view.paths = ['../a.ts']), 'invalid_document'],
    ['a dot segment in the view', (r) => (r.binding.view.paths = ['a/./b.ts']), 'invalid_document'],
    ['an absolute path in the view', (r) => (r.binding.view.paths = ['/a.ts']), 'invalid_document'],
    ['a folder as view path', (r) => (r.binding.view.paths = ['a/']), 'invalid_document'],
    ['a backslash in a view path', (r) => (r.binding.view.paths = ['a\\b.ts']), 'invalid_document'],
    ['a colon in a view path', (r) => (r.binding.view.paths = ['c:a.ts']), 'invalid_document'],
    ['a dot file in the view', (r) => (r.binding.view.paths = ['.gitignore']), 'accept'],
    ['a path of 1024 characters', (r) => (r.binding.view.paths = ['a'.repeat(1024)]), 'accept'],
    [
      'a path of 1025 characters',
      (r) => (r.binding.view.paths = ['a'.repeat(1025)]),
      'invalid_document',
    ],
    [
      'an omitted folder',
      (r) => (r.binding.omissions = [{ item: 'candidate:a/', reason: 'unreadable' }]),
      'accept',
    ],
    [
      'an omission without a side',
      (r) => (r.binding.omissions = [{ item: 'a.ts', reason: 'excluded' }]),
      'invalid_document',
    ],
    [
      'an omission of an unknown side',
      (r) => (r.binding.omissions = [{ item: 'head:a.ts', reason: 'excluded' }]),
      'invalid_document',
    ],
    [
      'an omission of a parent path',
      (r) => (r.binding.omissions = [{ item: 'base:../a', reason: 'excluded' }]),
      'invalid_document',
    ],
    [
      'an omission with an unknown reason',
      (r) => (r.binding.omissions[0].reason = 'secret'),
      'invalid_document',
    ],
    [
      'an omitted path of 1024 characters',
      (r) => (r.binding.omissions = [{ item: 'base:' + 'a'.repeat(1024), reason: 'excluded' }]),
      'accept',
    ],
    [
      'an omitted path of 1025 characters',
      (r) => (r.binding.omissions = [{ item: 'base:' + 'a'.repeat(1025), reason: 'excluded' }]),
      'invalid_document',
    ],
    ['a job id with a slash', (r) => (r.job.id = 'a/b'), 'invalid_document'],
    ['a job id of 128 characters', (r) => (r.job.id = 'a'.repeat(128)), 'accept'],
    ['a job id of 129 characters', (r) => (r.job.id = 'a'.repeat(129)), 'invalid_document'],
    ['a model with spaces and dots', (r) => (r.profile.used.model = 'Toy Model 6.1'), 'accept'],
    [
      'a model with a delete character',
      (r) => (r.profile.used.model = 'toy\u007f'),
      'invalid_document',
    ],
    [
      'a model of 257 characters',
      (r) => (r.profile.used.model = 'm'.repeat(257)),
      'invalid_document',
    ],
    ['an uppercase family', (r) => (r.profile.used.family = 'GPT'), 'invalid_document'],
    ['an unknown author kind', (r) => (r.binding.authors[0].kind = 'reviewer'), 'invalid_document'],
    ['an unknown read profile', (r) => (r.readProfile = 'open'), 'invalid_document'],
    ['an unknown family mode', (r) => (r.familyMode = 'any-family'), 'invalid_document'],
    ['a prose verdict line', (r) => (r.verdictLine = 'APPROVE'), 'invalid_document'],
    ['a lowercase verdict line', (r) => (r.verdictLine = 'VERDICT: approve'), 'invalid_document'],
    ['a team attestation in version 1', (r) => (r.team = { account: 'toy' }), 'invalid_document'],
    ['finding text', (r) => (r.findings.text = 'a finding'), 'invalid_document'],
  ]);
});

test('claim 8 rules: the review binding is sorted, unique and of one object ID length', () => {
  for (const kind of ['verdict', 'role-result'] as const)
    expectAll(kind, [
      ['view paths out of order', (r) => r.binding.view.paths.reverse(), 'invalid_document'],
      ['a view path twice', (r) => (r.binding.view.paths = ['a.ts', 'a.ts']), 'invalid_document'],
      ['no view path', (r) => (r.binding.view.paths = []), 'accept'],
      ['omissions out of order', (r) => r.binding.omissions.reverse(), 'invalid_document'],
      [
        'one item omitted twice',
        (r) =>
          (r.binding.omissions = [
            { item: 'base:a', reason: 'excluded' },
            { item: 'base:a', reason: 'redacted' },
          ]),
        'invalid_document',
      ],
      ['authors out of order', (r) => r.binding.authors.reverse(), 'invalid_document'],
      [
        'one author twice',
        (r) => (r.binding.authors = [r.binding.authors[0], r.binding.authors[0]]),
        'invalid_document',
      ],
      [
        'authors sorted by kind first',
        (r) =>
          (r.binding.authors = [
            { kind: 'co-author', family: 'aaa', model: 'a' },
            { kind: 'writer', family: 'aaa', model: 'a' },
          ]),
        'accept',
      ],
      [
        'authors sorted by family, then model',
        (r) =>
          (r.binding.authors = [
            { kind: 'author', family: 'a', model: 'z' },
            { kind: 'author', family: 'b', model: 'a' },
            { kind: 'author', family: 'b', model: 'b' },
          ]),
        'accept',
      ],
      [
        'the same model under two kinds',
        (r) =>
          (r.binding.authors = [
            { kind: 'author', family: 'a', model: 'm' },
            { kind: 'co-author', family: 'a', model: 'm' },
          ]),
        'accept',
      ],
      ['no author', (r) => (r.binding.authors = []), 'invalid_document'],
      [
        'one attachment twice',
        (r) => (r.binding.attachments = [r.binding.attachments[0], r.binding.attachments[0]]),
        'accept',
      ],
      [
        'attachments out of order',
        (r) => (r.binding.attachments = ['f'.repeat(64), '0'.repeat(64)]),
        'accept',
      ],
      ['round 0', (r) => (r.binding.assignment.round = 0), 'invalid_document'],
    ]);
});

test('claim 8 rules: the switches lead from the requested profile to the one used', () => {
  const side = (profile: string, billing: string) => ({ profile, billing });
  const billing = (profile: string) => ({
    kind: 'billing',
    reason: 'credit_exhausted',
    from: side(profile, 'api'),
    to: side(profile, 'subscription'),
  });
  const model = (from: string, to: string, billed = 'subscription') => ({
    kind: 'model',
    reason: 'unavailable',
    from: side(from, billed),
    to: side(to, billed),
  });
  const set =
    (requested: string, used: string, list: Json[]) =>
    (r: Json): void => {
      r.profile.requested = requested;
      r.profile.used.id = used;
      r.profile.switches = list;
    };
  for (const kind of ['verdict', 'role-result'] as const)
    expectAll(kind, [
      ['no switch on the requested profile', set('toy-a', 'toy-a', []), 'accept'],
      ['no switch but another profile used', set('toy-a', 'toy-b', []), 'invalid_document'],
      ['a billing switch only', set('toy-a', 'toy-a', [billing('toy-a')]), 'accept'],
      [
        'billing, then the next profile',
        set('toy-a', 'toy-b', [billing('toy-a'), model('toy-a', 'toy-b')]),
        'accept',
      ],
      ['a model switch only', set('toy-a', 'toy-b', [model('toy-a', 'toy-b', 'api')]), 'accept'],
      [
        'back to an earlier profile',
        set('toy-a', 'toy-a', [model('toy-a', 'toy-b', 'api'), model('toy-b', 'toy-a', 'api')]),
        'accept',
      ],
      [
        'the chain does not start at the requested profile',
        set('toy-a', 'toy-c', [model('toy-b', 'toy-c', 'api')]),
        'invalid_document',
      ],
      [
        'the chain ends elsewhere than the profile used',
        set('toy-a', 'toy-c', [model('toy-a', 'toy-b', 'api')]),
        'invalid_document',
      ],
      [
        'a gap in the chain',
        set('toy-a', 'toy-d', [model('toy-a', 'toy-b', 'api'), model('toy-c', 'toy-d', 'api')]),
        'invalid_document',
      ],
      [
        'the billing changes between switches',
        set('toy-a', 'toy-c', [
          model('toy-a', 'toy-b', 'api'),
          model('toy-b', 'toy-c', 'subscription'),
        ]),
        'invalid_document',
      ],
      [
        'a billing switch to another profile',
        set('toy-a', 'toy-b', [{ ...billing('toy-a'), to: side('toy-b', 'subscription') }]),
        'invalid_document',
      ],
      [
        'a billing switch from the subscription to the API',
        set('toy-a', 'toy-a', [
          { ...billing('toy-a'), from: side('toy-a', 'subscription'), to: side('toy-a', 'api') },
        ]),
        'invalid_document',
      ],
      [
        'a billing switch that stays on the subscription',
        set('toy-a', 'toy-a', [
          {
            ...billing('toy-a'),
            from: side('toy-a', 'subscription'),
            to: side('toy-a', 'subscription'),
          },
        ]),
        'invalid_document',
      ],
      [
        'a billing switch that keeps the billing',
        set('toy-a', 'toy-a', [{ ...billing('toy-a'), to: side('toy-a', 'api') }]),
        'invalid_document',
      ],
      [
        'a model switch to the same profile',
        set('toy-a', 'toy-a', [model('toy-a', 'toy-a', 'api')]),
        'invalid_document',
      ],
      [
        'an unknown switch reason',
        set('toy-a', 'toy-a', [{ ...billing('toy-a'), reason: 'model_refused' }]),
        'invalid_document',
      ],
      [
        'an unknown billing',
        set('toy-a', 'toy-a', [{ ...billing('toy-a'), to: side('toy-a', 'free') }]),
        'invalid_document',
      ],
    ]);
});

test('claim 8 rules: a role result names its operation and domain state, and no family mode', () => {
  expectAll('role-result', [
    ['a role operation', (r) => (r.operation = 'role'), 'accept'],
    ['a review operation', (r) => (r.operation = 'review'), 'invalid_document'],
    ['a finished state', (r) => (r.state = 'finished'), 'accept'],
    ['a blocked state', (r) => (r.state = 'blocked'), 'accept'],
    ['an unknown state', (r) => (r.state = 'done'), 'invalid_document'],
    ['a family mode', (r) => (r.familyMode = 'cross-family'), 'invalid_document'],
    ['a verdict line', (r) => (r.verdictLine = 'VERDICT: APPROVE'), 'invalid_document'],
  ]);
});

test('claim 8 rules: an acceptance names an approver account and how it was made, never a model', () => {
  expectAll('acceptance', [
    ['an account of 100 characters', (r) => (r.approver.account = 'a'.repeat(100)), 'accept'],
    [
      'an account of 101 characters',
      (r) => (r.approver.account = 'a'.repeat(101)),
      'invalid_document',
    ],
    ['an account with a slash', (r) => (r.approver.account = 'toy/owner'), 'invalid_document'],
    ['an account starting with a dash', (r) => (r.approver.account = '-toy'), 'invalid_document'],
    [
      'a model profile beside the account',
      (r) => (r.approver.profile = 'toy-profile'),
      'invalid_document',
    ],
    ['a model field', (r) => (r.model = 'toy-model'), 'invalid_document'],
    ['an approver role', (r) => (r.approver.role = 'approver'), 'invalid_document'],
    ['another provenance', (r) => (r.provenance = 'vcs-account'), 'invalid_document'],
    ['surfaces out of order', (r) => r.accepted.surfaces.reverse(), 'invalid_document'],
    [
      'a surface twice',
      (r) => (r.accepted.surfaces[1].id = r.accepted.surfaces[0].id),
      'invalid_document',
    ],
    ['no surface', (r) => (r.accepted.surfaces = []), 'accept'],
    ['head and tree of two lengths', (r) => (r.accepted.tree = '9'.repeat(64)), 'invalid_document'],
    [
      'SHA-256 head and tree',
      (r) => ((r.accepted.head = '2'.repeat(64)), (r.accepted.tree = '9'.repeat(64))),
      'accept',
    ],
    ['a time without a fraction', (r) => (r.acceptedAt = '2026-12-07T21:40:00Z'), 'accept'],
    [
      'a fraction of nine digits',
      (r) => (r.acceptedAt = '2026-12-07T21:40:00.123456789Z'),
      'accept',
    ],
    [
      'a fraction of ten digits',
      (r) => (r.acceptedAt = '2026-12-07T21:40:00.1234567890Z'),
      'invalid_document',
    ],
    ['a local time', (r) => (r.acceptedAt = '2026-12-07T21:40:00+01:00'), 'invalid_document'],
    [
      'a date that does not exist',
      (r) => (r.acceptedAt = '2026-02-30T12:00:00Z'),
      'invalid_document',
    ],
    ['a leap second', (r) => (r.acceptedAt = '2016-12-31T23:59:60Z'), 'invalid_document'],
    ['hour 24', (r) => (r.acceptedAt = '2026-12-07T24:00:00Z'), 'invalid_document'],
  ]);
});

test('claim 8 rules: a gate decision binds observing to would, a merge to no reason and a verify result', () => {
  const set = (fields: Json) => (r: Json) => Object.assign(r, fields);
  const merge = { reasons: [] };
  const observingMarker = ['observing-no-merge-guarantee'];
  expectAll('gate-decision', [
    ['an observing would-merge', set({ ...merge, decision: 'would-merge' }), 'accept'],
    [
      'a required block',
      set({ effectLevel: 'required', decision: 'block', disclosures: ['same-family-review'] }),
      'accept',
    ],
    [
      'a required merge',
      set({ ...merge, effectLevel: 'required', decision: 'merge', disclosures: [] }),
      'accept',
    ],
    ['an observing merge', set({ ...merge, decision: 'merge' }), 'invalid_document'],
    ['an observing block', set({ decision: 'block' }), 'invalid_document'],
    [
      'a required would-block',
      set({ effectLevel: 'required', disclosures: [] }),
      'invalid_document',
    ],
    [
      'a required would-merge',
      set({ ...merge, effectLevel: 'required', decision: 'would-merge', disclosures: [] }),
      'invalid_document',
    ],
    [
      'observing without its disclosure',
      set({ disclosures: ['non-strict-read-review'] }),
      'invalid_document',
    ],
    [
      'required with the observing disclosure',
      set({ effectLevel: 'required', decision: 'block', disclosures: observingMarker }),
      'invalid_document',
    ],
    ['a merge with a reason', set({ decision: 'would-merge' }), 'invalid_document'],
    ['a block without a reason', set({ ...merge }), 'invalid_document'],
    [
      'a merge without a verify result',
      (r) => Object.assign(r, merge, { decision: 'would-merge' }) && (r.inputs.verify = null),
      'invalid_document',
    ],
    ['a block without a verify result', (r) => (r.inputs.verify = null), 'accept'],
    ['an unknown decision', set({ decision: 'merged' }), 'invalid_document'],
    [
      'an unknown disclosure',
      set({ disclosures: ['observing-no-merge-guarantee', 'weak'] }),
      'invalid_document',
    ],
    ['disclosures out of order', (r) => r.disclosures.reverse(), 'invalid_document'],
    [
      'a disclosure twice',
      set({ disclosures: [...observingMarker, ...observingMarker] }),
      'invalid_document',
    ],
    ['all three disclosures', set({ disclosures: [...disclosureValues] }), 'accept'],
    ['verdicts out of order', (r) => r.inputs.verdicts.reverse(), 'invalid_document'],
    [
      'a verdict twice',
      (r) => (r.inputs.verdicts = [r.inputs.verdicts[0], r.inputs.verdicts[0]]),
      'invalid_document',
    ],
    [
      'results out of order',
      (r) => (r.inputs.results = ['f'.repeat(64), '0'.repeat(64)]),
      'invalid_document',
    ],
    [
      'acceptances out of order',
      (r) => (r.inputs.acceptances = ['f'.repeat(64), '0'.repeat(64)]),
      'invalid_document',
    ],
    ['assignments out of order', (r) => r.required.assignments.reverse(), 'invalid_document'],
    [
      'an assignment twice',
      (r) => (r.required.assignments[1].role = r.required.assignments[0].role),
      'invalid_document',
    ],
    [
      'an assignment without a basis',
      (r) => (r.required.assignments[0].paths = false),
      'invalid_document',
    ],
    [
      'an assignment by paths and a tag',
      (r) => (r.required.assignments[0].tags = ['toy-risk']),
      'accept',
    ],
    ['tags out of order', (r) => r.required.assignments[1].tags.reverse(), 'invalid_document'],
    [
      'required acceptances out of order',
      (r) => (r.required.acceptances = ['toy-z', 'toy-a']),
      'invalid_document',
    ],
    ['reasons out of order', (r) => r.reasons.reverse(), 'invalid_document'],
    ['a reason twice', (r) => (r.reasons = [r.reasons[0], r.reasons[0]]), 'invalid_document'],
    [
      'one code about two roles',
      (r) =>
        (r.reasons = [
          { code: 'assignment_missing', role: 'a-role', surface: null, record: null },
          { code: 'assignment_missing', role: 'b-role', surface: null, record: null },
        ]),
      'accept',
    ],
    [
      'a null before a value',
      (r) =>
        (r.reasons = [
          { code: 'stale', role: null, surface: 'toy', record: null },
          { code: 'stale', role: 'a-role', surface: null, record: null },
        ]),
      'accept',
    ],
    [
      'a value before a null',
      (r) =>
        (r.reasons = [
          { code: 'stale', role: 'a-role', surface: null, record: null },
          { code: 'stale', role: null, surface: 'toy', record: null },
        ]),
      'invalid_document',
    ],
    ['a code with a dash', (r) => (r.reasons[0].code = 'acceptance-missing'), 'invalid_document'],
    ['an uppercase code', (r) => (r.reasons[0].code = 'Acceptance_missing'), 'invalid_document'],
    ['a code of 65 characters', (r) => (r.reasons[0].code = 'a'.repeat(65)), 'invalid_document'],
    ['a reason with text', (r) => (r.reasons[0].text = 'missing'), 'invalid_document'],
    [
      'a merge tree of another length',
      (r) => (r.subject.tree = '9'.repeat(64)),
      'invalid_document',
    ],
    ['a decision time', (r) => (r.decidedAt = '2026-12-07T21:40:00Z'), 'invalid_document'],
  ]);
});

test('the digest names the canonical text: sorted keys, no white space, the same for a reordered record', () => {
  for (const kind of governanceRecordKinds) {
    const record = parseGovernanceRecord(read(`./fixtures/governance-v1/${kind}.json`), kind);
    const text = canonicalGovernanceText(record);
    assert.ok(!/\s(?=(?:[^"]*"[^"]*")*[^"]*$)/u.test(text), `${kind}: white space outside strings`);
    assert.equal(
      governanceRecordDigest(record),
      createHash('sha256').update(text, 'utf8').digest('hex'),
    );
    // The canonical text reads back to the same record, and a reordered record has the same digest.
    assert.deepEqual(parseGovernanceRecord(text, kind), record);
    const reordered = Object.fromEntries(Object.entries(record).reverse());
    assert.equal(
      governanceRecordDigest(reordered as typeof record),
      governanceRecordDigest(record),
    );
    assert.ok(text.startsWith('{"'), kind);
  }
  assert.equal(
    canonicalGovernanceText(parseGovernanceRecord(json(example('acceptance')), 'acceptance')),
    '{"accepted":{"head":"' +
      '2'.repeat(40) +
      '","surfaces":[{"id":"toy-panel","image":"' +
      'a'.repeat(64) +
      '"},{"id":"toy-view","image":"' +
      'b'.repeat(64) +
      '"}],"tree":"' +
      '9'.repeat(40) +
      '"},"acceptedAt":"2026-12-07T21:40:00.123Z","approver":{"account":"Toy.Owner_2"},"contract":"' +
      'c'.repeat(64) +
      '","kind":"acceptance","provenance":"interactive-text-rule","repository":"toy-org/toy-repo","schemaVersion":1}',
  );
});

test('the fixed refs collide with no default evidence ref or observation root, and a collision is named', () => {
  const defaults = [
    evidenceDefaults.git.approvalRef,
    evidenceDefaults.git.markerRef,
    contractRefDefault,
    'refs/temrax/' + observationDefaults.namespace,
  ];
  assert.deepEqual(collidingGovernanceRefs(defaults), []);
  const refs = Object.values(governanceRefs);
  assert.equal(new Set(refs).size, 5);
  for (const [index, ref] of refs.entries())
    for (const other of refs.slice(index + 1)) assert.ok(!refsCollide(ref, other), ref);
  assert.deepEqual(collidingGovernanceRefs(['refs/temrax/verdicts']), ['verdict']);
  assert.deepEqual(collidingGovernanceRefs(['refs/temrax/decisions/old']), ['gate-decision']);
  assert.deepEqual(collidingGovernanceRefs(['refs/temrax']), [...governanceRecordKinds]);
  assert.deepEqual(collidingGovernanceRefs(['refs/temrax/result']), []);
  assert.deepEqual(collidingGovernanceRefs(['refs/temrax/choices']), ['contract-choice']);
});
