// The bench cases of the record readers for the review and gate evidence (claim 8): for each of the
// four record kinds, a valid record is accepted and each damaged copy is refused with the code the
// governance records note gives. The expected codes were written by an author who read only the
// design notes and the damages in words, never the code or this test. Where a value must be built
// from characters a file cannot hold safely (a byte order mark, a key-shaped value), it is built
// at run time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canonicalGovernanceText,
  GovernanceRecordRefusal,
  parseGovernanceRecord,
} from '@temrax/schema/governance';
import type { GovernanceRecordKind as AnyKind } from '@temrax/schema/governance';
import { decisionRecord, diffDigest, judgeDelivery } from '../src/index.ts';
import {
  accepted,
  acceptance,
  configOf,
  contractDigest,
  deliveryOf,
  digestOf,
  roleResult,
  verdict,
} from './support/world.ts';

// The four kinds of the bench; the contract choice has its own cases (published-records tests).
type GovernanceRecordKind = Exclude<AnyKind, 'contract-choice'>;

const kinds: readonly GovernanceRecordKind[] = [
  'verdict',
  'role-result',
  'acceptance',
  'gate-decision',
];

const twoAuthors = [
  { kind: 'author', family: 'claude', model: 'claude-opus-5-5' },
  { kind: 'co-author', family: 'gpt', model: 'gpt-6.1-sol' },
] as const;

function validRecord(kind: GovernanceRecordKind): Record<string, any> {
  switch (kind) {
    case 'verdict':
      return { ...verdict({ authors: twoAuthors }) };
    case 'role-result':
      return { ...roleResult({ authors: twoAuthors }) };
    case 'acceptance':
      return {
        ...acceptance({
          surfaces: [
            { id: 'charts', image: digestOf('charts image') },
            { id: 'screens', image: digestOf('screens image') },
          ],
        }),
      };
    case 'gate-decision': {
      const delivery = deliveryOf({ acceptances: [accepted()] });
      return {
        ...decisionRecord({
          judgement: judgeDelivery(delivery, configOf()),
          effectLevel: 'observing',
          subject: delivery.subject,
          inputs: {
            contract: contractDigest,
            configuration: digestOf('configuration bytes'),
            diff: diffDigest(delivery.changed),
          },
        }),
      };
    }
  }
}

const textOf = (kind: GovernanceRecordKind) => canonicalGovernanceText(validRecord(kind) as never);
const damaged = (kind: GovernanceRecordKind, change: (record: Record<string, any>) => void) => {
  const record = JSON.parse(textOf(kind));
  change(record);
  return JSON.stringify(record);
};

/** A free text value of each kind, and the key a required top-level entry is removed from. */
const textValue: Record<GovernanceRecordKind, (record: Record<string, any>) => void> = {
  verdict: (record) => (record.job.id = keyShaped),
  'role-result': (record) => (record.job.id = keyShaped),
  acceptance: (record) => (record.approver.account = keyShaped),
  'gate-decision': (record) => (record.subject.repository = keyShaped),
};
const requiredKey: Record<GovernanceRecordKind, string> = {
  verdict: 'readProfile',
  'role-result': 'state',
  acceptance: 'approver',
  'gate-decision': 'inputs',
};
/** A sorted list of the kind, put in descending order. */
const descending: Record<GovernanceRecordKind, (record: Record<string, any>) => void> = {
  verdict: (record) => (record.binding.authors = [...record.binding.authors].reverse()),
  'role-result': (record) => (record.binding.authors = [...record.binding.authors].reverse()),
  acceptance: (record) => (record.accepted.surfaces = [...record.accepted.surfaces].reverse()),
  'gate-decision': (record) =>
    (record.disclosures = ['observing-no-merge-guarantee', 'non-strict-read-review']),
};
const otherKind: Record<GovernanceRecordKind, GovernanceRecordKind> = {
  verdict: 'role-result',
  'role-result': 'verdict',
  acceptance: 'gate-decision',
  'gate-decision': 'acceptance',
};

/** Built at run time: a value shaped like a key makes a router withhold the file it stands in. */
const keyShaped = ['sk', 'abcdefghijklmnopqrstuvwx'].join('-');

function refusalOf(text: string, kind: GovernanceRecordKind): string | null {
  try {
    parseGovernanceRecord(text, kind);
    return null;
  } catch (error) {
    assert.ok(error instanceof GovernanceRecordRefusal, String(error));
    return error.code;
  }
}

for (const kind of kinds) {
  const cases: readonly (readonly [string, string, GovernanceRecordKind, string | null])[] = [
    ['valid', textOf(kind), kind, null],
    ['cut-off', textOf(kind).slice(0, textOf(kind).length / 2), kind, 'invalid_json'],
    ['byte-order-mark', String.fromCharCode(0xfeff) + textOf(kind), kind, 'invalid_json'],
    [
      'unsupported-version',
      damaged(
        kind,
        (record) =>
          (record.schemaVersion = {
            verdict: 5,
            'role-result': 5,
            acceptance: 3,
            'gate-decision': 2,
          }[kind]),
      ),
      kind,
      'unsupported_version',
    ],
    [
      'version-one-point-zero',
      textOf(kind).replace(/"schemaVersion":1([,}])/u, '"schemaVersion":1.0$1'),
      kind,
      null,
    ],
    [
      'version-fraction',
      textOf(kind).replace(/"schemaVersion":1([,}])/u, '"schemaVersion":1.5$1'),
      kind,
      'invalid_document',
    ],
    ['extra-key', damaged(kind, (record) => (record.force = true)), kind, 'invalid_document'],
    ['duplicate-key', '{"schemaVersion":1,' + textOf(kind).slice(1), kind, 'invalid_document'],
    [
      'missing-key',
      damaged(kind, (record) => delete record[requiredKey[kind]]),
      kind,
      'invalid_document',
    ],
    ['wrong-kind-parameter', textOf(kind), otherKind[kind], 'invalid_document'],
    ['secret-shaped-value', damaged(kind, textValue[kind]), kind, 'secret_value'],
    ['unsorted-list', damaged(kind, descending[kind]), kind, 'invalid_document'],
  ];
  for (const [damage, text, asKind, expected] of cases) {
    test(`readers: ${kind} ${damage}`, () => {
      assert.equal(refusalOf(text, asKind), expected);
    });
  }
}

test('readers: relabeling an older QA record cannot make a keyed role result', () => {
  const text = damaged('role-result', (record) => {
    record.schemaVersion = 4;
  });
  assert.equal(refusalOf(text, 'role-result'), 'invalid_document');
});
