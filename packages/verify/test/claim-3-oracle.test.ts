// Counter-test of claim 3 (evidence reuse only for identical effective inputs), written from the
// contract texts alone: the requirements and claims tables, records 0004 and 0008, the verify
// contracts note, the glossary and the README sections on starting a plan, execution, journal,
// execution record, reuse, known-failing steps and the local evidence store. The execution witness
// is a fake slot API whose holds record every `run` call; it is independent of journals and records.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  admitPlan,
  environmentProfileDigest,
  executePlan,
  loadJournal,
  localEvidenceStore,
  planBinding,
  planScaffold,
  readCanonicalRecord,
  readExecutionRecord,
  type AdapterGroup,
  type StepDraft,
} from '../src/index.ts';
import { decisions, toyWorld, type ToyWorld } from './support/approved.ts';
import { buildStep, temporaryFolder, testStep, toyContract, toyFiles } from './support/world.ts';

type ExecutionInput = Parameters<typeof executePlan>[0];
type ExecutionResult = Awaited<ReturnType<typeof executePlan>>;
type Executed = Extract<ExecutionResult, { outcome: 'executed' }>;
type Admitted = ExecutionInput['admission'];
type StepBody = Admitted['steps'][number];
type Slots = ExecutionInput['slots'];
type Hold = Awaited<ReturnType<Slots['acquire']>>;
type RunOutcome = Awaited<ReturnType<Hold['run']>>;
type StackAdapter = ExecutionInput['adapter'];
type EvidenceAnswer = Extract<
  Awaited<ReturnType<StackAdapter['evidence']>>,
  { outcome: 'answered' }
>['output'];
type ReuseState = Executed['reuse']['state'];
type ReuseReason = Executed['reuse']['fresh'][number]['reason'];
type Grant = NonNullable<NonNullable<ExecutionInput['reuse']>['grant']>;
type Records = NonNullable<ExecutionInput['records']>;
type BasePlan = Records['basePlan'];
type Inventory = ToyWorld['inventory'];
type Scaffold = ToyWorld['scaffold'];

// ---------------------------------------------------------------------------------------------
// Expected states, written from the contract before the first run.
//
// Each row is one run of a scenario. Obligations: `build` (fixed build step, input scope the whole
// repository, outputs in the ignored folder), `alpha` and `beta` (unit tests of one member each,
// input scope their source and test file), and per scenario `only` (another unit test of the beta
// member: overlaps beta), `integration` (an integration test of the beta member: same member,
// other test kind, no overlap), `pair` (same name and command as beta, members alpha and beta),
// `renamed` (beta under another display name: same identity) and `scopeless` (a unit test of the
// alpha member with an empty input list).
//
// The contract as the README states it after review round 1. The effective inputs bind the bound
// tree's object ID (a step without a declared scope binds the same), the scope's tracked entries,
// and every untracked file, ignored or not, by content (a link by its target) except the step's own
// outputs and the run's reports; a report counts by the digest its obligation recorded in this run,
// and a link out of the checkout leaves the inputs unbound (`inputs_unbound`). The refusal order is
// `step_changed`, `adapter_changed`, `incomplete_receipt` (execution record version 2 with the inputs
// before and after the command equal to the dispatch's), `other_host`, `binding_changed`,
// `inputs_changed`, `not_ancestor`, `outputs_changed`, `newer_failure`. Journals are read again for
// every decision; anything unreadable, a torn last line included, runs the obligation fresh with
// `journal_unreadable`. Each run writes a reuse list; a resume takes the named run's own fresh
// results and the originals its reuse list names.
//
// Reports of the run are inputs of later steps, so a test report here depends only on the step and
// its outcome (the same bytes in every run): which test ran first then changes no input digest, as
// long as the same tests passed before it. Where a scenario needs one report to differ from every
// earlier one, the run gives a salt, and the scenario holds a single test so no other step reads it.
//
//   reused(X)    taken over from run X of the same scenario, no command start for it
//   fresh(r)     runs fresh; under `granted` or `journal_unreadable`, `reuse.fresh` names reason r
//                (the newest candidate's refusal, `no_original`, or `journal_unreadable`)
//   fresh()      runs fresh; the contract names no reason outside a grant
//   blocked      never dispatched (runner unqualified)
//   starts       real command starts the witness records in that run (a retry is a second start)
//   moved        obligations whose command changes their own inputs while it runs
//
// Every fresh attempt that ended must have an execution record of version 2 whose inputs before
// the command equal its dispatch's effective inputs, and after it equal them too unless moved.
// Runs without a covering grant (`not_requested`, `tier_unqualified`) prepare later runs or are the
// refusals of the grant pairs. A run that excludes a group by approval lists only what it runs.
// ---------------------------------------------------------------------------------------------
type Expected =
  | { readonly kind: 'reused'; readonly from: string }
  | { readonly kind: 'fresh'; readonly reason: ReuseReason | null }
  | { readonly kind: 'blocked' };
interface Row {
  readonly state: ReuseState | 'unbound_records';
  readonly obligations: Readonly<Record<string, Expected>>;
  readonly starts: number;
  readonly verdict: Executed['verdict'] | null;
  readonly moved: readonly string[];
}
const reused = (from: string): Expected => ({ kind: 'reused', from });
const fresh = (reason: ReuseReason | null = null): Expected => ({ kind: 'fresh', reason });
const blocked: Expected = { kind: 'blocked' };
const all = (expected: Expected) => ({ build: expected, alpha: expected, beta: expected });
const all4 = (expected: Expected) => ({ ...all(expected), scopeless: expected });
const row = (
  state: Row['state'],
  obligations: Row['obligations'],
  starts: number,
  verdict: Row['verdict'],
  moved: readonly string[] = [],
): Row => ({ state, obligations, starts, verdict, moved });
const refused: Row = row('unbound_records', {}, 0, null);

const table: Readonly<Record<string, Row>> = {
  // Grant states (record 0004 decision 8, REQ-STACK-003). Every run before the twin is fresh and
  // passes; the twin takes the newest fresh run as original, and a reused result is no original.
  'grant/A': row('not_requested', all(fresh()), 3, 'passed'),
  'grant/absent': row('not_requested', all(fresh()), 3, 'passed'),
  'grant/null': row('tier_unqualified', all(fresh()), 3, 'passed'),
  'grant/adapter': row('tier_unqualified', all(fresh()), 3, 'passed'),
  'grant/version': row('tier_unqualified', all(fresh()), 3, 'passed'),
  'grant/upper-case': row('tier_unqualified', all(fresh()), 3, 'passed'),
  'grant/short': row('tier_unqualified', all(fresh()), 3, 'passed'),
  'grant/not-hex': row('tier_unqualified', all(fresh()), 3, 'passed'),
  'grant/resume': row('tier_unqualified', all(fresh()), 3, 'passed'),
  'grant/twin': row('granted', all(reused('resume')), 0, 'passed'),
  'grant/again': row('granted', all(reused('resume')), 0, 'passed'),

  // One byte changed and committed; the new head is admitted. Rule 4 binds the bound tree's object
  // ID whatever the declared scope, so a byte outside every scope (documentation, a tracked shared
  // runner configuration) refuses every original, the scopeless step included; the twin at the
  // unchanged head takes them over. The flip makes beta fail on its new input (the other tests
  // excluded by approval): reuse would hide it.
  'bytes/A': row('not_requested', all4(fresh()), 4, 'passed'),
  'bytes/outside': row('granted', all4(fresh('inputs_changed')), 4, 'passed'),
  'bytes/outside-twin': row('granted', all4(reused('outside')), 0, 'passed'),
  'bytes/config': row('granted', all4(fresh('inputs_changed')), 4, 'passed'),
  'bytes/config-twin': row('granted', all4(reused('config')), 0, 'passed'),
  'bytes/inside': row('granted', all4(fresh('inputs_changed')), 4, 'passed'),
  'bytes/flip': row(
    'granted',
    { build: fresh('inputs_changed'), beta: fresh('inputs_changed') },
    3,
    'failed',
  ),

  // Untracked files (here ignored ones) are inputs of every step but the one whose own outputs they
  // are. The build's own output, absent at its first dispatch and written by its run, refuses
  // nothing; a fresh build that rewrites it identically leaves the tests' originals standing. A
  // changed ignored file nobody wrote refuses every original; the build's output changed while the
  // build cannot run (runner unqualified, so nothing rewrites it) refuses the tests. Last, an ignored
  // link that leads out of the checkout leaves every step's inputs unbound.
  'ignored/A': row('not_requested', all(fresh()), 3, 'passed'),
  'ignored/own-output': row('granted', all(reused('A')), 0, 'passed'),
  'ignored/rewritten': row(
    'granted',
    { build: fresh('incomplete_receipt'), alpha: reused('A'), beta: reused('A') },
    1,
    'passed',
  ),
  'ignored/vendor-changed': row('granted', all(fresh('inputs_changed')), 3, 'passed'),
  'ignored/vendor-twin': row('granted', all(reused('vendor-changed')), 0, 'passed'),
  'ignored/other-output': row(
    'granted',
    { build: blocked, alpha: fresh('inputs_changed'), beta: fresh('inputs_changed') },
    2,
    'blocked',
  ),
  'ignored/link-out': row('granted', all(fresh('inputs_unbound')), 3, 'passed'),

  // Inputs that move while the command runs (build and alpha only): alpha writes an ignored cache
  // file during its run, so its execution record's inputs after the command differ from before and
  // it is never an original; the cache also appeared after the build's dispatch. The rerun writes
  // the same bytes again, its inputs stay put, and the twin takes both over.
  'during/A': row('not_requested', { build: fresh(), alpha: fresh() }, 2, 'passed', ['alpha']),
  'during/after': row(
    'granted',
    { build: fresh('inputs_changed'), alpha: fresh('incomplete_receipt') },
    2,
    'passed',
  ),
  'during/twin': row('granted', { build: reused('after'), alpha: reused('after') }, 0, 'passed'),

  // A newer failure (red, then a launch failure) of the same obligation, and a newer pass.
  'same/A': row('not_requested', all(fresh()), 3, 'passed'),
  'same/red': row('not_requested', { build: fresh(), beta: fresh() }, 3, 'failed'),
  'same/after-red': row(
    'granted',
    { build: reused('red'), alpha: reused('A'), beta: fresh('newer_failure') },
    1,
    'passed',
  ),
  'same/launch': row('not_requested', { build: fresh(), beta: fresh() }, 2, 'blocked'),
  'same/after-launch': row(
    'granted',
    { build: reused('launch'), alpha: reused('A'), beta: fresh('newer_failure') },
    1,
    'passed',
  ),
  'same/pass': row('not_requested', all(fresh()), 3, 'passed'),
  'same/after-pass': row('granted', all(reused('pass')), 0, 'passed'),

  // A newer pass, then a newer failure, of another obligation over the same test (same runner and
  // test kind). The newer pass: `only` alone runs fresh (its stored report removed) in a full run
  // that takes beta over, so beta's original stays the first run's while a newer overlapping
  // dispatch passed. Every run is a full run, so each test sees the same reports before it.
  'overlap/A': row('not_requested', { ...all(fresh()), only: fresh() }, 4, 'passed'),
  'overlap/pass': row(
    'granted',
    {
      build: reused('A'),
      alpha: reused('A'),
      beta: reused('A'),
      only: fresh('incomplete_receipt'),
    },
    1,
    'passed',
  ),
  'overlap/after-pass': row(
    'granted',
    { build: reused('A'), alpha: reused('A'), beta: reused('A'), only: reused('pass') },
    0,
    'passed',
  ),
  'overlap/red': row('not_requested', { build: fresh(), only: fresh() }, 3, 'failed'),
  'overlap/after-red': row(
    'granted',
    {
      build: reused('red'),
      alpha: reused('A'),
      beta: fresh('newer_failure'),
      only: fresh('newer_failure'),
    },
    2,
    'passed',
  ),

  // A failure of a step of another test kind over the same member does not overlap.
  'kind/A': row('not_requested', { ...all(fresh()), integration: fresh() }, 4, 'passed'),
  'kind/red': row('not_requested', { build: fresh(), integration: fresh() }, 3, 'failed'),
  'kind/after-red': row(
    'granted',
    {
      build: reused('red'),
      alpha: reused('A'),
      beta: reused('A'),
      integration: fresh('newer_failure'),
    },
    1,
    'passed',
  ),

  // A retried original: a pass on attempt 2 is no candidate, and its failed attempt 1 is a newer
  // failure for an earlier first-attempt pass.
  'retry/A': row('not_requested', all(fresh()), 4, 'passed'),
  'retry/first': row(
    'granted',
    { build: reused('A'), alpha: reused('A'), beta: fresh('no_original') },
    1,
    'passed',
  ),
  'retry/again': row('not_requested', all(fresh()), 4, 'passed'),
  'retry/after-retry': row(
    'granted',
    { build: reused('again'), alpha: reused('again'), beta: fresh('newer_failure') },
    1,
    'passed',
  ),
  'retry/twin': row(
    'granted',
    { build: reused('again'), alpha: reused('again'), beta: reused('after-retry') },
    0,
    'passed',
  ),

  // An incomplete receipt (build and beta only, alpha excluded by approval): beta's stored report
  // removed (the fresh rerun stores the same bytes again), then altered (the store never writes
  // over it, so the rerun gives a salted report), then the build's outputs manifest removed; then
  // a record a journal names removed (the journals cannot be read).
  'receipt/A': row('not_requested', { build: fresh(), beta: fresh() }, 2, 'passed'),
  'receipt/report-removed': row(
    'granted',
    { build: reused('A'), beta: fresh('incomplete_receipt') },
    1,
    'passed',
  ),
  'receipt/report-altered': row(
    'granted',
    { build: reused('A'), beta: fresh('incomplete_receipt') },
    1,
    'passed',
  ),
  'receipt/manifest-removed': row(
    'granted',
    { build: fresh('incomplete_receipt'), beta: reused('report-altered') },
    1,
    'passed',
  ),
  'receipt/twin': row(
    'granted',
    { build: reused('manifest-removed'), beta: reused('report-altered') },
    0,
    'passed',
  ),
  'receipt/record-removed': row(
    'journal_unreadable',
    { build: fresh('journal_unreadable'), beta: fresh('journal_unreadable') },
    2,
    'passed',
  ),

  // Plan changes on one head (build and the beta group only, alpha excluded by approval). Beta's
  // name and command with other members is another obligation (`no_original`); beta under another
  // label is the same one and is taken over. The same plan under adapter version 2, with a grant of
  // version 2, refuses originals of version 1 (`adapter_changed`); its twin takes them over. Beta
  // with the same identity but a risk class differs in a field other than the label
  // (`step_changed`).
  'name/A': row('not_requested', { build: fresh(), beta: fresh() }, 2, 'passed'),
  'name/members': row('granted', { build: reused('A'), pair: fresh('no_original') }, 1, 'passed'),
  'name/label': row('granted', { build: reused('A'), renamed: reused('A') }, 0, 'passed'),
  'name/adapter': row(
    'granted',
    { build: fresh('adapter_changed'), beta: fresh('adapter_changed') },
    2,
    'passed',
  ),
  'name/adapter-twin': row(
    'granted',
    { build: reused('adapter'), beta: reused('adapter') },
    0,
    'passed',
  ),
  'name/risk': row(
    'granted',
    { build: reused('adapter'), risky: fresh('step_changed') },
    1,
    'passed',
  ),

  // Another host: another pseudonym, then the first host back (the newer foreign results are
  // skipped), then the first pseudonym with another architecture.
  'host/A': row('not_requested', all(fresh()), 3, 'passed'),
  'host/other': row('granted', all(fresh('other_host')), 3, 'passed'),
  'host/back': row('granted', all(reused('A')), 0, 'passed'),
  'host/arch': row('granted', all(fresh('other_host')), 3, 'passed'),

  // The build's outputs on disk: altered, removed, a file added; the twin leaves them.
  // OPEN READING: the build's outputs are untracked files and so inputs of alpha and beta. The
  // contract judges each obligation after "the bound state is checked" and reads the journals
  // "again for every decision"; I read the judgement as made at the obligation's turn, after the
  // fresh build (build steps first) has rewritten its outputs identically, so the tests' originals
  // stand. A judgement of every obligation before the first dispatch would refuse them with
  // `inputs_changed`.
  'outputs/A': row('not_requested', all(fresh()), 3, 'passed'),
  'outputs/altered': row(
    'granted',
    { build: fresh('outputs_changed'), alpha: reused('A'), beta: reused('A') },
    1,
    'passed',
  ),
  'outputs/removed': row(
    'granted',
    { build: fresh('outputs_changed'), alpha: reused('A'), beta: reused('A') },
    1,
    'passed',
  ),
  'outputs/added': row(
    'granted',
    { build: fresh('outputs_changed'), alpha: reused('A'), beta: reused('A') },
    1,
    'passed',
  ),
  'outputs/twin': row(
    'granted',
    { build: reused('added'), alpha: reused('A'), beta: reused('A') },
    0,
    'passed',
  ),

  // A resume limited to a named run (build and beta only, alpha excluded by approval): the run that
  // never dispatched beta has no original for it, although an earlier run has one; a resume of that
  // earlier run takes everything from it; a resume of a run that only took results over finds them
  // through its reuse list (the originals keep their own run); without a resume the newest fresh
  // results stand. Last, that reuse list made unreadable gives the resume none of its originals.
  // OPEN READING: the README says an unreadable reuse list "gives it none of those originals", not
  // that it makes anything `journal_unreadable`; with no other candidate the reason is `no_original`.
  'resume/A': row('not_requested', { build: fresh(), beta: fresh() }, 2, 'passed'),
  'resume/blocked': row('not_requested', { build: fresh(), beta: blocked }, 1, 'blocked'),
  'resume/named': row(
    'granted',
    { build: reused('blocked'), beta: fresh('no_original') },
    1,
    'passed',
  ),
  'resume/first': row('granted', { build: reused('A'), beta: reused('A') }, 0, 'passed'),
  'resume/of-reuser': row('granted', { build: reused('A'), beta: reused('A') }, 0, 'passed'),
  'resume/open': row('granted', { build: reused('blocked'), beta: reused('named') }, 0, 'passed'),
  'resume/broken-list': row(
    'granted',
    { build: fresh('no_original'), beta: fresh('no_original') },
    2,
    'passed',
  ),

  // Records whose digests are not the binding's, and reuse without records: refused before
  // anything starts, the journal included.
  'records/A': row('not_requested', all(fresh()), 3, 'passed'),
  'records/contract': refused,
  'records/plan': refused,
  'records/missing': refused,
  'records/twin': row('granted', all(reused('A')), 0, 'passed'),

  // Ancestry: a sibling head with the same tree (inputs identical, ancestry not established).
  'ancestry/A': row('not_requested', all(fresh()), 3, 'passed'),
  'ancestry/sibling': row('granted', all(fresh('not_ancestor')), 3, 'passed'),
  'ancestry/twin': row('granted', all(reused('sibling')), 0, 'passed'),

  // Another environment profile: the binding names another profile. Then one byte moves the head
  // under the second profile: the newest candidate is refused `inputs_changed`, the oldest
  // `binding_changed`, and `reuse.fresh` names the newest candidate's refusal.
  'profile/A': row('not_requested', all(fresh()), 3, 'passed'),
  'profile/other': row('granted', all(fresh('binding_changed')), 3, 'passed'),
  'profile/twin': row('granted', all(reused('other')), 0, 'passed'),
  'profile/moved': row('granted', all(fresh('inputs_changed')), 3, 'passed'),

  // Journals: intact, the twin takes everything over; a last line without its line end ("it may
  // have been a start") and then a whole line that is no entry each make every obligation run fresh
  // with `journal_unreadable`, which `reuse.state` reports since it holds at the start.
  'journal/A': row('not_requested', all(fresh()), 3, 'passed'),
  'journal/intact': row('granted', all(reused('A')), 0, 'passed'),
  'journal/torn': row('journal_unreadable', all(fresh('journal_unreadable')), 3, 'passed'),
  'journal/broken': row('journal_unreadable', all(fresh('journal_unreadable')), 3, 'passed'),
};
// OPEN READING (order): the contract orders build, static, test and window steps but not the steps
// of one class. No row depends on it: a run that ends on red evidence excludes the other test
// groups by approval, and test reports are the same bytes in every run (see above), so a test sees
// the same reports before it in its original run and in the run that takes it over.
// OPEN READING (fresh list): outside a grant or unreadable journals the contract names no
// `reuse.fresh` content; the rows assert it only there, where it names exactly the fresh
// obligations with their reasons.

// ---------------------------------------------------------------------------------------------
// The toy obligations.
// ---------------------------------------------------------------------------------------------
const alphaMember = 'toy/test/alpha.test.ts';
const betaMember = 'toy/test/beta.test.ts';
const alphaInputs = ['toy/src/alpha.ts', alphaMember];
const betaInputs = ['toy/src/beta.ts', betaMember];
const outputsFolder = 'toy-build-output/build';
const drafts: Readonly<Record<string, StepDraft>> = {
  build: buildStep({ outputs: [`${outputsFolder}/`] }),
  alpha: testStep(alphaMember, { inputs: alphaInputs }),
  beta: testStep(betaMember, { inputs: betaInputs }),
  only: testStep(betaMember, {
    label: 'toy-beta-only',
    command: { tool: 'node', args: ['--test', '--test-only', betaMember], cwd: '.' },
    inputs: betaInputs,
  }),
  integration: testStep(betaMember, {
    label: 'toy-beta-integration',
    testKind: 'integration',
    command: { tool: 'node', args: ['--test', '--test-concurrency=1', betaMember], cwd: '.' },
    inputs: betaInputs,
  }),
  pair: testStep(betaMember, { members: [alphaMember, betaMember], inputs: betaInputs }),
  renamed: testStep(betaMember, { label: 'toy-beta-renamed', inputs: betaInputs }),
  scopeless: testStep(alphaMember, {
    label: 'toy-alpha-scopeless',
    command: { tool: 'node', args: ['--test', '--test-reporter=tap', alphaMember], cwd: '.' },
    inputs: [],
  }),
  // Beta's identity with a risk class: the same obligation by identity, another in its fields.
  risky: testStep(betaMember, { inputs: betaInputs, risks: ['toy-risk'] }),
};
const identityOf = (step: StepDraft | StepBody) =>
  JSON.stringify([
    step.class,
    step.testKind,
    step.runner,
    step.members,
    step.command.tool,
    step.command.args,
    step.command.cwd,
    step.inputs,
    step.outputs,
    step.resources,
  ]);
const draft = (name: string): StepDraft => {
  const found = drafts[name];
  assert.ok(found, `no draft named ${name}`);
  return found;
};
function groupsOf(beta: string, ...extra: string[]): AdapterGroup[] {
  return [
    { group: 'toy-build', steps: [draft('build')] },
    { group: 'toy-alpha', steps: [draft('alpha')] },
    { group: 'toy-beta', steps: [draft(beta)] },
    ...extra.map((name) => ({ group: `toy-${name}`, steps: [draft(name)] })),
  ];
}

// ---------------------------------------------------------------------------------------------
// Witness, fake slots, fake adapter, clock.
// ---------------------------------------------------------------------------------------------
/** `touch`: the command writes an ignored cache file while it runs, then passes. */
type Action = 'pass' | 'fail' | 'launch_failed' | 'touch';
/** The first draft of an identity names its report, so a relabelled step writes the same path. */
const reportName = (step: StepBody) =>
  Object.keys(drafts).find((name) => identityOf(draft(name)) === identityOf(step)) ?? 'unknown';
const cacheFile = 'toy-build-output/cache/state.json';
interface Start {
  readonly run: string;
  readonly name: string;
  readonly attempt: number;
}
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
let runCounter = 0;
let acquisitionCounter = 0;
const nextRun = () => (0x7c00 + ++runCounter).toString(16).padStart(32, '0');
const nextAcquisition = () => (0x5a00 + ++acquisitionCounter).toString(16).padStart(32, '0');
const deadline = Date.parse('2099-01-01T00:00:00Z');
const hosts = {
  one: { platform: process.platform, arch: process.arch, host: sha256('toy-host-one') },
  two: { platform: process.platform, arch: process.arch, host: sha256('toy-host-two') },
  arch: {
    platform: process.platform,
    arch: process.arch === 'arm64' ? 'x64' : 'arm64',
    host: sha256('toy-host-one'),
  },
} as const;
const environments = {
  one: { TOY_LEVEL: 'one' },
  two: { TOY_LEVEL: 'two' },
} as const;

interface RunEntry {
  readonly id: string;
  readonly admission: Admitted;
  result: ExecutionResult | null;
}
interface RunOptions {
  readonly reuse?: { readonly grant: Grant | null; readonly resume: string | null };
  /** `none` leaves records out; else they replace the plan's own. */
  readonly records?: 'none' | Records;
  readonly script?: Readonly<Record<string, readonly Action[]>>;
  readonly unqualified?: readonly string[];
  readonly host?: keyof typeof hosts;
  readonly environment?: keyof typeof environments;
  /** Makes this run's test reports differ from every other run's. */
  readonly salt?: string;
}

interface Scenario {
  readonly world: ToyWorld;
  readonly runs: Map<string, RunEntry>;
  readonly starts: Start[];
  readonly grant: Grant;
  readonly storeFolder: string;
  readonly journalRoot: string;
  readonly store: ExecutionInput['store'];
  names: string[];
  current: {
    plan: BasePlan;
    inventory: Inventory;
    scaffold: Scaffold;
    profile: keyof typeof environments;
  };
  admit(exclude?: readonly string[]): Promise<Admitted>;
  moveHead(files: Readonly<Record<string, string>>, message: string): Promise<void>;
  rebind(profile: keyof typeof environments): void;
  execute(label: string, admission: Admitted, options?: RunOptions): Promise<ExecutionResult>;
}

async function scenario(
  t: TestContext,
  names: string[],
  groups: AdapterGroup[] = groupsOf('beta'),
): Promise<Scenario> {
  const tools = temporaryFolder(t, 'tools');
  writeFileSync(join(tools, 'toy-node'), 'toy node launcher\n');
  writeFileSync(join(tools, 'toy-compiler'), 'toy compiler launcher\n');
  writeFileSync(join(tools, 'toy-helper'), 'toy supervisor helper\n');
  const toolMap = new Map([
    ['node', { executable: join(tools, 'toy-node'), args: [] }],
    ['toy-compiler', { executable: join(tools, 'toy-compiler'), args: [] }],
  ]);
  const profiles = {
    one: environmentProfileDigest(environments.one, toolMap),
    two: environmentProfileDigest(environments.two, toolMap),
  };
  const world = await toyWorld(t, { profile: profiles.one, groups });
  const repository = world.toy.repository;
  const storeFolder = temporaryFolder(t, 'store');
  const journalRoot = temporaryFolder(t, 'journal');
  const store = localEvidenceStore(storeFolder);
  let tick = Date.parse('2026-12-04T10:00:00Z');
  const now = () => new Date((tick += 1000));
  const starts: Start[] = [];
  let live: {
    run: string;
    steps: readonly StepBody[];
    script: RunOptions['script'];
    salt: string | undefined;
  } | null = null;

  const nameOf = (step: StepBody) =>
    s.names.find((name) => identityOf(draft(name)) === identityOf(step)) ?? 'unknown';
  const broken = (member: string) => {
    const source = join(repository, member.replace('toy/test/', 'toy/src/').replace('.test', ''));
    return existsSync(source) && readFileSync(source, 'utf8').includes('broken');
  };
  const ended = (exitCode: number): RunOutcome => ({
    outcome: 'ended',
    exitCode,
    output: 'complete',
    cancel: null,
  });
  const hold = (entry: Hold['entry']): Hold => ({
    acquisition: nextAcquisition(),
    entry,
    slots: entry === 'load' ? [0] : [],
    deadline,
    environment: {},
    async run(command, options) {
      assert.ok(live, 'a command started outside a run');
      const step = live.steps.find(
        (candidate) =>
          JSON.stringify(command.args.slice(-candidate.command.args.length)) ===
          JSON.stringify(candidate.command.args),
      );
      const name = step === undefined ? 'unknown' : nameOf(step);
      const attempt =
        starts.filter((start) => start.run === live!.run && start.name === name).length + 1;
      starts.push({ run: live.run, name, attempt });
      const action = live.script?.[name]?.[attempt - 1] ?? 'pass';
      if (action === 'launch_failed') return { outcome: 'launch_failed', cancel: null };
      if (step === undefined || step.class !== 'test') {
        mkdirSync(join(repository, outputsFolder), { recursive: true });
        writeFileSync(
          join(repository, outputsFolder, 'main.js'),
          readFileSync(join(repository, 'toy/src/alpha.ts'), 'utf8') +
            readFileSync(join(repository, 'toy/src/beta.ts'), 'utf8'),
        );
        return ended(0);
      }
      if (action === 'touch') {
        mkdirSync(join(repository, 'toy-build-output', 'cache'), { recursive: true });
        writeFileSync(join(repository, cacheFile), '{"warm":true}\n');
      }
      const files = step.members.map((member) => ({
        path: member,
        cases: 1,
        failed: action === 'fail' || broken(member) ? 1 : 0,
      }));
      // The report depends on the step and its outcome only, unless the run gives a salt; it names
      // the step, so two steps over the same member never share a stored report.
      const named = { step: reportName(step), files };
      const report = live.salt === undefined ? named : { ...named, salt: live.salt };
      options?.output?.('stdout', Buffer.from(JSON.stringify(report) + '\n'));
      return ended(files.some((file) => file.failed > 0) ? 1 : 0);
    },
    cancelRequested: async () => false,
    release: async () => {},
  });
  const slots: Slots = {
    acquire: async (request) => hold(request.request === 'exclusive' ? 'window' : 'load'),
    status: () => Promise.reject(new Error('status is not part of this oracle')),
    cancel: () => Promise.reject(new Error('cancel is not part of this oracle')),
    reap: () => Promise.reject(new Error('reap is not part of this oracle')),
    operatorRelease: () => Promise.reject(new Error('operator release is not part of this oracle')),
  };
  const refusedCall = async () =>
    ({ outcome: 'refused', reason: 'unsupported_operation' }) as const;
  const adapter: StackAdapter = {
    describe: refusedCall,
    layout: refusedCall,
    affected: refusedCall,
    steps: refusedCall,
    inventory: refusedCall,
    async evidence(step, report) {
      const parsed = JSON.parse(readFileSync(join(repository, report), 'utf8')) as {
        files: { path: string; cases: number; failed: number }[];
      };
      const files = parsed.files
        .map((file) => ({ ...file, testKind: step.testKind ?? 'unit' }))
        .sort((a, b) => (a.path < b.path ? -1 : 1));
      const total = files.reduce((sum, file) => sum + file.cases, 0);
      const failed = files.reduce((sum, file) => sum + file.failed, 0);
      const output: EvidenceAnswer = {
        step: step.id,
        cases: { total, passed: total - failed, failed, skipped: 0 },
        files,
        fingerprint: null,
        images: [],
      };
      return { outcome: 'answered', output };
    },
  };
  const helper = { path: join(tools, 'toy-helper'), sha256: sha256('toy supervisor helper\n') };
  const cleanReports = () => rmSync(join(repository, 'reports'), { recursive: true, force: true });

  const s: Scenario = {
    world,
    runs: new Map(),
    starts,
    grant: { adapter: 'toy-stack', version: 1, evidence: sha256('toy bench acceptance evidence') },
    storeFolder,
    journalRoot,
    store,
    names,
    current: {
      plan: world.plan,
      inventory: world.inventory,
      scaffold: world.scaffold,
      profile: 'one',
    },
    async admit(exclude = []) {
      const approval = await world.approve(
        {
          decisions: decisions(
            s.current.scaffold,
            Object.fromEntries(exclude.map((group) => [group, 'exclude' as const])),
          ),
        },
        s.current.scaffold,
        s.current.plan,
      );
      const admission = await admitPlan(
        world.admission({
          approval,
          basePlan: s.current.plan,
          inventory: s.current.inventory,
          profile: profiles[s.current.profile],
        }),
      );
      assert.equal(admission.outcome, 'admitted', JSON.stringify(admission));
      return admission as Admitted;
    },
    async moveHead(files, message) {
      cleanReports();
      world.toy.commit(files, message);
      const { plan, inventory } = await world.planNow({ groups });
      s.current = { ...s.current, plan, inventory };
      s.rebind(s.current.profile);
    },
    rebind(profile) {
      const binding = planBinding({
        head: world.toy.run('rev-parse', 'HEAD'),
        tree: world.toy.run('rev-parse', 'HEAD^{tree}'),
        base: world.base,
        contract: world.contract,
        profile: profiles[profile],
        basePlan: s.current.plan,
      });
      s.current = {
        ...s.current,
        profile,
        scaffold: planScaffold({
          binding,
          basePlan: s.current.plan,
          inventory: s.current.inventory,
        }),
      };
    },
    async execute(label, admission, options = {}) {
      const id = nextRun();
      const entry: RunEntry = { id, admission, result: null };
      s.runs.set(label, entry);
      cleanReports();
      const records: Records = {
        basePlan: s.current.plan,
        contract: world.contract,
        approvals: world.store,
      };
      const chosen =
        options.records === 'none'
          ? undefined
          : (options.records ?? (options.reuse === undefined ? undefined : records));
      live = { run: id, steps: admission.steps, script: options.script, salt: options.salt };
      try {
        entry.result = await executePlan({
          run: id,
          admission,
          obligations: admission.steps.map((step) => ({
            step,
            qualification: options.unqualified?.includes(nameOf(step))
              ? { outcome: 'blocked', reason: 'runner_unqualified' }
              : { outcome: 'qualified', reason: null },
            report:
              step.class === 'test'
                ? { path: `reports/${reportName(step)}.json`, stdout: true }
                : null,
          })),
          checkout: { repository, git: world.toy.git },
          adapter,
          slots,
          tools: toolMap,
          environment: environments[options.environment ?? s.current.profile],
          store,
          journal: journalRoot,
          host: {
            ...hosts[options.host ?? 'one'],
            helper: () => helper,
            policy: () => ({ smartAppControl: 'off', codeIntegrityLog: 'readable' }),
          },
          now,
          ...(options.reuse === undefined ? {} : { reuse: options.reuse }),
          ...(chosen === undefined ? {} : { records: chosen }),
        });
      } finally {
        live = null;
        cleanReports();
      }
      return entry.result;
    },
  };
  return s;
}

// ---------------------------------------------------------------------------------------------
// The check of one run against its row.
// ---------------------------------------------------------------------------------------------
const decoder = new TextDecoder('utf-8', { fatal: true });
async function storedStepRecord(s: Scenario, digest: string) {
  const bytes = await s.store.get(digest);
  assert.ok(bytes, `the store holds no record ${digest}`);
  return readCanonicalRecord(decoder.decode(bytes), 'step-record');
}
function stepOf(admission: Admitted, name: string): StepBody {
  const step = admission.steps.find(
    (candidate) => identityOf(candidate) === identityOf(draft(name)),
  );
  assert.ok(step, `the admitted plan has no step ${name}`);
  return step;
}
/** Canonical JSON as the README defines it: keys sorted by UTF-16 code units, no white space. */
function canonicalJsonText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJsonText).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const fields = keys.map((name) => `${JSON.stringify(name)}:${canonicalJsonText(record[name])}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value);
}
type Attempt = Extract<Executed['obligations'][number], { outcome: 'passed' }>['attempts'][number];
/**
 * A fresh attempt that ended has an execution record of version 2 whose inputs before the command
 * equal its dispatch's effective inputs, and after it equal them too unless the command moved them.
 */
async function checkExecutionRecord(
  s: Scenario,
  attempt: Attempt,
  label: string,
  options: { readonly moved: boolean },
): Promise<void> {
  const recordBytes = await s.store.get(attempt.execution);
  assert.ok(recordBytes, `${label}: the store holds no execution record`);
  const record = readExecutionRecord(decoder.decode(recordBytes));
  assert.equal(record.schemaVersion, 2, `${label}: execution record version`);
  assert.ok(record.schemaVersion === 2 && record.inputs, `${label}: execution record inputs`);
  const dispatchBytes = await s.store.get(attempt.dispatch);
  assert.ok(dispatchBytes, `${label}: the store holds no dispatch`);
  const dispatch = readCanonicalRecord(decoder.decode(dispatchBytes), 'dispatch');
  assert.equal(record.inputs.before, dispatch.effective.inputs, `${label}: inputs before`);
  if (options.moved) assert.notEqual(record.inputs.after, record.inputs.before, `${label}: moved`);
  else assert.equal(record.inputs.after, record.inputs.before, `${label}: inputs after`);
}
function executed(result: ExecutionResult | null | undefined): Executed {
  assert.ok(result, 'the run gave no result');
  assert.equal(result.outcome, 'executed', JSON.stringify(result));
  return result as Executed;
}

async function check(s: Scenario, key: string): Promise<void> {
  const expected = table[key];
  assert.ok(expected, `no row ${key}`);
  const label = key.slice(key.indexOf('/') + 1);
  const run = s.runs.get(label);
  assert.ok(run, `run ${label} did not start`);
  const starts = s.starts.filter((start) => start.run === run.id);
  const summary =
    run.result?.outcome === 'executed'
      ? JSON.stringify({
          state: run.result.reuse.state,
          fresh: run.result.reuse.fresh.map(({ step, reason }) => ({
            step:
              s.names.find((name) =>
                run.admission.steps.some(
                  (candidate) =>
                    candidate.id === step && identityOf(candidate) === identityOf(draft(name)),
                ),
              ) ?? step,
            reason,
          })),
        })
      : JSON.stringify(run.result);
  assert.equal(starts.length, expected.starts, `${key}: real command starts; ${summary}`);
  if (expected.state === 'unbound_records') {
    assert.deepEqual(run.result, { outcome: 'refused', reason: 'unbound_records' });
    assert.equal(existsSync(join(s.journalRoot, run.id)), false, `${key}: journal folder`);
    return;
  }
  const result = executed(run.result);
  assert.equal(result.reuse.state, expected.state, `${key}: reuse state`);
  if (expected.verdict !== null) assert.equal(result.verdict, expected.verdict, `${key}: verdict`);
  // The row names every obligation the run was admitted with.
  assert.deepEqual(
    [...run.admission.steps].map((step) => step.id).sort(),
    Object.keys(expected.obligations)
      .map((name) => stepOf(run.admission, name).id)
      .sort(),
    `${key}: admitted obligations`,
  );
  const freshReasons: { step: string; reason: ReuseReason }[] = [];
  const reusedLines: { step: string; record: string }[] = [];
  for (const [name, want] of Object.entries(expected.obligations)) {
    const step = stepOf(run.admission, name);
    const outcome = result.obligations.find((candidate) => candidate.step === step.id);
    assert.ok(outcome, `${key}: no outcome for ${name}`);
    const mine = starts.filter((start) => start.name === name).length;
    if (want.kind === 'blocked') {
      assert.equal(outcome.outcome, 'blocked', `${key}: ${name} outcome`);
      assert.equal(mine, 0, `${key}: ${name} starts`);
      continue;
    }
    if (want.kind === 'fresh') {
      assert.ok(mine >= 1, `${key}: ${name} must run fresh (witness)`);
      if (outcome.outcome === 'passed') assert.equal(outcome.reused, null, `${key}: ${name}`);
      if (want.reason !== null) freshReasons.push({ step: step.id, reason: want.reason });
      if (outcome.outcome === 'passed' || outcome.outcome === 'failed') {
        for (const attempt of outcome.attempts) {
          if (attempt.outcome !== 'ended') continue;
          await checkExecutionRecord(s, attempt, `${key}: ${name} attempt ${attempt.attempt}`, {
            moved: expected.moved.includes(name),
          });
        }
      }
      continue;
    }
    // Reused: no start, passed, the original named, a reused step record stored.
    assert.equal(mine, 0, `${key}: ${name} reused without a fresh execution mark`);
    assert.equal(outcome.outcome, 'passed', `${key}: ${name} outcome`);
    assert.ok(outcome.outcome === 'passed' && outcome.reused, `${key}: ${name} is not reused`);
    const original = s.runs.get(want.from);
    assert.ok(original, `${key}: no run ${want.from}`);
    assert.equal(outcome.reused.run, original.id, `${key}: ${name} reused from ${want.from}`);
    const source = executed(original.result).obligations.find(
      (candidate) => candidate.step === step.id,
    );
    assert.ok(source && source.outcome === 'passed', `${key}: ${name} original outcome`);
    const first = source.attempts[0];
    assert.ok(first && first.attempt === 1 && first.record, `${key}: ${name} original attempt`);
    assert.equal(outcome.reused.original, first.record, `${key}: ${name} original record`);
    assert.deepEqual(outcome.cases, source.cases, `${key}: ${name} original case counts`);
    const record = await storedStepRecord(s, outcome.reused.record);
    const binding = original.admission.binding;
    assert.deepEqual(
      {
        run: record.run,
        step: record.step,
        class: record.class,
        attempt: record.attempt,
        outcome: record.outcome,
        origin: record.origin,
        receipt: record.receipt,
        original: record.original,
      },
      {
        run: run.id,
        step: step.id,
        class: step.class,
        attempt: 1,
        outcome: 'passed',
        origin: 'reused',
        receipt: null,
        original: {
          record: first.record,
          run: original.id,
          head: binding.head,
          tree: binding.tree,
          base: binding.base,
        },
      },
      `${key}: ${name} reused step record`,
    );
    reusedLines.push({ step: step.id, record: outcome.reused.record });
  }
  // The reuse list: one canonical line per obligation taken over, naming its record and step.
  const listPath = join(s.journalRoot, run.id, 'reused');
  const lines = existsSync(listPath)
    ? readFileSync(listPath, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
    : [];
  assert.equal(lines.length, reusedLines.length, `${key}: reuse list lines`);
  const values = lines.map((line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(canonicalJsonText(parsed), line, `${key}: reuse list line is canonical`);
    return Object.values(parsed);
  });
  for (const { step, record } of reusedLines) {
    assert.ok(
      values.some((entry) => entry.includes(step) && entry.includes(record)),
      `${key}: the reuse list names the reused record of ${step}`,
    );
  }
  // Only fresh dispatches are journalled.
  assert.equal(
    loadJournal(s.journalRoot, run.id).dispatches.length,
    expected.starts,
    `${key}: journalled dispatches`,
  );
  // Last, so every other check of the row has run when it fails.
  if (expected.state === 'granted' || expected.state === 'journal_unreadable') {
    const byStep = (a: { step: string }, b: { step: string }) => (a.step < b.step ? -1 : 1);
    assert.deepEqual(
      [...result.reuse.fresh].map(({ step, reason }) => ({ step, reason })).sort(byStep),
      freshReasons.sort(byStep),
      `${key}: reuse.fresh`,
    );
  }
}

/** Runs one row as a subtest: `act` starts the run, the row judges it. */
async function step(
  t: TestContext,
  s: Scenario,
  key: string,
  act: () => Promise<unknown>,
): Promise<void> {
  await t.test(key, async () => {
    await act();
    await check(s, key);
  });
}

function storeFile(s: Scenario, digest: string): string {
  const walk = (folder: string): string | null => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) {
        const found = walk(path);
        if (found) return found;
      } else if (name === digest) return path;
    }
    return null;
  };
  const found = walk(s.storeFolder);
  assert.ok(found, `the store folder holds no file named ${digest}`);
  return found;
}
function removeArtifact(s: Scenario, digest: string): void {
  const path = storeFile(s, digest);
  chmodSync(path, 0o644);
  unlinkSync(path);
}
function alterArtifact(s: Scenario, digest: string): void {
  const path = storeFile(s, digest);
  chmodSync(path, 0o644);
  writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from(' ')]));
}
async function receiptOf(s: Scenario, label: string, name: string) {
  const run = s.runs.get(label);
  assert.ok(run);
  const id = stepOf(run.admission, name).id;
  const outcome = executed(run.result).obligations.find((candidate) => candidate.step === id);
  assert.ok(outcome && outcome.outcome === 'passed');
  const first = outcome.attempts[0];
  assert.ok(first && first.record);
  const record = await storedStepRecord(s, first.record);
  assert.ok(record.origin === 'fresh');
  return { receipt: record.receipt, execution: first.execution };
}

// ---------------------------------------------------------------------------------------------
// Scenarios.
// ---------------------------------------------------------------------------------------------
test('claim 3 oracle: grant states and their twin', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const full = await s.admit();
  const grant = (overrides: Partial<Grant>) => ({
    reuse: { grant: { ...s.grant, ...overrides }, resume: null },
  });
  await step(t, s, 'grant/A', () => s.execute('A', full));
  await step(t, s, 'grant/absent', () => s.execute('absent', full));
  await step(t, s, 'grant/null', () =>
    s.execute('null', full, { reuse: { grant: null, resume: null } }),
  );
  await step(t, s, 'grant/adapter', () =>
    s.execute('adapter', full, grant({ adapter: 'toy-other-stack' })),
  );
  await step(t, s, 'grant/version', () => s.execute('version', full, grant({ version: 2 })));
  await step(t, s, 'grant/upper-case', () =>
    s.execute('upper-case', full, grant({ evidence: s.grant.evidence.toUpperCase() })),
  );
  await step(t, s, 'grant/short', () =>
    s.execute('short', full, grant({ evidence: s.grant.evidence.slice(1) })),
  );
  await step(t, s, 'grant/not-hex', () =>
    s.execute('not-hex', full, grant({ evidence: 'g'.repeat(64) })),
  );
  await step(t, s, 'grant/resume', () =>
    s.execute('resume', full, { reuse: { grant: null, resume: s.runs.get('A')!.id } }),
  );
  await step(t, s, 'grant/twin', () => s.execute('twin', full, grant({})));
  await step(t, s, 'grant/again', () => s.execute('again', full, grant({})));
});

test('claim 3 oracle: one byte inside and outside the declared scopes', async (t) => {
  const s = await scenario(
    t,
    ['build', 'alpha', 'beta', 'scopeless'],
    groupsOf('beta', 'scopeless'),
  );
  const reuse = { reuse: { grant: s.grant, resume: null } };
  // A tracked shared runner configuration, outside every declared scope, that any step may read.
  await s.moveHead({ 'toy-runner.json': '{"timeout":10}\n' }, 'Toy shared runner configuration');
  await step(t, s, 'bytes/A', async () => s.execute('A', await s.admit()));
  const docs = toyFiles()['docs/toy.md'] + 'More.\n';
  let head: Admitted | null = null;
  await step(t, s, 'bytes/outside', async () => {
    await s.moveHead({ 'docs/toy.md': docs.replace('More.', 'More!') }, 'Toy docs byte');
    head = await s.admit();
    return s.execute('outside', head, reuse);
  });
  await step(t, s, 'bytes/outside-twin', () => s.execute('outside-twin', head!, reuse));
  await step(t, s, 'bytes/config', async () => {
    await s.moveHead({ 'toy-runner.json': '{"timeout":20}\n' }, 'Toy configuration byte');
    head = await s.admit();
    return s.execute('config', head, reuse);
  });
  await step(t, s, 'bytes/config-twin', () => s.execute('config-twin', head!, reuse));
  await step(t, s, 'bytes/inside', async () => {
    await s.moveHead({ 'toy/src/beta.ts': 'export const beta = 5;\n' }, 'Toy beta byte');
    return s.execute('inside', await s.admit(), reuse);
  });
  await step(t, s, 'bytes/flip', async () => {
    await s.moveHead({ 'toy/src/beta.ts': 'export const beta = broken;\n' }, 'Toy beta flip');
    return s.execute('flip', await s.admit(['toy-alpha', 'toy-scopeless']), reuse);
  });
});

test('claim 3 oracle: ignored files and a step own outputs', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const repository = s.world.toy.repository;
  // An ignored file nobody writes, such as a dependency folder.
  const vendor = join(repository, 'toy-build-output', 'vendor', 'shared.js');
  mkdirSync(join(repository, 'toy-build-output', 'vendor'), { recursive: true });
  writeFileSync(vendor, 'export const shared = 1;\n');
  await step(t, s, 'ignored/A', () => s.execute('A', full));
  await step(t, s, 'ignored/own-output', () => s.execute('own-output', full, reuse));
  await step(t, s, 'ignored/rewritten', async () => {
    const { receipt } = await receiptOf(s, 'A', 'build');
    assert.ok(receipt.outputs, 'a build step with outputs names an outputs manifest');
    removeArtifact(s, receipt.outputs);
    return s.execute('rewritten', full, reuse);
  });
  await step(t, s, 'ignored/vendor-changed', () => {
    writeFileSync(vendor, 'export const shared = 2;\n');
    return s.execute('vendor-changed', full, reuse);
  });
  await step(t, s, 'ignored/vendor-twin', () => s.execute('vendor-twin', full, reuse));
  await step(t, s, 'ignored/other-output', () => {
    appendFileSync(join(repository, outputsFolder, 'main.js'), '// changed\n');
    return s.execute('other-output', full, { ...reuse, unqualified: ['build'] });
  });
  // An ignored link (a junction on Windows) to a folder outside the checkout.
  const outside = temporaryFolder(t, 'outside');
  const link = join(repository, 'toy-build-output', 'outside');
  await step(t, s, 'ignored/link-out', async () => {
    symlinkSync(outside, link, 'junction');
    try {
      return await s.execute('link-out', full, reuse);
    } finally {
      // Removes the link itself, never what it leads to.
      if (process.platform === 'win32') rmdirSync(link);
      else unlinkSync(link);
    }
  });
});

test('claim 3 oracle: inputs that move while the command runs', async (t) => {
  const s = await scenario(t, ['build', 'alpha']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const alphaRun = await s.admit(['toy-beta']);
  const touch = { script: { alpha: ['touch'] as Action[] } };
  await step(t, s, 'during/A', () => s.execute('A', alphaRun, touch));
  await step(t, s, 'during/after', () => s.execute('after', alphaRun, { ...reuse, ...touch }));
  await step(t, s, 'during/twin', () => s.execute('twin', alphaRun, { ...reuse, ...touch }));
});

test('claim 3 oracle: newer failure of the same obligation versus a newer pass', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const betaOnly = await s.admit(['toy-alpha']);
  await step(t, s, 'same/A', () => s.execute('A', full));
  await step(t, s, 'same/red', () =>
    s.execute('red', betaOnly, { script: { beta: ['fail', 'fail'] } }),
  );
  await step(t, s, 'same/after-red', () => s.execute('after-red', full, reuse));
  await step(t, s, 'same/launch', () =>
    s.execute('launch', betaOnly, { script: { beta: ['launch_failed'] } }),
  );
  await step(t, s, 'same/after-launch', () => s.execute('after-launch', full, reuse));
  await step(t, s, 'same/pass', () => s.execute('pass', full));
  await step(t, s, 'same/after-pass', () => s.execute('after-pass', full, reuse));
});

test('claim 3 oracle: newer failure of an overlapping obligation versus a newer pass', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta', 'only'], groupsOf('beta', 'only'));
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const onlyRun = await s.admit(['toy-alpha', 'toy-beta']);
  await step(t, s, 'overlap/A', () => s.execute('A', full));
  await step(t, s, 'overlap/pass', async () => {
    const { receipt } = await receiptOf(s, 'A', 'only');
    assert.ok(receipt.report);
    removeArtifact(s, receipt.report);
    return s.execute('pass', full, reuse);
  });
  await step(t, s, 'overlap/after-pass', () => s.execute('after-pass', full, reuse));
  await step(t, s, 'overlap/red', () =>
    s.execute('red', onlyRun, { script: { only: ['fail', 'fail'] } }),
  );
  await step(t, s, 'overlap/after-red', () => s.execute('after-red', full, reuse));
});

test('claim 3 oracle: a failure of another test kind over the same member', async (t) => {
  const s = await scenario(
    t,
    ['build', 'alpha', 'beta', 'integration'],
    groupsOf('beta', 'integration'),
  );
  const full = await s.admit();
  await step(t, s, 'kind/A', () => s.execute('A', full));
  await step(t, s, 'kind/red', async () =>
    s.execute('red', await s.admit(['toy-alpha', 'toy-beta']), {
      script: { integration: ['fail', 'fail'] },
    }),
  );
  await step(t, s, 'kind/after-red', () =>
    s.execute('after-red', full, { reuse: { grant: s.grant, resume: null } }),
  );
});

test('claim 3 oracle: a retried original', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const retry = { script: { beta: ['fail', 'pass'] as Action[] } };
  await step(t, s, 'retry/A', () => s.execute('A', full, retry));
  await step(t, s, 'retry/first', () => s.execute('first', full, reuse));
  await step(t, s, 'retry/again', () => s.execute('again', full, retry));
  await step(t, s, 'retry/after-retry', () => s.execute('after-retry', full, reuse));
  await step(t, s, 'retry/twin', () => s.execute('twin', full, reuse));
});

test('claim 3 oracle: an incomplete receipt', async (t) => {
  const s = await scenario(t, ['build', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit(['toy-alpha']);
  await step(t, s, 'receipt/A', () => s.execute('A', full));
  await step(t, s, 'receipt/report-removed', async () => {
    const { receipt } = await receiptOf(s, 'A', 'beta');
    assert.ok(receipt.report);
    removeArtifact(s, receipt.report);
    return s.execute('report-removed', full, reuse);
  });
  await step(t, s, 'receipt/report-altered', async () => {
    const { receipt } = await receiptOf(s, 'report-removed', 'beta');
    assert.ok(receipt.report);
    alterArtifact(s, receipt.report);
    return s.execute('report-altered', full, { ...reuse, salt: 'altered' });
  });
  await step(t, s, 'receipt/manifest-removed', async () => {
    const { receipt } = await receiptOf(s, 'A', 'build');
    assert.ok(receipt.outputs, 'a build step with outputs names an outputs manifest');
    removeArtifact(s, receipt.outputs);
    return s.execute('manifest-removed', full, reuse);
  });
  await step(t, s, 'receipt/twin', () => s.execute('twin', full, reuse));
  await step(t, s, 'receipt/record-removed', async () => {
    const { execution } = await receiptOf(s, 'manifest-removed', 'build');
    removeArtifact(s, execution);
    // Salted: the unsalted beta report's store entry was altered above and is never written over.
    return s.execute('record-removed', full, { ...reuse, salt: 'after-damage' });
  });
});

test('claim 3 oracle: same-name obligations, labels, adapter and step fields', async (t) => {
  const s = await scenario(t, ['build', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const second = { reuse: { grant: { ...s.grant, version: 2 }, resume: null } };
  await step(t, s, 'name/A', async () => s.execute('A', await s.admit(['toy-alpha'])));
  const replan = async (beta: string, adapterVersion = 1) => {
    s.names = ['build', beta];
    const { plan, inventory } = await s.world.planNow({ groups: groupsOf(beta), adapterVersion });
    s.current = { ...s.current, plan, inventory };
    s.rebind(s.current.profile);
    return s.admit(['toy-alpha']);
  };
  await step(t, s, 'name/members', async () => s.execute('members', await replan('pair'), reuse));
  await step(t, s, 'name/label', async () => s.execute('label', await replan('renamed'), reuse));
  let versionTwo: Admitted | null = null;
  await step(t, s, 'name/adapter', async () => {
    versionTwo = await replan('beta', 2);
    return s.execute('adapter', versionTwo, second);
  });
  await step(t, s, 'name/adapter-twin', () => s.execute('adapter-twin', versionTwo!, second));
  await step(t, s, 'name/risk', async () => s.execute('risk', await replan('risky', 2), second));
});

test('claim 3 oracle: another host', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const full = await s.admit();
  const reuse = { grant: s.grant, resume: null };
  await step(t, s, 'host/A', () => s.execute('A', full));
  await step(t, s, 'host/other', () => s.execute('other', full, { reuse, host: 'two' }));
  await step(t, s, 'host/back', () => s.execute('back', full, { reuse, host: 'one' }));
  await step(t, s, 'host/arch', () => s.execute('arch', full, { reuse, host: 'arch' }));
});

test('claim 3 oracle: changed outputs on disk', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const output = join(s.world.toy.repository, outputsFolder);
  await step(t, s, 'outputs/A', () => s.execute('A', full));
  await step(t, s, 'outputs/altered', () => {
    appendFileSync(join(output, 'main.js'), '// changed\n');
    return s.execute('altered', full, reuse);
  });
  await step(t, s, 'outputs/removed', () => {
    rmSync(output, { recursive: true, force: true });
    return s.execute('removed', full, reuse);
  });
  await step(t, s, 'outputs/added', () => {
    writeFileSync(join(output, 'extra.js'), 'export {};\n');
    return s.execute('added', full, reuse);
  });
  await step(t, s, 'outputs/twin', () => s.execute('twin', full, reuse));
});

test('claim 3 oracle: a resume limited to a named run', async (t) => {
  const s = await scenario(t, ['build', 'beta']);
  const full = await s.admit(['toy-alpha']);
  const resume = (label: string | null) => ({
    reuse: { grant: s.grant, resume: label === null ? null : s.runs.get(label)!.id },
  });
  await step(t, s, 'resume/A', () => s.execute('A', full));
  await step(t, s, 'resume/blocked', () => s.execute('blocked', full, { unqualified: ['beta'] }));
  await step(t, s, 'resume/named', () => s.execute('named', full, resume('blocked')));
  await step(t, s, 'resume/first', () => s.execute('first', full, resume('A')));
  await step(t, s, 'resume/of-reuser', () => s.execute('of-reuser', full, resume('first')));
  await step(t, s, 'resume/open', () => s.execute('open', full, resume(null)));
  await step(t, s, 'resume/broken-list', () => {
    appendFileSync(join(s.journalRoot, s.runs.get('first')!.id, 'reused'), 'not a record\n');
    return s.execute('broken-list', full, resume('first'));
  });
});

test('claim 3 oracle: records whose digests are not the binding', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const full = await s.admit();
  const reuse = { grant: s.grant, resume: null };
  const own = { basePlan: s.current.plan, contract: s.world.contract, approvals: s.world.store };
  await step(t, s, 'records/A', () => s.execute('A', full));
  await step(t, s, 'records/contract', () =>
    s.execute('contract', full, {
      reuse,
      records: { ...own, contract: toyContract({ protective: true }) },
    }),
  );
  await step(t, s, 'records/plan', async () => {
    const other = await s.world.planNow({ groups: groupsOf('beta'), adapterVersion: 2 });
    return s.execute('plan', full, { reuse, records: { ...own, basePlan: other.plan } });
  });
  await step(t, s, 'records/missing', () => s.execute('missing', full, { reuse, records: 'none' }));
  await step(t, s, 'records/twin', () => s.execute('twin', full, { reuse, records: own }));
});

test('claim 3 oracle: ancestry of the original head', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  await step(t, s, 'ancestry/A', async () => s.execute('A', await s.admit()));
  let sibling: Admitted | null = null;
  await step(t, s, 'ancestry/sibling', async () => {
    rmSync(join(s.world.toy.repository, 'reports'), { recursive: true, force: true });
    s.world.toy.run('reset', '--quiet', '--hard', s.world.base);
    await s.moveHead(
      {
        'toy/src/alpha.ts': 'export const alpha = 4;\n',
        'docs/toy.md': toyFiles()['docs/toy.md'] + 'More.\n',
      },
      'Toy candidate on a sibling commit',
    );
    assert.equal(
      s.world.toy.run('rev-parse', 'HEAD^{tree}'),
      s.runs.get('A')!.admission.binding.tree,
    );
    sibling = await s.admit();
    return s.execute('sibling', sibling, reuse);
  });
  await step(t, s, 'ancestry/twin', () => s.execute('twin', sibling!, reuse));
});

test('claim 3 oracle: another environment profile', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  await step(t, s, 'profile/A', async () => s.execute('A', await s.admit()));
  let other: Admitted | null = null;
  await step(t, s, 'profile/other', async () => {
    s.rebind('two');
    other = await s.admit();
    return s.execute('other', other, reuse);
  });
  await step(t, s, 'profile/twin', () => s.execute('twin', other!, reuse));
  await step(t, s, 'profile/moved', async () => {
    const docs = toyFiles()['docs/toy.md'] + 'More.\n';
    await s.moveHead({ 'docs/toy.md': docs.replace('More.', 'More!') }, 'Toy docs byte');
    return s.execute('moved', await s.admit(), reuse);
  });
});

test('claim 3 oracle: journals that are torn or broken', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  await step(t, s, 'journal/A', () => s.execute('A', full));
  await step(t, s, 'journal/intact', () => s.execute('intact', full, reuse));
  const journalOfA = () => join(s.journalRoot, s.runs.get('A')!.id, 'journal');
  await step(t, s, 'journal/torn', () => {
    appendFileSync(journalOfA(), '{"entry":"st');
    return s.execute('torn', full, reuse);
  });
  await step(t, s, 'journal/broken', () => {
    appendFileSync(journalOfA(), '\n');
    return s.execute('broken', full, reuse);
  });
});
