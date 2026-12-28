// Counter-test of claim 8 for the governance records of docs/design/governance-records.md. The
// original oracle in support/governance-oracle.ts was written from that design note only, by a separate
// author who read neither the reader nor its schemas, tests or fixtures; the records below are that
// author's own. The v4 additions cover the new format. Every case must get one outcome from the reader and the oracle, and every case also
// names the outcome derived from the note, so a matrix where both agree on a wrong answer fails too.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import {
  GovernanceRecordRefusal,
  parseGovernanceRecord,
  parseRoundGrant,
} from '@temrax/schema/governance';
import { governanceOracle, type GovernanceOracleOutcome } from './support/governance-oracle.ts';

type Kind = 'verdict' | 'role-result' | 'acceptance' | 'gate-decision';
type Outcome = GovernanceOracleOutcome;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** A JSON token put into the text as written, such as `1.0` or `1e400`. */
class RawToken {
  readonly token: string;
  constructor(token: string) {
    this.token = token;
  }
}
const absent = Symbol('absent');
type Change = Json | RawToken | typeof absent;
type Changes = Readonly<Record<string, Change>>;
type Row = readonly [label: string, changes: Changes, expect: Outcome];
type FormRow = readonly [label: string, value: Change, expect: Outcome];

interface Case {
  readonly label: string;
  readonly kind: Kind;
  readonly text: string;
  readonly expect: Outcome;
}
const ok: Outcome = 'accept';
const bad: Outcome = 'invalid_document';
const kinds: readonly Kind[] = ['verdict', 'role-result', 'acceptance', 'gate-decision'];
const cases: Case[] = [];
const add = (label: string, kind: Kind, text: string, expect: Outcome): void => {
  cases.push({ label, kind, text, expect });
};

const digest = (index: number): string => index.toString(16).padStart(64, '0');
const objectId = (digit: string, length = 40): string => digit.repeat(length);
const character = (code: number): string => String.fromCodePoint(code);
const escaped = (unit: number): string => '\\' + 'u' + unit.toString(16).padStart(4, '0');
const padded = (prefix: string, index: number, width: number): string =>
  prefix + String(index).padStart(width, '0');
const range = (length: number): number[] => Array.from({ length }, (_, index) => index);
const astral = character(0x1f600);
const fullWidthTilde = character(0xff5e);

// Values in a fixed secret shape are joined here, so this file holds none.
const secret = {
  token: ['sk', 'abcdefghijklmnopqrstuv'].join('-'),
  github: ['ghp', 'abcdefghijklmnopqrstuvwx'].join('_'),
  cloudKey: ['AKIA', 'ABCDEFGHIJKLMNOP'].join(''),
  privateKey: ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '),
  bearer: ['Bearer', 'abcdefghijklmnopqrstuvwxyz'].join(' '),
  credentialUrl: ['https://user', 'password@example.org'].join(':'),
};
const nearSecret = {
  token: ['sk', 'abcdefghijklmno'].join('-'),
  github: ['ghp', 'abcdefghijklmnopqrs'].join('_'),
  cloudKey: ['AKIA', 'ABCDEFGHIJKLMNO'].join(''),
  bearer: ['Bearer', 'short'].join(' '),
  url: 'https://example.org:443/x',
  publicKey: ['-----BEGIN', 'PUBLIC', 'KEY-----'].join(' '),
};

// Editing a copy of an example by dotted paths; `absent` removes, a RawToken writes its text as is.
type Step = string | number;
const isObject = (node: Json): node is JsonObject =>
  node !== null && typeof node === 'object' && !Array.isArray(node);
const stepsOf = (path: string): Step[] =>
  path.split('.').map((step) => (/^[0-9]+$/.test(step) ? Number(step) : step));

function childOf(node: Json, step: Step): Json {
  if (Array.isArray(node) && typeof step === 'number' && step < node.length)
    return node[step] as Json;
  if (isObject(node) && typeof step === 'string' && Object.hasOwn(node, step))
    return node[step] as Json;
  throw new Error(`no step ${String(step)}`);
}

function put(holder: Json, step: Step, value: Json | typeof absent): void {
  if (Array.isArray(holder) && typeof step === 'number') {
    if (value === absent) holder.splice(step, 1);
    else holder[step] = value;
  } else if (isObject(holder) && typeof step === 'string') {
    if (value === absent) delete holder[step];
    else holder[step] = value;
  } else {
    throw new Error(`cannot put ${String(step)}`);
  }
}

const placeholder = 'raw-token-placeholder-';
function variant(doc: JsonObject, changes: Changes): string {
  const copy = structuredClone(doc);
  const tokens: string[] = [];
  for (const [path, change] of Object.entries(changes)) {
    const route = stepsOf(path);
    const last = route.pop();
    if (last === undefined) throw new Error('empty path');
    const holder = route.reduce<Json>(childOf, copy);
    const value =
      change instanceof RawToken ? placeholder + String(tokens.push(change.token) - 1) : change;
    put(holder, last, value);
  }
  let text = JSON.stringify(copy);
  tokens.forEach((token, index) => {
    text = text.split(`"${placeholder}${index}"`).join(token);
  });
  return text;
}

const edited = (doc: JsonObject, changes: Changes): JsonObject =>
  JSON.parse(variant(doc, changes)) as JsonObject;

function insertAfter(text: string, marker: string, insertion: string): string {
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`no marker ${marker}`);
  return text.slice(0, at + marker.length) + insertion + text.slice(at + marker.length);
}

function reversedKeys(node: Json): Json {
  if (Array.isArray(node)) return node.map(reversedKeys);
  if (isObject(node))
    return Object.fromEntries(
      Object.entries(node)
        .reverse()
        .map(([key, value]) => [key, reversedKeys(value)]),
    );
  return node;
}

const on = (path: string, prefix: string, rows: readonly FormRow[]): Row[] =>
  rows.map(([label, value, expect]) => [`${prefix} ${label}`, { [path]: value }, expect]);

// The valid examples, one per kind, plus two more gate decisions.
const repositoryName = 'temrax/temrax';
const switchStep = (
  kind: string,
  reason: string,
  from: readonly [string, string],
  to: readonly [string, string],
): JsonObject => ({
  kind,
  reason,
  from: { profile: from[0], billing: from[1] },
  to: { profile: to[0], billing: to[1] },
});

function reviewParts(profile: JsonObject): JsonObject {
  return {
    binding: {
      repository: repositoryName,
      pullRequest: 42,
      base: objectId('a'),
      head: objectId('b'),
      view: {
        sha256: digest(1),
        paths: ['docs/design/governance-records.md', 'packages/schema/src/governance.ts'],
      },
      diff: digest(2),
      request: digest(3),
      attachments: [digest(5), digest(4), digest(5)],
      omissions: [
        { item: 'base:vendor/', reason: 'excluded' },
        { item: 'candidate:assets/logo.bin', reason: 'unreadable' },
      ],
      authors: [
        { kind: 'author', family: 'family-a', model: 'Model A 1.0' },
        { kind: 'writer', family: 'family-b', model: 'model-b' },
      ],
      assignment: { role: 'reviewer', round: 1 },
    },
    profile,
    job: { id: 'job.2026-12-07:0001', result: digest(6) },
    readProfile: 'strict',
    team: null,
  };
}

const verdict: JsonObject = {
  schemaVersion: 1,
  kind: 'verdict',
  ...reviewParts({
    requested: 'review-x',
    used: {
      id: 'review-y',
      provider: 'provider-y',
      family: 'family-c',
      model: 'model-c',
      effort: 'high',
    },
    switches: [switchStep('model', 'unavailable', ['review-x', 'api'], ['review-y', 'api'])],
  }),
  familyMode: 'cross-family',
  verdictLine: 'VERDICT: APPROVE',
  findings: { blocker: 0, major: 0, minor: 2 },
};

const roleResult: JsonObject = {
  schemaVersion: 1,
  kind: 'role-result',
  ...reviewParts({
    requested: 'qa-default',
    used: {
      id: 'qa-default',
      provider: 'provider-q',
      family: 'family-q',
      model: 'model-q',
      effort: 'medium',
    },
    switches: [],
  }),
  operation: 'qa',
  state: 'finished',
};

const acceptance: JsonObject = {
  schemaVersion: 1,
  kind: 'acceptance',
  approver: { account: 'temrax-owner' },
  repository: repositoryName,
  accepted: {
    head: objectId('b'),
    tree: objectId('c'),
    surfaces: [
      { id: 'cli', image: digest(7) },
      { id: 'schema', image: digest(8) },
    ],
  },
  contract: digest(9),
  acceptedAt: '2026-12-07T10:15:30.5Z',
  provenance: 'interactive-text-rule',
};

const gateDecision: JsonObject = {
  schemaVersion: 1,
  kind: 'gate-decision',
  decision: 'merge',
  effectLevel: 'required',
  subject: {
    repository: repositoryName,
    pullRequest: 42,
    base: objectId('a'),
    head: objectId('b'),
    tree: objectId('c'),
  },
  inputs: {
    contract: digest(20),
    configuration: digest(21),
    diff: digest(22),
    verify: digest(23),
    verdicts: [digest(24), digest(25)],
    results: [digest(26)],
    acceptances: [],
  },
  required: {
    assignments: [
      { role: 'qa', paths: false, tags: ['schema'] },
      { role: 'reviewer', paths: true, tags: [] },
    ],
    acceptances: ['schema'],
  },
  disclosures: ['same-family-review'],
  reasons: [],
};

const reason = (
  code: string,
  role: string | null = null,
  surface: string | null = null,
  record: string | null = null,
): JsonObject => ({ code, role, surface, record });

const gateObserving = edited(gateDecision, {
  decision: 'would-block',
  effectLevel: 'observing',
  'inputs.verify': null,
  disclosures: ['non-strict-read-review', 'observing-no-merge-guarantee', 'same-family-review'],
  reasons: [
    reason('missing_review', 'reviewer'),
    reason('verify_gate_unchecked', null, null, digest(27)),
  ],
});
const gateBlocked = edited(gateDecision, {
  decision: 'block',
  'inputs.verify': null,
  disclosures: [],
  reasons: [reason('missing_review', 'reviewer')],
});

const examples: Readonly<Record<Kind, JsonObject>> = {
  verdict,
  'role-result': roleResult,
  acceptance,
  'gate-decision': gateDecision,
};

// Section 1: reading order, versions, kinds, structure, keys, secrets and JSON, for every kind.
const versionTokens: readonly (readonly [string, Outcome])[] = [
  ['1', ok],
  ['2', 'unsupported_version'],
  ['3', 'unsupported_version'],
  ['4', 'unsupported_version'],
  ['5', 'unsupported_version'],
  ['10', 'unsupported_version'],
  ['9007199254740993', 'unsupported_version'],
  ['123456789012345678901234567890', 'unsupported_version'],
  ['2.0', 'unsupported_version'],
  ['2e0', 'unsupported_version'],
  ['20e-1', 'unsupported_version'],
  ['1e400', 'unsupported_version'],
  ['1e99999999999999999999', 'unsupported_version'],
  ['1.0', ok],
  ['1.000', ok],
  ['1e0', ok],
  ['1E0', ok],
  ['1E+0', ok],
  ['10e-1', ok],
  ['100e-2', ok],
  ['0.1e1', ok],
  ['0', bad],
  ['0.0', bad],
  ['0e0', bad],
  ['-0', bad],
  ['-0.0', bad],
  ['-1', bad],
  ['-1.0', bad],
  ['-2', bad],
  ['-1e400', bad],
  ['1.00000000000000000001', bad],
  ['0.99999999999999999999', bad],
  ['1.5', bad],
  ['2.5', bad],
  ['15e-1', bad],
  ['1e-400', bad],
  ['1e-99999999999999999999', bad],
  ['"1"', bad],
  ['"2"', bad],
  ['null', bad],
  ['true', bad],
  ['[1]', bad],
  ['{}', bad],
  ['01', 'invalid_json'],
  ['+1', 'invalid_json'],
  ['1.', 'invalid_json'],
  ['.1', 'invalid_json'],
  ['NaN', 'invalid_json'],
  ['0x1', 'invalid_json'],
];

const nestedDuplicate: Readonly<Record<Kind, readonly [string, string]>> = {
  verdict: ['"assignment":{', '"round":1,'],
  'role-result': ['"view":{', `"sha256":"${digest(1)}",`],
  acceptance: ['"approver":{', '"account":"other",'],
  'gate-decision': ['"subject":{', '"pullRequest":42,'],
};
const textField: Readonly<Record<Kind, string>> = {
  verdict: 'binding.authors.0.model',
  'role-result': 'profile.used.model',
  acceptance: 'approver.account',
  'gate-decision': 'subject.repository',
};

for (const kind of kinds) {
  const doc = examples[kind];
  const review = kind === 'verdict' || kind === 'role-result';
  if (review) {
    for (const [account, expected] of [
      ['Builder', ok],
      ['builder[bot]', ok],
      ['a'.repeat(95) + '[bot]', ok],
      ['a'.repeat(96) + '[bot]', bad],
      ['[bot]', bad],
      ['Builder[bot]', bad],
      ['builder[Bot]', bad],
      ['builder[bot][bot]', bad],
      ['a.b[bot]', bad],
    ] as const) {
      add(
        `${kind}: v3 ${account}`,
        kind,
        variant(doc, { schemaVersion: 3, team: { account } }),
        expected,
      );
    }
    add(
      `${kind}: bot in v2`,
      kind,
      variant(doc, { schemaVersion: 2, team: { account: 'builder[bot]' } }),
      bad,
    );
  }
  if (kind === 'verdict' || kind === 'role-result') {
    const unit = { path: 'lib/entry.ts', base: digest(1), candidate: digest(2) };
    const contentKey = {
      judged: [unit],
      imports: [],
      rules: digest(3),
      order: digest(4),
      profile: digest(5),
    };
    const header: Changes = kind === 'verdict' ? { toolRevision: '1.2.3' } : { operation: 'role' };
    const fields = { schemaVersion: 4, ...header, contentKey };
    add(kind + ': v4 unknown field', kind, variant(doc, { ...fields, extra: true }), bad);
    if (kind === 'role-result')
      add('QA cannot carry the role key', kind, variant(doc, { ...fields, operation: 'qa' }), bad);
    add(kind + ': v4 with the original single-user attestation', kind, variant(doc, fields), ok);
    add(
      kind + ': v4 team attestation',
      kind,
      variant(doc, { ...fields, team: { account: 'builder[bot]' } }),
      ok,
    );
    add(kind + ': v4 without key', kind, variant(doc, { schemaVersion: 4, ...header }), bad);
    add(
      kind + ': v4 overlap',
      kind,
      variant(doc, { ...fields, contentKey: { ...contentKey, imports: [unit] } }),
      bad,
    );
  }
  const v2OldShape: Outcome = bad;
  if (kind !== 'gate-decision') {
    const field = kind === 'acceptance' ? 'approver' : 'team';
    const changes: Changes =
      kind === 'acceptance'
        ? { schemaVersion: 2, provenance: 'interactive-vcs-account' }
        : { schemaVersion: 2, team: { account: 'example.writer' } };
    add(`${kind}: team account`, kind, variant(doc, changes), ok);
    for (const account of [null, '', 'two words', 'a'.repeat(101), absent] as const) {
      const actor: JsonObject = account === absent ? {} : { account };
      add(
        `${kind}: invalid team account ${String(account)}`,
        kind,
        variant(doc, { ...changes, [field]: actor }),
        bad,
      );
    }
  }
  const valid = JSON.stringify(doc);
  const kindPair = `"kind":"${kind}"`;
  add(`${kind}: valid example`, kind, valid, ok);
  add(`${kind}: valid example indented`, kind, JSON.stringify(doc, null, 2), ok);
  add(`${kind}: valid example with keys reversed`, kind, JSON.stringify(reversedKeys(doc)), ok);
  add(`${kind}: valid example in white space`, kind, ` \n\t${valid}\r\n `, ok);
  add(
    `${kind}: escaped key name`,
    kind,
    valid.split('"schemaVersion"').join(`"sch${escaped(0x65)}maVersion"`),
    ok,
  );
  for (const [token, expect] of versionTokens)
    add(
      `${kind}: schemaVersion ${token}`,
      kind,
      variant(doc, { schemaVersion: new RawToken(token) }),
      Number(token) === 2 && expect === 'unsupported_version'
        ? v2OldShape
        : (token === '3' || token === '4') && review
          ? bad
          : expect,
    );
  add(`${kind}: schemaVersion missing`, kind, variant(doc, { schemaVersion: absent }), bad);
  add(`${kind}: only schemaVersion 1`, kind, '{"schemaVersion":1}', bad);
  add(`${kind}: only schemaVersion 2`, kind, '{"schemaVersion":2}', v2OldShape);
  add(
    `${kind}: version 2 without kind`,
    kind,
    variant(doc, { schemaVersion: 2, kind: absent }),
    v2OldShape,
  );
  add(
    `${kind}: version 2 with an extra field`,
    kind,
    variant(doc, { schemaVersion: 2, extra: true }),
    v2OldShape,
  );
  add(
    `${kind}: version 2 with a lone surrogate`,
    kind,
    variant(doc, { schemaVersion: 2, [textField[kind]]: 'x' + character(0xd800) }),
    v2OldShape,
  );
  add(
    `${kind}: version 2 with a secret`,
    kind,
    variant(doc, { schemaVersion: 2, note: secret.token }),
    'secret_value',
  );
  add(
    `${kind}: version "1" with a secret`,
    kind,
    variant(doc, { schemaVersion: '1', note: secret.bearer }),
    'secret_value',
  );
  add(
    `${kind}: version missing with a secret`,
    kind,
    variant(doc, { schemaVersion: absent, note: secret.cloudKey }),
    'secret_value',
  );
  add(
    `${kind}: version 2 with a duplicate key`,
    kind,
    insertAfter(variant(doc, { schemaVersion: 2 }), '{', `${kindPair},`),
    bad,
  );
  add(
    `${kind}: version 2 with a reserved key`,
    kind,
    insertAfter(variant(doc, { schemaVersion: 2 }), '{', '"__proto__":{},'),
    bad,
  );
  add(
    `${kind}: version 2, not JSON`,
    kind,
    variant(doc, { schemaVersion: 2 }) + ',',
    'invalid_json',
  );

  for (const other of kinds.filter((candidate) => candidate !== kind)) {
    add(`${kind}: kind field says ${other}`, kind, variant(doc, { kind: other }), bad);
    add(`${kind}: example read as ${other}`, other, valid, bad);
    add(
      `${kind}: example labelled and read as ${other}`,
      other,
      variant(doc, { kind: other }),
      bad,
    );
  }
  add(`${kind}: kind missing`, kind, variant(doc, { kind: absent }), bad);
  add(`${kind}: kind upper-case`, kind, variant(doc, { kind: kind.toUpperCase() }), bad);
  add(`${kind}: kind with a trailing space`, kind, variant(doc, { kind: `${kind} ` }), bad);
  add(`${kind}: kind null`, kind, variant(doc, { kind: null }), bad);
  add(`${kind}: kind a number`, kind, variant(doc, { kind: 1 }), bad);

  for (const [field, value] of Object.entries(doc)) {
    if (field === 'schemaVersion' || field === 'kind') continue;
    add(`${kind}: ${field} missing`, kind, variant(doc, { [field]: absent }), bad);
    add(`${kind}: ${field} a number`, kind, variant(doc, { [field]: 7 }), bad);
    add(
      `${kind}: ${field} of the wrong container`,
      kind,
      variant(doc, { [field]: Array.isArray(value) ? {} : [] }),
      bad,
    );
    add(
      `${kind}: ${field} ${value === null ? 'an object' : 'null'}`,
      kind,
      variant(doc, { [field]: value === null ? {} : null }),
      bad,
    );
  }
  add(`${kind}: extra top-level field`, kind, variant(doc, { extra: 1 }), bad);
  add(`${kind}: extra comment field`, kind, variant(doc, { comment: 'free text' }), bad);

  const [marker, insertion] = nestedDuplicate[kind];
  add(`${kind}: duplicate kind`, kind, insertAfter(valid, '{', `${kindPair},`), bad);
  add(`${kind}: duplicate schemaVersion`, kind, insertAfter(valid, '{', '"schemaVersion":1,'), bad);
  add(
    `${kind}: duplicate kind through an escape`,
    kind,
    insertAfter(valid, '{', `"${escaped(0x6b)}ind":"${kind}",`),
    bad,
  );
  add(`${kind}: duplicate nested key`, kind, insertAfter(valid, marker, insertion), bad);
  add(
    `${kind}: duplicate key and a secret`,
    kind,
    insertAfter(variant(doc, { note: secret.bearer }), '{', `${kindPair},`),
    bad,
  );
  add(`${kind}: __proto__ key on top`, kind, insertAfter(valid, '{', '"__proto__":{},'), bad);
  add(
    `${kind}: escaped __proto__ key`,
    kind,
    insertAfter(valid, '{', `"${escaped(0x5f)}_proto__":null,`),
    bad,
  );
  add(`${kind}: constructor key nested`, kind, insertAfter(valid, marker, '"constructor":1,'), bad);
  add(`${kind}: prototype key nested`, kind, insertAfter(valid, marker, '"prototype":null,'), bad);
  add(
    `${kind}: reserved key and a secret`,
    kind,
    insertAfter(variant(doc, { note: secret.token }), '{', '"constructor":{},'),
    bad,
  );

  add(
    `${kind}: secret in an extra field`,
    kind,
    variant(doc, { note: secret.privateKey }),
    'secret_value',
  );
  add(
    `${kind}: secret deep in an extra field`,
    kind,
    variant(doc, { note: [1, { deep: secret.credentialUrl }] }),
    'secret_value',
  );
  add(
    `${kind}: secret with the wrong kind`,
    kind,
    variant(doc, { kind: 'other', note: secret.github }),
    'secret_value',
  );
  add(
    `${kind}: secret and not JSON`,
    kind,
    variant(doc, { note: secret.token }) + '}',
    'invalid_json',
  );
  add(`${kind}: the text a secret string`, kind, JSON.stringify(secret.token), 'secret_value');
  add(
    `${kind}: key in a secret shape`,
    kind,
    insertAfter(valid, '{', `"${secret.token}":1,`),
    'secret_value',
  );
  add(
    `${kind}: nested key in a secret shape`,
    kind,
    insertAfter(valid, marker, `"${secret.bearer}":null,`),
    'secret_value',
  );
  add(
    `${kind}: escaped key in a secret shape`,
    kind,
    insertAfter(valid, '{', `"sk${escaped(0x2d)}abcdefghijklmnopqrstuv":1,`),
    'secret_value',
  );
  add(
    `${kind}: key in a secret shape with version 2`,
    kind,
    insertAfter(variant(doc, { schemaVersion: 2 }), '{', `"${secret.github}":1,`),
    'secret_value',
  );
  add(
    `${kind}: key in a secret shape and a duplicate key`,
    kind,
    insertAfter(valid, '{', `"${secret.token}":1,${kindPair},`),
    bad,
  );
  add(
    `${kind}: key near a secret shape`,
    kind,
    insertAfter(valid, '{', `"${nearSecret.token}":1,`),
    bad,
  );
  add(`${kind}: byte order mark`, kind, character(0xfeff) + valid, 'invalid_json');
  add(
    `${kind}: byte order mark with version 2`,
    kind,
    character(0xfeff) + variant(doc, { schemaVersion: 2 }),
    'invalid_json',
  );
  add(
    `${kind}: unescaped lone surrogate in a string`,
    kind,
    variant(doc, { [textField[kind]]: placeholder })
      .split(placeholder)
      .join('x' + character(0xd800)),
    bad,
  );
  add(
    `${kind}: unescaped lone surrogate with version 2`,
    kind,
    variant(doc, { schemaVersion: 2, [textField[kind]]: placeholder })
      .split(placeholder)
      .join('x' + character(0xdc00)),
    v2OldShape,
  );
  add(
    `${kind}: unescaped lone surrogate outside strings`,
    kind,
    character(0xd800) + valid,
    'invalid_json',
  );

  const notJson: readonly (readonly [string, string])[] = [
    ['empty text', ''],
    ['white space only', ' \n'],
    ['truncated', valid.slice(0, -1)],
    ['trailing comma', valid.slice(0, -1) + ',}'],
    ['trailing text', valid + 'x'],
    ['two documents', valid + valid],
    ['comment', '/* note */' + valid],
    ['single quotes', valid.split('"').join("'")],
    ['raw tab in a string', valid.split(kindPair).join(`"kind":"${kind}${character(9)}"`)],
    ['unknown escape', valid.split(kindPair).join(`"kind":"${'\\'}x41"`)],
    ['short unicode escape', valid.split(kindPair).join(`"kind":"${'\\'}u12G4"`)],
    ['no-break space before the text', character(0xa0) + valid],
    ['form feed before the text', character(0x0c) + valid],
    ['bare word', 'undefined'],
  ];
  for (const [label, text] of notJson)
    add(`${kind}: not JSON, ${label}`, kind, text, 'invalid_json');
  for (const text of ['[]', '"verdict"', '1', 'null', 'true', `[${valid}]`])
    add(`${kind}: top-level ${text.slice(0, 12)}`, kind, text, bad);

  add(
    `${kind}: lone high surrogate`,
    kind,
    variant(doc, { [textField[kind]]: 'x' + character(0xd800) }),
    bad,
  );
  add(
    `${kind}: lone low surrogate`,
    kind,
    variant(doc, { [textField[kind]]: 'x' + character(0xdc00) }),
    bad,
  );
}

// Section 2: the review parts, for verdicts and role results alike.
const pathForms: readonly FormRow[] = [
  ['plain', 'src/index.ts', ok],
  ['one segment', 'README', ok],
  ['with spaces', 'docs/my file.md', ok],
  ['non-ASCII', 'docs/' + character(0xe4) + '.md', ok],
  ['with an astral character', 'docs/' + astral, ok],
  ['segment starting with two dots', '..a/b', ok],
  ['two dots inside a segment', 'a..b', ok],
  ['three dots', '...', ok],
  ['hidden folder', '.github/workflows/ci.yml', ok],
  ['of 1024 characters', 'a/'.repeat(511) + 'aa', ok],
  ['of 1025 characters', 'a/'.repeat(511) + 'aaa', bad],
  ['one segment of 1024', 'a'.repeat(1024), ok],
  ['one segment of 1025', 'a'.repeat(1025), bad],
  ['empty', '', bad],
  ['dot', '.', bad],
  ['two dots', '..', bad],
  ['with a dot segment', 'a/./b', bad],
  ['with a parent segment', 'a/../b', bad],
  ['starting with a parent segment', '../a', bad],
  ['starting with a dot segment', './a', bad],
  ['ending with a dot segment', 'a/.', bad],
  ['ending with a parent segment', 'a/..', bad],
  ['leading slash', '/a', bad],
  ['trailing slash', 'a/', bad],
  ['double slash', 'a//b', bad],
  ['only a slash', '/', bad],
  ['with a backslash', 'a\\b', bad],
  ['with a colon', 'a:b', bad],
  ['with an asterisk', 'a*b', bad],
  ['with a question mark', 'a?b', bad],
  ['with a quote', 'a"b', bad],
  ['with a less-than sign', 'a<b', bad],
  ['with a greater-than sign', 'a>b', bad],
  ['with a bar', 'a|b', bad],
  ['with a tab', 'a' + character(9) + 'b', bad],
  ['with a newline', 'a' + character(10) + 'b', bad],
  ['with U+0000', 'a' + character(0) + 'b', bad],
  ['with U+001F', 'a' + character(0x1f) + 'b', bad],
  ['with U+007F', 'a' + character(0x7f) + 'b', bad],
  ['with U+0080', 'a' + character(0x80) + 'b', ok],
  ['with an escaped colon', new RawToken(`"a${escaped(0x3a)}b"`), bad],
  ['with an escaped slash', new RawToken('"a\\/b"'), ok],
  ['with a lone surrogate', 'a' + character(0xdbff), bad],
  ['a number', 7, bad],
  ['with U+2028 inside', 'docs/a' + character(0x2028) + 'b.md', bad],
  ['with U+2029 inside', 'docs/a' + character(0x2029) + 'b.md', bad],
  ['ending with U+2028', 'docs/a' + character(0x2028), bad],
  ['starting with U+2029', character(0x2029) + 'docs/a', bad],
  ['only U+2028', character(0x2028), bad],
  ['with an escaped U+2028', new RawToken(`"a${escaped(0x2028)}b"`), bad],
  ['with an escaped U+2029', new RawToken(`"a${escaped(0x2029)}b"`), bad],
];

const omissionForms: readonly FormRow[] = [
  ['base file', 'base:src/a.ts', ok],
  ['candidate file', 'candidate:src/a.ts', ok],
  ['base folder', 'base:src/', ok],
  ['candidate folder', 'candidate:a/b/', ok],
  ['part of 1024 characters', 'base:' + 'a'.repeat(1024), ok],
  ['part of 1025 characters', 'base:' + 'a'.repeat(1025), bad],
  ['folder part of 1024 characters', 'candidate:' + 'a'.repeat(1023) + '/', ok],
  ['folder part of 1025 characters', 'candidate:' + 'a'.repeat(1024) + '/', bad],
  ['space after the prefix', 'base: a', ok],
  ['prefix only', 'base:', bad],
  ['prefix and a slash', 'candidate:/', bad],
  ['leading slash', 'base:/a', bad],
  ['folder with two slashes', 'base:a//', bad],
  ['double slash inside', 'base:a//b', bad],
  ['parent segment', 'base:a/../b', bad],
  ['parent folder', 'base:../', bad],
  ['dot folder', 'candidate:./', bad],
  ['folder ending in a dot segment', 'base:a/./', bad],
  ['head prefix', 'head:a', bad],
  ['upper-case prefix', 'Base:a', bad],
  ['no prefix', 'src/a.ts', bad],
  ['prefix without a colon', 'base/a', bad],
  ['two prefixes', 'base:candidate:a', bad],
  ['with an asterisk', 'candidate:a*b', bad],
  ['with a backslash', 'base:a\\b', bad],
  ['with a tab', 'base:a' + character(9), bad],
  ['with a lone surrogate', 'base:a' + character(0xd834), bad],
  ['file with U+2028 inside', 'base:src/a' + character(0x2028) + 'b.ts', bad],
  ['file with U+2029 inside', 'candidate:src/a' + character(0x2029) + 'b.ts', bad],
  ['folder with U+2028 inside', 'candidate:a' + character(0x2028) + 'b/', bad],
  ['folder with U+2028 before the slash', 'base:src' + character(0x2028) + '/', bad],
  ['folder with U+2029 before the slash', 'candidate:src' + character(0x2029) + '/', bad],
  ['folder of U+2029 only', 'base:' + character(0x2029) + '/', bad],
  ['with an escaped U+2028', new RawToken(`"base:a${escaped(0x2028)}"`), bad],
];

const identifierForms: readonly FormRow[] = [
  ['one letter', 'a', ok],
  ['of 64', 'a'.repeat(64), ok],
  ['of 65', 'a'.repeat(65), bad],
  ['with digits, underscore and dash', 'r2_d-2', ok],
  ['ending with a dash', 'a-', ok],
  ['named constructor', 'constructor', ok],
  ['named prototype', 'prototype', ok],
  ['escaped', new RawToken(`"${escaped(0x72)}eviewer"`), ok],
  ['near a secret', nearSecret.token, ok],
  ['a secret', secret.token, 'secret_value'],
  ['empty', '', bad],
  ['upper-case', 'Reviewer', bad],
  ['starting with a digit', '1a', bad],
  ['starting with an underscore', '_a', bad],
  ['starting with a dash', '-a', bad],
  ['with a dot', 'a.b', bad],
  ['with a space', 'a b', bad],
  ['non-ASCII', 'r' + character(0xe9), bad],
  ['with a trailing newline', 'a' + character(10), bad],
  ['named __proto__', '__proto__', bad],
  ['null', null, bad],
];

const modelForms: readonly FormRow[] = [
  ['one character', 'm', ok],
  ['of 256', 'm'.repeat(256), ok],
  ['of 257', 'm'.repeat(257), bad],
  ['of 128 astral characters', astral.repeat(128), ok],
  ['of 257 astral characters', astral.repeat(257), bad],
  ['with punctuation', 'Model (preview) 2: "x" <y> | z\\w/v', ok],
  ['with U+0080', 'm' + character(0x80), ok],
  ['with a line separator', 'm' + character(0x2028), ok],
  ['with an astral character', 'm' + astral, ok],
  ['near a bearer secret', nearSecret.bearer, ok],
  ['near a URL secret', nearSecret.url, ok],
  ['near a key secret', nearSecret.publicKey, ok],
  ['a bearer secret', secret.bearer, 'secret_value'],
  ['a URL secret', secret.credentialUrl, 'secret_value'],
  ['a key secret', secret.privateKey, 'secret_value'],
  [
    'an escaped token secret',
    new RawToken(`"sk${escaped(0x2d)}abcdefghijklmnopqrstuv"`),
    'secret_value',
  ],
  ['empty', '', bad],
  ['with a newline', 'm' + character(10), bad],
  ['with a tab', 'm' + character(9), bad],
  ['with U+0000', 'm' + character(0), bad],
  ['with U+001F', 'm' + character(0x1f), bad],
  ['with U+007F', 'm' + character(0x7f), bad],
  ['with a lone low surrogate', 'm' + character(0xdc00), bad],
  ['with a reversed pair', 'm' + character(0xdc00) + character(0xd800), bad],
  ['a number', 1, bad],
  ['with a paragraph separator', 'm' + character(0x2029), ok],
  ['with both separators inside', 'Model' + character(0x2028) + 'A' + character(0x2029) + '1', ok],
  ['only a line separator', character(0x2028), ok],
  ['with an escaped line separator', new RawToken(`"m${escaped(0x2028)}"`), ok],
  ['with an escaped paragraph separator', new RawToken(`"m${escaped(0x2029)}"`), ok],
];

const jobForms: readonly FormRow[] = [
  ['one character', 'j', ok],
  ['digit first', '1', ok],
  ['of 128', 'j'.repeat(128), ok],
  ['of 129', 'j'.repeat(129), bad],
  ['with dot, underscore, colon and dash', 'J.o_b:1-2', ok],
  ['empty', '', bad],
  ['starting with a dot', '.j', bad],
  ['starting with a colon', ':j', bad],
  ['starting with a dash', '-j', bad],
  ['with a slash', 'j/1', bad],
  ['with a space', 'j 1', bad],
  ['non-ASCII', 'j' + character(0xe4), bad],
  ['a number', 1, bad],
];

const repositoryForms: readonly FormRow[] = [
  ['one segment', 'temrax', ok],
  ['three segments', 'a/b/c', ok],
  ['with dots, dashes and underscores', 'Org.Name/repo_name-2.x', ok],
  ['of 200 characters', 'o/' + 'r'.repeat(198), ok],
  ['of 201 characters', 'o/' + 'r'.repeat(199), bad],
  ['near a secret', 'owner/' + nearSecret.github, ok],
  ['a secret', 'owner/' + secret.github, 'secret_value'],
  ['empty', '', bad],
  ['with a trailing slash', 'owner/', bad],
  ['with a leading slash', '/name', bad],
  ['with an empty segment', 'owner//name', bad],
  ['segment starting with a dot', 'owner/.name', bad],
  ['segment starting with a dash', '-owner/name', bad],
  ['segment starting with an underscore', 'owner/_name', bad],
  ['parent segment', 'owner/..', bad],
  ['with a space', 'owner/my name', bad],
  ['with a backslash', 'owner\\name', bad],
  ['with a colon', 'owner:name', bad],
  ['non-ASCII', 'owner/n' + character(0xe4) + 'me', bad],
  ['a number', 7, bad],
];

const positiveForms: readonly FormRow[] = [
  ['1', 1, ok],
  ['2^53 - 1', new RawToken('9007199254740991'), ok],
  ['2^53', new RawToken('9007199254740992'), bad],
  ['0', 0, bad],
  ['-1', -1, bad],
  ['1.5', 1.5, bad],
  ['1e400', new RawToken('1e400'), bad],
  ['a string', '42', bad],
  ['null', null, bad],
  ['1.0', new RawToken('1.0'), ok],
  ['1e0', new RawToken('1e0'), ok],
  ['10e-1', new RawToken('10e-1'), ok],
  ['42.0', new RawToken('42.0'), ok],
  ['4.2e1', new RawToken('4.2e1'), ok],
  ['2^53 - 1 with an exponent', new RawToken('9.007199254740991e15'), ok],
  ['2^53 with an exponent', new RawToken('9.007199254740992e15'), bad],
  ['4.25e1', new RawToken('4.25e1'), bad],
  ['1.00000000000000000001', new RawToken('1.00000000000000000001'), bad],
  ['1e-400', new RawToken('1e-400'), bad],
  ['1e99999999999999999999', new RawToken('1e99999999999999999999'), bad],
  ['-0', new RawToken('-0'), bad],
  ['0.0', new RawToken('0.0'), bad],
];

const countForms: readonly FormRow[] = [
  ['0', 0, ok],
  ['7', 7, ok],
  ['2^53 - 1', new RawToken('9007199254740991'), ok],
  ['2^53', new RawToken('9007199254740992'), bad],
  ['-1', -1, bad],
  ['0.5', 0.5, bad],
  ['a string', '0', bad],
  ['null', null, bad],
  ['true', true, bad],
  ['-0', new RawToken('-0'), ok],
  ['-0.0', new RawToken('-0.0'), ok],
  ['0e5', new RawToken('0e5'), ok],
  ['2.0', new RawToken('2.0'), ok],
  ['7e0', new RawToken('7e0'), ok],
  ['1e-1', new RawToken('1e-1'), bad],
  ['-1.0', new RawToken('-1.0'), bad],
  ['1e400', new RawToken('1e400'), bad],
];

const objectIdPairs: readonly Row[] = [
  ['ids of 64', { base: objectId('a', 64), head: objectId('b', 64) }, ok],
  ['ids of 40 and 64', { head: objectId('b', 64) }, bad],
  ['ids of 64 and 40', { base: objectId('a', 64) }, bad],
  ['ids of 39', { base: objectId('a', 39), head: objectId('b', 39) }, bad],
  ['ids of 41', { base: objectId('a', 41), head: objectId('b', 41) }, bad],
  ['ids of 63', { base: objectId('a', 63), head: objectId('b', 63) }, bad],
  ['ids of 65', { base: objectId('a', 65), head: objectId('b', 65) }, bad],
  ['upper-case id', { base: objectId('A') }, bad],
  ['id with a non-hex letter', { head: objectId('g') }, bad],
  ['id with a 0x prefix', { base: '0x' + objectId('a', 38) }, bad],
  ['id null', { base: null }, bad],
];

const digestForms: readonly FormRow[] = [
  ['of 64', digest(99), ok],
  ['of 63', '1'.repeat(63), bad],
  ['of 65', '1'.repeat(65), bad],
  ['of 40', '1'.repeat(40), bad],
  ['upper-case', 'F'.repeat(64), bad],
  ['non-hex', 'z'.repeat(64), bad],
  ['null', null, bad],
];

const used = (id: string): JsonObject => ({
  id,
  provider: 'provider-z',
  family: 'family-z',
  model: 'model-z',
  effort: 'low',
});
const profileOf = (requested: string, usedId: string, switches: JsonObject[]): JsonObject => ({
  requested,
  used: used(usedId),
  switches,
});
const alternating = (count: number): JsonObject[] =>
  range(count).map((index) =>
    index % 2 === 0
      ? switchStep('model', 'unavailable', ['pa', 'api'], ['pb', 'api'])
      : switchStep('model', 'unavailable', ['pb', 'api'], ['pa', 'api']),
  );

const profileForms: readonly FormRow[] = [
  ['without switches, requested used', profileOf('p', 'p', []), ok],
  ['without switches, another profile used', profileOf('p', 'q', []), bad],
  [
    'billing switch from api to subscription',
    profileOf('p', 'p', [
      switchStep('billing', 'credit_exhausted', ['p', 'api'], ['p', 'subscription']),
    ]),
    ok,
  ],
  [
    'billing switch for a spending limit',
    profileOf('p', 'p', [
      switchStep('billing', 'spending_limit', ['p', 'api'], ['p', 'subscription']),
    ]),
    ok,
  ],
  [
    'billing switch for an unavailable model',
    profileOf('p', 'p', [
      switchStep('billing', 'unavailable', ['p', 'api'], ['p', 'subscription']),
    ]),
    ok,
  ],
  [
    'billing switch from subscription to api',
    profileOf('p', 'p', [
      switchStep('billing', 'credit_exhausted', ['p', 'subscription'], ['p', 'api']),
    ]),
    bad,
  ],
  [
    'billing switch from api to api',
    profileOf('p', 'p', [switchStep('billing', 'credit_exhausted', ['p', 'api'], ['p', 'api'])]),
    bad,
  ],
  [
    'billing switch from subscription to subscription',
    profileOf('p', 'p', [
      switchStep('billing', 'credit_exhausted', ['p', 'subscription'], ['p', 'subscription']),
    ]),
    bad,
  ],
  [
    'billing switch to another profile',
    profileOf('p', 'q', [
      switchStep('billing', 'credit_exhausted', ['p', 'api'], ['q', 'subscription']),
    ]),
    bad,
  ],
  [
    'model switch to another profile',
    profileOf('p', 'q', [switchStep('model', 'unavailable', ['p', 'api'], ['q', 'api'])]),
    ok,
  ],
  [
    'model switch on subscription',
    profileOf('p', 'q', [
      switchStep('model', 'spending_limit', ['p', 'subscription'], ['q', 'subscription']),
    ]),
    ok,
  ],
  [
    'model switch from subscription to api',
    profileOf('p', 'q', [switchStep('model', 'unavailable', ['p', 'subscription'], ['q', 'api'])]),
    ok,
  ],
  [
    'model switch to the same profile',
    profileOf('p', 'p', [switchStep('model', 'unavailable', ['p', 'api'], ['p', 'api'])]),
    bad,
  ],
  [
    'model switch to the same profile on another billing',
    profileOf('p', 'p', [switchStep('model', 'unavailable', ['p', 'api'], ['p', 'subscription'])]),
    bad,
  ],
  [
    'chain ending away from the used profile',
    profileOf('p', 'p', [switchStep('model', 'unavailable', ['p', 'api'], ['q', 'api'])]),
    bad,
  ],
  [
    'first switch not from the requested profile',
    profileOf('p', 'r', [switchStep('model', 'unavailable', ['q', 'api'], ['r', 'api'])]),
    bad,
  ],
  [
    'model then billing',
    profileOf('p', 'q', [
      switchStep('model', 'unavailable', ['p', 'api'], ['q', 'api']),
      switchStep('billing', 'credit_exhausted', ['q', 'api'], ['q', 'subscription']),
    ]),
    ok,
  ],
  [
    'billing then model',
    profileOf('p', 'q', [
      switchStep('billing', 'credit_exhausted', ['p', 'api'], ['p', 'subscription']),
      switchStep('model', 'unavailable', ['p', 'subscription'], ['q', 'subscription']),
    ]),
    ok,
  ],
  [
    'billing then model from the old billing',
    profileOf('p', 'q', [
      switchStep('billing', 'credit_exhausted', ['p', 'api'], ['p', 'subscription']),
      switchStep('model', 'unavailable', ['p', 'api'], ['q', 'api']),
    ]),
    bad,
  ],
  [
    'model then billing from another billing',
    profileOf('p', 'q', [
      switchStep('model', 'unavailable', ['p', 'api'], ['q', 'subscription']),
      switchStep('billing', 'credit_exhausted', ['q', 'api'], ['q', 'subscription']),
    ]),
    bad,
  ],
  [
    'two model switches back to the requested profile',
    profileOf('p', 'p', [
      switchStep('model', 'unavailable', ['p', 'api'], ['q', 'api']),
      switchStep('model', 'unavailable', ['q', 'api'], ['p', 'api']),
    ]),
    ok,
  ],
  [
    'broken chain',
    profileOf('p', 's', [
      switchStep('model', 'unavailable', ['p', 'api'], ['q', 'api']),
      switchStep('model', 'unavailable', ['r', 'api'], ['s', 'api']),
    ]),
    bad,
  ],
  [
    'two billing switches',
    profileOf('p', 'p', [
      switchStep('billing', 'credit_exhausted', ['p', 'api'], ['p', 'subscription']),
      switchStep('billing', 'credit_exhausted', ['p', 'subscription'], ['p', 'subscription']),
    ]),
    bad,
  ],
  [
    'three switches',
    profileOf('p', 'r', [
      switchStep('model', 'unavailable', ['p', 'api'], ['q', 'api']),
      switchStep('billing', 'spending_limit', ['q', 'api'], ['q', 'subscription']),
      switchStep('model', 'unavailable', ['q', 'subscription'], ['r', 'subscription']),
    ]),
    ok,
  ],
  ['64 switches', profileOf('pa', 'pa', alternating(64)), ok],
  ['65 switches', profileOf('pa', 'pb', alternating(65)), bad],
];

const authorOf = (kind: string, family: string, model: string): JsonObject => ({
  kind,
  family,
  model,
});
const authorLists: readonly FormRow[] = [
  ['empty', [], bad],
  ['one author', [authorOf('author', 'a', 'm')], ok],
  ['one co-author', [authorOf('co-author', 'a', 'm')], ok],
  ['one writer', [authorOf('writer', 'a', 'm')], ok],
  ['kind reviewer', [authorOf('reviewer', 'a', 'm')], bad],
  ['kind upper-case', [authorOf('Author', 'a', 'm')], bad],
  ['family upper-case', [authorOf('author', 'Family', 'm')], bad],
  ['family with a dot', [authorOf('author', 'fam.ily', 'm')], bad],
  [
    'in kind order',
    [authorOf('author', 'a', 'm'), authorOf('co-author', 'a', 'm'), authorOf('writer', 'a', 'm')],
    ok,
  ],
  ['writer before author', [authorOf('writer', 'a', 'm'), authorOf('author', 'a', 'm')], bad],
  ['families ascending', [authorOf('author', 'a', 'm'), authorOf('author', 'b', 'm')], ok],
  ['families descending', [authorOf('author', 'b', 'm'), authorOf('author', 'a', 'm')], bad],
  ['models ascending', [authorOf('author', 'a', 'm1'), authorOf('author', 'a', 'm2')], ok],
  ['models descending', [authorOf('author', 'a', 'm2'), authorOf('author', 'a', 'm1')], bad],
  ['models upper before lower', [authorOf('author', 'a', 'Z'), authorOf('author', 'a', 'a')], ok],
  ['models lower before upper', [authorOf('author', 'a', 'a'), authorOf('author', 'a', 'Z')], bad],
  ['kind decides before family', [authorOf('author', 'z', 'm'), authorOf('writer', 'a', 'm')], ok],
  ['family decides before model', [authorOf('author', 'a', 'z'), authorOf('author', 'b', 'a')], ok],
  ['one author twice', [authorOf('author', 'a', 'm'), authorOf('author', 'a', 'm')], bad],
  ['author without model', [{ kind: 'author', family: 'a' }], bad],
  ['author with an extra field', [{ ...authorOf('author', 'a', 'm'), extra: 1 }], bad],
  ['author a string', ['author'], bad],
  ['64 authors', range(64).map((index) => authorOf('author', padded('f', index, 2), 'm')), ok],
  ['65 authors', range(65).map((index) => authorOf('author', padded('f', index, 2), 'm')), bad],
];

const omissionLists: readonly FormRow[] = [
  ['empty', [], ok],
  ['reason excluded', [{ item: 'base:a', reason: 'excluded' }], ok],
  ['reason redacted', [{ item: 'base:a', reason: 'redacted' }], ok],
  ['reason unreadable', [{ item: 'base:a', reason: 'unreadable' }], ok],
  ['reason secret', [{ item: 'base:a', reason: 'secret' }], bad],
  ['reason upper-case', [{ item: 'base:a', reason: 'Excluded' }], bad],
  ['without reason', [{ item: 'base:a' }], bad],
  ['without item', [{ reason: 'excluded' }], bad],
  ['with an extra field', [{ item: 'base:a', reason: 'excluded', extra: 1 }], bad],
  ['an item as a string', ['base:a'], bad],
  [
    'candidate before base',
    [
      { item: 'candidate:a', reason: 'excluded' },
      { item: 'base:a', reason: 'excluded' },
    ],
    bad,
  ],
  [
    'one item twice with two reasons',
    [
      { item: 'base:a', reason: 'excluded' },
      { item: 'base:a', reason: 'redacted' },
    ],
    bad,
  ],
  [
    'file before its folder',
    [
      { item: 'base:a', reason: 'excluded' },
      { item: 'base:a/', reason: 'excluded' },
    ],
    ok,
  ],
  [
    'folder before its file',
    [
      { item: 'base:a/', reason: 'excluded' },
      { item: 'base:a', reason: 'excluded' },
    ],
    bad,
  ],
];

const pathLists: readonly FormRow[] = [
  ['empty', [], ok],
  ['unsorted', ['b', 'a'], bad],
  ['one path twice', ['a', 'a'], bad],
  ['upper before lower', ['B', 'a'], ok],
  ['lower before upper', ['a', 'B'], bad],
  ['prefix before a longer path', ['a', 'a/b'], ok],
  ['in UTF-16 code unit order', [astral, fullWidthTilde], ok],
  ['in code point order', [fullWidthTilde, astral], bad],
  ['a string', 'a', bad],
];

const attachmentLists: readonly FormRow[] = [
  ['empty', [], ok],
  ['one digest twice', [digest(1), digest(1)], ok],
  ['descending', [digest(2), digest(1)], ok],
  ['with a bad digest', [digest(1), 'x'], bad],
  ['a digest, not a list', digest(1), bad],
  ['256 digests', range(256).map(() => digest(9)), ok],
  ['257 digests', range(257).map(() => digest(9)), bad],
];

const reviewRows: readonly Row[] = [
  ...on('binding.repository', 'repository', repositoryForms),
  ...on('binding.pullRequest', 'pull request', positiveForms),
  ...objectIdPairs.map(([label, changes, expect]): Row => [
    `binding ${label}`,
    Object.fromEntries(Object.entries(changes).map(([key, value]) => [`binding.${key}`, value])),
    expect,
  ]),
  ...on('binding.view.sha256', 'view hash', digestForms),
  ['view without paths', { 'binding.view.paths': absent }, bad],
  ['view without hash', { 'binding.view.sha256': absent }, bad],
  ['view with an extra field', { 'binding.view.extra': 1 }, bad],
  ['view a list', { 'binding.view': [] }, bad],
  ...on('binding.view.paths', 'view paths', pathLists),
  ...pathForms.map(([label, value, expect]): Row => [
    `view path ${label}`,
    { 'binding.view.paths.0': value, 'binding.view.paths.1': absent },
    expect,
  ]),
  ...on('binding.diff', 'diff', digestForms),
  ...on('binding.request', 'request', digestForms),
  ...on('binding.attachments', 'attachments', attachmentLists),
  ...on('binding.omissions', 'omissions', omissionLists),
  ...omissionForms.map(([label, value, expect]): Row => [
    `omission ${label}`,
    {
      'binding.omissions': [{ item: 'base:x', reason: 'redacted' }],
      'binding.omissions.0.item': value,
    },
    expect,
  ]),
  ...on('binding.authors', 'authors', authorLists),
  ...on('binding.authors.0.model', 'author model', modelForms),
  ...on('binding.authors.0.family', 'author family', identifierForms),
  ...on('binding.assignment.role', 'role', identifierForms),
  ...on('binding.assignment.round', 'round', positiveForms),
  ['assignment without round', { 'binding.assignment.round': absent }, bad],
  ['assignment with an extra field', { 'binding.assignment.extra': 'x' }, bad],
  ['binding with an extra field', { 'binding.extra': 1 }, bad],
  ['binding with a team', { 'binding.team': null }, bad],
  ...Object.keys(roleResult['binding'] as JsonObject).map((field): Row => [
    `binding without ${field}`,
    { [`binding.${field}`]: absent },
    bad,
  ]),
  ...on('profile', 'profile', profileForms),
  ...on('profile.requested', 'requested profile', identifierForms.slice(10)),
  ...identifierForms
    .slice(0, 4)
    .map(([label, value, expect]): Row => [
      `used profile ${label}`,
      { profile: profileOf(String(value), String(value), []) },
      expect,
    ]),
  ...on('profile.used.provider', 'provider', identifierForms.slice(10, 14)),
  ...on('profile.used.family', 'used family', identifierForms.slice(10, 14)),
  ...on('profile.used.effort', 'effort', identifierForms.slice(10, 14)),
  ...on('profile.used.model', 'used model', modelForms.slice(0, 3)),
  ...on('profile.used.model', 'used model', modelForms.slice(16, 20)),
  ...on('profile.used.model', 'used model', modelForms.slice(-5)),
  ['profile with an extra field', { 'profile.extra': 1 }, bad],
  ['profile without switches', { 'profile.switches': absent }, bad],
  ['profile without requested', { 'profile.requested': absent }, bad],
  ['used without effort', { 'profile.used.effort': absent }, bad],
  ['used with an extra field', { 'profile.used.extra': 1 }, bad],
  ['used a string', { 'profile.used': 'model-z' }, bad],
  ...(
    [
      ['switch kind profile', { 'profile.switches.0.kind': 'profile' }, bad],
      ['switch reason quota', { 'profile.switches.0.reason': 'quota' }, bad],
      ['switch reason credit_exhausted', { 'profile.switches.0.reason': 'credit_exhausted' }, ok],
      ['switch billing free', { 'profile.switches.0.from.billing': 'free' }, bad],
      ['switch without reason', { 'profile.switches.0.reason': absent }, bad],
      ['switch without to', { 'profile.switches.0.to': absent }, bad],
      ['switch with an extra field', { 'profile.switches.0.extra': 1 }, bad],
      ['switch end with an extra field', { 'profile.switches.0.from.extra': 1 }, bad],
      ['switch end without billing', { 'profile.switches.0.to.billing': absent }, bad],
      [
        'switch target not an identifier',
        { 'profile.switches.0.to.profile': 'Q', 'profile.used.id': 'Q' },
        bad,
      ],
    ] satisfies Row[]
  ).map(([label, changes, expect]): Row => [
    label,
    {
      profile: profileOf('p', 'q', [
        switchStep('model', 'unavailable', ['p', 'api'], ['q', 'api']),
      ]),
      ...changes,
    },
    expect,
  ]),
  ...on('job.id', 'job id', jobForms),
  ...on('job.result', 'job result', digestForms),
  ['job without result', { 'job.result': absent }, bad],
  ['job without id', { 'job.id': absent }, bad],
  ['job with an extra field', { 'job.extra': 1 }, bad],
  ['job a string', { job: 'job-1' }, bad],
  ['read profile non-strict', { readProfile: 'non-strict' }, ok],
  ['read profile upper-case', { readProfile: 'Strict' }, bad],
  ['read profile nonstrict', { readProfile: 'nonstrict' }, bad],
  ['read profile with a trailing space', { readProfile: 'strict ' }, bad],
  ['team an empty object', { team: {} }, bad],
  ['team false', { team: false }, bad],
  ['team a string', { team: 'team' }, bad],
  ['team an attestation', { team: { account: 'temrax-owner' } }, bad],
  ['team an empty list', { team: [] }, bad],
];

for (const kind of ['verdict', 'role-result'] as const)
  for (const [label, changes, expect] of reviewRows)
    add(`${kind}: ${label}`, kind, variant(examples[kind], changes), expect);

// Section 3: the fields of a verdict and of a role result.
const verdictRows: readonly Row[] = [
  ['family mode single-family', { familyMode: 'single-family' }, ok],
  ['family mode cross', { familyMode: 'cross' }, bad],
  ['family mode upper-case', { familyMode: 'Cross-family' }, bad],
  ['verdict line request changes', { verdictLine: 'VERDICT: REQUEST_CHANGES' }, ok],
  ['verdict line lower-case', { verdictLine: 'VERDICT: approve' }, bad],
  ['verdict line without the space', { verdictLine: 'VERDICT:APPROVE' }, bad],
  ['verdict line with two spaces', { verdictLine: 'VERDICT:  APPROVE' }, bad],
  ['verdict line with a trailing space', { verdictLine: 'VERDICT: APPROVE ' }, bad],
  [
    'verdict line with a trailing newline',
    { verdictLine: 'VERDICT: APPROVE' + character(10) },
    bad,
  ],
  ['verdict line word only', { verdictLine: 'APPROVE' }, bad],
  ['verdict line reject', { verdictLine: 'VERDICT: REJECT' }, bad],
  ['approve with blockers', { 'findings.blocker': 3, 'findings.major': 1 }, ok],
  [
    'request changes without findings',
    { verdictLine: 'VERDICT: REQUEST_CHANGES', 'findings.minor': 0 },
    ok,
  ],
  [
    'single family with one author family',
    { familyMode: 'single-family', 'binding.authors.1.family': 'family-a' },
    ok,
  ],
  ...on('findings.blocker', 'blockers', countForms),
  ...on('findings.major', 'majors', countForms.slice(2, 6)),
  ...on('findings.minor', 'minors', countForms.slice(3, 9)),
  ['findings without minor', { 'findings.minor': absent }, bad],
  ['findings with nits', { 'findings.nit': 0 }, bad],
  ['findings with text', { 'findings.text': 'line 3' }, bad],
  ['findings a list', { findings: [0, 0, 0] }, bad],
  ['with an operation', { operation: 'qa' }, bad],
  ['with a state', { state: 'finished' }, bad],
  ['with finding text', { text: 'see line 3' }, bad],
];
for (const [label, changes, expect] of verdictRows)
  add(`verdict: ${label}`, 'verdict', variant(verdict, changes), expect);

const roleResultRows: readonly Row[] = [
  ['operation role', { operation: 'role' }, ok],
  ['operation review', { operation: 'review' }, bad],
  ['operation upper-case', { operation: 'QA' }, bad],
  ['state owner_needed', { state: 'owner_needed' }, ok],
  ['state blocked', { state: 'blocked' }, ok],
  ['state done', { state: 'done' }, bad],
  ['state owner-needed', { state: 'owner-needed' }, bad],
  ['role check blocked', { operation: 'role', state: 'blocked' }, ok],
  ['with a family mode', { familyMode: 'cross-family' }, bad],
  ['with a verdict line', { verdictLine: 'VERDICT: APPROVE' }, bad],
  ['with findings', { findings: { blocker: 0, major: 0, minor: 0 } }, bad],
  [
    'with a profile switch',
    {
      'profile.switches': [
        switchStep(
          'billing',
          'spending_limit',
          ['qa-default', 'api'],
          ['qa-default', 'subscription'],
        ),
      ],
    },
    ok,
  ],
];
for (const [label, changes, expect] of roleResultRows)
  add(`role-result: ${label}`, 'role-result', variant(roleResult, changes), expect);

// Section 4: acceptances.
const accountForms: readonly FormRow[] = [
  ['one letter', 'a', ok],
  ['one capital', 'A', ok],
  ['one digit', '0', ok],
  ['of 100', 'a'.repeat(100), ok],
  ['of 101', 'a'.repeat(101), bad],
  ['with dot, underscore and dash', 'Jane.Doe_x-1', ok],
  ['near a secret', nearSecret.cloudKey, ok],
  ['a secret', secret.cloudKey, 'secret_value'],
  ['empty', '', bad],
  ['starting with a dot', '.a', bad],
  ['starting with a dash', '-a', bad],
  ['starting with an underscore', '_a', bad],
  ['with a space', 'a b', bad],
  ['with a slash', 'a/b', bad],
  ['with an at sign', 'a@b', bad],
  ['with a colon', 'a:b', bad],
  ['non-ASCII', 'J' + character(0xfc) + 'rgen', bad],
  ['null', null, bad],
];

const timestampForms: readonly FormRow[] = [
  ['whole seconds', '2026-12-07T10:15:30Z', ok],
  ['one fraction digit', '2026-12-07T10:15:30.5Z', ok],
  ['nine fraction digits', '2026-12-07T10:15:30.123456789Z', ok],
  ['ten fraction digits', '2026-12-07T10:15:30.1234567890Z', bad],
  ['empty fraction', '2026-12-07T10:15:30.Z', bad],
  ['comma fraction', '2026-12-07T10:15:30,5Z', bad],
  ['29 February of a leap year', '2024-02-29T00:00:00Z', ok],
  ['29 February 2000', '2000-02-29T12:00:00Z', ok],
  ['29 February of a common year', '2026-02-29T00:00:00Z', bad],
  ['29 February 1900', '1900-02-29T00:00:00Z', bad],
  ['29 February 2100', '2100-02-29T00:00:00Z', bad],
  ['30 February', '2024-02-30T00:00:00Z', bad],
  ['30 April', '2026-04-30T12:00:00Z', ok],
  ['31 April', '2026-04-31T12:00:00Z', bad],
  ['31 December', '2026-12-31T12:00:00Z', ok],
  ['32 January', '2026-01-32T12:00:00Z', bad],
  ['month 13', '2026-13-01T12:00:00Z', bad],
  ['month 00', '2026-00-01T12:00:00Z', bad],
  ['day 00', '2026-12-00T12:00:00Z', bad],
  ['midnight', '2026-12-07T00:00:00Z', ok],
  ['last second of a day', '2026-12-31T23:59:59.999999999Z', ok],
  ['hour 24', '2026-12-07T24:00:00Z', bad],
  ['minute 60', '2026-12-07T10:60:00Z', bad],
  ['leap second at its date', '2016-12-31T23:59:60Z', bad],
  ['second 60', '2026-12-07T10:15:60Z', bad],
  ['year 0000', '0000-01-01T00:00:00Z', ok],
  ['29 February 0000', '0000-02-29T00:00:00Z', ok],
  ['29 February 0100', '0100-02-29T00:00:00Z', bad],
  ['29 February 0400', '0400-02-29T00:00:00Z', ok],
  ['29 February 0004', '0004-02-29T00:00:00Z', ok],
  ['year 0001', '0001-01-01T00:00:00Z', ok],
  ['year 9999', '9999-12-31T23:59:59Z', ok],
  ['lower-case t', '2026-12-07t10:15:30Z', bad],
  ['lower-case z', '2026-12-07T10:15:30z', bad],
  ['offset instead of Z', '2026-12-07T10:15:30+00:00', bad],
  ['without zone', '2026-12-07T10:15:30', bad],
  ['without seconds', '2026-12-07T10:15Z', bad],
  ['space instead of T', '2026-12-07 10:15:30Z', bad],
  ['one-digit day', '2026-12-7T10:15:30Z', bad],
  ['two-digit year', '26-12-07T10:15:30Z', bad],
  ['five-digit year', '12026-12-07T10:15:30Z', bad],
  ['date only', '2026-12-07', bad],
  ['trailing newline', '2026-12-07T10:15:30Z' + character(10), bad],
  ['leading space', ' 2026-12-07T10:15:30Z', bad],
  ['full-width digit', '2026-12-0' + character(0xff17) + 'T10:15:30Z', bad],
  ['a number', 1765102530, bad],
];

const surfaceOf = (id: string, image: number): JsonObject => ({ id, image: digest(image) });
const surfaceLists: readonly FormRow[] = [
  ['empty', [], ok],
  ['one', [surfaceOf('cli', 1)], ok],
  ['id not an identifier', [surfaceOf('Cli', 1)], bad],
  ['image not a digest', [{ id: 'cli', image: '1'.repeat(63) }], bad],
  ['without image', [{ id: 'cli' }], bad],
  ['with an extra field', [{ ...surfaceOf('cli', 1), baseline: ['src/'] }], bad],
  ['unsorted', [surfaceOf('schema', 1), surfaceOf('cli', 2)], bad],
  ['one surface twice', [surfaceOf('cli', 1), surfaceOf('cli', 1)], bad],
  ['one id with two images', [surfaceOf('cli', 1), surfaceOf('cli', 2)], bad],
  ['256 surfaces', range(256).map((index) => surfaceOf(padded('s', index, 3), index)), ok],
  ['257 surfaces', range(257).map((index) => surfaceOf(padded('s', index, 3), index)), bad],
];

const acceptanceRows: readonly Row[] = [
  ...on('approver.account', 'account', accountForms),
  ['approver without account', { 'approver.account': absent }, bad],
  ['approver with an extra field', { 'approver.name': 'Owner' }, bad],
  ['approver a string', { approver: 'temrax-owner' }, bad],
  ...on(
    'repository',
    'repository',
    repositoryForms.filter((_, index) => index % 2 === 0),
  ),
  [
    'head and tree of 64',
    { 'accepted.head': objectId('b', 64), 'accepted.tree': objectId('c', 64) },
    ok,
  ],
  ['head of 40, tree of 64', { 'accepted.tree': objectId('c', 64) }, bad],
  ['head of 64, tree of 40', { 'accepted.head': objectId('b', 64) }, bad],
  ['tree of 39', { 'accepted.tree': objectId('c', 39) }, bad],
  ['tree upper-case', { 'accepted.tree': objectId('C') }, bad],
  ['head a digest of another length', { 'accepted.head': digest(1).slice(0, 50) }, bad],
  ...on('accepted.surfaces', 'surfaces', surfaceLists),
  ['accepted without surfaces', { 'accepted.surfaces': absent }, bad],
  ['accepted without tree', { 'accepted.tree': absent }, bad],
  ['accepted with an extra field', { 'accepted.base': objectId('a') }, bad],
  ['accepted with a model', { 'accepted.model': 'model-a' }, bad],
  ...on('contract', 'contract digest', digestForms),
  ...on('acceptedAt', 'accepted at', timestampForms),
  ['provenance interactive', { provenance: 'interactive' }, bad],
  ['provenance upper-case', { provenance: 'Interactive-text-rule' }, bad],
  ['provenance empty', { provenance: '' }, bad],
  ['provenance mechanical', { provenance: 'team-attestation' }, bad],
  ['with a model field', { model: 'model-a' }, bad],
  ['with a profile field', { profile: profileOf('p', 'p', []) }, bad],
  ['with a team field', { team: null }, bad],
  ['with a job field', { job: { id: 'job-1', result: digest(1) } }, bad],
];
for (const [label, changes, expect] of acceptanceRows)
  add(`acceptance: ${label}`, 'acceptance', variant(acceptance, changes), expect);

// Section 5: gate decisions; first every combination the three rules decide.
const decisions = ['merge', 'block', 'would-merge', 'would-block'] as const;
for (const decision of decisions)
  for (const effectLevel of ['observing', 'required'] as const)
    for (const disclosed of [false, true])
      for (const withReasons of [false, true])
        for (const verify of [digest(23), null]) {
          const observing = effectLevel === 'observing';
          const would = decision.startsWith('would-');
          const merging = decision === 'merge' || decision === 'would-merge';
          const expect =
            observing === would &&
            observing === disclosed &&
            merging === !withReasons &&
            (!merging || verify !== null)
              ? ok
              : bad;
          add(
            `gate-decision: ${decision}, ${effectLevel}, ${disclosed ? 'disclosed' : 'not disclosed'}, ${withReasons ? 'reasons' : 'no reasons'}, verify ${verify === null ? 'null' : 'bound'}`,
            'gate-decision',
            variant(gateDecision, {
              decision,
              effectLevel,
              disclosures: disclosed ? ['observing-no-merge-guarantee'] : [],
              reasons: withReasons ? [reason('blocked')] : [],
              'inputs.verify': verify,
            }),
            expect,
          );
        }

const direct = {
  schemaVersion: 2,
  kind: 'gate-decision',
  decision: 'merge',
  effectLevel: 'required',
  subject: {
    host: 'forge.example',
    port: '2222',
    path: 'team/example',
    target: 'main',
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    tree: 'c'.repeat(40),
  },
  inputs: { verify: 'd'.repeat(64) },
};
for (const [label, changed, expected] of [
  ['direct', {}, ok],
  ['default port', { port: null }, ok],
  ['out of range port', { port: '65536' }, bad],
  ['path traversal', { path: '../example' }, bad],
  ['embedded login', { host: 'user@forge.example' }, bad],
  ['pull number', { pullRequest: 1 }, bad],
  ['no advance', { head: direct.subject.base }, bad],
  ['mixed ids', { tree: 'e'.repeat(64) }, bad],
] as const)
  add(
    'gate-decision: ' + label,
    'gate-decision',
    JSON.stringify({ ...direct, subject: { ...direct.subject, ...changed } }),
    expected,
  );
add('gate-decision: observing example', 'gate-decision', JSON.stringify(gateObserving), ok);
add('gate-decision: blocked example', 'gate-decision', JSON.stringify(gateBlocked), ok);

const sortedDigests = (count: number): string[] => range(count).map(digest);
const gateRows: readonly Row[] = [
  [
    'subject ids of 64',
    {
      'subject.base': objectId('a', 64),
      'subject.head': objectId('b', 64),
      'subject.tree': objectId('c', 64),
    },
    ok,
  ],
  ['subject tree of 64, others 40', { 'subject.tree': objectId('c', 64) }, bad],
  ['subject base of 64, others 40', { 'subject.base': objectId('a', 64) }, bad],
  [
    'subject head of 40, others 64',
    { 'subject.base': objectId('a', 64), 'subject.tree': objectId('c', 64) },
    bad,
  ],
  ['subject tree of 41', { 'subject.tree': objectId('c', 41) }, bad],
  ['subject without tree', { 'subject.tree': absent }, bad],
  ['subject with an extra field', { 'subject.merge': objectId('d') }, bad],
  ...on(
    'subject.repository',
    'subject repository',
    repositoryForms.filter((_, index) => index % 2 === 1),
  ),
  ...on('subject.pullRequest', 'subject pull request', positiveForms),
  ...on('inputs.contract', 'contract', digestForms.slice(0, 4)),
  ...on('inputs.configuration', 'configuration', digestForms.slice(3)),
  ...on('inputs.diff', 'diff', digestForms.slice(1, 5)),
  ...on('inputs.verify', 'verify', digestForms.slice(0, 6)),
  ['verify empty', { 'inputs.verify': '' }, bad],
  ['inputs without verify', { 'inputs.verify': absent }, bad],
  ['inputs with an extra field', { 'inputs.time': '2026-12-07T10:15:30Z' }, bad],
  ...(['verdicts', 'results', 'acceptances'] as const).flatMap((list): Row[] => [
    [`${list} empty`, { [`inputs.${list}`]: [] }, ok],
    [`${list} sorted`, { [`inputs.${list}`]: [digest(1), digest(2), digest(10)] }, ok],
    [`${list} unsorted`, { [`inputs.${list}`]: [digest(2), digest(1)] }, bad],
    [`${list} with one digest twice`, { [`inputs.${list}`]: [digest(1), digest(1)] }, bad],
    [`${list} with a bad digest`, { [`inputs.${list}`]: ['F'.repeat(64)] }, bad],
    [`${list} missing`, { [`inputs.${list}`]: absent }, bad],
    [`1024 ${list}`, { [`inputs.${list}`]: sortedDigests(1024) }, ok],
    [`1025 ${list}`, { [`inputs.${list}`]: sortedDigests(1025) }, bad],
  ]),
  ['no required assignments', { 'required.assignments': [] }, ok],
  [
    'assignment with paths only',
    { 'required.assignments': [{ role: 'qa', paths: true, tags: [] }] },
    ok,
  ],
  [
    'assignment with tags only',
    { 'required.assignments': [{ role: 'qa', paths: false, tags: ['cli'] }] },
    ok,
  ],
  [
    'assignment with paths and tags',
    { 'required.assignments': [{ role: 'qa', paths: true, tags: ['cli', 'schema'] }] },
    ok,
  ],
  [
    'assignment with neither paths nor tags',
    { 'required.assignments': [{ role: 'qa', paths: false, tags: [] }] },
    bad,
  ],
  ['assignment paths a string', { 'required.assignments.1.paths': 'true' }, bad],
  ['assignment paths null', { 'required.assignments.1.paths': null }, bad],
  ['assignment paths 1', { 'required.assignments.1.paths': 1 }, bad],
  ['assignment without tags', { 'required.assignments.1.tags': absent }, bad],
  ['assignment without paths', { 'required.assignments.1.paths': absent }, bad],
  ['assignment with an extra field', { 'required.assignments.0.reason': 'path' }, bad],
  ['assignments unsorted', { 'required.assignments.0.role': 'zeta' }, bad],
  ['one role assigned twice', { 'required.assignments.0.role': 'reviewer' }, bad],
  ['assignment role not an identifier', { 'required.assignments.0.role': 'QA' }, bad],
  ['assignment tags unsorted', { 'required.assignments.0.tags': ['schema', 'cli'] }, bad],
  ['assignment tag twice', { 'required.assignments.0.tags': ['cli', 'cli'] }, bad],
  ['assignment tag not an identifier', { 'required.assignments.0.tags': ['Cli'] }, bad],
  [
    '256 tags',
    { 'required.assignments.0.tags': range(256).map((index) => padded('t', index, 3)) },
    ok,
  ],
  [
    '257 tags',
    { 'required.assignments.0.tags': range(257).map((index) => padded('t', index, 3)) },
    bad,
  ],
  [
    '256 assignments',
    {
      'required.assignments': range(256).map((index) => ({
        role: padded('r', index, 3),
        paths: true,
        tags: [],
      })),
    },
    ok,
  ],
  [
    '257 assignments',
    {
      'required.assignments': range(257).map((index) => ({
        role: padded('r', index, 3),
        paths: true,
        tags: [],
      })),
    },
    bad,
  ],
  ['no required acceptances', { 'required.acceptances': [] }, ok],
  ['required acceptances unsorted', { 'required.acceptances': ['schema', 'cli'] }, bad],
  ['required acceptance twice', { 'required.acceptances': ['cli', 'cli'] }, bad],
  ['required acceptance not an identifier', { 'required.acceptances': ['Cli'] }, bad],
  [
    '256 required acceptances',
    { 'required.acceptances': range(256).map((index) => padded('s', index, 3)) },
    ok,
  ],
  [
    '257 required acceptances',
    { 'required.acceptances': range(257).map((index) => padded('s', index, 3)) },
    bad,
  ],
  ['required without acceptances', { 'required.acceptances': absent }, bad],
  ['required without assignments', { 'required.assignments': absent }, bad],
  ['required with an extra field', { 'required.surfaces': [] }, bad],
  ['no disclosures', { disclosures: [] }, ok],
  ['non-strict read disclosed', { disclosures: ['non-strict-read-review'] }, ok],
  ['two disclosures sorted', { disclosures: ['non-strict-read-review', 'same-family-review'] }, ok],
  [
    'two disclosures unsorted',
    { disclosures: ['same-family-review', 'non-strict-read-review'] },
    bad,
  ],
  ['one disclosure twice', { disclosures: ['same-family-review', 'same-family-review'] }, bad],
  ['unknown disclosure', { disclosures: ['no-review'] }, bad],
  ['with a time', { decidedAt: '2026-12-07T10:15:30Z' }, bad],
  ['decision upper-case', { decision: 'Merge' }, bad],
  ['decision none', { decision: 'none' }, bad],
  ['effect level enforcing', { effectLevel: 'enforcing' }, bad],
];
for (const [label, changes, expect] of gateRows)
  add(`gate-decision: ${label}`, 'gate-decision', variant(gateDecision, changes), expect);

const observingRows: readonly Row[] = [
  [
    'three disclosures reversed',
    {
      disclosures: ['same-family-review', 'observing-no-merge-guarantee', 'non-strict-read-review'],
    },
    bad,
  ],
  [
    'four disclosures',
    {
      disclosures: [
        'non-strict-read-review',
        'observing-no-merge-guarantee',
        'observing-no-merge-guarantee',
        'same-family-review',
      ],
    },
    bad,
  ],
  ['observing disclosure only', { disclosures: ['observing-no-merge-guarantee'] }, ok],
  [
    'would-merge without reasons',
    { decision: 'would-merge', reasons: [], 'inputs.verify': digest(23) },
    ok,
  ],
  [
    'would-merge without a bound verify result',
    { decision: 'would-merge', reasons: [], 'inputs.verify': null },
    bad,
  ],
  ['would-block without reasons', { reasons: [] }, bad],
  ['merge while observing', { decision: 'merge', reasons: [], 'inputs.verify': digest(23) }, bad],
];
for (const [label, changes, expect] of observingRows)
  add(
    `gate-decision observing: ${label}`,
    'gate-decision',
    variant(gateObserving, changes),
    expect,
  );

const codeForms: readonly FormRow[] = [
  ['one letter', 'a', ok],
  ['with digits and underscores', 'verify_gate_2', ok],
  ['of 64', 'c'.repeat(64), ok],
  ['of 65', 'c'.repeat(65), bad],
  ['with a dash', 'missing-review', bad],
  ['upper-case', 'Missing', bad],
  ['starting with a digit', '1a', bad],
  ['starting with an underscore', '_a', bad],
  ['with a space', 'a b', bad],
  ['empty', '', bad],
  ['null', null, bad],
];
const blockedRows: readonly Row[] = [
  ...on('reasons.0.code', 'reason code', codeForms),
  ['reason role null', { 'reasons.0.role': null }, ok],
  ['reason role not an identifier', { 'reasons.0.role': 'Reviewer' }, bad],
  ['reason role empty', { 'reasons.0.role': '' }, bad],
  ['reason surface an identifier', { 'reasons.0.surface': 'schema' }, ok],
  ['reason surface not an identifier', { 'reasons.0.surface': 'Schema' }, bad],
  ['reason record a digest', { 'reasons.0.record': digest(5) }, ok],
  ['reason record of 40', { 'reasons.0.record': objectId('a') }, bad],
  ['reason record upper-case', { 'reasons.0.record': 'F'.repeat(64) }, bad],
  ['reason without record', { 'reasons.0.record': absent }, bad],
  ['reason with an extra field', { 'reasons.0.text': 'missing review' }, bad],
  ['reason a string', { reasons: ['missing_review'] }, bad],
  ['reasons sorted by code', { reasons: [reason('a_z'), reason('ab')] }, ok],
  ['reasons unsorted by code', { reasons: [reason('b'), reason('a')] }, bad],
  ['null role before a role', { reasons: [reason('a'), reason('a', 'r')] }, ok],
  ['role before a null role', { reasons: [reason('a', 'r'), reason('a')] }, bad],
  ['null surface before a surface', { reasons: [reason('a', 'r'), reason('a', 'r', 's')] }, ok],
  ['surface before a null surface', { reasons: [reason('a', 'r', 's'), reason('a', 'r')] }, bad],
  [
    'null record before a record',
    { reasons: [reason('a', 'r', 's'), reason('a', 'r', 's', digest(1))] },
    ok,
  ],
  [
    'record before a null record',
    { reasons: [reason('a', 'r', 's', digest(1)), reason('a', 'r', 's')] },
    bad,
  ],
  ['roles ascending', { reasons: [reason('a', 'r'), reason('a', 's')] }, ok],
  ['roles descending', { reasons: [reason('a', 's'), reason('a', 'r')] }, bad],
  [
    'records ascending',
    { reasons: [reason('a', null, null, digest(1)), reason('a', null, null, digest(2))] },
    ok,
  ],
  [
    'records descending',
    { reasons: [reason('a', null, null, digest(2)), reason('a', null, null, digest(1))] },
    bad,
  ],
  ['code decides before role', { reasons: [reason('a', 'z'), reason('b', 'a')] }, ok],
  ['one reason twice', { reasons: [reason('a'), reason('a')] }, bad],
  ['1024 reasons', { reasons: range(1024).map((index) => reason(padded('c', index, 4))) }, ok],
  ['1025 reasons', { reasons: range(1025).map((index) => reason(padded('c', index, 4))) }, bad],
  ['blocked with a bound verify result', { 'inputs.verify': digest(23) }, ok],
  ['blocked with the observing disclosure', { disclosures: ['observing-no-merge-guarantee'] }, bad],
  ['blocked without reasons', { reasons: [] }, bad],
];
for (const [label, changes, expect] of blockedRows)
  add(`gate-decision blocked: ${label}`, 'gate-decision', variant(gateBlocked, changes), expect);

// Section 6: the lists at their largest bounds and the size of the text.
const sortedPaths = (count: number): string[] => range(count).map((index) => padded('p', index, 5));
add(
  'verdict: 50000 view paths',
  'verdict',
  variant(verdict, { 'binding.view.paths': sortedPaths(50000) }),
  ok,
);
add(
  'verdict: 50001 view paths',
  'verdict',
  variant(verdict, { 'binding.view.paths': sortedPaths(50001) }),
  bad,
);
const omissionsOf = (count: number): JsonObject[] =>
  range(count).map((index) => ({ item: padded('base:p', index, 5), reason: 'excluded' }));
add(
  'role-result: 50000 omissions',
  'role-result',
  variant(roleResult, { 'binding.omissions': omissionsOf(50000) }),
  ok,
);
add(
  'role-result: 50001 omissions',
  'role-result',
  variant(roleResult, { 'binding.omissions': omissionsOf(50001) }),
  bad,
);

const textLimit = 8 * 1024 * 1024;
const filled = (text: string, bytes: number): string =>
  text + ' '.repeat(bytes - Buffer.byteLength(text, 'utf8'));
add('verdict: exactly 8 MiB', 'verdict', filled(JSON.stringify(verdict), textLimit), ok);
add('verdict: 8 MiB and one byte', 'verdict', filled(JSON.stringify(verdict), textLimit + 1), bad);
add(
  'gate-decision: 8 MiB and one byte',
  'gate-decision',
  filled(JSON.stringify(gateDecision), textLimit + 1),
  bad,
);
add(
  'acceptance: not JSON above 8 MiB',
  'acceptance',
  filled(JSON.stringify(acceptance), textLimit) + ',',
  bad,
);
add(
  'role-result: version 2 above 8 MiB',
  'role-result',
  filled(variant(roleResult, { schemaVersion: 2 }), textLimit + 1),
  bad,
);
add(
  'verdict: a secret above 8 MiB',
  'verdict',
  filled(variant(verdict, { note: secret.token }), textLimit + 1),
  bad,
);
const wideViewText = variant(verdict, {
  'binding.view.paths': range(41000).map(
    (index) => padded('p', index, 5) + '/' + character(0xe4).repeat(100),
  ),
});
assert.ok(Buffer.byteLength(wideViewText, 'utf8') > textLimit && wideViewText.length < textLimit);
add('verdict: above 8 MiB of UTF-8 in fewer UTF-16 units', 'verdict', wideViewText, bad);

// Lengths count code points (the paragraph under the forms table).
const astralLengths: readonly Row[] = [
  ['model of 256 astral characters', { 'binding.authors.0.model': astral.repeat(256) }, ok],
  ['path of 1024 astral characters', { 'binding.view.paths': [astral.repeat(1024)] }, ok],
  ['path of 1025 astral characters', { 'binding.view.paths': [astral.repeat(1025)] }, bad],
  [
    'omission part of 1024 astral characters',
    { 'binding.omissions': [{ item: 'base:' + astral.repeat(1024), reason: 'excluded' }] },
    ok,
  ],
  [
    'omission folder part of 1024 astral characters',
    { 'binding.omissions': [{ item: 'base:' + astral.repeat(1023) + '/', reason: 'excluded' }] },
    ok,
  ],
  [
    'omission part of 1025 astral characters',
    { 'binding.omissions': [{ item: 'base:' + astral.repeat(1025), reason: 'excluded' }] },
    bad,
  ],
];
for (const [label, changes, expect] of astralLengths)
  add(`verdict: ${label}`, 'verdict', variant(verdict, changes), expect);

function readerOutcome(kind: Kind, text: string): Outcome {
  try {
    parseGovernanceRecord(text, kind);
    return 'accept';
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal) return error.code;
    throw error;
  }
}

test('the reader and the oracle from the note decide every record alike', () => {
  assert.ok(cases.length >= 300, `only ${cases.length} cases`);
  const labels = cases.map(({ label }) => label);
  assert.deepEqual(
    labels.filter((label, index) => labels.indexOf(label) !== index),
    [],
    'labels are unique',
  );
  const againstNote: string[] = [];
  const againstOracle: string[] = [];
  for (const { label, kind, text, expect } of cases) {
    const oracle = governanceOracle(kind, text);
    if (oracle !== expect) againstNote.push(`${label}: oracle ${oracle}, note ${expect}`);
    const reader = readerOutcome(kind, text);
    if (reader !== oracle) againstOracle.push(`${label}: reader ${reader}, oracle ${oracle}`);
  }
  assert.deepEqual(againstNote, []);
  assert.deepEqual(againstOracle, []);
});

// Literal examples and expected reader outcomes from the grant contract.
test('the round grant binds both the authorization and its optional claim', () => {
  const example = {
    schemaVersion: 1,
    kind: 'review-round-grant',
    repository: 'sample/lib',
    operation: 'role',
    role: 'design',
    account: 'sam-1',
    provenance: 'interactive-vcs-account',
    authorizedAt: '2026-06-01T00:00:00Z',
    order: digest(11),
    links: [digest(12), digest(13)],
    subject: digest(14),
    claim: digest(15),
  };
  const table: [unknown, Outcome][] = [
    [example, ok],
    [{ ...example, provenance: 'interactive-text-rule', operation: 'review', claim: null }, ok],
    [{ ...example, schemaVersion: 2 }, 'unsupported_version'],
    [{ ...example, extra: false }, bad],
    [{ ...example, links: [digest(12), digest(12)] }, bad],
    [{ ...example, links: [digest(13), digest(12)] }, bad],
    [{ ...example, authorizedAt: '2026-02-29T00:00:00Z' }, bad],
    [{ ...example, claim: 'absent' }, bad],
  ];
  for (const field of Object.keys(example)) table.push([{ ...example, [field]: undefined }, bad]);
  for (const [value, expected] of table) {
    const text = JSON.stringify(value);
    if (expected === ok) assert.deepEqual(parseRoundGrant(text), value);
    else
      assert.throws(
        () => parseRoundGrant(text),
        (e) => e instanceof GovernanceRecordRefusal && e.code === expected,
        text,
      );
  }
});
