// The bench truth table of the gate's judgement for the review and gate evidence: the required set
// against the received records, each refusal with its permitted twin. The table is a second one,
// beside `judgement.test.ts`: its expected values were written by an author who read only the
// design notes (the gate, the review assignment, the verdict record and the governance records)
// and the rows in words, never the code or these tests. A row names the records it receives; the
// answers the composition would compute for a record (validity, read-profile standing) are given.
//
// One row departs from that author's first reading and says so: `config-before-v5`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import { judgeDelivery } from '../src/index.ts';
import type { JudgementInput, Received } from '../src/index.ts';
import {
  configOf,
  contractDigest,
  contractHead,
  contractInput,
  deliveryOf,
  digestOf,
  greenVerify,
  received,
  roleResult,
  stale,
  unaccepted,
  verdict,
  versionOneHead,
} from './support/world.ts';

type Record_ = Received<Verdict> | Received<RoleResult>;
type Reason = readonly [code: string, role: string | null, record: string | null];

interface Row {
  readonly name: string;
  /** The records the row receives, by label. */
  readonly records?: Readonly<Record<string, Record_>>;
  readonly input?: Partial<JudgementInput>;
  readonly config?: EffectiveConfig;
  readonly risks?: readonly string[];
  readonly expected: {
    readonly open: boolean;
    readonly reasons: readonly Reason[];
    readonly disclosures?: readonly string[];
    /** The labels of the records that count. */
    readonly counted: readonly string[];
  };
}

const standard = configOf();
const R1 = received(verdict());
const Q1 = received(roleResult());
const R2 = received(verdict({ role: 'second-review', used: 'astra', job: 'job-2' }));
const qaChange = ['src/a.ts', 'tests/e2e.ts'];
const changesRequested = (round: number, job: string) =>
  received(verdict({ round, line: 'VERDICT: REQUEST_CHANGES', job }));

const rows: readonly Row[] = [
  {
    name: 'open-all-valid',
    records: { R1 },
    expected: { open: true, reasons: [], counted: ['R1'] },
  },
  {
    name: 'qa-needed-missing',
    records: { R1 },
    input: { changed: qaChange },
    expected: { open: false, reasons: [['assignment_missing', 'qa', null]], counted: ['R1'] },
  },
  {
    name: 'qa-needed-present',
    records: { R1, Q1 },
    input: { changed: qaChange },
    expected: { open: true, reasons: [], counted: ['Q1', 'R1'] },
  },
  {
    name: 'qa-blocked-domain: a finished job with a blocked domain state',
    records: { R1, Q1: received(roleResult({ state: 'blocked' })) },
    input: { changed: qaChange },
    expected: { open: false, reasons: [['result_blocked', 'qa', 'Q1']], counted: ['R1'] },
  },
  {
    name: 'qa-owner-needed',
    records: { R1, Q1: received(roleResult({ state: 'owner_needed' })) },
    input: { changed: qaChange },
    expected: { open: false, reasons: [['result_owner_needed', 'qa', 'Q1']], counted: ['R1'] },
  },
  {
    name: 'qa-unknown-state: a domain state outside the known ones',
    records: { R1, Q1: received({ ...roleResult(), state: 'paused' } as unknown as RoleResult) },
    input: { changed: qaChange },
    expected: { open: false, reasons: [['state_unknown', 'qa', 'Q1']], counted: ['R1'] },
  },
  {
    name: 'review-line-unknown: a verdict line that is neither approve nor request changes',
    records: { R1: received({ ...verdict(), verdictLine: 'VERDICT: LGTM' } as unknown as Verdict) },
    expected: { open: false, reasons: [['state_unknown', 'review', 'R1']], counted: [] },
  },
  {
    name: 'review-changes-requested',
    records: { R1: received(verdict({ line: 'VERDICT: REQUEST_CHANGES' })) },
    expected: { open: false, reasons: [['changes_requested', 'review', 'R1']], counted: [] },
  },
  {
    name: 'review-stale',
    records: { R1: received(verdict(), { validity: stale }) },
    expected: { open: false, reasons: [['record_stale', 'review', 'R1']], counted: [] },
  },
  {
    name: 'review-validity-unknown',
    records: { R1: received(verdict(), { validity: { status: 'unknown' } }) },
    expected: { open: false, reasons: [['validity_unknown', 'review', 'R1']], counted: [] },
  },
  {
    name: 'review-wrong-family',
    records: { R1: received(verdict({ used: 'fable' })) },
    expected: { open: false, reasons: [['family_ineligible', 'review', 'R1']], counted: [] },
  },
  {
    name: 'review-wrong-family-mode-set: the explicit mode, with its disclosure',
    config: configOf({ familyMode: 'single-family' }),
    records: { R1: received(verdict({ used: 'fable' })) },
    expected: { open: true, reasons: [], disclosures: ['same-family-review'], counted: ['R1'] },
  },
  {
    name: 'review-non-strict-unaccepted',
    records: {
      R1: received(verdict({ readProfile: 'non-strict' }), { standing: unaccepted }),
    },
    expected: { open: false, reasons: [['non_strict_review', 'review', 'R1']], counted: [] },
  },
  {
    name: 'review-non-strict-accepted',
    records: {
      R1: received(verdict({ readProfile: 'non-strict' }), {
        standing: { counts: true, disclosure: 'non-strict-read-review' },
      }),
    },
    expected: {
      open: true,
      reasons: [],
      disclosures: ['non-strict-read-review'],
      counted: ['R1'],
    },
  },
  {
    name: 'review-missing',
    records: {},
    expected: { open: false, reasons: [['assignment_missing', 'review', null]], counted: [] },
  },
  {
    name: 'review-for-other-pull-request',
    records: { R1: received(verdict({ pullRequest: 8 })) },
    expected: { open: false, reasons: [['binding_mismatch', 'review', 'R1']], counted: [] },
  },
  {
    name: 'review-for-other-repository',
    records: { R1: received(verdict({ repository: 'temrax/other' })) },
    expected: { open: false, reasons: [['binding_mismatch', 'review', 'R1']], counted: [] },
  },
  {
    name: 'round-two-changes-after-approval: the highest round alone decides',
    records: { R1, R1b: changesRequested(2, 'job-2') },
    expected: { open: false, reasons: [['changes_requested', 'review', 'R1b']], counted: [] },
  },
  {
    name: 'round-two-approves-after-changes',
    records: {
      R1x: changesRequested(1, 'job-1'),
      R1b2: received(verdict({ round: 2, job: 'job-2' })),
    },
    expected: { open: true, reasons: [], counted: ['R1b2'] },
  },
  {
    name: 'round-conflict: two different records in one round',
    records: { R1, R1c: changesRequested(1, 'job-3') },
    expected: {
      open: false,
      reasons: [
        ['round_conflict', 'review', 'R1'],
        ['round_conflict', 'review', 'R1c'],
      ],
      counted: [],
    },
  },
  {
    name: 'kinds-mixed: verdicts and results of one role',
    records: { R1, Q1b: received(roleResult({ role: 'review', operation: 'role', used: 'sol' })) },
    expected: { open: false, reasons: [['kinds_mixed', 'review', null]], counted: [] },
  },
  {
    name: 'received-twice: one record under one digest is one record',
    records: { R1 },
    input: { verdicts: [R1, R1] },
    expected: { open: true, reasons: [], counted: ['R1'] },
  },
  {
    name: 'record-outside-required-set: a record of a role nobody requires changes nothing',
    records: {
      R1,
      X1: received(verdict({ role: 'lint', line: 'VERDICT: REQUEST_CHANGES', job: 'x' })),
    },
    expected: { open: true, reasons: [], counted: ['R1'] },
  },
  {
    name: 'record-outside-required-set-and-missing: it does not stand in for a required one',
    records: {
      X1: received(verdict({ role: 'lint', line: 'VERDICT: REQUEST_CHANGES', job: 'x' })),
    },
    expected: { open: false, reasons: [['assignment_missing', 'review', null]], counted: [] },
  },
  {
    name: 'risk-needs-second',
    risks: ['security'],
    records: { R1 },
    expected: {
      open: false,
      reasons: [['assignment_missing', 'second-review', null]],
      counted: ['R1'],
    },
  },
  {
    name: 'risk-second-present',
    risks: ['security'],
    records: { R1, R2 },
    expected: { open: true, reasons: [], counted: ['R1', 'R2'] },
  },
  {
    name: 'risk-second-first-model: a second review on the first review model',
    risks: ['security'],
    records: { R1, R2s: received(verdict({ role: 'second-review', used: 'sol', job: 'job-2' })) },
    expected: {
      open: false,
      reasons: [['family_ineligible', 'second-review', 'R2s']],
      counted: ['R1'],
    },
  },
  {
    name: 'risk-second-without-first',
    risks: ['security'],
    records: { R2 },
    expected: {
      open: false,
      reasons: [
        ['assignment_missing', 'review', null],
        ['first_review_missing', 'second-review', 'R2'],
      ],
      counted: [],
    },
  },
  {
    name: 'omission-needed-path',
    records: {
      R1: received(verdict({ omissions: [{ item: 'candidate:src/b.ts', reason: 'redacted' }] })),
    },
    expected: { open: false, reasons: [['content_omitted', 'review', 'R1']], counted: [] },
  },
  {
    name: 'omission-folder-above',
    records: {
      R1: received(verdict({ omissions: [{ item: 'candidate:src/', reason: 'excluded' }] })),
    },
    expected: { open: false, reasons: [['content_omitted', 'review', 'R1']], counted: [] },
  },
  {
    name: 'omission-unrelated-path',
    records: {
      R1: received(
        verdict({ omissions: [{ item: 'candidate:docs/readme.md', reason: 'excluded' }] }),
      ),
    },
    expected: { open: true, reasons: [], counted: ['R1'] },
  },
  {
    name: 'qa-omission-outside-class: a QA result that omits a path outside its class',
    records: {
      R1,
      Q1: received(roleResult({ omissions: [{ item: 'candidate:src/a.ts', reason: 'excluded' }] })),
    },
    input: { changed: qaChange },
    expected: { open: true, reasons: [], counted: ['Q1', 'R1'] },
  },
  {
    name: 'qa-omission-inside-class',
    records: {
      R1,
      Q1: received(
        roleResult({ omissions: [{ item: 'candidate:tests/e2e.ts', reason: 'excluded' }] }),
      ),
    },
    input: { changed: qaChange },
    expected: { open: false, reasons: [['content_omitted', 'qa', 'Q1']], counted: ['R1'] },
  },
  {
    name: 'verify-none',
    records: { R1 },
    input: { verify: null },
    expected: { open: false, reasons: [['verify_missing', null, null]], counted: ['R1'] },
  },
  {
    name: 'verify-observing-run',
    records: { R1 },
    input: { verify: { ...greenVerify, mode: 'observing' } },
    expected: { open: false, reasons: [['verify_observing', null, 'G']], counted: ['R1'] },
  },
  {
    name: 'verify-stale-recheck',
    records: { R1 },
    input: { verify: { ...greenVerify, recheck: { outcome: 'stale', reason: 'test_impact' } } },
    expected: { open: false, reasons: [['verify_stale', null, 'G']], counted: ['R1'] },
  },
  {
    name: 'verify-other-contract',
    records: { R1 },
    input: { verify: { ...greenVerify, contract: digestOf('other contract') } },
    expected: { open: false, reasons: [['verify_contract_mismatch', null, 'G']], counted: ['R1'] },
  },
  {
    name: 'contract-none',
    records: { R1 },
    input: { contract: contractInput(null, false) },
    expected: { open: false, reasons: [['contract_unknown', null, 'contract']], counted: ['R1'] },
  },
  {
    name: 'contract-v1',
    records: { R1 },
    input: { contract: contractInput(versionOneHead) },
    expected: { open: false, reasons: [['contract_unknown', null, 'contract']], counted: ['R1'] },
  },
  {
    name: 'contract-unauthorized',
    records: { R1 },
    input: { contract: contractInput(contractHead({ risks: [], surfaces: [] }), false) },
    expected: {
      open: false,
      reasons: [['contract_unauthorized', null, 'contract']],
      counted: ['R1'],
    },
  },
  {
    // The author's first reading also gave `role_unconfigured` for `R1`, and named the reading
    // used here as its second: a version-4 configuration requires no assignment, and "received
    // records of roles outside the required set change nothing" (the gate note) leaves only the
    // reason of the delivery.
    name: 'config-before-v5',
    config: configOf({ version: 4 }),
    records: { R1 },
    expected: { open: false, reasons: [['gate_unconfigured', null, null]], counted: [] },
  },
  {
    name: 'observing-level: the judgement does not depend on the effect level',
    config: configOf({ gateEffect: 'observing' }),
    records: { R1 },
    expected: { open: true, reasons: [], counted: ['R1'] },
  },
];

for (const row of rows) {
  test(`table: ${row.name}`, () => {
    const records = row.records ?? {};
    const labels = new Map<string, string>([
      [greenVerify.digest, 'G'],
      [contractDigest, 'contract'],
    ]);
    for (const [label, record] of Object.entries(records)) labels.set(record.digest, label);
    const received_ = Object.values(records);
    const input = deliveryOf({
      changed: ['src/a.ts', 'src/b.ts'],
      contract: contractInput(contractHead({ risks: [...(row.risks ?? [])], surfaces: [] })),
      verdicts: received_.filter(
        (entry): entry is Received<Verdict> => entry.record.kind === 'verdict',
      ),
      results: received_.filter(
        (entry): entry is Received<RoleResult> => entry.record.kind === 'role-result',
      ),
      ...row.input,
    });
    const judgement = judgeDelivery(input, row.config ?? standard);
    const label = (digest: string | null) =>
      digest === null ? null : (labels.get(digest) ?? digest);
    const reasons = judgement.reasons.map((reason) => {
      assert.equal(reason.surface, null);
      return `${reason.code}|${reason.role ?? '-'}|${label(reason.record) ?? '-'}`;
    });
    assert.deepEqual(
      [...reasons].sort(),
      row.expected.reasons
        .map(([code, role, record]) => `${code}|${role ?? '-'}|${record ?? '-'}`)
        .sort(),
    );
    assert.equal(judgement.open, row.expected.open);
    assert.deepEqual([...judgement.disclosures], [...(row.expected.disclosures ?? [])]);
    const counted = [...judgement.counted.verdicts, ...judgement.counted.results]
      .map((digest) => labels.get(digest) ?? digest)
      .sort();
    assert.deepEqual(counted, [...row.expected.counted].sort());
  });
}
