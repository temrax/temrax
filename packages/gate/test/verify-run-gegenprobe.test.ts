// Counter-test of G's judgement of job V in the queue run (stage 1b, row M7.6a): `admitVerifyRun`,
// `judgeVerifyRun`, `judgeServerVerify` and `verifyInputOf`. The oracle is written from the design
// notes alone (queue gate, "Trust boundaries of G and V" and "The queue run of temrax gate"; verify
// contracts, "The plan approval, version 2" to "The server plan in the queue run"; CI adapter, "The
// queue run's artifacts") and the two CI record schemas. The world is built as plain records; every
// digest is taken over this file's own canonical form, and the server approval G must derive is
// written out field by field. Each change is checked beside its unchanged twin. Commits, runs and
// records are invented.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import type { CiCaseInventory, CiVerifyPlan, CiVerifyRun } from '@temrax/schema/ci';
import {
  parseVerifyRecord,
  type BasePlan,
  type CaseGrowth,
  type ContractHeadV2,
  type Dispatch,
  type GreenRecord,
  type GroupDecision,
  type PlanApprovalV2,
  type PlanBinding,
  type PlanScaffold,
  type StepRecord,
} from '@temrax/schema/verify';
import {
  basePlan,
  planScaffold,
  type AdapterGroup,
  type History,
  type StepDraft,
} from '@temrax/verify';
import {
  admitVerifyRun,
  judgeServerVerify,
  judgeVerifyRun,
  planArtifactName,
  verifyArtifactName,
  verifyInputOf,
  type ExpectedPlan,
  type RunArtifact,
  type RunContext,
  type ServerGrowth,
  type VerifyRunAdmission,
  type VerifyRunJudgement,
  type VerifyRunRefusalCode,
} from '../src/index.ts';

// ---------------------------------------------------------------------------------------------
// The oracle's own byte form: JSON with object keys sorted by UTF-16 code units, no white space.

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const digestOf = (record: unknown) => sha(canonical(record));
const oid = (seed: string) => sha(seed).slice(0, 40);
const encode = (text: string) => new TextEncoder().encode(text);

/** The same value with every object's keys in reverse order. */
function reversedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversedKeys);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, entry]) => [key, reversedKeys(entry)]),
    );
  return value;
}

// ---------------------------------------------------------------------------------------------
// The invented world: B, H, Q, T of the run, the confirmed subject, the steps and the contract.

const repository = 'toy-owner/toy-repo';
const B = oid('base B');
const H = oid('pull request head H');
const Q = oid('group commit Q');
const T = oid('merge tree T');
/** The predicted merge the confirming command formed on B. */
const M = oid('predicted merge on B');
/** A base B0 that B descends from, its tree and predicted merge, for the transfer path. */
const B0 = oid('older base B0');
const T0 = oid('merge tree on B0');
const M0 = oid('predicted merge on B0');
const workflow = {
  ref: `${repository}/.github/workflows/queue-gate.yml@refs/heads/main`,
  sha: B,
} as const;
const pin = { tag: 'pin-11', commit: oid('pin commit') } as const;
const plannedAt = '2026-12-10T08:15:00Z';
/** The architect's host profile the confirmation names, and the server's own. */
const confirmedProfile = sha('environment profile of the architect host');
const serverProfile = sha('environment profile of the server');
const configurationDigest = sha('configuration text at the base');
const verifyRun = sha('verify run of job V').slice(0, 32);
const evidence = [{ path: 'docs/toy.md', line: 3 }];

const noNeeds = { window: false, capture: false };
const buildDraft: StepDraft = {
  label: 'toy-build',
  class: 'build',
  testKind: null,
  runner: null,
  members: [],
  command: { tool: 'toy-compiler', args: ['--project', 'toy'], cwd: 'toy' },
  inputs: 'repository',
  outputs: ['toy/dist/'],
  resources: [],
  needs: noNeeds,
  fixed: true,
  risks: [],
  criteria: [],
};
const testDraft = (member: string): StepDraft => ({
  label: 'toy-test',
  class: 'test',
  testKind: 'unit',
  runner: 'toy-runner',
  members: [member],
  command: { tool: 'node', args: ['--test', member], cwd: '.' },
  inputs: ['toy/'],
  outputs: [],
  resources: [],
  needs: noNeeds,
  fixed: false,
  risks: [],
  criteria: [],
});
const adapterGroups: readonly AdapterGroup[] = [
  { group: 'toy-alpha', steps: [testDraft('toy/test/alpha.test.ts')] },
  { group: 'toy-beta', steps: [testDraft('toy/test/beta.test.ts')] },
  { group: 'toy-build', steps: [buildDraft] },
];

function planAt(base: string, configuration = configurationDigest): BasePlan {
  return basePlan({
    base,
    configuration: { digest: configuration, unknownPolicy: 'broad' },
    adapter: { name: 'toy-stack', version: 1 },
    changed: ['toy/src/alpha.ts'],
    unknown: [],
    groups: adapterGroups,
  });
}

const contract: ContractHeadV2 = {
  schemaVersion: 2,
  kind: 'contract-head',
  package: 'TOY-7',
  scope: ['toy/'],
  risks: [],
  criteria: [],
  protective: true,
  surfaces: [],
  revision: 1,
  previous: null,
  authorizer: { role: 'architect', profile: 'toy-architect' },
};

type Cases = Readonly<Record<string, number>>;
const confirmedCases: Cases = { 'toy-alpha': 3, 'toy-beta': 2, 'toy-build': 0 };
const grownCases: Cases = { 'toy-alpha': 5, 'toy-beta': 2, 'toy-build': 0 };

function inventoryOf(cases: Cases): CiCaseInventory {
  const groups = Object.keys(cases)
    .sort()
    .map((group) => ({ group, cases: cases[group]! }));
  const total = groups.reduce((sum, entry) => sum + entry.cases, 0);
  return { total, kinds: [{ testKind: 'unit', cases: total }], groups };
}

interface WorldOptions {
  readonly path?: 'correspondence' | 'transfer';
  /** Groups the confirmation excludes; `toy-beta` on the correspondence path by default. */
  readonly exclude?: readonly string[];
  /** The cases V counted; the confirmed cases by default. */
  readonly cases?: Cases;
  readonly attempt?: number;
  readonly planAttempt?: number;
  readonly mode?: 'observing' | 'required';
  /** The confirmation's growth, given the confirmed scaffold's digest. */
  readonly growth?: (confirmedScaffold: string) => CaseGrowth;
  /** Changes the confirmation before it is sealed (its scaffold digest is set afterwards). */
  readonly confirmation?: (approval: PlanApprovalV2) => PlanApprovalV2;
  /** The contract head the confirmed scaffold is bound to; the server's by default. */
  readonly confirmedContract?: ContractHeadV2;
  /** The configuration digest the confirmed base plan names; the server's by default. */
  readonly confirmedConfiguration?: string;
}

interface World {
  readonly context: RunContext;
  readonly serverPlan: BasePlan;
  /** The server's binding for Q: the plan's and V's. */
  readonly binding: PlanBinding;
  readonly confirmedPlan: BasePlan;
  readonly confirmedScaffold: PlanScaffold;
  readonly confirmation: PlanApprovalV2;
  /** P's manifest and the records P's artifact carries, by digest. */
  readonly plan: CiVerifyPlan;
  readonly records: ReadonlyMap<string, string>;
  /** The cases V counted. */
  readonly inventory: CiCaseInventory;
  readonly mode: 'observing' | 'required';
  readonly classes: ReadonlyMap<string, 'build' | 'static' | 'test'>;
}

function world(options: WorldOptions = {}): World {
  const path = options.path ?? 'correspondence';
  const attempt = options.attempt ?? 1;
  const context: RunContext = {
    repository,
    run: { id: '7340021', attempt },
    workflow,
    subject: { base: B, head: H, group: Q, tree: T, pullRequest: 17 },
    pin,
  };
  const serverPlan = planAt(B);
  const binding: PlanBinding = {
    head: Q,
    tree: T,
    base: B,
    package: contract.package,
    contract: digestOf(contract),
    profile: serverProfile,
    basePlan: digestOf(serverPlan),
  };
  const confirmedBase = path === 'correspondence' ? B : B0;
  const confirmedTree = path === 'correspondence' ? T : T0;
  const confirmedPlan = planAt(confirmedBase, options.confirmedConfiguration);
  const confirmedContract = options.confirmedContract ?? contract;
  const confirmedBinding: PlanBinding = {
    head: path === 'correspondence' ? M : M0,
    tree: confirmedTree,
    base: confirmedBase,
    package: confirmedContract.package,
    contract: digestOf(confirmedContract),
    profile: confirmedProfile,
    basePlan: digestOf(confirmedPlan),
  };
  const confirmedScaffold = planScaffold({
    binding: confirmedBinding,
    basePlan: confirmedPlan,
    inventory: inventoryOf(confirmedCases),
  });
  const scaffoldDigest = digestOf(confirmedScaffold);
  const exclude = options.exclude ?? (path === 'correspondence' ? ['toy-beta'] : []);
  const decisions = confirmedScaffold.groups.map((group): GroupDecision =>
    exclude.includes(group.group)
      ? { group: group.group, decision: 'exclude', reason: 'unaffected', evidence }
      : {
          group: group.group,
          decision: 'run',
          reason: group.fixed ? 'fixed' : 'affected',
          evidence,
        },
  );
  const growth: CaseGrowth =
    options.growth?.(scaffoldDigest) ??
    (path === 'correspondence'
      ? {
          initial: sha('first scaffold of the package'),
          previous: scaffoldDigest,
          decision: 'within',
          approver: null,
        }
      : {
          initial: scaffoldDigest,
          previous: null,
          decision: 'approved',
          approver: { role: 'owner', profile: null },
        });
  const drafted: PlanApprovalV2 = {
    schemaVersion: 2,
    kind: 'plan-approval',
    binding: confirmedBinding,
    scaffold: scaffoldDigest,
    mode: 'single-user',
    approver: { role: 'architect', profile: 'toy-architect' },
    decisions,
    growth,
    approvedAt: '2026-12-09T17:40:00Z',
    subject: { base: confirmedBase, head: H, tree: confirmedTree },
  };
  const confirmation = options.confirmation?.(drafted) ?? drafted;
  // Every record the world holds is one its exact reader admits.
  parseVerifyRecord(canonical(confirmation), 'plan-approval');
  parseVerifyRecord(canonical(confirmedScaffold), 'plan-scaffold');
  parseVerifyRecord(canonical(contract), 'contract-head');
  const running = new Set(
    path === 'correspondence'
      ? decisions.filter((entry) => entry.decision === 'run').map((entry) => entry.group)
      : serverPlan.groups.map((group) => group.group),
  );
  const obligations = [
    ...new Set(
      serverPlan.groups.filter((group) => running.has(group.group)).flatMap((group) => group.steps),
    ),
  ].sort();
  const records = new Map<string, string>();
  for (const record of [serverPlan, contract, confirmation, confirmedScaffold, confirmedPlan])
    records.set(digestOf(record), canonical(record));
  const plan: CiVerifyPlan = {
    schemaVersion: 1,
    kind: 'ci-verify-plan',
    repository,
    run: { id: context.run.id, attempt: options.planAttempt ?? attempt },
    workflow,
    subject: context.subject,
    pin,
    plannedAt,
    binding,
    confirmation: digestOf(confirmation),
    path,
    groups: [...running].sort(),
    obligations,
    records: [...records.keys()].sort(),
  };
  return {
    context,
    serverPlan,
    binding,
    confirmedPlan,
    confirmedScaffold,
    confirmation,
    plan,
    records,
    inventory: inventoryOf(options.cases ?? confirmedCases),
    mode: options.mode ?? 'required',
    classes: new Map(serverPlan.steps.map((step) => [step.id, step.class])),
  };
}

// ---------------------------------------------------------------------------------------------
// The oracle of the derivation: the server scaffold of P's plan with V's inventory, and the server
// approval written out field by field from "The server plan in the queue run".

interface Derived {
  readonly scaffold: PlanScaffold;
  readonly scaffoldDigest: string;
  readonly approval: PlanApprovalV2;
  readonly approvalDigest: string;
}

function derive(w: World, inventory: CiCaseInventory): Derived {
  const scaffold = planScaffold({ binding: w.binding, basePlan: w.serverPlan, inventory });
  const scaffoldDigest = digestOf(scaffold);
  const confirmed = w.confirmation;
  // Row M7.6b (the architect's decision A): the server chooses the growth basis by package from its
  // own history, never the confirmation's named host scaffolds. The donor here holds no entry of
  // the package (`first`), so the basis is the server scaffold itself; the decision and approver
  // are the confirmation's.
  const growth: CaseGrowth =
    confirmed.growth.decision === 'within'
      ? { initial: scaffoldDigest, previous: null, decision: 'within', approver: null }
      : {
          initial: scaffoldDigest,
          previous: null,
          decision: 'approved',
          approver: confirmed.growth.approver,
        };
  const approval: PlanApprovalV2 = {
    schemaVersion: 2,
    kind: 'plan-approval',
    // A version-2 approval of the server scaffold: its binding and digest.
    binding: w.binding,
    scaffold: scaffoldDigest,
    // The confirmation's mode, approver and decisions.
    mode: confirmed.mode,
    approver: confirmed.approver,
    decisions: confirmed.decisions,
    growth,
    // Approved at P's planning time.
    approvedAt: w.plan.plannedAt,
    // The note says "the confirmation's subject", but a version-2 approval's binding names the
    // base and tree of its subject ("The plan approval, version 2"), so on the transfer path the
    // derived approval can only name the server's base and tree. The head is the run's pull
    // request head, the `head` that `serverApproval` takes. On the correspondence path this is the
    // confirmation's subject exactly; the transfer test shows the literal reading is no record.
    subject: { base: w.binding.base, head: w.context.subject.head, tree: w.binding.tree },
  };
  return { scaffold, scaffoldDigest, approval, approvalDigest: digestOf(approval) };
}

// ---------------------------------------------------------------------------------------------
// P's artifact.

interface PlanArtifact {
  readonly artifact: RunArtifact;
  /** The digest of the manifest's bytes: P's job output. */
  readonly digest: string;
}

function planArtifact(
  w: World,
  edit: {
    manifest?: unknown;
    text?: string;
    files?: (files: Map<string, Uint8Array>) => void;
  } = {},
): PlanArtifact {
  const manifest = edit.manifest ?? w.plan;
  const text = edit.text ?? JSON.stringify(manifest);
  const files = new Map([...w.records].map(([digest, record]) => [digest, encode(record)]));
  edit.files?.(files);
  return {
    artifact: { name: planArtifactName(w.plan.run.attempt), content: { manifest: text, files } },
    digest: sha(encode(text)),
  };
}

// ---------------------------------------------------------------------------------------------
// V's artifact: dispatches, step records, green record and manifest, all bound to the derived
// server approval unless a test changes them.

interface Sealed<R> {
  readonly record: R;
  readonly digest: string;
  readonly text: string;
}

function seal<R>(record: R): Sealed<R> {
  const text = canonical(record);
  return { record, digest: sha(text), text };
}

interface VerifyOptions {
  /** The cases V counted; the world's by default. */
  readonly inventory?: CiCaseInventory;
  /** The approval the dispatches and the green record name; the derived one by default. */
  readonly approval?: string;
  /** The steps V ran; P's obligations by default. */
  readonly ran?: readonly string[];
  readonly dispatch?: (dispatch: Dispatch, index: number) => Dispatch;
  readonly step?: (record: StepRecord) => StepRecord;
  /** Changes the green record; `null` writes none. */
  readonly green?: ((green: GreenRecord) => GreenRecord) | null;
}

interface VerifyParts {
  readonly derived: Derived;
  readonly dispatches: readonly Sealed<Dispatch>[];
  readonly steps: readonly Sealed<StepRecord>[];
  readonly green: Sealed<GreenRecord> | null;
  manifest: CiVerifyRun;
  files: Map<string, Uint8Array>;
  name: string;
  text: string | null;
}

function verifyParts(w: World, options: VerifyOptions = {}): VerifyParts {
  const inventory = options.inventory ?? w.inventory;
  const derived = derive(w, inventory);
  const approval = options.approval ?? derived.approvalDigest;
  const ran = options.ran ?? w.plan.obligations;
  const dispatches = ran.map((step, index) => {
    const dispatch: Dispatch = {
      schemaVersion: 1,
      kind: 'dispatch',
      run: verifyRun,
      sequence: index + 1,
      step,
      attempt: 1,
      binding: w.binding,
      approval,
      effective: {
        inputs: sha(`inputs of ${step}`),
        environment: serverProfile,
        tool: sha('tool'),
      },
      acquisition: null,
      startedAt: '2026-12-10T08:20:00Z',
    };
    return seal(options.dispatch?.(dispatch, index) ?? dispatch);
  });
  const steps = ran.map((step, index) => {
    const test = w.classes.get(step) === 'test';
    const record: StepRecord = {
      schemaVersion: 1,
      kind: 'step-record',
      run: verifyRun,
      step,
      class: w.classes.get(step) ?? 'build',
      attempt: 1,
      outcome: 'passed',
      origin: 'fresh',
      receipt: {
        dispatch: dispatches[index]!.digest,
        endedAt: '2026-12-10T08:21:00Z',
        exit: 0,
        report: test ? sha(`report of ${step}`) : null,
        cases: test ? { total: 3, passed: 3, failed: 0, skipped: 0 } : null,
        outputs: null,
      },
      original: null,
    };
    return seal(options.step?.(record) ?? record);
  });
  let green: Sealed<GreenRecord> | null = null;
  if (options.green !== null) {
    const record: GreenRecord = {
      schemaVersion: 1,
      kind: 'green-record',
      binding: w.binding,
      scaffold: derived.scaffoldDigest,
      approval,
      run: verifyRun,
      mode: w.mode,
      steps: ran
        .map((step, index) => ({ step, record: steps[index]!.digest }))
        .sort((left, right) => (left.step < right.step ? -1 : 1)),
      finishedAt: '2026-12-10T08:22:00Z',
    };
    green = seal(options.green?.(record) ?? record);
  }
  const files = new Map<string, Uint8Array>();
  for (const sealed of [...dispatches, ...steps, ...(green === null ? [] : [green])])
    files.set(sealed.digest, encode(sealed.text));
  const manifest: CiVerifyRun = {
    schemaVersion: 1,
    kind: 'ci-verify-run',
    repository,
    run: { id: w.context.run.id, attempt: w.context.run.attempt },
    workflow,
    subject: w.context.subject,
    pin,
    plan: {
      basePlan: w.binding.basePlan,
      serverApproval: derived.approvalDigest,
      confirmation: w.plan.confirmation,
      contract: w.binding.contract,
      profile: w.binding.profile,
    },
    obligations: w.plan.obligations,
    inventory,
    green: green?.digest ?? null,
    records: [...files.keys()].sort(),
  };
  return {
    derived,
    dispatches,
    steps,
    green,
    manifest,
    files,
    name: verifyArtifactName(w.context.run.attempt),
    text: null,
  };
}

function artifactOf(parts: VerifyParts): RunArtifact {
  return {
    name: parts.name,
    content: { manifest: parts.text ?? JSON.stringify(parts.manifest), files: parts.files },
  };
}

type Edit = (parts: VerifyParts, w: World) => void;

function verifyArtifact(w: World, options: VerifyOptions = {}, edit?: Edit): RunArtifact {
  const parts = verifyParts(w, options);
  edit?.(parts, w);
  return artifactOf(parts);
}

/** The plan G expects, built by the oracle; records every inventory `derive` is asked for. */
function expectedPlan(w: World, asked: CiCaseInventory[] = []): ExpectedPlan {
  return {
    basePlan: w.binding.basePlan,
    confirmation: w.plan.confirmation,
    contract: w.binding.contract,
    profile: w.binding.profile,
    package: w.binding.package,
    obligations: w.plan.obligations,
    classes: new Map(w.serverPlan.steps.map((step) => [step.id, step.class])),
    derive(inventory) {
      asked.push(inventory);
      const derived = derive(w, inventory);
      return { scaffold: derived.scaffoldDigest, serverApproval: derived.approvalDigest };
    },
  };
}

function admit(w: World, options: VerifyOptions = {}, edit?: Edit): VerifyRunAdmission {
  return admitVerifyRun(w.context, expectedPlan(w), [verifyArtifact(w, options, edit)]);
}

/**
 * A donor's history that holds no entry of the package (row M7.6b): the case `first`, so this run
 * sets the basis and the server approval's growth basis is its own scaffold.
 */
const firstRun: ServerGrowth = {
  config: resolveConfig(),
  history: {
    manifest: {} as History['manifest'],
    index: {
      schemaVersion: 1,
      kind: 'history-index',
      repository: 'toy-owner/toy-repo',
      entries: [],
      recordTips: [],
    },
    texts: new Map(),
    scaffolds: new Map(),
    plans: new Map(),
    greens: new Map(),
    steps: new Map(),
  },
  threshold: 0,
};

function judge(
  w: World,
  verify: readonly RunArtifact[],
  plans: readonly RunArtifact[] = [planArtifact(w).artifact],
  planDigest: string = planArtifact(w).digest,
): VerifyRunJudgement {
  return judgeServerVerify(w.context, planDigest, plans, verify, firstRun);
}

const withoutRecord = (records: readonly string[], digest: string) =>
  records.filter((entry) => entry !== digest);
const byStep = <R extends { readonly step: string }>(left: R, right: R) =>
  left.step < right.step ? -1 : left.step > right.step ? 1 : 0;

/** The judgement the oracle expects for V's untouched artifact. */
function assertVerified(w: World, judgement: VerifyRunJudgement, parts: VerifyParts): void {
  assert.equal(judgement.status, 'verified', `expected verified, got ${JSON.stringify(judgement)}`);
  if (judgement.status !== 'verified') return;
  assert.equal(judgement.digest, parts.green!.digest);
  assert.deepEqual(judgement.green, parts.green!.record);
  assert.deepEqual(
    [...judgement.steps].sort(byStep),
    parts.steps.map((sealed) => sealed.record).sort(byStep),
  );
  assert.deepEqual(judgement.serverApproval, parts.derived.approval);
  assert.equal(digestOf(judgement.serverApproval), parts.manifest.plan.serverApproval);
}

function assertRefused(
  answer: VerifyRunAdmission | VerifyRunJudgement,
  codes: readonly string[] | 'any',
  label: string,
): void {
  assert.equal(
    answer.status,
    'refused',
    `${label}: expected a refusal, got ${JSON.stringify(answer)}`,
  );
  if (answer.status !== 'refused' || codes === 'any') return;
  if (codes.length === 1) assert.equal(answer.code, codes[0], label);
  else assert.ok(codes.includes(answer.code), `${label}: ${answer.code} is not one of ${codes}`);
}

// ---------------------------------------------------------------------------------------------
// The consistent world.

test('the consistent world: V is verified under the server approval the spec derives', () => {
  const w = world();
  const parts = verifyParts(w);
  // The oracle's server approval, field by field, against the confirmation and P's plan.
  const approval = parts.derived.approval;
  assert.equal(approval.schemaVersion, 2);
  assert.equal(approval.kind, 'plan-approval');
  assert.deepEqual(approval.binding, {
    head: Q,
    tree: T,
    base: B,
    package: 'TOY-7',
    contract: digestOf(contract),
    profile: serverProfile,
    basePlan: digestOf(planAt(B)),
  });
  assert.equal(approval.scaffold, digestOf(parts.derived.scaffold));
  assert.equal(approval.mode, 'single-user');
  assert.deepEqual(approval.approver, { role: 'architect', profile: 'toy-architect' });
  assert.deepEqual(approval.subject, { base: B, head: H, tree: T });
  assert.deepEqual(approval.decisions, w.confirmation.decisions);
  // The server's basis (`first`: the donor holds no entry of the package): the scaffold itself;
  // the confirmation's named host scaffolds are not used (row M7.6b).
  assert.deepEqual(approval.growth, {
    initial: digestOf(parts.derived.scaffold),
    previous: null,
    decision: 'within',
    approver: null,
  });
  assert.equal(approval.approvedAt, plannedAt);
  parseVerifyRecord(canonical(approval), 'plan-approval');

  const judgement = judge(w, [artifactOf(parts)]);
  assertVerified(w, judgement, parts);
  // The confirmed tree with the server's own profile: the obligations are the groups that run.
  assert.deepEqual(w.plan.groups, ['toy-alpha', 'toy-build']);
  assert.equal(w.plan.obligations.length, 2);
});

test('admitVerifyRun admits V bound to the oracle plan and derives from V inventory alone', () => {
  const w = world({ cases: grownCases, path: 'transfer' });
  const parts = verifyParts(w);
  const asked: CiCaseInventory[] = [];
  const admission = admitVerifyRun(w.context, expectedPlan(w, asked), [artifactOf(parts)]);
  assert.equal(admission.status, 'admitted');
  if (admission.status !== 'admitted') return;
  assert.deepEqual(admission.manifest, parts.manifest);
  assert.deepEqual(admission.green, parts.green!.record);
  assert.deepEqual(
    [...admission.steps].sort(byStep),
    parts.steps.map((sealed) => sealed.record).sort(byStep),
  );
  assert.ok(asked.length >= 1, 'the admission derives the server approval');
  for (const inventory of asked) assert.deepEqual(inventory, inventoryOf(grownCases));
});

// ---------------------------------------------------------------------------------------------
// V's artifact: missing, ambiguous, unreadable.

test("artifact_missing: no artifact of V's name for the run's attempt", () => {
  const w = world({ attempt: 2 });
  assert.equal(admitVerifyRun(w.context, expectedPlan(w), [verifyArtifact(w)]).status, 'admitted');
  assertRefused(admitVerifyRun(w.context, expectedPlan(w), []), ['artifact_missing'], 'none');
  assertRefused(judge(w, []), ['artifact_missing'], 'none, judged');
  // P's prefix is not V's.
  const asPlan = verifyArtifact(w, {}, (parts) => {
    parts.name = planArtifactName(2);
  });
  assertRefused(
    admitVerifyRun(w.context, expectedPlan(w), [asPlan]),
    ['artifact_missing'],
    "under P's prefix",
  );
  // Only an earlier attempt's artifact, bound to that attempt.
  const earlier = verifyArtifact(w, {}, (parts) => {
    parts.name = verifyArtifactName(1);
    parts.manifest = { ...parts.manifest, run: { ...parts.manifest.run, attempt: 1 } };
  });
  assertRefused(
    admitVerifyRun(w.context, expectedPlan(w), [earlier]),
    ['artifact_missing', 'artifact_foreign_attempt'],
    'earlier attempt only',
  );
  // Beside the current attempt's artifact, the earlier one is not read.
  assert.equal(
    admitVerifyRun(w.context, expectedPlan(w), [earlier, verifyArtifact(w)]).status,
    'admitted',
  );
});

test('artifact_ambiguous: two artifacts of the same name, even identical ones', () => {
  const w = world();
  const one = verifyArtifact(w);
  assert.equal(admitVerifyRun(w.context, expectedPlan(w), [one]).status, 'admitted');
  assertRefused(
    admitVerifyRun(w.context, expectedPlan(w), [one, verifyArtifact(w)]),
    ['artifact_ambiguous'],
    'identical twins',
  );
  const unreadable: RunArtifact = { name: one.name, content: 'unreadable' };
  assertRefused(
    admitVerifyRun(w.context, expectedPlan(w), [one, unreadable]),
    ['artifact_ambiguous'],
    'beside an unreadable one',
  );
  assertRefused(judge(w, [one, verifyArtifact(w)]), ['artifact_ambiguous'], 'judged');
});

test('artifact_unreadable: the collection could not read V artifact', () => {
  const w = world();
  assert.equal(admitVerifyRun(w.context, expectedPlan(w), [verifyArtifact(w)]).status, 'admitted');
  const unreadable: RunArtifact = { name: verifyArtifactName(1), content: 'unreadable' };
  assertRefused(
    admitVerifyRun(w.context, expectedPlan(w), [unreadable]),
    ['artifact_unreadable'],
    'admission',
  );
  assertRefused(judge(w, [unreadable]), ['artifact_unreadable'], 'judged');
});

// ---------------------------------------------------------------------------------------------
// One change each, with its unchanged twin, through the admission and through G's judgement.

interface Case {
  readonly name: string;
  readonly options?: VerifyOptions | ((w: World) => VerifyOptions);
  readonly edit?: Edit;
  readonly codes: readonly VerifyRunRefusalCode[] | 'any';
  /** A disagreement the oracle reports without failing the suite (no gap in protection). */
  readonly todo?: string;
}

const changedManifest =
  (change: (manifest: CiVerifyRun, parts: VerifyParts, w: World) => unknown): Edit =>
  (parts, w) => {
    parts.manifest = change(parts.manifest, parts, w) as CiVerifyRun;
  };
const otherRun = '7340022';

const cases: readonly Case[] = [
  // manifest_unreadable
  {
    name: 'a manifest that is no JSON',
    edit: (parts) => {
      parts.text = 'manifest';
    },
    codes: ['manifest_unreadable'],
  },
  {
    name: "a manifest of P's kind",
    edit: (parts, w) => {
      parts.text = JSON.stringify(w.plan);
    },
    codes: ['manifest_unreadable'],
  },
  {
    name: 'a manifest with a field the schema does not know',
    edit: changedManifest((manifest) => ({ ...manifest, note: 'x' })),
    codes: ['manifest_unreadable'],
  },
  {
    name: 'a manifest with a duplicate key',
    edit: (parts) => {
      parts.text = JSON.stringify(parts.manifest).replace(/^\{/u, '{"green":null,');
    },
    codes: ['manifest_unreadable'],
  },
  {
    name: 'a manifest whose green record is not among its records',
    edit: changedManifest((manifest) => ({
      ...manifest,
      records: withoutRecord(manifest.records, manifest.green!),
    })),
    codes: ['manifest_unreadable'],
  },
  // foreign run, attempt, workflow
  {
    name: 'a manifest of another run',
    edit: changedManifest((manifest) => ({ ...manifest, run: { ...manifest.run, id: otherRun } })),
    codes: ['artifact_foreign_run'],
  },
  {
    name: 'a manifest of another attempt under the attempt name',
    edit: changedManifest((manifest) => ({ ...manifest, run: { ...manifest.run, attempt: 2 } })),
    codes: ['artifact_foreign_attempt'],
  },
  {
    name: 'a manifest of another workflow file',
    edit: changedManifest((manifest) => ({
      ...manifest,
      workflow: {
        ...manifest.workflow,
        ref: `${repository}/.github/workflows/other.yml@refs/heads/main`,
      },
    })),
    codes: ['artifact_foreign_workflow'],
  },
  {
    name: 'a manifest of another workflow commit',
    edit: changedManifest((manifest) => ({
      ...manifest,
      workflow: { ...manifest.workflow, sha: oid('another workflow commit') },
    })),
    codes: ['artifact_foreign_workflow'],
  },
  {
    name: 'a manifest of another repository',
    edit: changedManifest((manifest) => ({ ...manifest, repository: 'toy-owner/other-repo' })),
    codes: 'any',
  },
  // subject, pin, plan mismatch
  ...(['base', 'head', 'group', 'tree'] as const).map((field): Case => ({
    name: `a manifest with another subject ${field}`,
    edit: changedManifest((manifest) => ({
      ...manifest,
      subject: { ...manifest.subject, [field]: oid(`another ${field}`) },
    })),
    codes: ['artifact_subject_mismatch'],
  })),
  {
    name: 'a manifest with another pull request',
    edit: changedManifest((manifest) => ({
      ...manifest,
      subject: { ...manifest.subject, pullRequest: 18 },
    })),
    codes: ['artifact_subject_mismatch'],
  },
  {
    name: 'a manifest with another pin tag',
    edit: changedManifest((manifest) => ({ ...manifest, pin: { ...manifest.pin, tag: 'pin-10' } })),
    codes: ['artifact_pin_mismatch'],
  },
  {
    name: 'a manifest with another pin commit',
    edit: changedManifest((manifest) => ({
      ...manifest,
      pin: { ...manifest.pin, commit: oid('another pin commit') },
    })),
    codes: ['artifact_pin_mismatch'],
  },
  ...(['basePlan', 'serverApproval', 'confirmation', 'contract', 'profile'] as const).map(
    (field): Case => ({
      name: `a manifest naming another plan ${field}`,
      edit: changedManifest((manifest) => ({
        ...manifest,
        plan: { ...manifest.plan, [field]: sha(`another ${field}`) },
      })),
      codes: ['artifact_plan_mismatch'],
    }),
  ),
  {
    // V ran under the confirmation's own profile: the server binds its own environment.
    name: "a manifest naming the confirmation's profile",
    edit: changedManifest((manifest) => ({
      ...manifest,
      plan: { ...manifest.plan, profile: confirmedProfile },
    })),
    codes: ['artifact_plan_mismatch'],
  },
  // An inventory other than V's binds nothing.
  {
    name: 'a manifest whose inventory is not the one its records were derived from',
    edit: changedManifest((manifest) => ({ ...manifest, inventory: inventoryOf(grownCases) })),
    codes: ['artifact_plan_mismatch'],
  },
  {
    name: 'a manifest whose plan matches another inventory than its green record and dispatches',
    edit: changedManifest((manifest, _parts, w) => ({
      ...manifest,
      inventory: inventoryOf(grownCases),
      plan: {
        ...manifest.plan,
        serverApproval: derive(w, inventoryOf(grownCases)).approvalDigest,
      },
    })),
    codes: ['receipt_unbound', 'green_unbound'],
  },
  // obligations_incomplete
  {
    name: 'a manifest without one of the expected obligations',
    edit: changedManifest((manifest) => ({
      ...manifest,
      obligations: manifest.obligations.slice(1),
    })),
    codes: ['obligations_incomplete'],
  },
  {
    name: 'a manifest with an obligation P did not plan',
    edit: changedManifest((manifest) => ({
      ...manifest,
      obligations: [...manifest.obligations, 'f'.repeat(64)].sort(),
    })),
    codes: 'any',
  },
  {
    name: 'V ran one obligation less, its manifest naming the full set',
    options: (w) => ({ ran: w.plan.obligations.slice(1) }),
    codes: ['obligations_incomplete', 'green_unbound'],
  },
  // evidence_unbound
  {
    name: 'a record file the manifest does not name',
    edit: (parts, w) => {
      const text = canonical(w.confirmation);
      parts.files.set(sha(text), encode(text));
    },
    codes: ['evidence_unbound'],
  },
  {
    name: 'a named step record that the artifact does not carry',
    edit: (parts) => {
      parts.files.delete(parts.steps[0]!.digest);
    },
    codes: ['evidence_unbound'],
  },
  {
    name: 'a record file whose bytes are not its digest',
    edit: (parts) => {
      parts.files.set(parts.dispatches[0]!.digest, encode(`${parts.dispatches[0]!.text} `));
    },
    codes: ['evidence_unbound'],
  },
  // receipt_unbound
  {
    name: 'a receipt without its dispatch',
    edit: (parts) => {
      const dispatch = parts.dispatches[0]!.digest;
      parts.files.delete(dispatch);
      parts.manifest = {
        ...parts.manifest,
        records: withoutRecord(parts.manifest.records, dispatch),
      };
    },
    codes: ['receipt_unbound'],
  },
  {
    name: 'dispatches under the confirmation instead of the server approval',
    options: {
      dispatch: (dispatch) => ({ ...dispatch, approval: sha('a confirmation') }),
    },
    codes: ['receipt_unbound'],
  },
  {
    name: 'dispatches under no approval',
    options: { dispatch: (dispatch) => ({ ...dispatch, approval: null }) },
    codes: ['receipt_unbound'],
  },
  {
    name: 'a dispatch of another step',
    options: {
      dispatch: (dispatch, index) =>
        index === 0 ? { ...dispatch, step: sha('another step') } : dispatch,
    },
    codes: ['receipt_unbound'],
  },
  {
    name: 'a dispatch bound to the pull request head instead of Q',
    options: {
      dispatch: (dispatch) => ({ ...dispatch, binding: { ...dispatch.binding, head: H } }),
    },
    codes: ['receipt_unbound'],
  },
  // green_unbound
  {
    name: 'a green record bound to the confirmed scaffold',
    options: {
      green: (green) => ({ ...green, scaffold: sha('the confirmed scaffold') }),
    },
    codes: ['green_unbound'],
  },
  {
    name: 'a green record under another approval than its dispatches',
    options: { green: (green) => ({ ...green, approval: sha('a confirmation') }) },
    codes: ['green_unbound', 'receipt_unbound'],
  },
  {
    name: 'a green record bound to the pull request head',
    options: { green: (green) => ({ ...green, binding: { ...green.binding, head: H } }) },
    codes: ['green_unbound', 'receipt_unbound'],
  },
  {
    // Found by this counter-test as a disagreement and rated major in review round 1: a green
    // record names the steps that passed in its own run, so step records and dispatches of another
    // verify run are refused (fixed).
    name: 'a green record of another verify run than its step records',
    options: { green: (green) => ({ ...green, run: sha('another verify run').slice(0, 32) }) },
    codes: ['green_unbound', 'receipt_unbound'],
  },
  {
    // As above: a receipt naming a dispatch of another verify run is refused (fixed).
    name: 'a dispatch of another verify run than its step record',
    options: {
      dispatch: (dispatch, index) =>
        index === 0 ? { ...dispatch, run: sha('another verify run').slice(0, 32) } : dispatch,
    },
    codes: ['receipt_unbound'],
  },
  {
    name: 'a manifest naming a step record as its green record',
    edit: changedManifest((manifest, parts) => ({ ...manifest, green: parts.steps[0]!.digest })),
    codes: ['green_unbound'],
  },
  {
    // Beyond the spec's list: a green record naming a failed step is no green run.
    name: 'a green record naming a failed step record',
    options: {
      step: (record) =>
        record.class === 'build' && record.origin === 'fresh'
          ? { ...record, outcome: 'failed', receipt: { ...record.receipt, exit: 1 } }
          : record,
    },
    codes: 'any',
  },
  // The first binding that fails names the refusal.
  {
    name: 'order: another run and another plan',
    edit: changedManifest((manifest) => ({
      ...manifest,
      run: { ...manifest.run, id: otherRun },
      plan: { ...manifest.plan, serverApproval: sha('x') },
    })),
    codes: ['artifact_foreign_run'],
  },
  {
    name: 'order: another run and another attempt',
    edit: changedManifest((manifest) => ({ ...manifest, run: { id: otherRun, attempt: 2 } })),
    codes: ['artifact_foreign_run'],
  },
  {
    name: 'order: another attempt and another subject',
    edit: changedManifest((manifest) => ({
      ...manifest,
      run: { ...manifest.run, attempt: 2 },
      subject: { ...manifest.subject, group: oid('another group') },
    })),
    codes: ['artifact_foreign_attempt'],
  },
  {
    name: 'order: another workflow and another pin',
    edit: changedManifest((manifest) => ({
      ...manifest,
      workflow: { ...manifest.workflow, sha: oid('x') },
      pin: { ...manifest.pin, tag: 'pin-10' },
    })),
    codes: ['artifact_foreign_workflow'],
  },
  {
    name: 'order: another subject and another plan',
    edit: changedManifest((manifest) => ({
      ...manifest,
      subject: { ...manifest.subject, tree: oid('x') },
      plan: { ...manifest.plan, contract: sha('x') },
    })),
    codes: ['artifact_subject_mismatch'],
  },
  {
    name: 'order: another pin and another plan',
    edit: changedManifest((manifest) => ({
      ...manifest,
      pin: { ...manifest.pin, commit: oid('x') },
      plan: { ...manifest.plan, contract: sha('x') },
    })),
    codes: ['artifact_pin_mismatch'],
  },
  {
    name: 'order: another plan and incomplete obligations',
    edit: changedManifest((manifest) => ({
      ...manifest,
      plan: { ...manifest.plan, profile: sha('x') },
      obligations: manifest.obligations.slice(1),
    })),
    codes: ['artifact_plan_mismatch'],
  },
  {
    name: 'order: incomplete obligations and an unnamed record file',
    edit: (parts, w) => {
      parts.manifest = { ...parts.manifest, obligations: parts.manifest.obligations.slice(1) };
      const text = canonical(w.confirmation);
      parts.files.set(sha(text), encode(text));
    },
    codes: ['obligations_incomplete'],
  },
  {
    name: 'order: an unnamed record file and unbound dispatches',
    options: { dispatch: (dispatch) => ({ ...dispatch, approval: sha('a confirmation') }) },
    edit: (parts, w) => {
      const text = canonical(w.confirmation);
      parts.files.set(sha(text), encode(text));
    },
    codes: ['evidence_unbound'],
  },
  {
    name: 'order: an unnamed record file and a green record on the confirmed scaffold',
    options: { green: (green) => ({ ...green, scaffold: sha('the confirmed scaffold') }) },
    edit: (parts, w) => {
      const text = canonical(w.confirmation);
      parts.files.set(sha(text), encode(text));
    },
    codes: ['evidence_unbound'],
  },
  {
    // DISAGREEMENT (minor, both refuse): the design note lists "evidence, receipt or green record
    // unbound" as the order in which the first failing binding is named; the implementation
    // checks the green record before the receipts and answers `green_unbound`.
    name: 'order: unbound dispatches and a green record on the confirmed scaffold',
    options: {
      dispatch: (dispatch) => ({ ...dispatch, approval: sha('a confirmation') }),
      green: (green) => ({ ...green, scaffold: sha('the confirmed scaffold') }),
    },
    codes: ['receipt_unbound'],
    todo: 'the implementation names green_unbound first; see the comment',
  },
];

for (const entry of cases) {
  test(`refused: ${entry.name}`, entry.todo === undefined ? {} : { todo: entry.todo }, () => {
    const w = world();
    const options = typeof entry.options === 'function' ? entry.options(w) : (entry.options ?? {});
    // The unchanged twin is admitted and verified.
    const twin = verifyParts(w);
    assert.equal(admitVerifyRun(w.context, expectedPlan(w), [artifactOf(twin)]).status, 'admitted');
    assertVerified(w, judge(w, [artifactOf(twin)]), twin);
    // The change is refused by the admission and by G's judgement alike.
    const changed = verifyArtifact(w, options, entry.edit);
    const admission = admitVerifyRun(w.context, expectedPlan(w), [changed]);
    assertRefused(admission, entry.codes, `${entry.name} (admission)`);
    const judgement = judge(w, [changed]);
    assertRefused(judgement, entry.codes, `${entry.name} (judgement)`);
    if (admission.status === 'refused' && judgement.status === 'refused')
      assert.equal(judgement.code, admission.code, `${entry.name}: the same refusal`);
  });
}

// ---------------------------------------------------------------------------------------------
// A V without a green record.

test('a V without a green record is failed, once its artifact is bound', () => {
  const w = world();
  const failedStep = (record: StepRecord): StepRecord =>
    record.class === 'test' && record.origin === 'fresh'
      ? {
          ...record,
          outcome: 'failed',
          receipt: {
            ...record.receipt,
            exit: 1,
            cases: { total: 3, passed: 2, failed: 1, skipped: 0 },
          },
        }
      : record;
  const twin = verifyParts(w);
  assertVerified(w, judge(w, [artifactOf(twin)]), twin);
  const failed = verifyParts(w, { green: null, step: failedStep });
  assert.equal(failed.manifest.green, null);
  const admission = admitVerifyRun(w.context, expectedPlan(w), [artifactOf(failed)]);
  assert.deepEqual(admission, { status: 'failed', manifest: failed.manifest });
  assert.deepEqual(judge(w, [artifactOf(failed)]), { status: 'failed' });
  // A failed run of another run, or under another plan, is not V's failure: it is refused.
  const foreign = verifyArtifact(w, { green: null, step: failedStep }, (parts) => {
    parts.manifest = { ...parts.manifest, run: { ...parts.manifest.run, id: otherRun } };
  });
  assertRefused(judge(w, [foreign]), ['artifact_foreign_run'], 'failed, another run');
  const otherPlan = verifyArtifact(w, { green: null, step: failedStep }, (parts) => {
    parts.manifest = { ...parts.manifest, plan: { ...parts.manifest.plan, basePlan: sha('x') } };
  });
  assertRefused(judge(w, [otherPlan]), ['artifact_plan_mismatch'], 'failed, another plan');
});

// ---------------------------------------------------------------------------------------------
// P's plan: bound by the digest of its manifest's bytes.

test('plan_missing: no artifact of P has the manifest whose digest P named', () => {
  const w = world();
  const plan = planArtifact(w);
  const verify = [verifyArtifact(w)];
  assert.equal(judge(w, verify, [plan.artifact], plan.digest).status, 'verified');
  assertRefused(judge(w, verify, [], plan.digest), ['plan_missing'], 'no plan artifact');
  assertRefused(
    judge(w, verify, [plan.artifact], sha('another manifest')),
    ['plan_missing'],
    'a digest that is not P manifest',
  );
  // The same manifest with its keys in another order is other bytes: not the manifest P named.
  const reordered = planArtifact(w, { manifest: reversedKeys(w.plan) });
  assert.notEqual(reordered.digest, plan.digest);
  assertRefused(
    judge(w, verify, [reordered.artifact], plan.digest),
    ['plan_missing'],
    'a reordered copy only',
  );
  // A plan artifact the collection could not read has no manifest to bind.
  assertRefused(
    judge(w, verify, [{ name: planArtifactName(1), content: 'unreadable' }], plan.digest),
    ['plan_missing', 'plan_unreadable'],
    'an unreadable plan artifact only',
  );
});

test('plan_unreadable: the bound manifest without exactly its records under their digests', () => {
  const w = world();
  const verify = [verifyArtifact(w)];
  const plan = planArtifact(w);
  assert.equal(judge(w, verify, [plan.artifact], plan.digest).status, 'verified');
  const confirmation = w.plan.confirmation;
  const variants: readonly [string, PlanArtifact][] = [
    [
      'a named record missing',
      planArtifact(w, { files: (files) => void files.delete(confirmation) }),
    ],
    [
      'a record file the manifest does not name',
      planArtifact(w, {
        files: (files) => void files.set(sha('stray'), encode('stray')),
      }),
    ],
    [
      'a named record whose bytes are not its digest',
      planArtifact(w, {
        files: (files) => void files.set(confirmation, encode(`${w.records.get(confirmation)} `)),
      }),
    ],
    ['a manifest that is no plan manifest', planArtifact(w, { text: 'manifest' })],
    ['a manifest of V kind', planArtifact(w, { text: JSON.stringify(verifyParts(w).manifest) })],
  ];
  for (const [label, variant] of variants)
    assertRefused(judge(w, verify, [variant.artifact], variant.digest), ['plan_unreadable'], label);
  // Each named record missing in turn, the contract head included: "exactly the records it names".
  for (const digest of w.plan.records) {
    const kind = (JSON.parse(w.records.get(digest)!) as { kind: string }).kind;
    const lacking = planArtifact(w, { files: (files) => void files.delete(digest) });
    assertRefused(
      judge(w, verify, [lacking.artifact], lacking.digest),
      ['plan_unreadable'],
      `without the ${kind}`,
    );
  }

  // The confirmed scaffold is not carried: the manifest names only what the schema requires.
  const scaffold = digestOf(w.confirmedScaffold);
  const lean = planArtifact(w, {
    manifest: { ...w.plan, records: withoutRecord(w.plan.records, scaffold) },
    files: (files) => void files.delete(scaffold),
  });
  assertRefused(judge(w, verify, [lean.artifact], lean.digest), ['plan_unreadable'], 'no scaffold');

  // A carried record its exact reader refuses, though bound by its digest.
  const notARecord = canonical({ kind: 'plan-approval', schemaVersion: 2 });
  const broken = planArtifact(w, {
    manifest: {
      ...w.plan,
      confirmation: sha(notARecord),
      records: [...withoutRecord(w.plan.records, confirmation), sha(notARecord)].sort(),
    },
    files: (files) => {
      files.delete(confirmation);
      files.set(sha(notARecord), encode(notARecord));
    },
  });
  assertRefused(
    judge(w, verify, [broken.artifact], broken.digest),
    ['plan_unreadable'],
    'a confirmation its reader refuses',
  );
});

test('plan_foreign: a plan of another run, workflow, subject, pin or repository', () => {
  const w = world();
  const verify = [verifyArtifact(w)];
  const plan = planArtifact(w);
  assert.equal(judge(w, verify, [plan.artifact], plan.digest).status, 'verified');
  const subject = w.plan.subject;
  const variants: readonly [string, CiVerifyPlan][] = [
    ['another run', { ...w.plan, run: { ...w.plan.run, id: otherRun } }],
    [
      'another workflow file',
      {
        ...w.plan,
        workflow: { ...workflow, ref: `${repository}/.github/workflows/other.yml@refs/heads/main` },
      },
    ],
    ['another workflow commit', { ...w.plan, workflow: { ...workflow, sha: oid('other') } }],
    ['another pull request head', { ...w.plan, subject: { ...subject, head: oid('other H') } }],
    ['another pull request', { ...w.plan, subject: { ...subject, pullRequest: 18 } }],
    [
      'another group commit',
      {
        ...w.plan,
        subject: { ...subject, group: oid('other Q') },
        binding: { ...w.plan.binding, head: oid('other Q') },
      },
    ],
    [
      'another tree',
      {
        ...w.plan,
        subject: { ...subject, tree: oid('other T') },
        binding: { ...w.plan.binding, tree: oid('other T') },
      },
    ],
    [
      'another base',
      {
        ...w.plan,
        subject: { ...subject, base: oid('other B') },
        binding: { ...w.plan.binding, base: oid('other B') },
      },
    ],
    ['another pin tag', { ...w.plan, pin: { ...pin, tag: 'pin-10' } }],
    ['another pin commit', { ...w.plan, pin: { ...pin, commit: oid('other pin') } }],
    ['another repository', { ...w.plan, repository: 'toy-owner/other-repo' }],
  ];
  for (const [label, manifest] of variants) {
    const foreign = planArtifact(w, { manifest });
    assertRefused(judge(w, verify, [foreign.artifact], foreign.digest), ['plan_foreign'], label);
  }
});

test("the plan of P's earlier attempt still binds V after a rerun of the failed jobs", () => {
  const w = world({ attempt: 2, planAttempt: 1 });
  const plan = planArtifact(w);
  assert.equal(plan.artifact.name, planArtifactName(1));
  const parts = verifyParts(w);
  assert.equal(parts.name, verifyArtifactName(2));
  assertVerified(w, judge(w, [artifactOf(parts)], [plan.artifact], plan.digest), parts);
});

// ---------------------------------------------------------------------------------------------
// Forged copies of P's artifact: V can withhold the plan, never change it.

test('a forged copy of P manifest with a changed record never yields a judgement from it', () => {
  const w = world();
  const parts = verifyParts(w);
  const verify = [artifactOf(parts)];
  const genuine = planArtifact(w);
  assertVerified(w, judge(w, verify, [genuine.artifact], genuine.digest), parts);

  // A confirmation that runs only the build: what a V would like P to have planned.
  const forgedWorld = world({ exclude: ['toy-alpha', 'toy-beta'] });
  const changed = forgedWorld.confirmation;
  const confirmation = w.plan.confirmation;

  // The same manifest bytes, the changed confirmation under the genuine one's name.
  const sameName = planArtifact(w, {
    files: (files) => void files.set(confirmation, encode(canonical(changed))),
  });
  assert.equal(sameName.digest, genuine.digest);
  // The same manifest bytes, the changed confirmation under its own digest instead.
  const ownName = planArtifact(w, {
    files: (files) => {
      files.delete(confirmation);
      files.set(digestOf(changed), encode(canonical(changed)));
    },
  });
  for (const [label, forged] of [
    ['same name', sameName],
    ['own name', ownName],
  ] as const) {
    assertRefused(
      judge(w, verify, [genuine.artifact, forged.artifact], genuine.digest),
      ['plan_unreadable'],
      `${label}, beside the genuine artifact`,
    );
    assertRefused(
      judge(w, verify, [forged.artifact, genuine.artifact], genuine.digest),
      ['plan_unreadable'],
      `${label}, before the genuine artifact`,
    );
    assertRefused(
      judge(w, verify, [forged.artifact], genuine.digest),
      ['plan_unreadable'],
      `${label}, alone`,
    );
  }

  // A changed manifest naming the changed records is another manifest: it binds nothing.
  const forged = planArtifact(forgedWorld);
  assert.notEqual(forged.digest, genuine.digest);
  const judgement = judge(w, verify, [forged.artifact, genuine.artifact], genuine.digest);
  assertVerified(w, judgement, parts);
  if (judgement.status === 'verified')
    assert.deepEqual(judgement.serverApproval.decisions, w.confirmation.decisions);
  assertRefused(judge(w, verify, [forged.artifact], genuine.digest), ['plan_missing'], 'alone');
  // V's artifact made for the changed plan is judged against the genuine one and refused.
  const forVerify = [verifyArtifact(forgedWorld)];
  const refused = judge(w, forVerify, [forged.artifact, genuine.artifact], genuine.digest);
  assert.notEqual(refused.status, 'verified');
  assertRefused(refused, 'any', 'V made for the changed plan');
});

// ---------------------------------------------------------------------------------------------
// Key order is no fact.

test('key order of a manifest is no fact', () => {
  const w = world();
  const parts = verifyParts(w);
  const plain = judge(w, [artifactOf(parts)]);
  assertVerified(w, plain, parts);

  // V's manifest with every key in reverse order and indented: the same judgement.
  const reordered = verifyArtifact(w, {}, (changed) => {
    changed.text = JSON.stringify(reversedKeys(changed.manifest), null, 2);
  });
  assert.deepEqual(judge(w, [reordered]), plain);
  assert.equal(admitVerifyRun(w.context, expectedPlan(w), [reordered]).status, 'admitted');

  // P's manifest in reverse key order, named by the digest of those bytes: the same judgement.
  const reversedPlan = planArtifact(w, { manifest: reversedKeys(w.plan) });
  assert.deepEqual(
    judge(w, [artifactOf(parts)], [reversedPlan.artifact], reversedPlan.digest),
    plain,
  );

  // A reordered copy of P's manifest with a changed record, beside the genuine artifact: its bytes
  // are not the manifest P named, so nothing it carries counts.
  const genuine = planArtifact(w);
  const confirmation = w.plan.confirmation;
  const forgedCopy = planArtifact(w, {
    manifest: reversedKeys(w.plan),
    files: (files) =>
      void files.set(
        confirmation,
        encode(canonical(world({ exclude: ['toy-alpha', 'toy-beta'] }).confirmation)),
      ),
  });
  assert.deepEqual(
    judge(w, [artifactOf(parts)], [forgedCopy.artifact, genuine.artifact], genuine.digest),
    plain,
  );
});

// ---------------------------------------------------------------------------------------------
// The confirmation applied once more on the server's scaffold, with V's inventory.

test("the confirmed tree corresponds whatever inventory and profile the architect's host had", () => {
  const w = world({ cases: grownCases });
  assert.notDeepEqual(w.inventory, w.confirmedScaffold.inventory);
  assert.notEqual(w.binding.profile, w.confirmation.binding.profile);
  const parts = verifyParts(w);
  const judgement = judge(w, [artifactOf(parts)]);
  assertVerified(w, judgement, parts);
  if (judgement.status !== 'verified') return;
  // The server approval names the scaffold of V's inventory and the server's own profile.
  assert.equal(
    judgement.serverApproval.scaffold,
    digestOf(
      planScaffold({
        binding: w.binding,
        basePlan: w.serverPlan,
        inventory: inventoryOf(grownCases),
      }),
    ),
  );
  assert.equal(judgement.serverApproval.binding.profile, serverProfile);
  // A green record made under the confirmed inventory's derivation is not V's.
  const confirmedDerivation = derive(w, inventoryOf(confirmedCases));
  const stale = verifyArtifact(w, {}, (changed) => {
    changed.manifest = {
      ...changed.manifest,
      plan: { ...changed.manifest.plan, serverApproval: confirmedDerivation.approvalDigest },
    };
  });
  assertRefused(judge(w, [stale]), ['artifact_plan_mismatch'], 'confirmed inventory');
});

test('on the confirmed tree another selection or head is confirmation_stale', () => {
  const twin = world();
  assert.equal(judge(twin, [verifyArtifact(twin)]).status, 'verified');

  // The confirmation is bound to another contract revision than the server's plan.
  const otherContract: ContractHeadV2 = { ...contract, scope: ['docs/', 'toy/'] };
  const selection = world({ confirmedContract: otherContract });
  const bySelection = judge(selection, [verifyArtifact(selection)]);
  assert.equal(bySelection.status, 'confirmation_stale', JSON.stringify(bySelection));
  if (bySelection.status === 'confirmation_stale') assert.match(bySelection.detail, /selection/u);

  // The confirmation names another pull request head than the queue entry's H.
  const head = world({
    confirmation: (approval) => ({
      ...approval,
      subject: { ...approval.subject, head: oid('another head') },
    }),
  });
  const byHead = judge(head, [verifyArtifact(head)]);
  assert.equal(byHead.status, 'confirmation_stale', JSON.stringify(byHead));
  if (byHead.status === 'confirmation_stale') assert.match(byHead.detail, /head/u);
});

test('the transfer path: a moved base transfers, with V inventory and the server profile', () => {
  const w = world({ path: 'transfer', cases: grownCases, mode: 'observing' });
  assert.notEqual(w.binding.basePlan, w.confirmation.binding.basePlan);
  assert.equal(w.plan.records.length, 5);
  const parts = verifyParts(w);
  const approval = parts.derived.approval;
  // Growth `approved` with its approver; the initial basis named the confirmed scaffold.
  assert.deepEqual(approval.growth, {
    initial: parts.derived.scaffoldDigest,
    previous: null,
    decision: 'approved',
    approver: { role: 'owner', profile: null },
  });
  assert.equal(approval.mode, 'single-user');
  // The derived approval names the server's base and tree: the confirmation's subject (B0, T0)
  // beside the server's binding (B, T) is no version-2 record.
  assert.deepEqual(approval.subject, { base: B, head: H, tree: T });
  parseVerifyRecord(canonical(approval), 'plan-approval');
  assert.throws(() =>
    parseVerifyRecord(canonical({ ...approval, subject: w.confirmation.subject }), 'plan-approval'),
  );
  const judgement = judge(w, [artifactOf(parts)]);
  assertVerified(w, judgement, parts);
  assert.deepEqual(verifyInputOf(judgement), {
    digest: parts.green!.digest,
    mode: 'observing',
    contract: digestOf(contract),
    recheck: { outcome: 'holds' },
  });
});

test('a moved rule is configuration_changed on the transfer path, another selection on the confirmed tree', () => {
  const moved = sha('another configuration text');
  const transfer = world({ path: 'transfer', confirmedConfiguration: moved });
  const byTransfer = judge(transfer, [verifyArtifact(transfer)]);
  assert.equal(byTransfer.status, 'confirmation_stale', JSON.stringify(byTransfer));
  if (byTransfer.status === 'confirmation_stale')
    assert.match(byTransfer.detail, /configuration_changed/u);
  // On the confirmed tree the base plan is compared whole: another one is another selection.
  const corresponding = world({ confirmedConfiguration: moved });
  const byCorrespondence = judge(corresponding, [verifyArtifact(corresponding)]);
  assert.equal(byCorrespondence.status, 'confirmation_stale', JSON.stringify(byCorrespondence));
  if (byCorrespondence.status === 'confirmation_stale')
    assert.match(byCorrespondence.detail, /selection/u);
});

test('the transfer path: an excluded group or another contract is confirmation_stale', () => {
  const excluded = world({ path: 'transfer', exclude: ['toy-beta'] });
  const byExclusion = judge(excluded, [verifyArtifact(excluded)]);
  assert.equal(byExclusion.status, 'confirmation_stale', JSON.stringify(byExclusion));
  if (byExclusion.status === 'confirmation_stale')
    assert.match(byExclusion.detail, /group_excluded/u);

  const otherContract: ContractHeadV2 = { ...contract, scope: ['docs/', 'toy/'] };
  const contracted = world({ path: 'transfer', confirmedContract: otherContract });
  const byContract = judge(contracted, [verifyArtifact(contracted)]);
  assert.equal(byContract.status, 'confirmation_stale', JSON.stringify(byContract));
  if (byContract.status === 'confirmation_stale')
    assert.match(byContract.detail, /contract_changed/u);
});

// ---------------------------------------------------------------------------------------------
// judgeVerifyRun on P's plan as read, and the verify input.

test('judgeVerifyRun judges from the plan and the records it is given', () => {
  // The transfer path, so that the confirmed base plan is a record of its own.
  const w = world({ path: 'transfer' });
  const parts = verifyParts(w);
  const verify = [artifactOf(parts)];
  assertVerified(w, judgeVerifyRun(w.context, w.plan, w.records, verify, firstRun), parts);
  // G derives from the server's base plan, the confirmation, and the confirmed scaffold and base
  // plan: without any of them there is no plan to judge from. (The contract head travels for V's
  // store; that P's artifact carries it is the artifact check's, below in `plan_unreadable`.)
  const needed: readonly [string, string][] = [
    ["the server's base plan", w.binding.basePlan],
    ['the confirmation', w.plan.confirmation],
    ['the confirmed scaffold', digestOf(w.confirmedScaffold)],
    ['the confirmed base plan', digestOf(w.confirmedPlan)],
  ];
  for (const [label, digest] of needed) {
    const lacking = new Map(w.records);
    assert.ok(lacking.delete(digest), label);
    assertRefused(
      judgeVerifyRun(w.context, w.plan, lacking, verify, firstRun),
      ['plan_unreadable'],
      `without ${label}`,
    );
  }
  // A record under its digest that its exact reader refuses.
  const unreadable = new Map(w.records);
  unreadable.set(digestOf(w.confirmedScaffold), '{"kind":"plan-scaffold"}');
  assertRefused(
    judgeVerifyRun(w.context, w.plan, unreadable, verify, firstRun),
    ['plan_unreadable'],
    'an unreadable confirmed scaffold',
  );
  // A plan foreign to the run is refused where G takes P's plan from its artifact
  // (`judgeServerVerify`, the plan_foreign test above); `judgeVerifyRun` judges the plan it is given.
  assertRefused(
    judgeVerifyRun(w.context, w.plan, w.records, [], firstRun),
    ['artifact_missing'],
    'no V',
  );
});

test('only a verified judgement yields a verify input', () => {
  const w = world();
  const parts = verifyParts(w);
  const verified = judge(w, [artifactOf(parts)]);
  assert.deepEqual(verifyInputOf(verified), {
    digest: parts.green!.digest,
    mode: 'required',
    contract: w.binding.contract,
    recheck: { outcome: 'holds' },
  });
  const failed = judge(w, [verifyArtifact(w, { green: null })]);
  assert.equal(failed.status, 'failed');
  assert.equal(verifyInputOf(failed), null);
  assert.equal(verifyInputOf(judge(w, [])), null);
  assert.equal(verifyInputOf(judge(w, [verifyArtifact(w)], [])), null);
  const stale = world({ path: 'transfer', exclude: ['toy-beta'] });
  assert.equal(verifyInputOf(judge(stale, [verifyArtifact(stale)])), null);
  assert.equal(verifyInputOf({ status: 'confirmation_stale', detail: 'group_excluded' }), null);
  assert.equal(verifyInputOf({ status: 'refused', code: 'plan_foreign' }), null);
  assert.equal(verifyInputOf({ status: 'failed' }), null);
});
