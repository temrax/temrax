// A toy candidate with its base plan, scaffold and a stored approval, and the call that admits it.
import type { TestContext } from 'node:test';
import teamProject from '../../../core/test/fixtures/team-project.json' with { type: 'json' };
import type {
  BasePlan,
  CaseInventory,
  ContractHead,
  GroupDecision,
  PlanApproval,
  PlanApprovalV1,
  PlanScaffold,
} from '@temrax/schema/verify';
import {
  admitPlan,
  baseConfiguration,
  basePlan,
  changedPaths,
  planBinding,
  planScaffold,
  recordDigest,
  storeApproval,
  type AdapterGroup,
  type AdmissionInput,
  type ApprovalStore,
} from '../../src/index.ts';
import {
  toyContract,
  toyFiles,
  toyGroups,
  toyInventory,
  toyLayout,
  toyProfile,
  toyRepository,
  type ToyRepository,
} from './world.ts';

export type Choice = 'run' | 'exclude';

/** One decision per group; evidence is a non-blank line of a versioned toy file. */
export function decisions(
  scaffold: PlanScaffold,
  choices: Readonly<Record<string, Choice>> = {},
): GroupDecision[] {
  return scaffold.groups.map((group): GroupDecision => {
    const evidence = [{ path: 'docs/toy.md', line: 3 }];
    return choices[group.group] === 'exclude'
      ? { group: group.group, decision: 'exclude', reason: 'unaffected', evidence }
      : {
          group: group.group,
          decision: 'run',
          reason: group.fixed ? 'fixed' : 'affected',
          evidence,
        };
  });
}

export function approvalOf(
  scaffold: PlanScaffold,
  overrides: Partial<PlanApprovalV1> = {},
): PlanApprovalV1 {
  const digest = recordDigest(scaffold);
  return {
    schemaVersion: 1,
    kind: 'plan-approval',
    binding: scaffold.binding,
    scaffold: digest,
    mode: 'single-user',
    approver: { role: 'architect', profile: 'toy-architect' },
    decisions: decisions(scaffold),
    growth: { initial: digest, previous: null, decision: 'within', approver: null },
    approvedAt: '2026-12-04T09:30:00Z',
    ...overrides,
  };
}

export interface ToyWorld {
  readonly toy: ToyRepository;
  /** The commit before the base. */
  readonly ancestor: string;
  readonly base: string;
  readonly head: string;
  readonly store: ApprovalStore;
  readonly contract: ContractHead;
  readonly plan: BasePlan;
  readonly scaffold: PlanScaffold;
  readonly inventory: CaseInventory;
  /** Plans the candidate as it is now against a base, with the base's configuration. */
  planNow(options?: PlanOptions): Promise<{ plan: BasePlan; inventory: CaseInventory }>;
  /** Stores an approval of the original scaffold, changed by `overrides`, and returns its digest. */
  approve(
    overrides?: Partial<PlanApprovalV1>,
    scaffold?: PlanScaffold,
    plan?: BasePlan,
  ): Promise<string>;
  admission(overrides?: Partial<AdmissionInput>): AdmissionInput;
}

export interface PlanOptions {
  readonly base?: string;
  readonly unknown?: readonly string[];
  readonly groups?: readonly AdapterGroup[];
  readonly adapterVersion?: number;
}

export interface WorldOptions {
  readonly baseFiles?: Readonly<Record<string, string>>;
  /** The object format of the repository, `sha1` by default. */
  readonly objectFormat?: 'sha1' | 'sha256';
  readonly unknownPolicy?: 'broad' | 'block';
  readonly unknown?: readonly string[];
  readonly contract?: ContractHead;
  /** The environment profile digest the plan is bound to; `toyProfile` by default. */
  readonly profile?: string;
  /** The adapter's groups; `toyGroups()` by default. */
  readonly groups?: readonly AdapterGroup[];
  /** More `evidence.verify` settings of the toy configuration (growth threshold, effect level). */
  readonly verify?: Readonly<Record<string, unknown>>;
  /** More top-level sections of the toy configuration, `schemaVersion` included. */
  readonly configuration?: Readonly<Record<string, unknown>>;
  /** Adapt the toy approval before it is stored and its digest enters admission. */
  readonly approval?: (record: PlanApprovalV1) => PlanApproval;
}

/** Only teams can admit a plan that leaves out a group. Keep both runs on the same base. */
export const withTeamApprovals: WorldOptions = {
  configuration: { schemaVersion: 5, ...teamProject },
  approval: (record) => ({
    ...record,
    schemaVersion: 3,
    mode: 'team',
    approver: { role: 'architect', profile: 'toy-architect', account: 'toy-owner' },
    subject: null,
    growth: { initial: record.scaffold, previous: null, decision: 'within', approver: null },
  }),
};

/** Base, a candidate commit on top of it, the base plan, its scaffold and the stored approval. */
export async function toyWorld(
  context: TestContext,
  options: WorldOptions = {},
): Promise<ToyWorld> {
  const files = {
    ...toyFiles(options.unknownPolicy ?? 'broad', options.verify, options.configuration),
    ...options.baseFiles,
  };
  const toy = toyRepository(context, files, options.objectFormat);
  const ancestor = toy.run('rev-parse', 'HEAD');
  const base = toy.commit({ 'toy/src/beta.ts': 'export const beta = 3;\n' }, 'Toy base');
  const head = toy.commit(
    {
      'toy/src/alpha.ts': 'export const alpha = 4;\n',
      'docs/toy.md': toyFiles()['docs/toy.md'] + 'More.\n',
    },
    'Toy candidate',
  );
  const target = { repository: toy.repository, git: toy.git };
  const contract = options.contract ?? toyContract();
  const planNow = async (plan: PlanOptions = {}) => {
    const at = plan.base ?? base;
    const configuration = await baseConfiguration(target, at);
    const now = basePlan({
      base: at,
      configuration: {
        digest: configuration.digest,
        unknownPolicy: configuration.settings.verify.unknown,
      },
      adapter: { name: 'toy-stack', version: plan.adapterVersion ?? 1 },
      changed: await changedPaths(target, at, 'HEAD'),
      unknown: plan.unknown ?? options.unknown ?? [],
      groups: plan.groups ?? options.groups ?? toyGroups(),
    });
    return { plan: now, inventory: toyInventory(now.groups.map((group) => group.group)) };
  };
  const { plan, inventory } = await planNow();
  const binding = planBinding({
    head,
    tree: toy.run('rev-parse', 'HEAD^{tree}'),
    base,
    contract,
    profile: options.profile ?? toyProfile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const configuration = await baseConfiguration(target, base);
  const store: ApprovalStore = { ...target, ref: configuration.settings.git.approvalRef };
  const approve = (
    overrides: Partial<PlanApprovalV1> = {},
    approved = scaffold,
    approvedPlan = plan,
  ) => {
    const record = approvalOf(approved, overrides);
    return storeApproval(store, {
      contract,
      basePlan: approvedPlan,
      scaffold: approved,
      approval: options.approval?.(record) ?? record,
    });
  };
  const digest = await approve();
  const admission = (overrides: Partial<AdmissionInput> = {}): AdmissionInput => ({
    candidate: target,
    store,
    approval: digest,
    base,
    contract,
    profile: options.profile ?? toyProfile,
    basePlan: plan,
    inventory,
    layout: toyLayout((overrides.basePlan ?? plan).changed),
    enforcing: [],
    ...overrides,
  });
  return {
    toy,
    ancestor,
    base,
    head,
    store,
    contract,
    plan,
    scaffold,
    inventory,
    planNow,
    approve,
    admission,
  };
}

export { admitPlan };
