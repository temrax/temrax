// Supply an already rechecked green run and the published records in memory.
// Only the fresh gate modules below see these stores and Git answers.
import { registerHooks } from 'node:module';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import type { GreenRecord, PlanApprovalV3 } from '@temrax/schema/verify';
import {
  canonicalText,
  basePlan,
  planBinding,
  planScaffold,
  recordDigest,
  type PublishedApprovalRecord,
} from '@temrax/verify';
import { contractHead, projectText } from '../../../gate/test/support/world.ts';
import { approvalOf } from '../../../verify/test/support/approved.ts';
import { testStep, toyInventory } from '../../../verify/test/support/world.ts';
import { APPROVER, teamGateConfig } from './gate-world.ts';

export * from '@temrax/verify';

export const ancestor = '1'.repeat(40);
export const base = '2'.repeat(40);
export const head = '3'.repeat(40);
export const tree = '4'.repeat(40);
export const commit = '5'.repeat(40);
const config = resolveConfig({ project: projectText(teamGateConfig) });
const configuration = {
  digest: 'b'.repeat(64),
  unknownPolicy: evidenceSettings(config).verify.unknown,
};
const contract = { ...contractHead({ risks: [], surfaces: [] }), criteria: [] };
export const digest = recordDigest(contract);
export const alpha = 'toy/test/alpha.test.ts';
export const beta = 'toy/test/beta.test.ts';
export const group = 'toy-alpha';
const changed = ['docs/toy.md', 'toy/src/alpha.ts'];
const moved = ['toy/src/beta.ts'];

function plan(at: string, member: string) {
  return basePlan({
    base: at,
    configuration,
    adapter: { name: 'toy-stack', version: 1 },
    changed: at === base ? changed : [...changed, ...moved],
    unknown: [],
    groups: [{ group, steps: [testStep(member, { label: group })] }],
  });
}

const current = plan(base, alpha);
const green: GreenRecord = {
  kind: 'green-record',
  schemaVersion: 1,
  mode: 'required',
  binding: planBinding({ head, tree, base, contract, basePlan: current, profile: 'e'.repeat(64) }),
  scaffold: '6'.repeat(64),
  approval: '7'.repeat(64),
  run: '8'.repeat(32),
  steps: [{ step: current.steps[0]!.id, record: '9'.repeat(64) }],
  finishedAt: '2026-12-04T10:00:00Z',
};
export const greenDigest = recordDigest(green);

const records: PublishedApprovalRecord[] = [];
export function confirm(member: string, approvedAt: string) {
  const original = plan(ancestor, member);
  const binding = planBinding({
    head,
    tree,
    base: ancestor,
    contract,
    basePlan: original,
    profile: 'a'.repeat(64),
  });
  const scaffold = planScaffold({ binding, basePlan: original, inventory: toyInventory([group]) });
  const approval: PlanApprovalV3 = {
    ...approvalOf(scaffold, { approvedAt }),
    schemaVersion: 3,
    mode: 'team',
    approver: { role: 'architect', profile: 'toy-architect', account: APPROVER },
    growth: { initial: recordDigest(scaffold), previous: null, decision: 'within', approver: null },
    subject: { base: ancestor, head, tree },
  };
  records.push(
    { kind: 'base-plan', digest: recordDigest(original), record: original },
    { kind: 'plan-scaffold', digest: recordDigest(scaffold), record: scaffold },
    { kind: 'plan-approval', digest: recordDigest(approval), record: approval },
  );
}

export const baseConfiguration = () => ({
  config,
  settings: evidenceSettings(config),
  digest: configuration.digest,
});
export const deliveryContract = () => ({ digest, head: contract, authorized: true });
export const readPublishedApprovals = () => ({ records });
export const evidence = {
  destination: 'local',
  get: async (key: string) => (key === greenDigest ? Buffer.from(canonicalText(green)) : null),
  put: async () => {
    throw Error('unexpected write');
  },
} as const;
export const recheck = () => ({ outcome: 'holds', green, moved: [] });
export const isAncestor = (_git: unknown, from: string, to: string) =>
  from === ancestor && to === base;
export const changedPaths = (_git: unknown, from: string, to: string) => {
  if (from === ancestor && to === base) return moved;
  if (from === base && to === commit) return changed;
  throw Error('unexpected diff');
};
export const treePaths = () => [...changed, ...moved, alpha, beta];
export const resolveCommit = (_git: unknown, id: string) => id;
export const surfaceImages = () => [];
export const treeOf = () => tree;
export const refTips = () => [];
export const gitGovernanceStore = () => ({
  list: () => [],
  add: () => ({ digest: 'c'.repeat(64), repeated: false }),
});

export let baseChangeImpact: typeof import('@temrax/verify').baseChangeImpact;

export async function lockedGate(): Promise<typeof import('@temrax/gate').judgeGate> {
  const compose = new URL('../../../gate/src/compose.ts?locked', import.meta.url).href;
  const serialized = new URL('../../../gate/src/serialized.ts?locked', import.meta.url).href;
  const impact = new URL('../../../verify/src/recheck.ts?locked', import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, { parentURL }, next) {
      if (parentURL === compose && specifier === './serialized.ts')
        return { url: serialized, shortCircuit: true };
      if (parentURL === serialized && specifier === '@temrax/verify')
        return { url: import.meta.url, shortCircuit: true };
      if (
        (parentURL === compose &&
          ['@temrax/verify', './contract.ts', './image.ts'].includes(specifier)) ||
        (parentURL === impact && specifier === './provenance.ts')
      )
        return { url: import.meta.url, shortCircuit: true };
      return next(specifier);
    },
  });
  try {
    baseChangeImpact = (await import(impact)).baseChangeImpact;
    return (await import(compose)).judgeGate;
  } finally {
    hook.deregister();
  }
}
