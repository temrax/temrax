// Counter-test (Gegenprobe) of the server's reading of a confirmation (row M7.5b2): the pure
// functions `correspondence` (REQ-VERIFY-024) and `transferConfirmation` (REQ-VERIFY-020,
// decision D-7).
//
// The oracle was written from the contract text alone: the paragraphs "The plan approval, version
// 2" and "The server's reading of a confirmation" of docs/design/verify-contracts.md with its record
// table, and rows REQ-VERIFY-020 and REQ-VERIFY-024 of docs/requirements/verify.md. No expectation
// was taken from the implementation or from its own tests. For the moved base, Git's own
// `merge-tree --write-tree` forms the trees, an oracle independent of the package.
//
// Row M7.6a follows the owner's decision of 2026-12-10 (variant C, the register rows as amended):
// the confirmation binds the selection and the server its own environment, so the case inventory
// and the environment profile are no longer compared, and the field is named `selection`.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type {
  BasePlan,
  ContractHead,
  PlanApprovalV2,
  PlanBinding,
  PlanScaffold,
  PlanSubject,
} from '@temrax/schema/verify';
import {
  baseConfiguration,
  basePlan,
  changedPaths,
  correspondence,
  planBinding,
  planScaffold,
  recordDigest,
  transferConfirmation,
  VerifyRefusal,
  type AdapterGroup,
  type Confirmed,
  type Correspondence,
  type GitRepository,
  type ServerPlan,
  type StepDraft,
  type Transfer,
} from '../src/index.ts';
import { approvalOf, decisions, type Choice } from './support/approved.ts';
import {
  buildStep,
  testStep,
  toyContract,
  toyFiles,
  toyGroups,
  toyInventory,
  toyProfile,
  toyRepository,
  type ToyRepository,
} from './support/world.ts';

// ---------------------------------------------------------------------------------------------
// The records: a confirmation as stored and the server's plan, built from named parameters.
// ---------------------------------------------------------------------------------------------

/** A Git object ID of a SHA-1 repository. */
const objectId = (digit: string): string => digit.repeat(40);
/** A SHA-256 digest. */
const digestOf = (digit: string): string => digit.repeat(64);

/** The base the pull request was confirmed on. */
const B = objectId('b');
/** The pull request's head. */
const H = objectId('c');
/** The merge commit the confirming command formed, with parents B and H. */
const M = objectId('d');
/** The tree of the predicted merge. */
const T = objectId('e');
/** The server's group commit on the same base, with the same tree. */
const S = objectId('a');
/** A moved base, the server's group commit on it, and that commit's tree. */
const B2 = objectId('2');
const S2 = objectId('3');
const T2 = objectId('4');
/** Another commit or tree, named by no record of the confirmation. */
const X = objectId('7');

const configurationDigest = digestOf('1');
const otherConfiguration = digestOf('8');
const otherProfile = digestOf('9');
const otherContract: ContractHead = toyContract({ risks: ['other-risk', 'toy-risk'] });
/** A wider list of changed paths than the confirmed plan's, which only changes its digest. */
const wider: readonly string[] = ['docs/toy.md', 'toy/src/alpha.ts'];

interface PlanParameters {
  readonly base: string;
  readonly head: string;
  readonly tree: string;
  readonly configuration: string;
  readonly adapter: { readonly name: string; readonly version: number };
  readonly changed: readonly string[];
  readonly unknown: readonly string[];
  readonly groups: readonly AdapterGroup[];
  readonly contract: ContractHead;
  readonly profile: string;
  /** Cases per group in the inventory. */
  readonly cases: number;
}

/** The parameters of the confirmed plan: the predicted merge M of H into B, with tree T. */
const confirmedParameters: PlanParameters = {
  base: B,
  head: M,
  tree: T,
  configuration: configurationDigest,
  adapter: { name: 'toy-stack', version: 1 },
  changed: ['toy/src/alpha.ts'],
  unknown: [],
  groups: toyGroups(),
  contract: toyContract(),
  profile: toyProfile,
  cases: 3,
};

interface Planned {
  readonly basePlan: BasePlan;
  readonly scaffold: PlanScaffold;
}

/** A base plan and the scaffold that names it, from the confirmed parameters changed by `changes`. */
function planned(changes: Partial<PlanParameters> = {}): Planned {
  const parameters: PlanParameters = { ...confirmedParameters, ...changes };
  const plan = basePlan({
    base: parameters.base,
    configuration: { digest: parameters.configuration, unknownPolicy: 'broad' },
    adapter: parameters.adapter,
    changed: parameters.changed,
    unknown: parameters.unknown,
    groups: parameters.groups,
  });
  const binding = planBinding({
    head: parameters.head,
    tree: parameters.tree,
    base: parameters.base,
    contract: parameters.contract,
    profile: parameters.profile,
    basePlan: plan,
  });
  const scaffold = planScaffold({
    binding,
    basePlan: plan,
    inventory: toyInventory(
      plan.groups.map((group) => group.group),
      parameters.cases,
    ),
  });
  return { basePlan: plan, scaffold };
}

/** The subject of a confirmation of the plan with these parameters: its base and tree, and H. */
function subjectOf(changes: Partial<PlanParameters> = {}): PlanSubject {
  const parameters = { ...confirmedParameters, ...changes };
  return { base: parameters.base, head: H, tree: parameters.tree };
}

/** The version-2 approval of a scaffold: the architect's confirmation with its model profile. */
function confirmationOf(
  scaffold: PlanScaffold,
  subject: PlanSubject,
  choices: Readonly<Record<string, Choice>> = {},
): PlanApprovalV2 {
  return {
    ...approvalOf(scaffold, {
      mode: 'team',
      approver: { role: 'architect', profile: 'toy-architect' },
      decisions: decisions(scaffold, choices),
      approvedAt: '2026-12-10T09:30:00Z',
    }),
    schemaVersion: 2,
    subject,
  };
}

/** A confirmation as stored: the approval with the scaffold and base plan it names. */
function confirmedOf(
  changes: Partial<PlanParameters> = {},
  choices: Readonly<Record<string, Choice>> = {},
): Confirmed {
  const records = planned(changes);
  return {
    approval: confirmationOf(records.scaffold, subjectOf(changes), choices),
    scaffold: records.scaffold,
    basePlan: records.basePlan,
  };
}

/** The server's plan for its group commit: the scaffold and the base plan it names. */
function serverOf(changes: Partial<PlanParameters> = {}): ServerPlan {
  const records = planned(changes);
  return { scaffold: records.scaffold, basePlan: records.basePlan };
}

const alphaStep = (overrides: Partial<StepDraft> = {}): StepDraft =>
  testStep('toy/test/alpha.test.ts', { risks: ['toy-risk'], ...overrides });
const betaStep = (overrides: Partial<StepDraft> = {}): StepDraft =>
  testStep('toy/test/beta.test.ts', overrides);

interface GroupChanges {
  readonly build?: readonly StepDraft[];
  readonly alpha?: readonly StepDraft[];
  readonly beta?: readonly StepDraft[] | null;
  readonly betaName?: string;
  readonly extra?: readonly AdapterGroup[];
}

/** The toy groups with one or more of them changed; `beta: null` drops the beta group. */
function toyGroupsWith(changes: GroupChanges): AdapterGroup[] {
  const groups: AdapterGroup[] = [
    { group: 'toy-build', steps: changes.build ?? [buildStep()] },
    { group: 'toy-alpha', steps: changes.alpha ?? [alphaStep()] },
  ];
  if (changes.beta !== null)
    groups.push({ group: changes.betaName ?? 'toy-beta', steps: changes.beta ?? [betaStep()] });
  return [...groups, ...(changes.extra ?? [])];
}

const gammaTest = 'toy/test/gamma.test.ts';
/** A group another than the toy's three. */
const extraGroup = toyGroupsWith({ extra: [{ group: 'toy-gamma', steps: [testStep(gammaTest)] }] });
/** The beta group under another name, with the same members. */
const renamedBeta = toyGroupsWith({ betaName: 'toy-delta' });
/** No beta group. */
const droppedBeta = toyGroupsWith({ beta: null });
/** The beta group with one more member. */
const widerBetaStep = betaStep({ members: ['toy/test/beta.test.ts', gammaTest] });
const widerBeta = toyGroupsWith({ beta: [widerBetaStep] });
/** The fixed build step with another command, so another identity; the members stay empty. */
const changedBuildStep = buildStep({
  command: { tool: 'toy-compiler', args: ['--project', 'toy', '--strict'], cwd: 'toy' },
});
const changedBuild = toyGroupsWith({ build: [changedBuildStep] });
/** The alpha step made fixed: the same identity, a new fixed obligation. */
const fixedAlpha = toyGroupsWith({ alpha: [alphaStep({ fixed: true })] });
/** The fixed build step with another label, which never makes identity. */
const relabelledBuild = toyGroupsWith({ build: [buildStep({ label: 'toy-build-renamed' })] });
/** The beta step with another command and the same members: not a fixed step. */
const changedBetaCommand = toyGroupsWith({
  beta: [
    betaStep({
      command: {
        tool: 'node',
        args: ['--test', '--test-reporter=spec', 'toy/test/beta.test.ts'],
        cwd: '.',
      },
    }),
  ],
});

/** The server's plan on a moved base: another base, group commit, tree and inventory. */
const moved: Partial<PlanParameters> = { base: B2, head: S2, tree: T2, cases: 4 };

function assertInvalidPlan(action: () => unknown): void {
  assert.throws(
    action,
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'invalid_plan',
  );
}

test('the changed toy groups differ from the toy groups only where they say', () => {
  assert.deepEqual(planned({ groups: toyGroupsWith({}) }), planned());
  assert.deepEqual(serverOf({ head: S }).scaffold, {
    ...planned().scaffold,
    binding: { ...planned().scaffold.binding, head: S },
  });
});

// ---------------------------------------------------------------------------------------------
// Claim 1: records that do not belong together refuse with `invalid_plan`, in both functions.
// ---------------------------------------------------------------------------------------------

interface RefusalCase {
  readonly name: string;
  readonly confirmed: () => Confirmed;
  readonly server: () => ServerPlan;
  /** The head given to `correspondence`; the subject's head H by default. */
  readonly head?: string;
}

/** The confirmed records with the scaffold's binding changed in one field; the approval names it. */
function scaffoldBindingDiffers(field: keyof PlanBinding, value: string): Confirmed {
  const confirmed = confirmedOf();
  const scaffold: PlanScaffold = {
    ...confirmed.scaffold,
    binding: { ...confirmed.scaffold.binding, [field]: value },
  };
  assert.notDeepEqual(scaffold.binding, confirmed.approval.binding);
  return {
    approval: { ...confirmed.approval, scaffold: recordDigest(scaffold) },
    scaffold,
    basePlan: confirmed.basePlan,
  };
}

const bindingValues: readonly {
  readonly field: keyof PlanBinding;
  readonly value: () => string;
}[] = [
  { field: 'head', value: () => X },
  { field: 'tree', value: () => X },
  { field: 'base', value: () => B2 },
  { field: 'package', value: () => 'TOY-2' },
  { field: 'contract', value: () => recordDigest(otherContract) },
  { field: 'profile', value: () => otherProfile },
  { field: 'basePlan', value: () => recordDigest(planned({ changed: wider }).basePlan) },
];

const refusalCases: readonly RefusalCase[] = [
  {
    name: 'an approval that names another scaffold (another inventory, the same binding)',
    confirmed: () => {
      const given = planned();
      const other = planned({ cases: 5 });
      assert.deepEqual(other.scaffold.binding, given.scaffold.binding);
      return {
        approval: confirmationOf(other.scaffold, subjectOf()),
        scaffold: given.scaffold,
        basePlan: given.basePlan,
      };
    },
    server: () => serverOf({ head: S }),
  },
  {
    name: 'an approval that names another base plan than the one given with it',
    confirmed: () => ({ ...confirmedOf(), basePlan: planned({ changed: wider }).basePlan }),
    server: () => serverOf({ head: S }),
  },
  {
    name: 'an approval with another configuration in its base plan than the one given',
    confirmed: () => ({
      ...confirmedOf(),
      basePlan: planned({ configuration: otherConfiguration }).basePlan,
    }),
    server: () => serverOf({ head: S }),
  },
  ...bindingValues.map(({ field, value }): RefusalCase => ({
    name: `a confirmed scaffold whose binding differs from the approval's in ${field}`,
    confirmed: () => scaffoldBindingDiffers(field, value()),
    server: () => serverOf({ head: S }),
  })),
  {
    name: 'a server scaffold that does not name its base plan (other changed paths)',
    confirmed: () => confirmedOf(),
    server: () => ({
      scaffold: serverOf({ head: S }).scaffold,
      basePlan: serverOf({ head: S, changed: wider }).basePlan,
    }),
  },
  {
    name: 'a server scaffold that does not name its base plan (another configuration)',
    confirmed: () => confirmedOf(),
    server: () => ({
      scaffold: serverOf({ head: S }).scaffold,
      basePlan: serverOf({ head: S, configuration: otherConfiguration }).basePlan,
    }),
  },
  {
    name: 'a server scaffold that names the confirmed base plan but is given with its own',
    confirmed: () => confirmedOf(),
    server: () => ({ scaffold: confirmedOf().scaffold, basePlan: serverOf(moved).basePlan }),
  },
  {
    name: 'an approval naming another scaffold, with a changed configuration and a wrong head as well',
    confirmed: () => ({
      ...confirmedOf(),
      approval: confirmationOf(planned({ cases: 5 }).scaffold, subjectOf()),
    }),
    server: () => serverOf({ ...moved, configuration: otherConfiguration }),
    head: X,
  },
];

for (const refusal of refusalCases) {
  test(`claim 1: correspondence refuses ${refusal.name}`, () => {
    assertInvalidPlan(() =>
      correspondence(refusal.confirmed(), refusal.server(), refusal.head ?? H),
    );
  });
  test(`claim 1: transferConfirmation refuses ${refusal.name}`, () => {
    assertInvalidPlan(() => transferConfirmation(refusal.confirmed(), refusal.server()));
  });
}

interface BelongingCase {
  readonly name: string;
  readonly confirmed: () => Confirmed;
  readonly server: () => ServerPlan;
  readonly correspondence: Correspondence;
  readonly transfer: Transfer;
}

/** The twins: records built together, so they belong together, and are read, not refused. */
const belongingCases: readonly BelongingCase[] = [
  {
    name: 'the matching records',
    confirmed: () => confirmedOf(),
    server: () => serverOf({ head: S }),
    correspondence: { outcome: 'corresponds' },
    transfer: { outcome: 'transfers' },
  },
  {
    name: 'twin: the approval of the scaffold with the other inventory, given with that scaffold',
    confirmed: () => confirmedOf({ cases: 5 }),
    server: () => serverOf({ head: S, cases: 5 }),
    correspondence: { outcome: 'corresponds' },
    transfer: { outcome: 'transfers' },
  },
  {
    name: 'twin: the approval of the other base plan, given with that base plan',
    confirmed: () => confirmedOf({ changed: wider }),
    server: () => serverOf({ head: S, changed: wider }),
    correspondence: { outcome: 'corresponds' },
    transfer: { outcome: 'transfers' },
  },
  ...(
    [
      ['head', { head: X }],
      ['tree', { tree: X }],
      ['base', { base: B2 }],
      ['package', { contract: toyContract({ package: 'TOY-2' }) }],
      ['contract', { contract: otherContract }],
      ['profile', { profile: otherProfile }],
      ['basePlan', { changed: wider }],
    ] as const
  ).map(([field, changes]): BelongingCase => ({
    name: `twin: approval and scaffold built together with another ${field}`,
    confirmed: () => confirmedOf(changes),
    server: () => serverOf({ ...changes, head: S }),
    correspondence: { outcome: 'corresponds' },
    transfer: { outcome: 'transfers' },
  })),
  {
    name: 'twin: a server scaffold that names its own base plan with other changed paths',
    confirmed: () => confirmedOf(),
    server: () => serverOf({ head: S, changed: wider }),
    correspondence: { outcome: 'differs', field: 'selection' },
    transfer: { outcome: 'transfers' },
  },
  {
    name: 'twin: a server scaffold that names its own base plan with another configuration',
    confirmed: () => confirmedOf(),
    server: () => serverOf({ head: S, configuration: otherConfiguration }),
    correspondence: { outcome: 'differs', field: 'selection' },
    transfer: { outcome: 'configuration_changed' },
  },
  {
    name: 'twin: the server plan on a moved base, built together',
    confirmed: () => confirmedOf(),
    server: () => serverOf(moved),
    correspondence: { outcome: 'differs', field: 'base' },
    transfer: { outcome: 'transfers' },
  },
];

for (const belonging of belongingCases) {
  test(`claim 1: ${belonging.name} are read, not refused`, () => {
    assert.deepEqual(
      correspondence(belonging.confirmed(), belonging.server(), H),
      belonging.correspondence,
    );
    assert.deepEqual(
      transferConfirmation(belonging.confirmed(), belonging.server()),
      belonging.transfer,
    );
  });
}

// ---------------------------------------------------------------------------------------------
// Claim 2: `correspondence` and the order base, tree, head, selection.
// ---------------------------------------------------------------------------------------------

interface CorrespondenceCase {
  readonly name: string;
  /** The server's plan parameters; its group commit S by default. */
  readonly server: Partial<PlanParameters>;
  readonly head?: string;
  readonly expected: Correspondence;
}

const corresponds: Correspondence = { outcome: 'corresponds' };
const differs = (field: 'base' | 'tree' | 'head' | 'selection'): Correspondence => ({
  outcome: 'differs',
  field,
});

const correspondenceCases: readonly CorrespondenceCase[] = [
  {
    name: "the server's own group commit with the subject's base and tree corresponds",
    server: {},
    expected: corresponds,
  },
  {
    name: 'a server scaffold that names the confirming merge commit itself corresponds',
    server: { head: M },
    expected: corresponds,
  },
  // The server binds its own case inventory and environment profile: they still correspond.
  { name: 'another inventory corresponds', server: { cases: 4 }, expected: corresponds },
  {
    name: 'another environment profile corresponds',
    server: { profile: otherProfile },
    expected: corresponds,
  },
  {
    name: 'another inventory and profile with the confirming merge commit corresponds',
    server: { head: M, cases: 6, profile: otherProfile },
    expected: corresponds,
  },
  // Any other difference of the scaffold is `selection`.
  {
    name: 'another group is selection',
    server: { groups: extraGroup },
    expected: differs('selection'),
  },
  {
    name: 'a renamed group is selection',
    server: { groups: renamedBeta },
    expected: differs('selection'),
  },
  {
    name: 'a dropped group is selection',
    server: { groups: droppedBeta },
    expected: differs('selection'),
  },
  {
    name: 'another member of a group is selection',
    server: { groups: widerBeta },
    expected: differs('selection'),
  },
  {
    name: 'a step made fixed is selection',
    server: { groups: fixedAlpha },
    expected: differs('selection'),
  },
  {
    name: 'a non-fixed step with another command is selection',
    server: { groups: changedBetaCommand },
    expected: differs('selection'),
  },
  {
    name: 'another contract head is selection',
    server: { contract: otherContract },
    expected: differs('selection'),
  },
  {
    name: 'another package is selection',
    server: { contract: toyContract({ package: 'TOY-2' }) },
    expected: differs('selection'),
  },
  {
    name: 'another base plan digest (other changed paths) is selection',
    server: { changed: wider },
    expected: differs('selection'),
  },
  {
    name: 'another base plan digest (another configuration) is selection',
    server: { configuration: otherConfiguration },
    expected: differs('selection'),
  },
  {
    name: 'another base plan digest (a relabelled fixed step) is selection',
    server: { groups: relabelledBuild },
    expected: differs('selection'),
  },
  // The head given must be the subject's pull request head.
  {
    name: 'the confirming merge commit as head is head',
    server: {},
    head: M,
    expected: differs('head'),
  },
  {
    name: "the server's group commit as head is head",
    server: {},
    head: S,
    expected: differs('head'),
  },
  { name: 'the base as head is head', server: {}, head: B, expected: differs('head') },
  // The server's binding names the subject's base and tree.
  { name: 'another base is base', server: { base: B2 }, expected: differs('base') },
  { name: 'another tree is tree', server: { tree: T2 }, expected: differs('tree') },
  {
    name: 'the pull request head as the server tree is tree',
    server: { tree: H },
    expected: differs('tree'),
  },
  // The first field that does not hold, in the order base, tree, head, selection.
  {
    name: 'base, tree, head and selection failing is base',
    server: { base: B2, tree: T2, groups: extraGroup },
    head: X,
    expected: differs('base'),
  },
  {
    name: 'tree, head and selection failing is tree',
    server: { tree: T2, groups: extraGroup },
    head: X,
    expected: differs('tree'),
  },
  {
    name: 'head and selection failing is head',
    server: { profile: otherProfile, groups: extraGroup },
    head: X,
    expected: differs('head'),
  },
  {
    name: 'base and tree failing is base',
    server: { base: B2, tree: T2 },
    expected: differs('base'),
  },
  {
    name: 'base and head failing is base',
    server: { base: B2 },
    head: X,
    expected: differs('base'),
  },
  {
    name: 'tree and head failing is tree',
    server: { tree: T2 },
    head: X,
    expected: differs('tree'),
  },
  {
    name: 'the whole moved-base plan with a wrong head is base',
    server: moved,
    head: M,
    expected: differs('base'),
  },
];

for (const correspondenceCase of correspondenceCases) {
  test(`claim 2: ${correspondenceCase.name}`, () => {
    const server = serverOf({ head: S, ...correspondenceCase.server });
    assert.deepEqual(
      correspondence(confirmedOf(), server, correspondenceCase.head ?? H),
      correspondenceCase.expected,
    );
  });
}

test('claim 2: the confirmation compares the subject, not the approval binding, for the head', () => {
  // The binding names the merge commit M; the head that must be given is the subject's H.
  const confirmed = confirmedOf();
  assert.equal(confirmed.approval.binding.head, M);
  assert.equal(confirmed.approval.subject.head, H);
  assert.deepEqual(correspondence(confirmed, serverOf({ head: S }), H), corresponds);
  assert.deepEqual(correspondence(confirmed, serverOf({ head: S }), M), differs('head'));
});

test('claim 2: excluded groups in the confirmation do not matter to the correspondence', () => {
  const confirmed = confirmedOf({}, { 'toy-beta': 'exclude' });
  assert.deepEqual(correspondence(confirmed, serverOf({ head: S }), H), corresponds);
});

// ---------------------------------------------------------------------------------------------
// Claim 3: `transferConfirmation`, the configuration first, then five conditions in order.
// ---------------------------------------------------------------------------------------------

interface TransferCase {
  readonly name: string;
  /** Groups the confirmation excludes. */
  readonly choices?: Readonly<Record<string, Choice>>;
  /** The server's plan parameters, complete; nothing is defaulted to the moved base. */
  readonly server: Partial<PlanParameters>;
  readonly expected: Transfer;
}

const transfers: Transfer = { outcome: 'transfers' };
const configurationChanged: Transfer = { outcome: 'configuration_changed' };
const stale = (
  condition:
    'group_excluded' | 'groups_changed' | 'members_changed' | 'fixed_changed' | 'contract_changed',
): Transfer => ({ outcome: 'confirmation_stale', condition });
const excludeBeta: Readonly<Record<string, Choice>> = { 'toy-beta': 'exclude' };

const transferCases: readonly TransferCase[] = [
  // What the contract does not compare does not stop a transfer.
  { name: 'the same tree on the same base transfers', server: { head: S }, expected: transfers },
  {
    name: 'a moved base with another tree and inventory transfers',
    server: moved,
    expected: transfers,
  },
  { name: 'only another binding head transfers', server: { head: X }, expected: transfers },
  { name: 'only another binding tree transfers', server: { tree: T2 }, expected: transfers },
  { name: 'only another binding base transfers', server: { base: B2 }, expected: transfers },
  { name: 'only another case inventory transfers', server: { cases: 7 }, expected: transfers },
  {
    name: 'other changed paths with an unmapped one (selection unknown) transfer',
    server: { ...moved, changed: wider, unknown: ['docs/toy.md'] },
    expected: transfers,
  },
  {
    name: 'a relabelled fixed step (the same identity) transfers',
    server: { ...moved, groups: relabelledBuild },
    expected: transfers,
  },
  {
    name: 'a non-fixed step with another command and the same members transfers',
    server: { ...moved, groups: changedBetaCommand },
    expected: transfers,
  },
  // `configuration_changed`, checked first.
  {
    name: 'another configuration digest is configuration_changed',
    server: { ...moved, configuration: otherConfiguration },
    expected: configurationChanged,
  },
  {
    name: 'another adapter name is configuration_changed',
    server: { ...moved, adapter: { name: 'other-stack', version: 1 } },
    expected: configurationChanged,
  },
  {
    name: 'another adapter version is configuration_changed',
    server: { ...moved, adapter: { name: 'toy-stack', version: 2 } },
    expected: configurationChanged,
  },
  {
    name: 'another configuration with an excluded group and another profile is configuration_changed',
    choices: excludeBeta,
    server: { ...moved, configuration: otherConfiguration, profile: otherProfile },
    expected: configurationChanged,
  },
  {
    name: 'another adapter version with groups, members, fixed steps and contract changed is configuration_changed',
    server: {
      ...moved,
      adapter: { name: 'toy-stack', version: 2 },
      groups: toyGroupsWith({
        build: [changedBuildStep],
        beta: [widerBetaStep],
        extra: [{ group: 'toy-gamma', steps: [testStep(gammaTest)] }],
      }),
      contract: otherContract,
    },
    expected: configurationChanged,
  },
  {
    name: 'another adapter name with an excluded group is configuration_changed',
    choices: excludeBeta,
    server: { ...moved, adapter: { name: 'other-stack', version: 1 } },
    expected: configurationChanged,
  },
  // One condition failing.
  {
    name: 'an excluded group with an unchanged plan is group_excluded',
    choices: excludeBeta,
    server: { head: S },
    expected: stale('group_excluded'),
  },
  {
    name: 'an excluded group on a moved base is group_excluded',
    choices: excludeBeta,
    server: moved,
    expected: stale('group_excluded'),
  },
  {
    name: 'an added group is groups_changed',
    server: { ...moved, groups: extraGroup },
    expected: stale('groups_changed'),
  },
  {
    name: 'a renamed group with the same members is groups_changed',
    server: { ...moved, groups: renamedBeta },
    expected: stale('groups_changed'),
  },
  {
    name: 'a dropped group is groups_changed',
    server: { ...moved, groups: droppedBeta },
    expected: stale('groups_changed'),
  },
  {
    name: 'another member in a group is members_changed',
    server: { ...moved, groups: widerBeta },
    expected: stale('members_changed'),
  },
  {
    name: 'a fixed step with another identity is fixed_changed',
    server: { ...moved, groups: changedBuild },
    expected: stale('fixed_changed'),
  },
  {
    name: 'a step made fixed is fixed_changed',
    server: { ...moved, groups: fixedAlpha },
    expected: stale('fixed_changed'),
  },
  {
    name: 'another contract head is contract_changed',
    server: { ...moved, contract: otherContract },
    expected: stale('contract_changed'),
  },
  {
    name: 'another environment profile transfers: the server binds its own',
    server: { ...moved, profile: otherProfile },
    expected: transfers,
  },
  // Pairs: the first condition in the contract's order is named.
  {
    name: 'excluded group and added group is group_excluded',
    choices: excludeBeta,
    server: { ...moved, groups: extraGroup },
    expected: stale('group_excluded'),
  },
  {
    name: 'excluded group and another profile is group_excluded',
    choices: excludeBeta,
    server: { ...moved, profile: otherProfile },
    expected: stale('group_excluded'),
  },
  {
    name: 'renamed group and another member is groups_changed',
    server: {
      ...moved,
      groups: toyGroupsWith({
        betaName: 'toy-delta',
        alpha: [alphaStep({ members: ['toy/test/alpha.test.ts', gammaTest] })],
      }),
    },
    expected: stale('groups_changed'),
  },
  {
    name: 'added group and a changed fixed step is groups_changed',
    server: {
      ...moved,
      groups: toyGroupsWith({
        build: [changedBuildStep],
        extra: [{ group: 'toy-gamma', steps: [testStep(gammaTest)] }],
      }),
    },
    expected: stale('groups_changed'),
  },
  {
    name: 'added group and another profile is groups_changed',
    server: { ...moved, groups: extraGroup, profile: otherProfile },
    expected: stale('groups_changed'),
  },
  {
    name: 'another member and a changed fixed step is members_changed',
    server: {
      ...moved,
      groups: toyGroupsWith({ build: [changedBuildStep], beta: [widerBetaStep] }),
    },
    expected: stale('members_changed'),
  },
  {
    name: 'another member and another contract head is members_changed',
    server: { ...moved, groups: widerBeta, contract: otherContract },
    expected: stale('members_changed'),
  },
  {
    name: 'a changed fixed step and another contract head is fixed_changed',
    server: { ...moved, groups: changedBuild, contract: otherContract },
    expected: stale('fixed_changed'),
  },
  {
    name: 'a step made fixed and another profile is fixed_changed',
    server: { ...moved, groups: fixedAlpha, profile: otherProfile },
    expected: stale('fixed_changed'),
  },
  {
    name: 'another contract head and another profile is contract_changed',
    server: { ...moved, contract: otherContract, profile: otherProfile },
    expected: stale('contract_changed'),
  },
];

for (const transferCase of transferCases) {
  test(`claim 3: ${transferCase.name}`, () => {
    const confirmed = confirmedOf({}, transferCase.choices);
    assert.deepEqual(
      transferConfirmation(confirmed, serverOf(transferCase.server)),
      transferCase.expected,
    );
  });
}

// ---------------------------------------------------------------------------------------------
// Claim 4: a real moved base in a toy Git repository, the trees formed by Git itself.
// ---------------------------------------------------------------------------------------------

interface GitMerge {
  readonly commit: string;
  readonly tree: string;
}

/** Commits the files on top of `parent`, on a detached head, and returns the commit. */
function commitOn(
  toy: ToyRepository,
  parent: string,
  files: Readonly<Record<string, string>>,
  message: string,
): string {
  toy.run('checkout', '--quiet', '--detach', parent);
  return toy.commit(files, message);
}

/** The merge of `head` into `base` as Git forms it: `merge-tree --write-tree`, then the commit. */
function gitMerge(toy: ToyRepository, base: string, head: string, message: string): GitMerge {
  const tree = toy.run('merge-tree', '--write-tree', base, head).split('\n')[0]!;
  const commit = toy.run('commit-tree', tree, '-p', base, '-p', head, '-m', message);
  return { commit, tree };
}

/** The plan of a merge commit on `base`, with the base's own configuration. */
async function plannedAt(
  target: GitRepository,
  base: string,
  merge: GitMerge,
  cases: number,
): Promise<Planned> {
  const configuration = await baseConfiguration(target, base);
  const plan = basePlan({
    base,
    configuration: {
      digest: configuration.digest,
      unknownPolicy: configuration.settings.verify.unknown,
    },
    adapter: { name: 'toy-stack', version: 1 },
    changed: await changedPaths(target, base, merge.commit),
    unknown: [],
    groups: toyGroups(),
  });
  const binding = planBinding({
    head: merge.commit,
    tree: merge.tree,
    base,
    contract: toyContract(),
    profile: toyProfile,
    basePlan: plan,
  });
  const scaffold = planScaffold({
    binding,
    basePlan: plan,
    inventory: toyInventory(
      plan.groups.map((group) => group.group),
      cases,
    ),
  });
  return { basePlan: plan, scaffold };
}

interface MovedWorld {
  readonly toy: ToyRepository;
  readonly target: GitRepository;
  readonly base: string;
  readonly head: string;
  readonly confirmedMerge: GitMerge;
  readonly confirmedPlan: Planned;
}

const betaTestMoved = '// beta\nassertBeta();\nassertBetaAgain();\n';

/** A base, a pull request on it, and the confirmation of its predicted merge. */
async function movedWorld(t: TestContext): Promise<MovedWorld> {
  const toy = toyRepository(t);
  const target: GitRepository = { repository: toy.repository, git: toy.git };
  const root = toy.run('rev-parse', 'HEAD');
  const base = commitOn(toy, root, { 'toy/src/beta.ts': 'export const beta = 3;\n' }, 'Toy base');
  const head = commitOn(toy, base, { 'toy/src/alpha.ts': 'export const alpha = 4;\n' }, 'Toy PR');
  const confirmedMerge = gitMerge(toy, base, head, 'Toy predicted merge');
  const confirmedPlan = await plannedAt(target, base, confirmedMerge, 3);
  return { toy, target, base, head, confirmedMerge, confirmedPlan };
}

function confirmedIn(world: MovedWorld, choices: Readonly<Record<string, Choice>> = {}): Confirmed {
  const subject = { base: world.base, head: world.head, tree: world.confirmedMerge.tree };
  return {
    approval: confirmationOf(world.confirmedPlan.scaffold, subject, choices),
    scaffold: world.confirmedPlan.scaffold,
    basePlan: world.confirmedPlan.basePlan,
  };
}

test('claim 4: a base moved by an edit inside a group transfers; with an excluded group it does not', async (t) => {
  const world = await movedWorld(t);
  const { toy, target, base, head } = world;
  // The base moves: a commit on it edits the beta test, a member of the group toy-beta.
  const movedBase = commitOn(
    toy,
    base,
    { 'toy/test/beta.test.ts': betaTestMoved },
    'Toy base move',
  );
  assert.deepEqual(toy.run('diff', '--name-only', base, movedBase).split('\n'), [
    'toy/test/beta.test.ts',
  ]);
  const serverMerge = gitMerge(toy, movedBase, head, 'Toy group commit');
  assert.notEqual(serverMerge.tree, world.confirmedMerge.tree);
  assert.equal(toy.run('show', `${serverMerge.tree}:toy/test/beta.test.ts`), betaTestMoved.trim());
  assert.equal(toy.run('show', `${serverMerge.tree}:toy/src/alpha.ts`), 'export const alpha = 4;');
  const server = await plannedAt(target, movedBase, serverMerge, 4);
  const beta = server.scaffold.groups.find((group) => group.group === 'toy-beta');
  assert.ok(beta?.members.includes('toy/test/beta.test.ts'));

  assert.deepEqual(transferConfirmation(confirmedIn(world), server), transfers);
  assert.deepEqual(
    transferConfirmation(confirmedIn(world, excludeBeta), server),
    stale('group_excluded'),
  );
  // The server's binding names the moved base, not the subject's: no correspondence.
  assert.deepEqual(correspondence(confirmedIn(world), server, head), differs('base'));
});

test('claim 4: the same base with the server group commit Git forms corresponds and transfers', async (t) => {
  const world = await movedWorld(t);
  const { toy, target, base, head } = world;
  const serverMerge = gitMerge(toy, base, head, 'Toy group commit');
  assert.equal(serverMerge.tree, world.confirmedMerge.tree);
  assert.notEqual(serverMerge.commit, world.confirmedMerge.commit);
  const server = await plannedAt(target, base, serverMerge, 3);
  assert.deepEqual(correspondence(confirmedIn(world), server, head), corresponds);
  assert.deepEqual(correspondence(confirmedIn(world), server, serverMerge.commit), differs('head'));
  assert.deepEqual(transferConfirmation(confirmedIn(world), server), transfers);
});

test('claim 4: a base moved by a configuration edit is configuration_changed', async (t) => {
  const world = await movedWorld(t);
  const { toy, target, base, head } = world;
  const configuration = toyFiles('broad', { growthApproval: 30 })['temrax.config.json']!;
  const movedBase = commitOn(toy, base, { 'temrax.config.json': configuration }, 'Toy setting');
  const serverMerge = gitMerge(toy, movedBase, head, 'Toy group commit');
  const server = await plannedAt(target, movedBase, serverMerge, 3);
  assert.notEqual(server.basePlan.configuration, world.confirmedPlan.basePlan.configuration);
  assert.deepEqual(transferConfirmation(confirmedIn(world), server), configurationChanged);
  assert.deepEqual(
    transferConfirmation(confirmedIn(world, excludeBeta), server),
    configurationChanged,
  );
});
