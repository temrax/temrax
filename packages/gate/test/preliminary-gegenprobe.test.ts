// Counter-test of the preliminary judgement (row M7.7a): `preliminaryAnswer`, `reasonClass` and
// `queueGateStage` run against an oracle written by a separate author from docs/design/gate.md
// alone ("The preliminary judgement" and "The reason codes"). Generated tables cover every reason
// code alone, every pending code with and without a stop code, pairs and sets of stop codes, paths
// outside the contract scope in every form, refused judgements, codes outside the table and the
// stage plans of the queue gate.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  preliminaryAnswer,
  queueGateStage,
  reasonClass,
  reasonClasses,
  reasonCodes,
} from '../src/index.ts';
import type {
  GateReason,
  PreliminaryAnswer,
  PreliminaryJudged,
  PreliminaryRefusal,
  QueueGateStage,
  ReasonCode,
} from '../src/index.ts';
import { configOf, contractDigest, digestOf, greenDigest, subject } from './support/world.ts';

// ---------------------------------------------------------------------------------------------
// The oracle, from the note alone.
// ---------------------------------------------------------------------------------------------

/** The 27 reason codes as the note lists them, in its order. */
const noteCodes = [
  'acceptance_missing',
  'acceptance_stale',
  'acceptance_unlisted',
  'assignment_missing',
  'binding_mismatch',
  'changes_requested',
  'content_omitted',
  'contract_unauthorized',
  'contract_unknown',
  'family_ineligible',
  'first_review_missing',
  'gate_unconfigured',
  'image_changed',
  'kinds_mixed',
  'non_strict_review',
  'qa_order_unreadable',
  'record_stale',
  'result_blocked',
  'result_owner_needed',
  'role_unconfigured',
  'round_conflict',
  'state_unknown',
  'validity_unknown',
  'verify_contract_mismatch',
  'verify_missing',
  'verify_observing',
  'verify_stale',
] as const satisfies readonly ReasonCode[];

/** The table of the note: only the missing or observing green record is outstanding evidence. */
const notePending: readonly string[] = ['verify_missing', 'verify_observing'];

/** The class of a code; anything the table does not name stops (closed by default). */
function oracleClass(code: string): 'pending' | 'stop' {
  return notePending.includes(code) ? 'pending' : 'stop';
}

const pendingCodes: readonly ReasonCode[] = noteCodes.filter(
  (code) => oracleClass(code) === 'pending',
);
const stopCodes: readonly ReasonCode[] = noteCodes.filter((code) => oracleClass(code) === 'stop');

/** Code unit order, the order of sorted paths in this repository. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedUnique(paths: readonly string[]): string[] {
  return [...new Set(paths)].sort(compareText);
}

type RefusalOf = PreliminaryRefusal['reason'];

/**
 * The expected answer: `refused` carries the refusal and ignores the paths; otherwise the stop
 * reasons in the given (gate) order, then `scope_exceeded` with the sorted unique paths when there
 * are any; `evidence_pending` when nothing stops. Every judged answer names its pending reasons.
 */
function oracleAnswer(
  judged: PreliminaryJudged | PreliminaryRefusal,
  outside: readonly string[],
): PreliminaryAnswer {
  if (judged.status === 'refused') {
    const refusal: RefusalOf = { code: judged.reason.code, detail: judged.reason.detail };
    return { state: 'refused', refusal };
  }
  const reasons = judged.judgement.reasons;
  const pending = reasons.filter((reason) => oracleClass(reason.code) === 'pending');
  const stops = reasons.filter((reason) => oracleClass(reason.code) === 'stop');
  const paths = sortedUnique(outside);
  if (stops.length === 0 && paths.length === 0) {
    return { state: 'evidence_pending', reasons: [], pending };
  }
  return {
    state: 'stopped',
    reasons: paths.length === 0 ? stops : [...stops, { code: 'scope_exceeded', paths }],
    pending,
  };
}

// ---------------------------------------------------------------------------------------------
// The inputs: gate reasons in the form of the note, and judgements built from them.
// ---------------------------------------------------------------------------------------------

const roleCodes: ReadonlySet<string> = new Set([
  'assignment_missing',
  'binding_mismatch',
  'changes_requested',
  'content_omitted',
  'family_ineligible',
  'first_review_missing',
  'kinds_mixed',
  'non_strict_review',
  'qa_order_unreadable',
  'record_stale',
  'result_blocked',
  'result_owner_needed',
  'role_unconfigured',
  'round_conflict',
  'state_unknown',
  'validity_unknown',
]);
const acceptanceCodes: ReadonlySet<string> = new Set([
  'acceptance_missing',
  'acceptance_stale',
  'acceptance_unlisted',
  'image_changed',
]);
const contractCodes: ReadonlySet<string> = new Set(['contract_unauthorized', 'contract_unknown']);
const greenCodes: ReadonlySet<string> = new Set([
  'verify_contract_mismatch',
  'verify_observing',
  'verify_stale',
]);

/**
 * A gate reason as the note forms it: role reasons name the role and its record (none for a
 * missing assignment), acceptance reasons the surface and the acceptance (none when it is
 * missing), the contract reasons the contract head, the verify reasons of a present green record
 * that record, and the others nothing.
 */
function reasonOf(code: ReasonCode, variant = 'review'): GateReason {
  if (roleCodes.has(code)) {
    const record = code === 'assignment_missing' ? null : digestOf(`${variant} record`);
    return Object.freeze({ code, role: variant, surface: null, record });
  }
  if (acceptanceCodes.has(code)) {
    const surface = variant === 'review' ? 'screens' : variant;
    const record = code === 'acceptance_missing' ? null : digestOf(`${surface} acceptance`);
    return Object.freeze({ code, role: null, surface, record });
  }
  if (contractCodes.has(code)) {
    return Object.freeze({ code, role: null, surface: null, record: contractDigest });
  }
  if (greenCodes.has(code)) {
    return Object.freeze({ code, role: null, surface: null, record: greenDigest });
  }
  return Object.freeze({ code, role: null, surface: null, record: null });
}

function compareNullable(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return compareText(left, right);
}

/** The gate order: by code, role, surface and record, `null` first. */
function gateOrder(reasons: readonly GateReason[]): readonly GateReason[] {
  const sorted = [...reasons].sort(
    (left, right) =>
      compareNullable(left.code, right.code) ||
      compareNullable(left.role, right.role) ||
      compareNullable(left.surface, right.surface) ||
      compareNullable(left.record, right.record),
  );
  return Object.freeze(sorted);
}

/** A judgement whose reasons are the given ones in the gate order. */
function judgedOf(reasons: readonly GateReason[]): PreliminaryJudged {
  const ordered = gateOrder(reasons);
  return {
    status: 'judged',
    subject,
    judgement: {
      open: ordered.length === 0,
      required: { assignments: [], acceptances: [] },
      counted: { verdicts: [], results: [], acceptances: [] },
      verify: ordered.some((reason) => greenCodes.has(reason.code)) ? greenDigest : null,
      disclosures: [],
      reasons: ordered,
    },
    unknownValidity: [],
  };
}

function refusedOf(code: string, detail: Readonly<Record<string, unknown>>): PreliminaryRefusal {
  return { status: 'refused', reason: { code, detail } };
}

/** The paths outside the scope in every form the note names; each frozen, so it is read only. */
const outsideForms: Readonly<Record<string, readonly string[]>> = {
  empty: [],
  one: ['src/outside.ts'],
  several: ['docs/notes.md', 'packages/demo/src/extra.ts', 'scripts/tool.ts'],
  duplicated: ['src/outside.ts', 'src/outside.ts', 'src/outside.ts'],
  unsorted: ['tools/z.ts', 'docs/a.md', 'packages/m/index.ts', 'charts/b.ts'],
  'unsorted and duplicated': ['src/b.ts', 'src/a.ts', 'src/b.ts', 'lib/c.ts', 'src/a.ts'],
  'in code unit order': ['src/a/b.ts', 'docs/x.md', 'src/a-b.ts', 'README.md', 'src/A.ts'],
};
for (const paths of Object.values(outsideForms)) Object.freeze(paths);

/** One named form of the paths outside the scope. */
function formOf(name: string): readonly string[] {
  const paths = outsideForms[name];
  if (paths === undefined) throw new Error('unknown form of paths: ' + name);
  return paths;
}

interface AnswerCase {
  readonly name: string;
  readonly judged: PreliminaryJudged | PreliminaryRefusal;
  readonly outside: readonly string[];
}

function answerCases(): readonly AnswerCase[] {
  const cases: AnswerCase[] = [];
  const add = (
    name: string,
    judged: PreliminaryJudged | PreliminaryRefusal,
    outside: readonly string[] = formOf('empty'),
  ) => cases.push({ name, judged, outside });

  // No reasons.
  add('no reasons and no paths', judgedOf([]));

  // Each of the 27 codes alone.
  for (const code of noteCodes) add(`the code ${code} alone`, judgedOf([reasonOf(code)]));

  // Every pending code with each stop code, and without one.
  for (const pending of pendingCodes) {
    for (const stop of stopCodes) {
      add(`pending ${pending} with stop ${stop}`, judgedOf([reasonOf(pending), reasonOf(stop)]));
    }
  }
  add('both pending codes without a stop', judgedOf(pendingCodes.map((code) => reasonOf(code))));
  add(
    'both pending codes with two stops',
    judgedOf([
      ...pendingCodes.map((code) => reasonOf(code)),
      reasonOf('record_stale'),
      reasonOf('acceptance_missing'),
    ]),
  );

  // Pairs of stop codes, each with no pending code or with one of them.
  const pendingVariants: readonly (ReasonCode | null)[] = [null, ...pendingCodes];
  let pairIndex = 0;
  for (let first = 0; first < stopCodes.length; first += 1) {
    for (let second = first + 1; second < stopCodes.length; second += 1) {
      const a = stopCodes[first] as ReasonCode;
      const b = stopCodes[second] as ReasonCode;
      const pending = pendingVariants[pairIndex % pendingVariants.length] ?? null;
      pairIndex += 1;
      const reasons = [reasonOf(a), reasonOf(b), ...(pending === null ? [] : [reasonOf(pending)])];
      add(`stops ${a} and ${b} with ${pending ?? 'no pending code'}`, judgedOf(reasons));
    }
  }

  // Several stop codes at once, the order of the gate kept.
  add('every stop code without a pending code', judgedOf(stopCodes.map((code) => reasonOf(code))));
  add(
    'every stop code with verify_missing',
    judgedOf([...stopCodes.map((code) => reasonOf(code)), reasonOf('verify_missing')]),
  );
  add('all 27 codes', judgedOf(noteCodes.map((code) => reasonOf(code))));
  const sameCodes = [
    reasonOf('record_stale', 'review'),
    reasonOf('record_stale', 'qa'),
    reasonOf('record_stale', 'second-review'),
    reasonOf('acceptance_missing', 'screens'),
    reasonOf('acceptance_missing', 'charts'),
    reasonOf('image_changed', 'screens'),
    reasonOf('assignment_missing', 'qa'),
    reasonOf('changes_requested', 'review'),
    reasonOf('verify_missing'),
  ];
  add('one code for several roles and surfaces with verify_missing', judgedOf(sameCodes));
  add(
    'one code for several roles with verify_observing and contract_unauthorized',
    judgedOf([
      reasonOf('validity_unknown', 'second-review'),
      reasonOf('validity_unknown', 'review'),
      reasonOf('verify_observing'),
      reasonOf('contract_unauthorized'),
      reasonOf('gate_unconfigured'),
    ]),
  );

  // Paths outside the scope, in every form, with every kind of reason set.
  const reasonSets: Readonly<Record<string, readonly GateReason[]>> = {
    'no reasons': [],
    'verify_missing only': [reasonOf('verify_missing')],
    'verify_observing only': [reasonOf('verify_observing')],
    'contract_unknown only': [reasonOf('contract_unknown')],
    'verify_stale only': [reasonOf('verify_stale')],
    'a stop and a pending code': [reasonOf('record_stale', 'qa'), reasonOf('verify_missing')],
    'several stops and a pending code': [
      reasonOf('content_omitted', 'qa'),
      reasonOf('acceptance_stale', 'charts'),
      reasonOf('verify_contract_mismatch'),
      reasonOf('verify_observing'),
      reasonOf('family_ineligible', 'second-review'),
    ],
  };
  for (const [formName, paths] of Object.entries(outsideForms)) {
    for (const [setName, reasons] of Object.entries(reasonSets)) {
      add(`paths ${formName} with ${setName}`, judgedOf(reasons), paths);
    }
  }

  // Refused judgements: the paths never matter.
  const refusals: readonly [string, Readonly<Record<string, unknown>>][] = [
    ['configuration_refused', { code: 'invalid_document' }],
    ['ref_collision', { ref: 'refs/temrax/verdicts' }],
    [
      'store_refused',
      {
        reason: 'round_conflict',
        role: 'review',
        round: 2,
        digests: [digestOf('one'), digestOf('two')],
      },
    ],
    ['verify_refused', { code: 'contract_store_refused' }],
    ['git_failed', {}],
    ['decision_unrecordable', { code: 'too_many_reasons' }],
    ['merge_conflict', { paths: ['src/a.ts'] }],
    ['non_fast_forward', {}],
  ];
  for (const [code, detail] of refusals) {
    for (const formName of ['empty', 'one', 'unsorted and duplicated', 'in code unit order']) {
      add(`refused ${code} with paths ${formName}`, refusedOf(code, detail), formOf(formName));
    }
  }
  return cases;
}

// ---------------------------------------------------------------------------------------------
// The tests.
// ---------------------------------------------------------------------------------------------

describe('the oracle against the note', () => {
  test('the note lists exactly the reason codes of the gate', () => {
    assert.equal(noteCodes.length, 27);
    assert.deepEqual([...reasonCodes].sort(compareText), [...noteCodes].sort(compareText));
  });

  test('the oracle gives literal answers written from the note', () => {
    const missing = reasonOf('verify_missing');
    const observing = reasonOf('verify_observing');
    const unknown = reasonOf('contract_unknown');
    const stale = reasonOf('verify_stale');
    const mismatch = reasonOf('verify_contract_mismatch');
    const literal: readonly [
      PreliminaryJudged | PreliminaryRefusal,
      readonly string[],
      PreliminaryAnswer,
    ][] = [
      [judgedOf([]), [], { state: 'evidence_pending', reasons: [], pending: [] }],
      [judgedOf([missing]), [], { state: 'evidence_pending', reasons: [], pending: [missing] }],
      [
        judgedOf([unknown, missing]),
        ['b.ts', 'a.ts', 'b.ts'],
        {
          state: 'stopped',
          reasons: [unknown, { code: 'scope_exceeded', paths: ['a.ts', 'b.ts'] }],
          pending: [missing],
        },
      ],
      [
        judgedOf([observing]),
        ['x.ts'],
        {
          state: 'stopped',
          reasons: [{ code: 'scope_exceeded', paths: ['x.ts'] }],
          pending: [observing],
        },
      ],
      [judgedOf([stale]), [], { state: 'stopped', reasons: [stale], pending: [] }],
      [
        judgedOf([missing, mismatch]),
        [],
        { state: 'stopped', reasons: [mismatch], pending: [missing] },
      ],
      [
        refusedOf('git_failed', {}),
        ['a.ts'],
        { state: 'refused', refusal: { code: 'git_failed', detail: {} } },
      ],
    ];
    for (const [judged, outside, expected] of literal) {
      assert.deepStrictEqual(oracleAnswer(judged, outside), expected);
      assert.deepStrictEqual(preliminaryAnswer(judged, Object.freeze([...outside])), expected);
    }
  });
});

describe('preliminaryAnswer against the oracle', () => {
  const cases = answerCases();
  test('the case names are unique', () => {
    assert.equal(new Set(cases.map((entry) => entry.name)).size, cases.length);
  });
  for (const entry of cases) {
    test(entry.name, () => {
      const before = structuredClone({ judged: entry.judged, outside: entry.outside });
      const expected = oracleAnswer(entry.judged, entry.outside);
      const actual = preliminaryAnswer(entry.judged, entry.outside);
      assert.deepStrictEqual(actual, expected);
      // Pure: the inputs are unchanged.
      assert.deepStrictEqual({ judged: entry.judged, outside: entry.outside }, before);
    });
  }
});

describe('reasonClass against the table of the note', () => {
  for (const code of noteCodes) {
    test(`the class of ${code} is ${oracleClass(code)}`, () => {
      assert.equal(reasonClass(code), oracleClass(code));
    });
  }

  const outsideTable = [
    'scope_exceeded',
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'toLocaleString',
    '__defineGetter__',
    '__lookupGetter__',
    '',
    'unknown_code',
    'VERIFY_MISSING',
    'Verify_observing',
    ' verify_missing',
    'verify_missing ',
    'verify-missing',
    'verify_missing\n',
    'verify_observing_',
    'merge_conflict',
    'configuration_refused',
    'evidence_pending',
    'pending',
  ];
  for (const code of outsideTable) {
    test(`a code outside the table stops: ${JSON.stringify(code)}`, () => {
      assert.equal(oracleClass(code), 'stop');
      assert.equal(reasonClass(code), 'stop');
    });
  }

  test('the exported table names every reason code once and nothing else', () => {
    const keys = Object.keys(reasonClasses).sort(compareText);
    assert.deepEqual(keys, [...noteCodes].sort(compareText));
    for (const code of noteCodes) assert.equal(reasonClasses[code], oracleClass(code));
  });
});

// ---------------------------------------------------------------------------------------------
// The queue gate stage.
// ---------------------------------------------------------------------------------------------

type Stage = 'built' | 'accepted' | 'observing' | 'required' | 'suspended';

interface StageRecord {
  readonly component: string;
  readonly stage: Stage;
  readonly date: string;
  readonly evidence: string;
  readonly decision: string;
}

function recordOf(component: string, stage: Stage, date = '2026-12-01'): StageRecord {
  return {
    component,
    stage,
    date,
    evidence: `docs/delivery/${component}-evidence.md`,
    decision: `owner decision on ${component}, test record`,
  };
}

/** The oracle: the last `queue-gate` record in list order decides; none is `absent`. */
function oracleStage(stages: readonly StageRecord[] | undefined): QueueGateStage {
  const last = (stages ?? []).filter((record) => record.component === 'queue-gate').at(-1);
  if (last === undefined) return { status: 'read', stage: 'absent' };
  if (last.stage === 'observing' || last.stage === 'required') {
    return { status: 'read', stage: last.stage };
  }
  return { status: 'refused', stage: last.stage };
}

interface StageCase {
  readonly name: string;
  readonly stages: readonly StageRecord[] | undefined;
  readonly expected: QueueGateStage;
}

const stageCases: readonly StageCase[] = [
  {
    name: 'no delivery section',
    stages: undefined,
    expected: { status: 'read', stage: 'absent' },
  },
  {
    name: 'an empty stage plan',
    stages: [],
    expected: { status: 'read', stage: 'absent' },
  },
  {
    name: 'only other components',
    stages: [
      recordOf('router', 'required'),
      recordOf('observer', 'observing'),
      recordOf('gate', 'observing'),
    ],
    expected: { status: 'read', stage: 'absent' },
  },
  {
    name: 'components whose names only resemble the queue gate',
    stages: [
      recordOf('queue-gate-v2', 'required'),
      recordOf('queue_gate', 'required'),
      recordOf('queue', 'required'),
      recordOf('gate', 'required'),
      recordOf('queue-gates', 'built'),
    ],
    expected: { status: 'read', stage: 'absent' },
  },
  {
    name: 'one observing record',
    stages: [recordOf('queue-gate', 'observing')],
    expected: { status: 'read', stage: 'observing' },
  },
  {
    name: 'one required record',
    stages: [recordOf('queue-gate', 'required')],
    expected: { status: 'read', stage: 'required' },
  },
  {
    name: 'one built record',
    stages: [recordOf('queue-gate', 'built')],
    expected: { status: 'refused', stage: 'built' },
  },
  {
    name: 'one accepted record',
    stages: [recordOf('queue-gate', 'accepted')],
    expected: { status: 'refused', stage: 'accepted' },
  },
  {
    name: 'one suspended record',
    stages: [recordOf('queue-gate', 'suspended')],
    expected: { status: 'refused', stage: 'suspended' },
  },
  {
    name: 'built then observing with other components between and after',
    stages: [
      recordOf('queue-gate', 'built'),
      recordOf('router', 'required'),
      recordOf('queue-gate', 'observing'),
      recordOf('observer', 'observing'),
    ],
    expected: { status: 'read', stage: 'observing' },
  },
  {
    name: 'observing then required with other components between and after',
    stages: [
      recordOf('queue-gate', 'observing'),
      recordOf('verify', 'observing'),
      recordOf('queue-gate', 'required'),
      recordOf('gate', 'observing'),
    ],
    expected: { status: 'read', stage: 'required' },
  },
  {
    name: 'required lowered to observing as the way back',
    stages: [
      recordOf('queue-gate', 'required'),
      recordOf('slots', 'observing'),
      recordOf('queue-gate', 'observing'),
    ],
    expected: { status: 'read', stage: 'observing' },
  },
  {
    name: 'observing then built as the last queue gate record',
    stages: [
      recordOf('queue-gate', 'observing'),
      recordOf('router', 'required'),
      recordOf('queue-gate', 'built'),
      recordOf('hooks', 'required'),
    ],
    expected: { status: 'refused', stage: 'built' },
  },
  {
    name: 'required then accepted as the last queue gate record',
    stages: [
      recordOf('queue-gate', 'required'),
      recordOf('review', 'observing'),
      recordOf('queue-gate', 'accepted'),
    ],
    expected: { status: 'refused', stage: 'accepted' },
  },
  {
    name: 'required then suspended as the last queue gate record',
    stages: [
      recordOf('queue-gate', 'required'),
      recordOf('observer', 'observing'),
      recordOf('queue-gate', 'suspended'),
      recordOf('gate', 'observing'),
    ],
    expected: { status: 'refused', stage: 'suspended' },
  },
  {
    name: 'suspended then required as the last queue gate record',
    stages: [recordOf('queue-gate', 'suspended'), recordOf('queue-gate', 'required')],
    expected: { status: 'read', stage: 'required' },
  },
  {
    name: 'the list order decides and not the date',
    stages: [
      recordOf('queue-gate', 'required', '2026-12-10'),
      recordOf('router', 'required', '2026-12-11'),
      recordOf('queue-gate', 'observing', '2026-12-01'),
    ],
    expected: { status: 'read', stage: 'observing' },
  },
  {
    name: 'every stage in turn ending in required with a look alike record last',
    stages: [
      recordOf('queue-gate', 'built'),
      recordOf('queue-gate', 'accepted'),
      recordOf('queue-gate', 'observing'),
      recordOf('queue-gate', 'required'),
      recordOf('queue-gate-old', 'suspended'),
    ],
    expected: { status: 'read', stage: 'required' },
  },
];

describe('queueGateStage against the stage plan', () => {
  for (const entry of stageCases) {
    test(entry.name, () => {
      assert.deepStrictEqual(oracleStage(entry.stages), entry.expected);
      const config = configOf(
        entry.stages === undefined ? {} : { extra: { delivery: { stages: entry.stages } } },
      );
      assert.deepStrictEqual(queueGateStage(config), entry.expected);
    });
  }
});
