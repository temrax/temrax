// Counter-test of claim 18 and the execution rules of `executePlan` (REQ-VERIFY-007, REQ-VERIFY-011,
// REQ-VERIFY-013). The oracle is the hand-written table of expected states below. It was written
// from the contract texts alone: the README of this package ("Starting a plan", "Execution",
// "Journal", "Execution record", "Local evidence store"), the verify, claims and stack
// requirements, the verify contracts design note, record 0004, and the READMEs of the schema and
// core packages. Signatures come from those texts and from compiler messages only.
//
// The execution witness is our own fake `Slots`: every `run` of a hold is counted per command,
// independently of the journal, the records and the result the implementation reports.
//
// Where the contract is silent or allows two readings, the row says `OPEN READING` and the
// assertion accepts every reading the contract allows.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Qualification, StackAdapter, StepDraft } from '@temrax/core/evidence';
import { parseVerifyRecord, stepIdentity, type ContractHead } from '@temrax/schema/verify';
import {
  SlotRefusal,
  type Hold,
  type RunCommand,
  type RunOutcome,
  type Slots,
} from '@temrax/slots';
import {
  admitPlan,
  environmentProfileDigest,
  executePlan,
  loadJournal,
  localEvidenceStore,
  readExecutionRecord,
} from '../src/index.ts';
import { toyWorld, type ToyWorld } from './support/approved.ts';
import { buildStep, temporaryFolder, testStep, toyContract } from './support/world.ts';

// ---------------------------------------------------------------------------------------------
// Types learnt from the public signatures.

type ExecutionInput = Parameters<typeof executePlan>[0];
type Obligation = ExecutionInput['obligations'][number];
type Admitted = ExecutionInput['admission'];
type ExecutionRun = Awaited<ReturnType<typeof executePlan>>;
type Executed = Extract<ExecutionRun, { outcome: 'executed' }>;
type Refused = Extract<ExecutionRun, { outcome: 'refused' }>;
type ExecutionRecord = ReturnType<typeof readExecutionRecord>;
type ExecutionClass = ExecutionRecord['outcome'];
type HelperRecord = NonNullable<
  Extract<RunOutcome, { outcome: 'launch_failed' | 'crash_cleanup' }>['helper']
>;
type Verdict = Executed['verdict'];
type RunReason = Executed['reason'];
type Cases = { total: number; passed: number; failed: number; skipped: number };

// ---------------------------------------------------------------------------------------------
// The toy obligations. Each test step names its own report below the ignored `toy-build-output/`
// folder, so neither the report nor its folder changes the bound tree.

type Key =
  | 'build'
  | 'static'
  | 'beta'
  | 'risky'
  | 'criterion'
  | 'window'
  | 'functional'
  | 'image'
  | 'unsafe';

function toyTest(name: Key, member: string, overrides: Partial<StepDraft> = {}): StepDraft {
  return testStep(member, {
    command: { tool: 'node', args: ['--test', `--test-name-pattern=${name}`, member], cwd: '.' },
    outputs: [`toy-build-output/${name}/`],
    ...overrides,
  });
}

const drafts: Readonly<Record<Key, StepDraft>> = {
  build: buildStep(),
  static: buildStep({
    label: 'toy-lint',
    class: 'static',
    command: { tool: 'toy-lint', args: ['--check', 'toy/src/'], cwd: '.' },
    inputs: ['toy/'],
    outputs: [],
    fixed: false,
  }),
  beta: toyTest('beta', 'toy/test/beta.test.ts'),
  risky: toyTest('risky', 'toy/test/alpha.test.ts', { risks: ['toy-risk'] }),
  criterion: toyTest('criterion', 'toy/test/beta.test.ts', { criteria: ['toy-criterion'] }),
  window: toyTest('window', 'toy/test/alpha.test.ts', { needs: { window: true, capture: false } }),
  // One spec file with functional and image cases: two obligations over the same member.
  functional: toyTest('functional', 'toy/test/alpha.test.ts', { testKind: 'functional' }),
  image: toyTest('image', 'toy/test/alpha.test.ts', {
    testKind: 'image',
    needs: { window: false, capture: true },
  }),
  // A build step whose output folder holds a tracked file (`docs/toy.md`).
  unsafe: buildStep({
    command: { tool: 'toy-compiler', args: ['--emit', 'docs/'], cwd: '.' },
    outputs: ['docs/'],
  }),
};

const reportPath = (key: Key) => `toy-build-output/${key}/report.json`;

type PlanName = 'std' | 'spec' | 'risk' | 'crit' | 'static' | 'nocase' | 'unsafe';
const plans: Readonly<Record<PlanName, readonly (readonly [string, readonly Key[]])[]>> = {
  std: [
    ['toy-build', ['build']],
    ['toy-beta', ['beta']],
    ['toy-window', ['window']],
  ],
  spec: [
    ['toy-build', ['build']],
    ['toy-spec', ['functional', 'image']],
  ],
  risk: [
    ['toy-build', ['build']],
    ['toy-risky', ['risky']],
    ['toy-window', ['window']],
  ],
  crit: [
    ['toy-build', ['build']],
    ['toy-crit', ['criterion']],
    ['toy-window', ['window']],
  ],
  static: [
    ['toy-build', ['build']],
    ['toy-static', ['static']],
    ['toy-beta', ['beta']],
  ],
  nocase: [['toy-build', ['build']]],
  unsafe: [
    ['toy-unsafe', ['unsafe']],
    ['toy-beta', ['beta']],
  ],
};

// ---------------------------------------------------------------------------------------------
// What the fake slot API does on each `run` of a step, attempt by attempt (the last act repeats).

type ToyReport =
  | { readonly kind: 'cases'; readonly cases: Cases; readonly capture: boolean }
  | { readonly kind: 'refuse' }
  | { readonly kind: 'invalid' };
type Act =
  /** A confirmed end with an exit code; `report` is written by the command, `null` writes none. */
  | { readonly act: 'end'; readonly exit: number; readonly report: ToyReport | null }
  | { readonly act: 'return'; readonly outcome: RunOutcome }
  | { readonly act: 'throw'; readonly error: () => unknown; readonly helper: HelperRecord | null };

function cases(total: number, passed: number, failed: number, skipped: number, capture = false) {
  return { kind: 'cases', cases: { total, passed, failed, skipped }, capture } as const;
}
function ends(exit: number, report: ToyReport | null): Act {
  return { act: 'end', exit, report };
}
const greenRun = (capture = false) => ends(0, cases(3, 3, 0, 0, capture));
const redRun = () => ends(1, cases(3, 2, 1, 0));

const helperStartFailure: HelperRecord = {
  outcome: 'helper_start_failed',
  cause: {
    call: 'birth',
    executable: process.execPath,
    code: 'ENOENT',
    errno: -4058,
    status: null,
    signal: null,
    detail: null,
  },
  evidence: 'no_record',
  policy: null,
};
const policyBlock: HelperRecord = {
  outcome: 'policy_blocked',
  cause: {
    call: 'birth',
    executable: process.execPath,
    code: 'UNKNOWN',
    errno: -4094,
    status: null,
    signal: null,
    detail: null,
  },
  evidence: 'recorded',
  policy: {
    log: 'Microsoft-Windows-CodeIntegrity/Operational',
    event: 3077,
    record: 4711,
    time: '2026-12-04T09:00:00.000Z',
    policyName: 'Toy Policy',
    policyId: '{toy-policy}',
    status: '0xc0e90002',
  },
};
const throws = (code: SlotRefusal['code'], helper: HelperRecord | null = null): Act => ({
  act: 'throw',
  error: () => new SlotRefusal(code, helper),
  helper,
});

const qualified: Qualification = { outcome: 'qualified', reason: null };
const blockedBy = (reason: 'runner_unqualified' | 'capture_unproven' | 'window_required') =>
  ({ outcome: 'blocked', reason }) as const;

// ---------------------------------------------------------------------------------------------
// THE TABLE OF EXPECTED STATES.
//
// Per obligation: its outcome (and the allowed block reasons), how many times its command was run
// (the witness), the terminal journal entry of each start in attempt order (`end`,
// `interrupted`; an empty list means no `start` at all), the step record of each start (`passed`,
// `failed`, or `null` for none) and the allowed execution-record outcome classes of each start
// (`ended` when not given). `locked`: the hold of its command is never released and is named in
// the result's `locked`.

type Terminal = 'end' | 'interrupted';
interface Expect {
  readonly outcome: 'passed' | 'failed' | 'blocked' | 'not_run';
  /** Allowed block reasons; undefined: any reason (OPEN READING). */
  readonly reason?: readonly string[];
  readonly runs: number;
  /** Undefined: not asserted (OPEN READING). */
  readonly journal?: readonly Terminal[];
  readonly records?: readonly ('passed' | 'failed' | null)[];
  readonly classes?: readonly (readonly ExecutionClass[])[];
  readonly locked?: boolean;
}
interface Given {
  readonly script?: Readonly<Partial<Record<Key, readonly Act[]>>>;
  readonly qualification?: Readonly<Partial<Record<Key, Qualification>>>;
  /** Obligations handed over without a report source. */
  readonly noReport?: readonly Key[];
  /** A passing report from an earlier run lies at the report path before the run starts. */
  readonly staleReport?: readonly Key[];
  /** The fake slot API refuses this kind of acquisition. */
  readonly refuseAcquire?: 'exclusive';
}
interface Row {
  readonly name: string;
  readonly plan: PlanName;
  /** Tools without `toy-compiler` (the world's profile is computed from those tools). */
  readonly noCompiler?: boolean;
  readonly given?: Given;
  readonly verdict: Verdict;
  /** Allowed run reasons; more than one only for an OPEN READING. */
  readonly reason: readonly (RunReason | 'any')[];
  readonly obligations: Readonly<Partial<Record<Key, Expect>>>;
}

/** Passed on its first attempt with a step record `passed`. */
const passedOnce: Expect = { outcome: 'passed', runs: 1, journal: ['end'], records: ['passed'] };
const notRun: Expect = { outcome: 'not_run', runs: 0, journal: [], records: [] };
/**
 * A recorded completion without usable cases: blocked `no_results`, not retried (it is not red),
 * one `end` entry. "A recorded completion (a confirmed end with an exit code) gets a
 * `step-record`"; the record schema forbids a fresh `passed` test record without a report and a
 * passed case, so its step record says `failed`.
 */
const noResults: Expect = {
  outcome: 'blocked',
  reason: ['no_results'],
  runs: 1,
  journal: ['end'],
  records: ['failed'],
};
const redOnce: Expect = { outcome: 'failed', runs: 1, journal: ['end'], records: ['failed'] };
const redTwice: Expect = {
  outcome: 'failed',
  runs: 2,
  journal: ['end', 'end'],
  records: ['failed', 'failed'],
};
const neverDispatched = (reason?: readonly string[]): Expect => ({
  outcome: 'blocked',
  ...(reason === undefined ? {} : { reason }),
  runs: 0,
  journal: [],
  records: [],
});
/** A dispatch without a recorded completion: no receipt, an `interrupted` entry, never retried. */
const interrupted = (classes: readonly ExecutionClass[], locked = false): Expect => ({
  outcome: 'blocked',
  reason: ['interrupted'],
  runs: 1,
  journal: ['interrupted'],
  records: [null],
  classes: [classes],
  locked,
});

const rows: readonly Row[] = [
  // The permitted twin of every row below.
  {
    name: 'every obligation passes: green',
    plan: 'std',
    verdict: 'passed',
    reason: [null],
    obligations: { build: passedOnce, beta: passedOnce, window: passedOnce },
  },

  // Claim 18: a run with no usable result or cases cannot be green. A `no_results` block is
  // neither red evidence nor a dispatch without a recorded completion, so the run goes on and the
  // window step still runs.
  {
    name: 'claim 18: an empty report',
    plan: 'std',
    given: { script: { beta: [ends(0, cases(0, 0, 0, 0))] } },
    verdict: 'blocked',
    reason: ['no_results'],
    obligations: { build: passedOnce, beta: noResults, window: passedOnce },
  },
  {
    name: 'claim 18: a report without a passed case',
    plan: 'std',
    given: { script: { beta: [ends(0, cases(2, 0, 0, 2))] } },
    verdict: 'blocked',
    reason: ['no_results'],
    obligations: { build: passedOnce, beta: noResults, window: passedOnce },
  },
  {
    name: 'claim 18: a missing report (a stale passing report is removed before the dispatch)',
    plan: 'std',
    given: { script: { beta: [ends(0, null)] }, staleReport: ['beta'] },
    verdict: 'blocked',
    reason: ['no_results'],
    obligations: { build: passedOnce, beta: noResults, window: passedOnce },
  },
  {
    name: 'claim 18: the adapter refuses the report',
    plan: 'std',
    given: { script: { beta: [ends(0, { kind: 'refuse' })] } },
    verdict: 'blocked',
    reason: ['no_results'],
    obligations: { build: passedOnce, beta: noResults, window: passedOnce },
  },
  {
    name: 'claim 18: the adapter answer is invalid',
    plan: 'std',
    given: { script: { beta: [ends(0, { kind: 'invalid' })] } },
    verdict: 'blocked',
    reason: ['no_results'],
    obligations: { build: passedOnce, beta: noResults, window: passedOnce },
  },
  {
    // Red: failed cases. A failing test is retried once; red evidence ends the run.
    name: 'claim 18: failed cases with exit code 0',
    plan: 'std',
    given: { script: { beta: [ends(0, cases(3, 2, 1, 0))] } },
    verdict: 'failed',
    reason: ['red_evidence'],
    obligations: { build: passedOnce, beta: redTwice, window: notRun },
  },
  {
    // Red: a failing exit code, whatever the report says.
    name: 'claim 18: exit code 1 with only passed cases',
    plan: 'std',
    given: { script: { beta: [ends(1, cases(3, 3, 0, 0))] } },
    verdict: 'failed',
    reason: ['red_evidence'],
    obligations: { build: passedOnce, beta: redTwice, window: notRun },
  },
  {
    name: 'claim 18: an image and a functional obligation over one spec, each with its own evidence',
    plan: 'spec',
    verdict: 'passed',
    reason: [null],
    obligations: { build: passedOnce, functional: passedOnce, image: passedOnce },
  },
  {
    // "for an image step its own capture evidence; otherwise it is red ... or blocked
    // `no_results`". OPEN READING: `capture_unproven` would also name the cause; the sentence
    // names `no_results`, so both are accepted for the obligation, the run reason stays
    // `no_results` or `runner_unqualified`.
    name: 'claim 18: the image obligation without its own capture evidence',
    plan: 'spec',
    given: { script: { image: [ends(0, cases(2, 2, 0, 0, false))] } },
    verdict: 'blocked',
    reason: ['no_results', 'runner_unqualified'],
    obligations: {
      build: passedOnce,
      functional: passedOnce,
      image: { ...noResults, reason: ['no_results', 'capture_unproven'] },
    },
  },
  {
    // Image evidence covers only the image obligation: the functional obligation over the same
    // spec without a case of its own is not green although the image obligation captured.
    name: 'claim 18: image evidence does not cover the functional obligation',
    plan: 'spec',
    given: { script: { functional: [ends(0, cases(0, 0, 0, 0))] } },
    verdict: 'blocked',
    reason: ['no_results'],
    obligations: { build: passedOnce, functional: noResults, image: passedOnce },
  },
  {
    // "passed only when every obligation passed and at least one case passed".
    name: 'claim 18: a plan without any case',
    plan: 'nocase',
    verdict: 'blocked',
    reason: ['no_results'],
    obligations: { build: passedOnce },
  },

  // Claim 18: missing runner qualification blocks that obligation alone; it is never dispatched,
  // the others still run (see the separate case for "the plan stays as it is").
  {
    name: 'claim 18: runner_unqualified',
    plan: 'std',
    given: { qualification: { beta: blockedBy('runner_unqualified') } },
    verdict: 'blocked',
    reason: ['runner_unqualified'],
    obligations: {
      build: passedOnce,
      beta: neverDispatched(['runner_unqualified']),
      window: passedOnce,
    },
  },
  {
    // OPEN READING: the verify result has no capture reason; `runner_unqualified` is the run
    // reason of a qualification block.
    name: 'claim 18: capture_unproven',
    plan: 'spec',
    given: { qualification: { image: blockedBy('capture_unproven') } },
    verdict: 'blocked',
    reason: ['runner_unqualified'],
    obligations: {
      build: passedOnce,
      functional: passedOnce,
      image: neverDispatched(['capture_unproven']),
    },
  },
  {
    // OPEN READING: the run reason of `window_required` may be `runner_unqualified` (a
    // qualification block) or `window_missing`.
    name: 'claim 18: window_required',
    plan: 'std',
    given: { qualification: { window: blockedBy('window_required') } },
    verdict: 'blocked',
    reason: ['runner_unqualified', 'window_missing'],
    obligations: {
      build: passedOnce,
      beta: passedOnce,
      window: neverDispatched(['window_required']),
    },
  },
  {
    // "a test step without a report source (`no_results`) block[s] the same way".
    name: 'a test step without a report source blocks it alone',
    plan: 'std',
    given: { noReport: ['beta'] },
    verdict: 'blocked',
    reason: ['no_results'],
    obligations: { build: passedOnce, beta: neverDispatched(['no_results']), window: passedOnce },
  },
  {
    // OPEN READING: the verify result has no reason for an unknown tool; any block reason.
    name: 'an unknown tool blocks that obligation alone',
    plan: 'std',
    noCompiler: true,
    verdict: 'blocked',
    reason: ['any'],
    obligations: {
      build: neverDispatched(['tool_unresolved']),
      beta: passedOnce,
      window: passedOnce,
    },
  },
  {
    // OPEN READING: the verify result has no reason for an unsafe output; any block reason.
    name: 'an output folder holding tracked files blocks that obligation alone',
    plan: 'unsafe',
    verdict: 'blocked',
    reason: ['any'],
    obligations: { unsafe: neverDispatched(['output_unsafe']), beta: passedOnce },
  },

  // REQ-VERIFY-013: a failing test runs once more as attempt 2; both attempts stay in the
  // journal. Not for a step bound to a risk class or a criterion, nor for a build or static step.
  {
    name: 'retry: a failing test passes on attempt 2',
    plan: 'std',
    given: { script: { beta: [redRun(), greenRun()] } },
    verdict: 'passed',
    reason: [null],
    obligations: {
      build: passedOnce,
      beta: { outcome: 'passed', runs: 2, journal: ['end', 'end'], records: ['failed', 'passed'] },
      window: passedOnce,
    },
  },
  {
    name: 'retry: a failing test fails twice, red ends the run',
    plan: 'std',
    given: { script: { beta: [redRun(), redRun()] } },
    verdict: 'failed',
    reason: ['red_evidence'],
    obligations: { build: passedOnce, beta: redTwice, window: notRun },
  },
  {
    name: 'retry: none for a step bound to a risk class',
    plan: 'risk',
    given: { script: { risky: [redRun(), greenRun()] } },
    verdict: 'failed',
    reason: ['red_evidence'],
    obligations: { build: passedOnce, risky: redOnce, window: notRun },
  },
  {
    name: 'retry: the risk-bound twin passes',
    plan: 'risk',
    verdict: 'passed',
    reason: [null],
    obligations: { build: passedOnce, risky: passedOnce, window: passedOnce },
  },
  {
    name: 'retry: none for a step bound to a criterion',
    plan: 'crit',
    given: { script: { criterion: [redRun(), greenRun()] } },
    verdict: 'failed',
    reason: ['red_evidence'],
    obligations: { build: passedOnce, criterion: redOnce, window: notRun },
  },
  {
    name: 'retry: the criterion-bound twin passes',
    plan: 'crit',
    verdict: 'passed',
    reason: [null],
    obligations: { build: passedOnce, criterion: passedOnce, window: passedOnce },
  },
  {
    name: 'retry: none for a build step',
    plan: 'std',
    given: { script: { build: [ends(1, null), ends(0, null)] } },
    verdict: 'failed',
    reason: ['red_evidence'],
    obligations: { build: redOnce, beta: notRun, window: notRun },
  },
  {
    name: 'retry: none for a static step',
    plan: 'static',
    given: { script: { static: [ends(2, null), ends(0, null)] } },
    verdict: 'failed',
    reason: ['red_evidence'],
    obligations: { build: passedOnce, static: redOnce, beta: notRun },
  },

  // Outcome classes: a dispatch without a recorded completion gets no receipt, its journal entry
  // is `interrupted` and the run stops; a helper, supervisor or slot failure is never retried.
  {
    name: 'outcome class: a helper start failure',
    plan: 'std',
    given: { script: { beta: [throws('helper_start_failed', helperStartFailure), greenRun()] } },
    verdict: 'blocked',
    reason: ['interrupted'],
    obligations: {
      build: passedOnce,
      beta: interrupted(['helper_start_failed']),
      window: notRun,
    },
  },
  {
    // OPEN READING: a `launch_failed` run outcome carrying the helper's failure may be recorded
    // as `helper_start_failed` (the helper class with its own failure) or `launch_refused`.
    name: 'outcome class: a launch that failed on the helper',
    plan: 'std',
    given: {
      script: {
        beta: [
          {
            act: 'return',
            outcome: { outcome: 'launch_failed', cancel: null, helper: helperStartFailure },
          },
          greenRun(),
        ],
      },
    },
    verdict: 'blocked',
    reason: ['interrupted'],
    obligations: {
      build: passedOnce,
      beta: interrupted(['helper_start_failed', 'launch_refused']),
      window: notRun,
    },
  },
  {
    name: 'outcome class: a policy block',
    plan: 'std',
    given: { script: { beta: [throws('policy_blocked', policyBlock), greenRun()] } },
    verdict: 'blocked',
    reason: ['interrupted'],
    obligations: { build: passedOnce, beta: interrupted(['policy_blocked']), window: notRun },
  },
  {
    name: 'outcome class: a launch refused',
    plan: 'std',
    given: { script: { beta: [throws('cancel_requested'), greenRun()] } },
    verdict: 'blocked',
    reason: ['interrupted'],
    obligations: { build: passedOnce, beta: interrupted(['launch_refused']), window: notRun },
  },
  {
    name: 'outcome class: an unconfirmed end keeps its hold',
    plan: 'std',
    given: {
      script: {
        beta: [
          { act: 'return', outcome: { outcome: 'unconfirmed', reason: 'end_unconfirmed' } },
          greenRun(),
        ],
      },
    },
    verdict: 'blocked',
    reason: ['interrupted'],
    obligations: {
      build: passedOnce,
      beta: interrupted(['end_unconfirmed'], true),
      window: notRun,
    },
  },
  {
    // "the outcome class `ended` (with the exit code, or `null` when the supervisor confirmed the
    // end without one)"; "an end without an exit code" gets no receipt.
    name: 'outcome class: a confirmed end without an exit code',
    plan: 'std',
    given: {
      script: {
        beta: [{ act: 'return', outcome: { outcome: 'crash_cleanup', cancel: null } }, greenRun()],
      },
    },
    verdict: 'blocked',
    reason: ['interrupted'],
    obligations: { build: passedOnce, beta: interrupted(['ended']), window: notRun },
  },
  {
    // OPEN READING: the contract names no class for anything else the slot API throws; we accept
    // `launch_refused` or `end_unconfirmed` (then the hold must be locked; checked below).
    name: 'outcome class: anything else the slot API throws',
    plan: 'std',
    given: {
      script: {
        beta: [
          { act: 'throw', error: () => new Error('toy slot failure'), helper: null },
          greenRun(),
        ],
      },
    },
    verdict: 'blocked',
    reason: ['interrupted'],
    obligations: {
      build: passedOnce,
      beta: interrupted(['launch_refused', 'end_unconfirmed']),
      window: notRun,
    },
  },
  {
    // OPEN READING: the exclusive window refused by the slot API before any dispatch. Not
    // dispatched, never retried; its journal entries and block reason are not asserted, the run
    // reason may be `window_missing` or `interrupted`.
    name: 'slot failure: the exclusive window is refused',
    plan: 'std',
    given: { refuseAcquire: 'exclusive' },
    verdict: 'blocked',
    reason: ['window_missing', 'interrupted'],
    obligations: {
      build: passedOnce,
      beta: passedOnce,
      window: { outcome: 'blocked', runs: 0 },
    },
  },
];

// The start refusals: nothing is started, no journal and no record is written.
type Mutation =
  | 'missing'
  | 'duplicate'
  | 'extra'
  | 'changed'
  | 'environment'
  | 'tool'
  | 'journal_in_ignored_folder'
  | 'journal_at_root';
const refusals: readonly { name: string; mutation: Mutation; reason: Refused['reason'] }[] = [
  {
    name: 'an admitted step without obligation',
    mutation: 'missing',
    reason: 'unbound_obligations',
  },
  { name: 'an obligation given twice', mutation: 'duplicate', reason: 'unbound_obligations' },
  { name: 'an obligation that was not admitted', mutation: 'extra', reason: 'unbound_obligations' },
  { name: 'an admitted step changed', mutation: 'changed', reason: 'unbound_obligations' },
  { name: 'another environment variable', mutation: 'environment', reason: 'profile_mismatch' },
  { name: 'another tool executable', mutation: 'tool', reason: 'profile_mismatch' },
  {
    name: 'a journal folder inside the checkout (ignored)',
    mutation: 'journal_in_ignored_folder',
    reason: 'journal_inside_checkout',
  },
  {
    name: 'the checkout itself as journal folder',
    mutation: 'journal_at_root',
    reason: 'journal_inside_checkout',
  },
];

// ---------------------------------------------------------------------------------------------
// The bench: a toy world per plan with its admitted plan.

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const allTools = new Map([
  ['node', { executable: process.execPath, args: [] }],
  ['toy-compiler', { executable: process.execPath, args: [] }],
  ['toy-lint', { executable: process.execPath, args: [] }],
]);
const noCompilerTools = new Map([...allTools].filter(([name]) => name !== 'toy-compiler'));
const toyEnvironment = { TOY_LANG: 'en', TOY_MODE: 'check' };
const criterionContract: ContractHead = toyContract({
  criteria: [{ id: 'toy-criterion', tests: ['toy/test/beta.test.ts'] }],
});
const hostPseudonym = sha256('toy-host');
const helperIdentity = { path: process.execPath, sha256: sha256('toy-helper') };
const policyState =
  process.platform === 'win32'
    ? ({ smartAppControl: 'off', codeIntegrityLog: 'readable' } as const)
    : null;
const toyHost: ExecutionInput['host'] = {
  platform: process.platform,
  arch: process.arch,
  host: hostPseudonym,
  helper: () => helperIdentity,
  policy: () => policyState,
};

interface Bench {
  readonly world: ToyWorld;
  readonly admission: Admitted;
  readonly keys: readonly Key[];
  readonly ids: Readonly<Partial<Record<Key, string>>>;
  readonly keyOf: ReadonlyMap<string, Key>;
  readonly tools: ExecutionInput['tools'];
  readonly environment: Readonly<Record<string, string>>;
}

async function bench(
  t: TestContext,
  plan: PlanName,
  options: { tools?: ExecutionInput['tools']; environment?: Record<string, string> } = {},
): Promise<Bench> {
  const tools = options.tools ?? allTools;
  const environment = options.environment ?? toyEnvironment;
  const groups = plans[plan].map(([group, keys]) => ({
    group,
    steps: keys.map((key) => drafts[key]),
  }));
  const world = await toyWorld(t, {
    profile: environmentProfileDigest(environment, tools),
    groups,
    ...(plan === 'crit' ? { contract: criterionContract } : {}),
  });
  const admission = await admitPlan(world.admission());
  assert.equal(admission.outcome, 'admitted', `the toy plan ${plan} is admitted`);
  if (admission.outcome !== 'admitted') throw new Error('unreachable');
  const keys = plans[plan].flatMap(([, members]) => members);
  const ids = Object.fromEntries(keys.map((key) => [key, stepIdentity(drafts[key])]));
  const keyOf = new Map(keys.map((key) => [stepIdentity(drafts[key]), key]));
  assert.deepEqual(
    admission.steps.map((step) => step.id).sort(),
    keys.map((key) => ids[key]).sort(),
    'the approval runs every toy step',
  );
  return { world, admission, keys, ids, keyOf, tools, environment };
}

function obligationsOf(b: Bench, given: Given = {}): Obligation[] {
  return b.admission.steps.map((step) => {
    const key = b.keyOf.get(step.id)!;
    const report =
      drafts[key].class !== 'test' || given.noReport?.includes(key) === true
        ? null
        : { path: reportPath(key), stdout: false };
    return { step, qualification: given.qualification?.[key] ?? qualified, report };
  });
}

// ---------------------------------------------------------------------------------------------
// The fakes: the slot API (the execution witness) and the stack adapter.

interface RunCall {
  readonly key: Key;
  readonly attempt: number;
  readonly acquisition: string;
  readonly entry: 'load' | 'exclusive';
  readonly act: Act;
  /** SHA-256 of the report bytes the command wrote, `null` when it wrote none. */
  readonly report: string | null;
  /** The start of exactly this step was journalled, and names this hold, before the run. */
  journalled: boolean;
  acquisitionInDispatch: boolean;
}
interface Witness {
  readonly runs: Map<Key, number>;
  readonly calls: RunCall[];
  readonly acquires: {
    request: 'load' | 'exclusive';
    acquisition: string | null;
    openLoad: number;
  }[];
  readonly releases: Map<string, number>;
  readonly unknown: string[][];
  readonly adapterCalls: string[];
}

function newWitness(): Witness {
  return {
    runs: new Map(),
    calls: [],
    acquires: [],
    releases: new Map(),
    unknown: [],
    adapterCalls: [],
  };
}

function defaultAct(key: Key): Act {
  return drafts[key].class === 'test' ? greenRun(key === 'image') : ends(0, null);
}

function keyOfCommand(b: Bench, command: RunCommand): Key | null {
  const found = b.keys.filter((key) => {
    const args = drafts[key].command.args;
    const tail = command.args.slice(command.args.length - args.length);
    return args.length <= command.args.length && tail.every((arg, i) => arg === args[i]);
  });
  return found.length === 1 ? found[0]! : null;
}

interface Execution {
  readonly run: string;
  readonly journalRoot: string;
  readonly storeFolder: string;
  readonly store: ExecutionInput['store'];
  readonly witness: Witness;
}

function fakeSlots(
  b: Bench,
  execution: Omit<Execution, 'witness'>,
  witness: Witness,
  given: Given,
): Slots {
  let next = 0;
  const open = new Map<string, 'load' | 'exclusive'>();
  const read = async (digest: string) => {
    const bytes = await execution.store.get(digest);
    return bytes === null ? null : new TextDecoder().decode(bytes);
  };
  const slots: Slots = {
    async acquire(request) {
      const openLoad = [...open.values()].filter((entry) => entry === 'load').length;
      if (given.refuseAcquire === request.request) {
        witness.acquires.push({ request: request.request, acquisition: null, openLoad });
        throw new SlotRefusal('window_not_offered');
      }
      next += 1;
      const acquisition = next.toString(16).padStart(32, '0');
      const entry = request.request;
      witness.acquires.push({ request: entry, acquisition, openLoad });
      open.set(acquisition, entry);
      const hold = {
        acquisition,
        entry: (entry === 'exclusive' ? 'window' : 'load') as Hold['entry'],
        slots: entry === 'exclusive' ? [] : [1],
        deadline: Date.now() + 3_600_000,
        environment: {},
        async run(command: RunCommand): Promise<RunOutcome> {
          const key = keyOfCommand(b, command);
          if (key === null) {
            witness.unknown.push([...command.args]);
            return { outcome: 'ended', exitCode: 99, output: 'complete', cancel: null };
          }
          const attempt = (witness.runs.get(key) ?? 0) + 1;
          witness.runs.set(key, attempt);
          const script = given.script?.[key];
          const act = script?.[attempt - 1] ?? script?.at(-1) ?? defaultAct(key);
          const call: RunCall = {
            key,
            attempt,
            acquisition,
            entry,
            act,
            report: null,
            journalled: false,
            acquisitionInDispatch: false,
          };
          witness.calls.push(call);
          try {
            const journal = loadJournal(execution.journalRoot, execution.run);
            const started = journal.dispatches.filter((entry) => entry.terminal === null);
            if (started.length === 1) {
              const text = await read(started[0]!.dispatch);
              if (text !== null) {
                const dispatch = parseVerifyRecord(text, 'dispatch');
                call.journalled = dispatch.step === b.ids[key] && dispatch.attempt === attempt;
                call.acquisitionInDispatch = dispatch.acquisition === acquisition;
              }
            }
          } catch {
            call.journalled = false;
          }
          if (act.act === 'throw') throw act.error();
          if (act.act === 'return') return act.outcome;
          if (act.report !== null) {
            const bytes = JSON.stringify(act.report);
            const file = join(b.world.toy.repository, reportPath(key));
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, bytes);
            (call as { report: string | null }).report = sha256(bytes);
          }
          return { outcome: 'ended', exitCode: act.exit, output: 'complete', cancel: null };
        },
        async cancelRequested() {
          return false;
        },
        async release() {
          witness.releases.set(acquisition, (witness.releases.get(acquisition) ?? 0) + 1);
          open.delete(acquisition);
        },
      } satisfies Hold;
      return hold;
    },
    async status() {
      return { revision: 0, holds: [], waiting: [], reaped: [] };
    },
    async cancel() {
      return { outcome: 'refused', reason: 'not_held' };
    },
    async reap() {
      return { released: [], kept: [] };
    },
    async operatorRelease() {
      return { outcome: 'refused', reason: 'not_held' };
    },
  };
  return slots;
}

const fingerprint = sha256('toy-capture-environment');

function fakeAdapter(b: Bench, witness: Witness): StackAdapter {
  const refused = async (operation: string) => {
    witness.adapterCalls.push(operation);
    return { outcome: 'refused', reason: 'unsupported_operation' } as const;
  };
  return {
    describe: () => refused('describe'),
    layout: () => refused('layout'),
    affected: () => refused('affected'),
    steps: () => refused('steps'),
    inventory: () => refused('inventory'),
    async evidence(step, report) {
      witness.adapterCalls.push('evidence');
      const file = join(b.world.toy.repository, report);
      if (!existsSync(file)) return { outcome: 'refused', reason: 'tool_failed' };
      const toy = JSON.parse(readFileSync(file, 'utf8')) as ToyReport;
      if (toy.kind === 'refuse') return { outcome: 'refused', reason: 'tool_failed' };
      if (toy.kind === 'invalid') return { outcome: 'invalid', reason: 'invalid_document' };
      const files =
        toy.cases.total === 0
          ? []
          : [
              {
                path: step.members[0]!,
                testKind: step.testKind!,
                cases: toy.cases.total,
                failed: toy.cases.failed,
              },
            ];
      return {
        outcome: 'answered',
        output: {
          step: step.id,
          cases: toy.cases,
          files,
          fingerprint: toy.capture ? fingerprint : null,
          images: toy.capture
            ? [{ case: sha256(`image-case-${step.id}`), capture: sha256(`capture-${step.id}`) }]
            : [],
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Running one execution and reading what it left.

async function execute(
  t: TestContext,
  b: Bench,
  given: Given = {},
  override: Partial<ExecutionInput> = {},
): Promise<{ result: ExecutionRun } & Execution> {
  const run = randomBytes(16).toString('hex');
  const journalRoot = override.journal ?? temporaryFolder(t, 'journal');
  const storeFolder = temporaryFolder(t, 'store');
  const store = localEvidenceStore(storeFolder);
  const witness = newWitness();
  for (const key of given.staleReport ?? []) {
    const file = join(b.world.toy.repository, reportPath(key));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(cases(3, 3, 0, 0)));
  }
  const context = { run, journalRoot, storeFolder, store };
  const input: ExecutionInput = {
    run,
    admission: b.admission,
    obligations: obligationsOf(b, given),
    checkout: { repository: b.world.toy.repository, git: b.world.toy.git },
    adapter: fakeAdapter(b, witness),
    slots: fakeSlots(b, context, witness, given),
    tools: b.tools,
    environment: b.environment,
    store,
    journal: journalRoot,
    host: toyHost,
    ...override,
  };
  const result = await executePlan(input);
  return { result, ...context, witness };
}

async function readText(store: ExecutionInput['store'], digest: string): Promise<string> {
  const bytes = await store.get(digest);
  assert.notEqual(bytes, null, `the store holds ${digest}`);
  assert.equal(sha256(bytes!), digest, 'the stored bytes are named by their SHA-256');
  return new TextDecoder().decode(bytes!);
}

function storedDigests(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .map((path) => basename(path))
    .filter((name) => /^[0-9a-f]{64}$/u.test(name));
}

function assertNothingStarted(execution: Execution, journalRoot = execution.journalRoot): void {
  assert.equal(execution.witness.acquires.length, 0, 'no slot was acquired');
  assert.equal(execution.witness.calls.length, 0, 'no command was run');
  assert.equal(existsSync(join(journalRoot, execution.run)), false, 'no journal was created');
  assert.deepEqual(storedDigests(execution.storeFolder), [], 'no record was stored');
}

/** Checks one executed run against its row. */
async function assertRow(b: Bench, row: Row, execution: { result: ExecutionRun } & Execution) {
  const { result, witness, store } = execution;
  assert.deepEqual(witness.unknown, [], 'every command the core ran is a step of the plan');
  assert.equal(result.outcome, 'executed', `executed, not refused (${JSON.stringify(result)})`);
  if (result.outcome !== 'executed') return;
  assert.equal(result.verdict, row.verdict, 'verdict');
  if (!row.reason.includes('any'))
    assert.ok(row.reason.includes(result.reason), `reason ${result.reason}`);
  assert.equal(result.run, execution.run);

  // The journal, read exactly.
  const journal = loadJournal(execution.journalRoot, execution.run);
  assert.equal(journal.run, execution.run);
  assert.equal(journal.torn, false);
  assert.deepEqual(
    journal.dispatches.map((entry) => entry.sequence),
    journal.dispatches.map((_, index) => index + 1),
    'start sequences are 1, 2, 3…',
  );
  const starts: { key: Key; attempt: number; entry: (typeof journal.dispatches)[number] }[] = [];
  for (const entry of journal.dispatches) {
    const dispatch = parseVerifyRecord(await readText(store, entry.dispatch), 'dispatch');
    const key = b.keyOf.get(dispatch.step);
    assert.ok(key !== undefined, 'the dispatch names a step of the plan');
    assert.equal(dispatch.run, execution.run);
    assert.equal(dispatch.sequence, entry.sequence);
    assert.deepEqual(dispatch.binding, b.admission.binding);
    assert.equal(dispatch.approval, b.admission.approval);
    starts.push({ key, attempt: dispatch.attempt, entry });
  }

  // Every start is followed by exactly one run of its command, in order, in the hold it names;
  // the start was journalled before the command ran.
  assert.equal(starts.length, witness.calls.length, 'one start per command run');
  starts.forEach((start, index) => {
    const call = witness.calls[index]!;
    assert.equal(call.key, start.key, 'the run follows its start');
    assert.equal(call.attempt, start.attempt, 'attempt numbers count the runs of a step');
    assert.ok(call.journalled, `the start of ${call.key} was journalled before its command ran`);
    assert.ok(call.acquisitionInDispatch, `the dispatch of ${call.key} names its slot hold`);
  });

  // Order: build steps first, then static steps, then tests, window steps last.
  const rank = (key: Key) =>
    drafts[key].needs.window
      ? 3
      : drafts[key].class === 'build'
        ? 0
        : drafts[key].class === 'static'
          ? 1
          : 2;
  const ranks = witness.calls.map((call) => rank(call.key));
  assert.deepEqual(
    ranks,
    [...ranks].sort((x, y) => x - y),
    'build, static, test, window',
  );

  // Slots: the window for a step that needs it, the load hold released first; load otherwise.
  for (const call of witness.calls)
    assert.equal(
      call.entry,
      drafts[call.key].needs.window ? 'exclusive' : 'load',
      `hold of ${call.key}`,
    );
  for (const acquire of witness.acquires)
    if (acquire.request === 'exclusive')
      assert.equal(acquire.openLoad, 0, 'load hold released first');

  // Locked holds and released holds.
  const lockedKeys = b.keys.filter((key) => row.obligations[key]?.locked === true);
  const locked = [
    ...new Set(witness.calls.filter((c) => lockedKeys.includes(c.key)).map((c) => c.acquisition)),
  ];

  assert.equal(result.obligations.length, b.admission.steps.length, 'one result per obligation');
  const lockedByClass: string[] = [];
  for (const key of b.keys) {
    const expected = row.obligations[key];
    assert.ok(expected !== undefined, `the row names ${key}`);
    const got: Executed['obligations'][number] | undefined = result.obligations.find(
      (obligation) => obligation.step === b.ids[key],
    );
    assert.ok(got !== undefined, `the result names ${key}`);
    assert.equal(got.outcome, expected.outcome, `outcome of ${key}`);
    if (got.outcome === 'blocked' && expected.reason !== undefined)
      assert.ok(expected.reason.includes(got.reason), `block reason of ${key}: ${got.reason}`);
    assert.equal(witness.runs.get(key) ?? 0, expected.runs, `runs of ${key} (witness)`);

    const own = starts.filter((start) => start.key === key);
    if (expected.journal !== undefined)
      assert.deepEqual(
        own.map((start) => start.entry.terminal?.entry ?? null),
        expected.journal,
        `journal entries of ${key}`,
      );
    type Attempts = Extract<Executed['obligations'][number], { attempts: unknown }>['attempts'];
    const attempts: Attempts = got.outcome === 'not_run' ? [] : got.attempts;
    if (expected.journal !== undefined)
      assert.equal(attempts.length, own.length, `attempts of ${key} in the result`);

    for (const [index, start] of own.entries()) {
      const terminal = start.entry.terminal;
      assert.equal(start.attempt, index + 1, `attempt ${index + 1} of ${key}`);
      const call = witness.calls.find((c) => c.key === key && c.attempt === index + 1)!;
      const attempt = attempts[index];
      if (attempt !== undefined) {
        assert.equal(attempt.attempt, index + 1);
        assert.equal(attempt.dispatch, start.entry.dispatch);
      }
      if (terminal === null) {
        assert.fail(`the start of ${key} attempt ${index + 1} has a terminal entry`);
      }
      // Step record: only on `end`.
      const expectedRecord: 'passed' | 'failed' | null | undefined = expected.records?.[index];
      if (terminal.entry === 'end') {
        const record = parseVerifyRecord(await readText(store, terminal.record), 'step-record');
        if (expected.records !== undefined)
          assert.equal(record.outcome, expectedRecord, `record of ${key}`);
        assert.equal(record.run, execution.run);
        assert.equal(record.step, b.ids[key]);
        assert.equal(record.class, drafts[key].class);
        assert.equal(record.attempt, index + 1);
        assert.equal(record.origin, 'fresh');
        assert.ok(record.receipt !== null);
        assert.equal(record.receipt.dispatch, start.entry.dispatch);
        assert.equal(call.act.act, 'end', 'a receipt only for a confirmed end with an exit code');
        if (call.act.act === 'end') {
          assert.equal(record.receipt.exit, call.act.exit, `receipt exit of ${key}`);
          assert.equal(record.receipt.report, call.report, `receipt report digest of ${key}`);
          const counted = call.act.report?.kind === 'cases' ? call.act.report.cases : null;
          assert.deepEqual(record.receipt.cases, counted, `receipt cases of ${key}`);
        }
        if (attempt !== undefined) assert.equal(attempt.record, terminal.record);
      } else {
        assert.equal(expectedRecord ?? null, null, `no step record of ${key}`);
        if (attempt !== undefined) assert.equal(attempt.record, null);
      }
      // Execution record of every dispatch.
      const executionRecord = readExecutionRecord(await readText(store, terminal.execution));
      if (attempt !== undefined) {
        assert.equal(attempt.execution, terminal.execution);
        assert.equal(attempt.outcome, executionRecord.outcome);
      }
      const classes: readonly ExecutionClass[] = expected.classes?.[index] ?? ['ended'];
      assert.ok(
        classes.includes(executionRecord.outcome),
        `class of ${key}: ${executionRecord.outcome}`,
      );
      assert.equal(executionRecord.dispatch, start.entry.dispatch);
      assert.equal(
        executionRecord.jobDirectory,
        executionRecord.outcome === 'end_unconfirmed' ? 'locked' : 'free',
        'the job directory is locked exactly for an unconfirmed end',
      );
      // Only an OPEN READING row (more than one allowed class) may lock without the table's flag.
      if (executionRecord.outcome === 'end_unconfirmed' && classes.length > 1)
        lockedByClass.push(call.acquisition);
      assert.deepEqual(executionRecord.environment, {
        platform: process.platform,
        arch: process.arch,
        host: hostPseudonym,
        helper: helperIdentity,
        policy: policyState,
      });
      if (executionRecord.outcome === 'ended') {
        assert.equal(executionRecord.exit, call.act.act === 'end' ? call.act.exit : null);
        assert.equal(executionRecord.tree, 'intact');
        if (call.act.act === 'end') assert.equal(executionRecord.failure, null);
      } else {
        assert.equal(executionRecord.exit, null, 'no exit code without an end');
      }
      if (
        executionRecord.outcome === 'helper_start_failed' ||
        executionRecord.outcome === 'policy_blocked'
      ) {
        const helper =
          call.act.act === 'throw'
            ? call.act.helper
            : call.act.act === 'return' && 'helper' in call.act.outcome
              ? (call.act.outcome.helper ?? null)
              : null;
        assert.deepEqual(executionRecord.failure, helper, 'the helper failure as reported');
      }
      if (
        call.act.act === 'throw' &&
        call.act.helper === null &&
        executionRecord.outcome === 'launch_refused'
      )
        assert.equal(executionRecord.failure, null);
    }
    // A passed test obligation carries the cases its last attempt's report showed.
    if (got.outcome === 'passed' && drafts[key].class === 'test') {
      const last = witness.calls.filter((c) => c.key === key).at(-1)!;
      if (last.act.act === 'end' && last.act.report?.kind === 'cases')
        assert.deepEqual(got.cases, last.act.report.cases, `cases of ${key}`);
    }
  }

  // Holds: an unconfirmed end keeps its hold, named in `locked`; every other hold is released.
  const expectLocked = [...new Set([...locked, ...lockedByClass])].sort();
  assert.deepEqual([...result.locked].sort(), expectLocked, 'locked holds');
  for (const acquire of witness.acquires) {
    if (acquire.acquisition === null) continue;
    const released = witness.releases.get(acquire.acquisition) ?? 0;
    if (expectLocked.includes(acquire.acquisition))
      assert.equal(released, 0, 'a locked hold is never released');
    else assert.equal(released, 1, 'a hold without an unconfirmed end is released once');
  }
}

// ---------------------------------------------------------------------------------------------
// The cases.

const rowsOf = (plan: PlanName, noCompiler = false) =>
  rows.filter((row) => row.plan === plan && (row.noCompiler ?? false) === noCompiler);

for (const plan of Object.keys(plans) as PlanName[]) {
  if (rowsOf(plan).length === 0) continue;
  test(`executePlan over the ${plan} plan`, async (t) => {
    const b = await bench(t, plan);
    for (const row of rowsOf(plan)) {
      await t.test(row.name, async (s) => {
        await assertRow(b, row, await execute(s, b, row.given));
      });
    }
  });
}

test('executePlan with a tool the profile does not resolve', async (t) => {
  const b = await bench(t, 'std', { tools: noCompilerTools });
  for (const row of rowsOf('std', true)) {
    await t.test(row.name, async (s) => {
      await assertRow(b, row, await execute(s, b, row.given));
    });
  }
});

test('claim 18: an unqualified runner keeps the plan, which then runs green', async (t) => {
  const b = await bench(t, 'std');
  const before = structuredClone(b.admission);
  const row = rows.find((r) => r.name === 'claim 18: runner_unqualified')!;
  await assertRow(b, row, await execute(t, b, row.given));
  assert.deepEqual(b.admission, before, 'the admission is unchanged');
  const again = await admitPlan(b.world.admission());
  assert.deepEqual(again, before, 'the same plan is admitted again');
  await assertRow(b, rows[0]!, await execute(t, b));
});

test('start refusals start nothing, journal included', async (t) => {
  const b = await bench(t, 'std');
  const base = obligationsOf(b);
  const other = temporaryFolder(t, 'other-tool');
  const otherExecutable = join(other, 'toy-tool.exe');
  writeFileSync(otherExecutable, 'not the profiled tool\n');
  const extraStep = { id: stepIdentity(drafts.risky), ...drafts.risky };
  for (const refusal of refusals) {
    await t.test(refusal.name, async (s) => {
      let override: Partial<ExecutionInput> = {};
      let journalRoot: string | undefined;
      switch (refusal.mutation) {
        case 'missing':
          override = { obligations: base.slice(1) };
          break;
        case 'duplicate':
          override = { obligations: [...base, base[0]!] };
          break;
        case 'extra':
          override = {
            obligations: [...base, { step: extraStep, qualification: qualified, report: null }],
          };
          break;
        case 'changed':
          override = {
            obligations: base.map((o, i) =>
              i === 0
                ? { ...o, step: { ...o.step, command: { ...o.step.command, args: ['--changed'] } } }
                : o,
            ),
          };
          break;
        case 'environment':
          override = { environment: { ...toyEnvironment, TOY_EXTRA: 'x' } };
          break;
        case 'tool':
          override = {
            tools: new Map([...allTools, ['node', { executable: otherExecutable, args: [] }]]),
          };
          break;
        case 'journal_in_ignored_folder':
          journalRoot = join(b.world.toy.repository, 'toy-build-output', 'journals');
          mkdirSync(journalRoot, { recursive: true });
          override = { journal: journalRoot };
          break;
        case 'journal_at_root':
          journalRoot = b.world.toy.repository;
          override = { journal: journalRoot };
          break;
      }
      const execution = await execute(s, b, {}, override);
      assert.deepEqual(execution.result, { outcome: 'refused', reason: refusal.reason });
      assertNothingStarted(execution, journalRoot);
    });
  }
  await t.test('twin: exactly the admitted obligations start', async (s) => {
    await assertRow(b, rows[0]!, await execute(s, b, {}, { obligations: base }));
  });
  // OPEN READING: "exactly the admitted steps (each once and unchanged)" says nothing of order.
  await t.test('twin: the admitted obligations in another order start', async (s) => {
    await assertRow(b, rows[0]!, await execute(s, b, {}, { obligations: [...base].reverse() }));
  });
});

test('start refusal: an empty environment never gives the profile', async (t) => {
  const b = await bench(t, 'std', { environment: {} });
  const execution = await execute(t, b);
  assert.deepEqual(execution.result, { outcome: 'refused', reason: 'profile_mismatch' });
  assertNothingStarted(execution);
});

test('start refusal: the checkout no longer holds the bound tree', async (t) => {
  const b = await bench(t, 'std');
  const file = join(b.world.toy.repository, 'docs', 'toy.md');
  const original = readFileSync(file);
  await t.test('a tracked file changed', async (s) => {
    writeFileSync(file, Buffer.concat([original, Buffer.from('Changed.\n')]));
    const execution = await execute(s, b);
    writeFileSync(file, original);
    assert.deepEqual(execution.result, { outcome: 'refused', reason: 'tree_changed' });
    assertNothingStarted(execution);
  });
  await t.test('twin: the bound tree restored starts', async (s) => {
    await assertRow(b, rows[0]!, await execute(s, b));
  });
  await t.test('the head moved', async (s) => {
    b.world.toy.commit({ 'docs/later.md': 'Later.\n' }, 'Toy later');
    const execution = await execute(s, b);
    assert.deepEqual(execution.result, { outcome: 'refused', reason: 'tree_changed' });
    assertNothingStarted(execution);
  });
});
