// An oracle for the four governance record kinds, written by a separate author from the design note
// docs/design/governance-records.md only: it never read the reader, its schemas, its tests or its
// fixtures. It takes the fixed secret recognizers from the configuration module, because the note
// names them; the JSON token reading, duplicate and reserved keys, forms, bounds and rules are its
// own. Numbers are read by the exact value of their token, as the note's reader steps and the
// paragraph under its forms table say.
import { Buffer } from 'node:buffer';
import { fixedSecretPatterns } from '@temrax/schema/config';

export type GovernanceOracleOutcome =
  'accept' | 'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';

type JsonNode =
  | { readonly type: 'null' }
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'number'; readonly token: string }
  | { readonly type: 'string'; readonly value: string }
  | { readonly type: 'array'; readonly items: readonly JsonNode[] }
  | { readonly type: 'object'; readonly members: ReadonlyMap<string, JsonNode> };

interface DecodedText {
  readonly root: JsonNode;
  /** A duplicate key in one object, or a reserved key anywhere. */
  readonly keyFault: boolean;
  /** Every string value, decoded, in text order. */
  readonly strings: readonly string[];
  /** Every object key, decoded, in text order. */
  readonly keys: readonly string[];
}

const maximumTextBytes = 8 * 1024 * 1024;
const reservedKeys: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const numberToken = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const numberParts = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;
const hexQuad = /^[0-9A-Fa-f]{4}$/;
const simpleEscapes: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);

class JsonSyntaxFault extends Error {}

/** Reads RFC 8259 JSON text exactly; number tokens stay text, objects keep every key once. */
function decodeJson(text: string): DecodedText | undefined {
  let at = 0;
  let keyFault = false;
  const strings: string[] = [];
  const keys: string[] = [];
  const fail: () => never = () => {
    throw new JsonSyntaxFault('not JSON');
  };
  const skipSpace = (): void => {
    while (at < text.length) {
      const unit = text.charCodeAt(at);
      if (unit !== 0x20 && unit !== 0x09 && unit !== 0x0a && unit !== 0x0d) return;
      at += 1;
    }
  };
  const readString = (): string => {
    at += 1;
    let value = '';
    let start = at;
    for (;;) {
      if (at >= text.length) fail();
      const unit = text.charCodeAt(at);
      if (unit === 0x22) {
        value += text.slice(start, at);
        at += 1;
        return value;
      }
      if (unit < 0x20) fail();
      if (unit !== 0x5c) {
        at += 1;
        continue;
      }
      value += text.slice(start, at);
      const escape = text.charAt(at + 1);
      if (escape === 'u') {
        const quad = text.slice(at + 2, at + 6);
        if (!hexQuad.test(quad)) fail();
        value += String.fromCharCode(Number.parseInt(quad, 16));
        at += 6;
      } else {
        const decoded = simpleEscapes.get(escape);
        if (decoded === undefined) fail();
        value += decoded;
        at += 2;
      }
      start = at;
    }
  };
  const readValue = (): JsonNode => {
    skipSpace();
    const first = text.charAt(at);
    if (first === '{') {
      at += 1;
      const members = new Map<string, JsonNode>();
      skipSpace();
      if (text.charAt(at) === '}') {
        at += 1;
        return { type: 'object', members };
      }
      for (;;) {
        skipSpace();
        if (text.charAt(at) !== '"') fail();
        const key = readString();
        keys.push(key);
        if (members.has(key) || reservedKeys.has(key)) keyFault = true;
        skipSpace();
        if (text.charAt(at) !== ':') fail();
        at += 1;
        members.set(key, readValue());
        skipSpace();
        const next = text.charAt(at);
        at += 1;
        if (next === '}') return { type: 'object', members };
        if (next !== ',') fail();
      }
    }
    if (first === '[') {
      at += 1;
      const items: JsonNode[] = [];
      skipSpace();
      if (text.charAt(at) === ']') {
        at += 1;
        return { type: 'array', items };
      }
      for (;;) {
        items.push(readValue());
        skipSpace();
        const next = text.charAt(at);
        at += 1;
        if (next === ']') return { type: 'array', items };
        if (next !== ',') fail();
      }
    }
    if (first === '"') {
      const value = readString();
      strings.push(value);
      return { type: 'string', value };
    }
    for (const [word, node] of literals) {
      if (text.startsWith(word, at)) {
        at += word.length;
        return node;
      }
    }
    numberToken.lastIndex = at;
    const match = numberToken.exec(text);
    if (match === null) return fail();
    at += match[0].length;
    return { type: 'number', token: match[0] };
  };
  try {
    const root = readValue();
    skipSpace();
    if (at !== text.length) fail();
    return { root, keyFault, strings, keys };
  } catch (error) {
    if (error instanceof JsonSyntaxFault) return undefined;
    throw error;
  }
}

const literals: readonly (readonly [string, JsonNode])[] = [
  ['true', { type: 'boolean', value: true }],
  ['false', { type: 'boolean', value: false }],
  ['null', { type: 'null' }],
];

/** The exact value of a number token: `fraction`, or an integer whose magnitude may be `huge`. */
type ExactValue =
  | { readonly integer: false }
  | { readonly integer: true; readonly negative: boolean; readonly magnitude: bigint | 'huge' };

// Above every bound of the note (2^53 - 1) by far; such magnitudes are never built.
const hugeExponent = 64n;

function exactValue(token: string): ExactValue {
  const parts = numberParts.exec(token);
  if (parts === null) throw new Error(`not a number token: ${token}`);
  const fraction = parts[3] ?? '';
  let digits = ((parts[2] ?? '') + fraction).replace(/^0+/u, '');
  let exponent = BigInt(parts[4] ?? '0') - BigInt(fraction.length);
  const negative = parts[1] === '-';
  if (digits === '') return { integer: true, negative, magnitude: 0n };
  const trimmed = digits.replace(/0+$/u, '');
  exponent += BigInt(digits.length - trimmed.length);
  digits = trimmed;
  if (exponent < 0n) return { integer: false };
  if (exponent > hugeExponent) return { integer: true, negative, magnitude: 'huge' };
  return { integer: true, negative, magnitude: BigInt(digits) * 10n ** exponent };
}

/** An integer within `minimum` and `maximum`; `-0` is 0. */
function integerWithin(token: string, minimum: bigint, maximum: bigint): boolean {
  const value = exactValue(token);
  if (!value.integer || value.magnitude === 'huge') return false;
  const signed = value.negative ? -value.magnitude : value.magnitude;
  return signed >= minimum && signed <= maximum;
}

/** Verdicts and role reports have a keyed version. QA stays on the previous versions. */
function versionOutcome(root: JsonNode, kind: string): GovernanceOracleOutcome | 1 | 2 | 3 | 4 {
  if (root.type !== 'object') return 'invalid_document';
  const version = root.members.get('schemaVersion');
  if (version === undefined || version.type !== 'number') return 'invalid_document';
  const value = exactValue(version.token);
  if (!value.integer) return 'invalid_document';
  if (value.magnitude === 0n || value.negative) return 'invalid_document';
  if (value.magnitude === 1n) return 1;
  const review = kind === 'verdict' || kind === 'role-result';
  if (value.magnitude === 2n && (review || kind === 'acceptance' || kind === 'gate-decision'))
    return 2;
  if (value.magnitude === 4n && review) return 4;
  return value.magnitude === 3n && review ? 3 : 'unsupported_version';
}

// Forms of the note's table.
const characterCount = (value: string): number => Array.from(value).length;
const objectIdForm = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digestForm = /^[0-9a-f]{64}$/;
const identifierForm = /^[a-z][a-z0-9_-]{0,63}$/;
const accountForm = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const repositoryForm = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const jobForm = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const reasonCodeForm = /^[a-z][a-z0-9_]{0,63}$/;
const timestampForm =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,9})?Z$/;
const modelForbidden = /[\x00-\x1f\x7f]/;
const pathForbidden = /[\x00-\x1f\x7f\\:*?"<>|]/;
// Line and paragraph separator: refused in a path, allowed in a model.
const pathForbiddenSeparators = [String.fromCharCode(0x2028), String.fromCharCode(0x2029)];
const largestSafeInteger = 2n ** 53n - 1n;

function isRepository(value: string): boolean {
  const length = characterCount(value);
  return length >= 1 && length <= 200 && repositoryForm.test(value);
}

function isModel(value: string): boolean {
  const length = characterCount(value);
  return length >= 1 && length <= 256 && !modelForbidden.test(value);
}

function isPath(value: string): boolean {
  const length = characterCount(value);
  if (length < 1 || length > 1024 || pathForbidden.test(value)) return false;
  if (pathForbiddenSeparators.some((separator) => value.includes(separator))) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isOmission(value: string): boolean {
  const prefix = ['base:', 'candidate:'].find((candidate) => value.startsWith(candidate));
  if (prefix === undefined) return false;
  const rest = value.slice(prefix.length);
  if (characterCount(rest) > 1024) return false;
  return isPath(rest.endsWith('/') ? rest.slice(0, -1) : rest);
}

function isTimestamp(value: string): boolean {
  const match = timestampForm.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return false;
  const leapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (monthDays === undefined || day < 1 || day > monthDays) return false;
  return hour <= 23 && minute <= 59 && second <= 59;
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

// Shape checks: every listed field present, no other field, every value in its form and bound.
type Shape = (node: JsonNode) => boolean;

const anyValue: Shape = () => true;
const nullValue: Shape = (node) => node.type === 'null';
const booleanValue: Shape = (node) => node.type === 'boolean';
const textIn =
  (form: (value: string) => boolean): Shape =>
  (node) =>
    node.type === 'string' && form(node.value);
const matching = (pattern: RegExp): Shape => textIn((value) => pattern.test(value));
const oneOf = (...values: readonly string[]): Shape => textIn((value) => values.includes(value));
const either =
  (first: Shape, second: Shape): Shape =>
  (node) =>
    first(node) || second(node);
const integerIn =
  (minimum: bigint): Shape =>
  (node) =>
    node.type === 'number' && integerWithin(node.token, minimum, largestSafeInteger);
const listOf =
  (item: Shape, minimum: number, maximum: number): Shape =>
  (node) =>
    node.type === 'array' &&
    node.items.length >= minimum &&
    node.items.length <= maximum &&
    node.items.every(item);
const recordOf = (fields: Readonly<Record<string, Shape>>): Shape => {
  const entries = Object.entries(fields);
  return (node) =>
    node.type === 'object' &&
    node.members.size === entries.length &&
    entries.every(([name, shape]) => {
      const member = node.members.get(name);
      return member !== undefined && shape(member);
    });
};

const objectId = matching(objectIdForm);
const digest = matching(digestForm);
const identifier = matching(identifierForm);
const repository = textIn(isRepository);
const model = textIn(isModel);
const positive = integerIn(1n);
const count = integerIn(0n);

const switchEnd = recordOf({ profile: identifier, billing: oneOf('api', 'subscription') });
const reviewParts: Readonly<Record<string, Shape>> = {
  binding: recordOf({
    repository,
    pullRequest: positive,
    base: objectId,
    head: objectId,
    view: recordOf({ sha256: digest, paths: listOf(textIn(isPath), 0, 50000) }),
    diff: digest,
    request: digest,
    attachments: listOf(digest, 0, 256),
    omissions: listOf(
      recordOf({
        item: textIn(isOmission),
        reason: oneOf('excluded', 'redacted', 'unreadable'),
      }),
      0,
      50000,
    ),
    authors: listOf(
      recordOf({ kind: oneOf('author', 'co-author', 'writer'), family: identifier, model }),
      1,
      64,
    ),
    assignment: recordOf({ role: identifier, round: positive }),
  }),
  profile: recordOf({
    requested: identifier,
    used: recordOf({
      id: identifier,
      provider: identifier,
      family: identifier,
      model,
      effort: identifier,
    }),
    switches: listOf(
      recordOf({
        kind: oneOf('billing', 'model'),
        reason: oneOf('unavailable', 'credit_exhausted', 'spending_limit'),
        from: switchEnd,
        to: switchEnd,
      }),
      0,
      64,
    ),
  }),
  job: recordOf({ id: matching(jobForm), result: digest }),
  readProfile: oneOf('strict', 'non-strict'),
};

const side = either(nullValue, digest);
const units = listOf(
  recordOf({ path: textIn((name) => isOmission('base:' + name)), base: side, candidate: side }),
  0,
  100000,
);
const v4Fields = {
  toolRevision: textIn(
    (s) => s.length <= 128 && /^\d+\.\d+\.\d+(?:[+-][a-zA-Z0-9.+-]+)?$/u.test(s),
  ),
  contentKey: recordOf({
    judged: units,
    imports: units,
    order: digest,
    rules: digest,
    profile: digest,
  }),
};
function shapesFor(version: 1 | 2 | 3 | 4): ReadonlyMap<string, Shape> {
  const account = textIn((login) => {
    if (accountForm.test(login)) return true;
    if (version < 3 || !login.endsWith('[bot]')) return false;
    const slug = login.slice(0, -5);
    return (
      slug.length >= 1 && slug.length <= 95 && !slug.startsWith('-') && !/[^a-z0-9-]/.test(slug)
    );
  });
  const team = version === 1 ? nullValue : recordOf({ account });
  return new Map([
    [
      'verdict',
      recordOf({
        schemaVersion: anyValue,
        kind: oneOf('verdict'),
        ...(version === 4 ? v4Fields : {}),
        ...reviewParts,
        team: version === 4 ? either(nullValue, team) : team,
        familyMode: oneOf('cross-family', 'single-family'),
        verdictLine: oneOf('VERDICT: APPROVE', 'VERDICT: REQUEST_CHANGES'),
        findings: recordOf({ blocker: count, major: count, minor: count }),
      }),
    ],
    [
      'role-result',
      recordOf({
        schemaVersion: anyValue,
        kind: oneOf('role-result'),
        ...reviewParts,
        ...(version === 4 ? { contentKey: v4Fields.contentKey } : {}),
        team: version === 4 ? either(nullValue, team) : team,
        operation: version === 4 ? oneOf('role') : oneOf('qa', 'role'),
        state: oneOf('finished', 'owner_needed', 'blocked'),
      }),
    ],
    [
      'acceptance',
      recordOf({
        schemaVersion: anyValue,
        kind: oneOf('acceptance'),
        approver: recordOf({ account: matching(accountForm) }),
        repository,
        accepted: recordOf({
          head: objectId,
          tree: objectId,
          surfaces: listOf(recordOf({ id: identifier, image: digest }), 0, 256),
        }),
        contract: digest,
        acceptedAt: textIn(isTimestamp),
        provenance: oneOf(version === 1 ? 'interactive-text-rule' : 'interactive-vcs-account'),
      }),
    ],
    [
      'gate-decision',
      recordOf({
        schemaVersion: anyValue,
        kind: oneOf('gate-decision'),
        decision: oneOf('merge', 'block', 'would-merge', 'would-block'),
        effectLevel: oneOf('observing', 'required'),
        subject: recordOf({
          repository,
          pullRequest: positive,
          base: objectId,
          head: objectId,
          tree: objectId,
        }),
        inputs: recordOf({
          contract: digest,
          configuration: digest,
          diff: digest,
          verify: either(digest, nullValue),
          verdicts: listOf(digest, 0, 1024),
          results: listOf(digest, 0, 1024),
          acceptances: listOf(digest, 0, 1024),
        }),
        required: recordOf({
          assignments: listOf(
            recordOf({ role: identifier, paths: booleanValue, tags: listOf(identifier, 0, 256) }),
            0,
            256,
          ),
          acceptances: listOf(identifier, 0, 256),
        }),
        disclosures: listOf(
          oneOf('non-strict-read-review', 'observing-no-merge-guarantee', 'same-family-review'),
          0,
          3,
        ),
        reasons: listOf(
          recordOf({
            code: matching(reasonCodeForm),
            role: either(identifier, nullValue),
            surface: either(identifier, nullValue),
            record: either(digest, nullValue),
          }),
          0,
          1024,
        ),
      }),
    ],
  ]);
}
const directDecision = recordOf({
  schemaVersion: anyValue,
  kind: oneOf('gate-decision'),
  decision: oneOf('merge'),
  effectLevel: oneOf('required'),
  subject: recordOf({
    host: matching(/^(?:[a-z0-9][a-z0-9._-]*|\[[0-9a-f:]+\])$/u),
    port: either(
      nullValue,
      textIn((port) => /^[1-9][0-9]{0,4}$/u.test(port) && Number(port) < 65536),
    ),
    path: textIn((path) =>
      path
        .split('/')
        .every(
          (p) => /^[\p{L}\p{N}_.~-]+$/u.test(p) && !p.startsWith('-') && p !== '.' && p !== '..',
        ),
    ),
    target: textIn(
      (branch) =>
        /^[A-Za-z0-9._/-]{1,255}$/u.test(branch) &&
        !branch.includes('..') &&
        !branch.split('/').includes(''),
    ),
    base: objectId,
    head: objectId,
    tree: objectId,
  }),
  inputs: recordOf({ verify: digest }),
});

const shapes = { 1: shapesFor(1), 2: shapesFor(2), 3: shapesFor(3), 4: shapesFor(4) };

// Rules, read on a plain copy once the shape holds.
type Plain = null | boolean | string | readonly Plain[] | { readonly [key: string]: Plain };

function toPlain(node: JsonNode): Plain {
  switch (node.type) {
    case 'null':
      return null;
    case 'boolean':
      return node.value;
    case 'number':
      return node.token;
    case 'string':
      return node.value;
    case 'array':
      return node.items.map(toPlain);
    case 'object':
      return Object.fromEntries([...node.members].map(([key, value]) => [key, toPlain(value)]));
  }
}

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;
const compareNullable = (left: string | null, right: string | null): number => {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return compareText(left, right);
};
const byFields =
  <T>(...fields: readonly ((item: T) => string | null)[]) =>
  (left: T, right: T): number => {
    for (const field of fields) {
      const order = compareNullable(field(left), field(right));
      if (order !== 0) return order;
    }
    return 0;
  };
function strictlyAscending<T>(
  items: readonly T[],
  compare: (left: T, right: T) => number,
): boolean {
  for (let index = 1; index < items.length; index += 1)
    if (compare(items[index - 1] as T, items[index] as T) >= 0) return false;
  return true;
}
const sortedTexts = (items: readonly string[]): boolean => strictlyAscending(items, compareText);
const oneLength = (...ids: readonly string[]): boolean =>
  ids.every((id) => id.length === ids[0]?.length);

interface SwitchEnd {
  readonly profile: string;
  readonly billing: string;
}
interface ReviewRecord {
  readonly binding: {
    readonly base: string;
    readonly head: string;
    readonly view: { readonly paths: readonly string[] };
    readonly omissions: readonly { readonly item: string }[];
    readonly authors: readonly {
      readonly kind: string;
      readonly family: string;
      readonly model: string;
    }[];
  };
  readonly profile: {
    readonly requested: string;
    readonly used: { readonly id: string };
    readonly switches: readonly {
      readonly kind: string;
      readonly from: SwitchEnd;
      readonly to: SwitchEnd;
    }[];
  };
}
interface AcceptanceRecord {
  readonly accepted: {
    readonly head: string;
    readonly tree: string;
    readonly surfaces: readonly { readonly id: string }[];
  };
}
interface Reason {
  readonly code: string;
  readonly role: string | null;
  readonly surface: string | null;
  readonly record: string | null;
}
interface GateDecisionRecord {
  readonly decision: string;
  readonly effectLevel: string;
  readonly subject: { readonly base: string; readonly head: string; readonly tree: string };
  readonly inputs: {
    readonly verify: string | null;
    readonly verdicts: readonly string[];
    readonly results: readonly string[];
    readonly acceptances: readonly string[];
  };
  readonly required: {
    readonly assignments: readonly {
      readonly role: string;
      readonly paths: boolean;
      readonly tags: readonly string[];
    }[];
    readonly acceptances: readonly string[];
  };
  readonly disclosures: readonly string[];
  readonly reasons: readonly Reason[];
}

function profileChainHolds(profile: ReviewRecord['profile']): boolean {
  let profileAt = profile.requested;
  let billingAt: string | undefined;
  for (const change of profile.switches) {
    if (change.from.profile !== profileAt) return false;
    if (billingAt !== undefined && change.from.billing !== billingAt) return false;
    if (change.kind === 'billing') {
      if (change.to.profile !== change.from.profile) return false;
      if (change.from.billing !== 'api' || change.to.billing !== 'subscription') return false;
    } else if (change.to.profile === change.from.profile) {
      return false;
    }
    profileAt = change.to.profile;
    billingAt = change.to.billing;
  }
  return profileAt === profile.used.id;
}

function reviewRulesHold(plain: Plain): boolean {
  const record = plain as unknown as ReviewRecord;
  const { binding } = record;
  type Unit = { path: string; base: string | null; candidate: string | null };
  const { contentKey: key } = plain as unknown as {
    contentKey?: { judged: Unit[]; imports: Unit[] };
  };
  if (key) {
    const seen = new Set<string>();
    for (const group of [key.judged, key.imports]) {
      let previous = '';
      for (const unit of group) {
        if (unit.path <= previous || seen.has(unit.path) || !(unit.base || unit.candidate))
          return false;
        previous = unit.path;
        seen.add(previous);
      }
    }
  }
  return (
    oneLength(binding.base, binding.head) &&
    sortedTexts(binding.view.paths) &&
    strictlyAscending(
      binding.omissions,
      byFields((omission: { readonly item: string }) => omission.item),
    ) &&
    strictlyAscending(
      binding.authors,
      byFields<ReviewRecord['binding']['authors'][number]>(
        (author) => author.kind,
        (author) => author.family,
        (author) => author.model,
      ),
    ) &&
    profileChainHolds(record.profile)
  );
}

function acceptanceRulesHold(plain: Plain): boolean {
  const { accepted } = plain as unknown as AcceptanceRecord;
  return (
    oneLength(accepted.head, accepted.tree) &&
    strictlyAscending(
      accepted.surfaces,
      byFields((surface: { readonly id: string }) => surface.id),
    )
  );
}

function gateDecisionRulesHold(plain: Plain): boolean {
  const record = plain as unknown as GateDecisionRecord;
  const { subject, inputs, required } = record;
  if (!('pullRequest' in subject))
    return subject.base !== subject.head && oneLength(subject.base, subject.head, subject.tree);
  const observing = record.effectLevel === 'observing';
  const would = record.decision === 'would-merge' || record.decision === 'would-block';
  const disclosed = record.disclosures.includes('observing-no-merge-guarantee');
  const merging = record.decision === 'merge' || record.decision === 'would-merge';
  return (
    oneLength(subject.base, subject.head, subject.tree) &&
    sortedTexts(inputs.verdicts) &&
    sortedTexts(inputs.results) &&
    sortedTexts(inputs.acceptances) &&
    strictlyAscending(
      required.assignments,
      byFields((assignment: { readonly role: string }) => assignment.role),
    ) &&
    required.assignments.every(
      (assignment) =>
        sortedTexts(assignment.tags) && (assignment.paths || assignment.tags.length > 0),
    ) &&
    sortedTexts(required.acceptances) &&
    sortedTexts(record.disclosures) &&
    strictlyAscending(
      record.reasons,
      byFields<Reason>(
        (reason) => reason.code,
        (reason) => reason.role,
        (reason) => reason.surface,
        (reason) => reason.record,
      ),
    ) &&
    observing === would &&
    observing === disclosed &&
    merging === (record.reasons.length === 0) &&
    (!merging || inputs.verify !== null)
  );
}

const rules: ReadonlyMap<string, (plain: Plain) => boolean> = new Map([
  ['verdict', reviewRulesHold],
  ['role-result', reviewRulesHold],
  ['acceptance', acceptanceRulesHold],
  ['gate-decision', gateDecisionRulesHold],
]);

/** Decides a record of `kind` in the reading order of the design note. */
export function governanceOracle(kind: string, text: string): GovernanceOracleOutcome {
  if (Buffer.byteLength(text, 'utf8') > maximumTextBytes) return 'invalid_document';
  const decoded = decodeJson(text);
  if (decoded === undefined) return 'invalid_json';
  if (decoded.keyFault) return 'invalid_document';
  const inSecretShape = (value: string): boolean =>
    fixedSecretPatterns.some((pattern) => pattern.test(value));
  if (decoded.keys.some(inSecretShape) || decoded.strings.some(inSecretShape))
    return 'secret_value';
  const version = versionOutcome(decoded.root, kind);
  if (typeof version === 'string') return version;
  const shape =
    version === 2 && kind === 'gate-decision' ? directDecision : shapes[version].get(kind);
  const rule = rules.get(kind);
  if (shape === undefined || rule === undefined || !shape(decoded.root)) return 'invalid_document';
  if (!decoded.strings.every(isWellFormedUnicode)) return 'invalid_document';
  return rule(toPlain(decoded.root)) ? 'accept' : 'invalid_document';
}
