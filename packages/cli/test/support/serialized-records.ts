// Supply an already rechecked green run and the published records in memory.
// Only the fresh gate modules below see these stores and Git answers.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { registerHooks } from 'node:module';
import { resolveConfig } from '@temrax/core/config';
import type { PullRequest, Vcs, WithMergeLock } from '@temrax/core/vcs';
import { evidenceSettings, type StackAdapter } from '@temrax/core/evidence';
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
import { makeHost } from './world.ts';
import { APPROVER, NAME, PULL, teamGateConfig } from './gate-world.ts';

export * from '@temrax/verify';
export {
  judgePreliminary,
  preliminaryAnswer,
  queueGateStage,
  snapshotRefs,
  writeAcceptance,
} from '@temrax/gate';
export { mergeCommit, LocalGitFailure, PlatformUnavailable } from '@temrax/vcs-github';
export {
  APP_OPTIONS,
  VCS_OPTIONS,
  VCS_ADAPTERS,
  commonFolder,
  pullVcsChoice,
} from '../../src/pull-vcs.ts';
export { PlanStopped, readBase, knownEnvironment, verifyPlaces } from '../../src/verify-plan.ts';

export const ancestor = '1'.repeat(40);
export const base = '2'.repeat(40);
export const head = '3'.repeat(40);
export const tree = '4'.repeat(40);
export const commit = '5'.repeat(40);
// A non-default approval ref isolates its movement from all other tips.
const approvalRef = 'refs/temrax/team-approvals';
const config = resolveConfig({
  project: projectText({
    ...teamGateConfig,
    extra: { ...teamGateConfig.extra, evidence: { git: { approvalRef } } },
  }),
});
const configuration = {
  digest: 'b'.repeat(64),
  unknownPolicy: evidenceSettings(config).verify.unknown,
};
const contract = { ...contractHead({ risks: [], surfaces: [] }), criteria: [] };
const digest = recordDigest(contract);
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
const greenDigest = recordDigest(green);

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
export const localEvidenceStore = () =>
  ({
    destination: 'local',
    get: async (key: string) => (key === greenDigest ? Buffer.from(canonicalText(green)) : null),
    put: async () => {
      throw Error('unexpected write');
    },
  }) as const;
export const recheck = () => ({ outcome: 'holds', green, moved: [] });
export const isAncestor = (_git: unknown, from: string, to: string) =>
  from === ancestor && to === base;
export const changedPaths = (_git: unknown, from: string, to: string) => {
  if (from === ancestor && to === base) return moved;
  if (from === base && to === commit) return changed;
  throw Error('unexpected diff');
};
export const treePaths = () => [...changed, ...moved, alpha, beta];
export const resolveCommit = (_git: unknown, id: string) => (id === 'HEAD' ? commit : id);
export const surfaceImages = () => [];
export const treeOf = () => tree;
export const commitsAt = (_git: unknown, ids: readonly string[]) =>
  ids.map((id) => ({ commit: id === 'HEAD' ? commit : id, tree }));
// Only requested refs can change the snapshot. The report can append a confirmation
// after the judgement's own final tip read but before the command's final one.
export const refTips = (_git: unknown, refs: readonly string[]) =>
  refs.map((ref) => (ref === approvalRef ? ref + ':' + records.length : ref));
export const gitGovernanceStore = () => ({
  list: () => [],
  add: () => ({ digest: 'c'.repeat(64), repeated: false }),
});

export let baseChangeImpact: typeof import('@temrax/verify').baseChangeImpact;

interface CommandIO {
  readonly pull: PullRequest;
  readonly adapter: StackAdapter;
  readonly vcs: Pick<Vcs, 'read' | 'report'> & { readonly withMergeLock: WithMergeLock };
}

let io: CommandIO;
export const readPull = () => ({
  pull: io.pull,
  vcs: io.vcs,
  capabilities: {
    queue: 'serialized-merge',
    soleWriter: 'single-user-repository',
    conditionalUpdate: 'available',
  },
});
export const installedAdapter = () => io.adapter;
export const checkedBase = baseConfiguration;
export const isWorkingTreeClean = () => true;
// The in-memory merge tree has only ordinary files and no real Git executable.
export const checkSubmodules = (_git: unknown, target: string, from: string) => {
  if (target !== commit || from !== base) throw new Error('unexpected submodule comparison');
  return { pins: [], issue: null };
};
export const journalFolder = () => 'unused';
export const addCheckout = () => {};
export const removeCheckout = () => {};
export const githubTarget = () => null;

export let judgeGate: typeof import('@temrax/gate').judgeGate;

async function command() {
  const cli = import.meta.resolve('../../src/gate.ts?locked');
  const inputs = new Set([
    '@temrax/verify',
    '@temrax/gate',
    '@temrax/vcs-github',
    './pull-vcs.ts',
    './verify-plan.ts',
    './verify-marker.ts',
  ]);
  const compose = import.meta.resolve('../../../gate/src/compose.ts?locked');
  const serialized = import.meta.resolve('../../../gate/src/serialized.ts?locked');
  const impact = import.meta.resolve('../../../verify/src/recheck.ts?locked');
  const hook = registerHooks({
    resolve(name, { parentURL }, next) {
      const specifier = name.replace(/\.js$/, '.ts');
      if (parentURL === cli && inputs.has(specifier))
        return { url: import.meta.url, shortCircuit: true };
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
      return next(name);
    },
  });
  try {
    baseChangeImpact = (await import(impact)).baseChangeImpact;
    judgeGate = (await import(compose)).judgeGate;
    const { gateCommand }: typeof import('../../src/gate.ts') = await import(cli);
    return gateCommand;
  } finally {
    hook.deregister();
  }
}

export async function lockedGate(t: TestContext) {
  const gate = await command();
  const { root, host, lines } = makeHost(t, null);
  const file = join(root, 'contract.json');
  writeFileSync(file, canonicalText(contract));
  const args = [
    '--repository',
    root,
    '--repository-name',
    NAME,
    '--pull-request',
    String(PULL),
    '--contract',
    file,
    '--green',
    greenDigest,
    '--git',
    join(root, 'unused-git'),
  ];
  return async (inputs: CommandIO) => {
    io = inputs;
    lines.length = 0;
    const exit = await gate(args, host);
    const result = JSON.parse(lines[0]!) as {
      outcome: string;
      reason?: unknown;
      judgements: number;
    };
    return { ...result, exit };
  };
}
