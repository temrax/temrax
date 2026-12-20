/*
 * Independent helpers and the temporary Git world of the counter-test for claims 2 and 11 (see
 * claims-2-11-oracle.test.ts and claims-2-11-oracle-2.test.ts). Every expectation is written by hand
 * from the requirements, the record contracts and the package README; nothing is derived from the
 * package's sources or its other tests. The test files call `setUpWorld` and `tearDownWorld` from
 * their own hooks; this module registers no test and no hook.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import '../../../supervisor/test/support/work-home.ts';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import type {
  BasePlan,
  CaseInventory,
  ContractHead,
  DecisionEvidence,
  GroupDecision,
  PlanApproval,
  PlanBinding,
  PlanScaffold,
  StepBody,
} from '@temrax/schema/verify';
import { admitPlan, storeApproval, verifierLocation } from '../../src/index.ts';

export const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

/** Canonical text: keys sorted by UTF-16 code units, arrays in order, no white space. */
export function canon(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canon(object[key])}`).join(',')}}`;
}
export const digestOf = (record: unknown): string => sha256(canon(record));

export type Draft = Omit<StepBody, 'id'>;

/** `stepIdentity` as the schema README defines it. */
export function identity(draft: Draft): string {
  return sha256(
    JSON.stringify([
      'temrax-step-1',
      draft.class,
      draft.testKind,
      draft.runner,
      draft.members,
      draft.command.tool,
      draft.command.args,
      draft.command.cwd,
      draft.inputs,
      draft.outputs,
      draft.resources,
    ]),
  );
}
export const stepOf = (draft: Draft): StepBody => ({ id: identity(draft), ...draft });
export const byId = (a: StepBody, b: StepBody): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// Invented records
// ---------------------------------------------------------------------------------------------

export const NEEDS = { window: false, capture: false } as const;
export const BUILD: Draft = {
  label: 'toy-build',
  class: 'build',
  testKind: null,
  runner: null,
  members: [],
  command: { tool: 'toy-compiler', args: ['--project', 'toy'], cwd: '.' },
  inputs: 'repository',
  outputs: ['toy/dist/'],
  resources: [],
  needs: NEEDS,
  fixed: true,
  risks: [],
  criteria: [],
};
export const ALPHA: Draft = {
  label: 'toy-alpha-unit',
  class: 'test',
  testKind: 'unit',
  runner: 'toy-runner',
  members: ['toy/test/alpha.test.ts'],
  command: { tool: 'toy-node', args: ['--test', 'toy/test/alpha.test.ts'], cwd: '.' },
  inputs: ['toy/'],
  outputs: [],
  resources: [],
  needs: NEEDS,
  fixed: false,
  risks: ['toy-risk'],
  criteria: [],
};
export const BETA_UNIT: Draft = {
  label: 'toy-beta-unit',
  class: 'test',
  testKind: 'unit',
  runner: 'toy-runner',
  members: ['toy/test/beta.test.ts'],
  command: { tool: 'toy-node', args: ['--test', 'toy/test/beta.test.ts'], cwd: '.' },
  inputs: ['toy/'],
  outputs: [],
  resources: [],
  needs: NEEDS,
  fixed: false,
  risks: [],
  criteria: [],
};
export const BETA_SMOKE: Draft = {
  label: 'toy-beta-smoke',
  class: 'test',
  testKind: 'smoke',
  runner: 'toy-runner',
  members: ['toy/test/alpha.test.ts', 'toy/test/beta.test.ts'],
  command: {
    tool: 'toy-node',
    args: ['--test', '--test-name-pattern=smoke', 'toy/test/'],
    cwd: '.',
  },
  inputs: ['toy/'],
  outputs: [],
  resources: [],
  needs: NEEDS,
  fixed: false,
  risks: [],
  criteria: [],
};
export const ID = {
  build: identity(BUILD),
  alpha: identity(ALPHA),
  betaUnit: identity(BETA_UNIT),
  betaSmoke: identity(BETA_SMOKE),
};
export const GROUP_STEPS: Readonly<Record<string, readonly string[]>> = {
  build: [ID.build],
  'toy-alpha': [ID.alpha],
  'toy-beta': [ID.betaUnit, ID.betaSmoke],
};
export const ALL_GROUPS = ['build', 'toy-alpha', 'toy-beta'] as const;

export const CONTRACT: ContractHead = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'TOY-1',
  scope: ['toy/'],
  risks: ['toy-risk'],
  criteria: [],
  protective: true,
};
export const PROFILE_1 = sha256('toy-profile-1');
export const PROFILE_2 = sha256('toy-profile-2');

export const INV_1: CaseInventory = {
  total: 7,
  kinds: [
    { testKind: 'smoke', cases: 2 },
    { testKind: 'unit', cases: 5 },
  ],
  groups: [
    { group: 'build', cases: 0 },
    { group: 'toy-alpha', cases: 3 },
    { group: 'toy-beta', cases: 4 },
  ],
};
export const INV_2: CaseInventory = {
  total: 8,
  kinds: [
    { testKind: 'smoke', cases: 2 },
    { testKind: 'unit', cases: 6 },
  ],
  groups: [
    { group: 'build', cases: 0 },
    { group: 'toy-alpha', cases: 3 },
    { group: 'toy-beta', cases: 5 },
  ],
};

export const APPROVAL_REF = 'refs/toy/approvals';
export const CAND_REF = 'refs/toy/cand-approvals';
export const CONFIG_BASE =
  '{"schemaVersion":5,"review":{"required":[{"role":"review","paths":["toy/src/"]}]},"evidence":{"verify":{"unknown":"broad"},"git":{"approvalRef":"refs/toy/approvals"},"stack":{"adapter":"toy-stack"}}}\n';
export const CONFIG_BLOCK =
  '{"schemaVersion":5,"review":{"required":[{"role":"review","paths":["toy/src/"]}]},"evidence":{"verify":{"unknown":"block"},"git":{"approvalRef":"refs/toy/approvals"},"stack":{"adapter":"toy-stack"}}}\n';
export const CONFIG_CAND =
  '{"schemaVersion":4,"evidence":{"verify":{"unknown":"block"},"git":{"approvalRef":"refs/toy/cand-approvals"},"stack":{"adapter":"toy-evil"}}}\n';

export const P_ALPHA = 'toy/src/alpha.ts';
export const P_REMOVED = 'toy/src/removed.ts';
export const P_UNMAPPED = 'tools/toy-unmapped.txt';
export const P_README = 'README.toy.md';
export const P_CONFIG = 'temrax.config.json';
export const P_CI = '.github/workflows/toy.yml';

/**
 * The trusted stack adapter's layout, invented: product sources and tests have a class; documents,
 * configuration, assets and the unmapped tool file have none; the CI file has one (a rule path stays
 * a rule path whatever its class).
 */
export function classOf(file: string): string | null {
  if (file.startsWith('toy/src/')) return 'toy-source';
  if (file.startsWith('toy/test/')) return 'toy-test';
  if (file === P_CI) return 'toy-ci';
  return null;
}
export const layoutOf = (changed: readonly string[]): { path: string; class: string | null }[] =>
  changed.map((file) => ({ path: file, class: classOf(file) }));

// ---------------------------------------------------------------------------------------------
// Temporary Git world
// ---------------------------------------------------------------------------------------------

export let GIT = '';
export let ENV: NodeJS.ProcessEnv = {};
export let ROOT = '';
export let CAND = '';
export let OUTSIDE = '';
export let UNBORN = '';
export const W = {
  C0: '',
  B1: '',
  B: '',
  H: '',
  H2: '',
  H3: '',
  HU: '',
  S: '',
  BB: '',
  HB: '',
  HB2: '',
  HBM: '',
  HE: '',
  HE2: '',
};
// The folder that holds the verifier this test loaded: the package's own folder in a source run, the
// extracted package when the suite runs against the packed packages. Either holds the verifier.
export const INSTALLATION = path.resolve(verifierLocation, '..');

export function findGit(): string {
  if (!path.isAbsolute(testGit)) throw new Error('toy oracle: no git executable found');
  return testGit;
}

export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('GIT_')) env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Toy Author',
    GIT_AUTHOR_EMAIL: 'toy-author@example.invalid',
    GIT_COMMITTER_NAME: 'Toy Author',
    GIT_COMMITTER_EMAIL: 'toy-author@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
}

export function gitRaw(repo: string, args: readonly string[], input?: string | Buffer): Buffer {
  return execFileSync(GIT, ['-c', 'core.autocrlf=false', ...args], {
    cwd: repo,
    env: ENV,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
export const git = (repo: string, args: readonly string[], input?: string | Buffer): string =>
  gitRaw(repo, args, input).toString('utf8').trim();

export function writeFiles(
  repo: string,
  files: Readonly<Record<string, string | Buffer | null>>,
): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(repo, ...name.split('/'));
    if (content === null) {
      fs.rmSync(file, { force: true });
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }
}

export function commit(
  files: Readonly<Record<string, string | Buffer | null>>,
  message: string,
): string {
  writeFiles(CAND, files);
  git(CAND, ['add', '-A']);
  git(CAND, ['commit', '-q', '--allow-empty', '-m', message]);
  return git(CAND, ['rev-parse', 'HEAD']);
}

export function useHead(commitId: string): void {
  git(CAND, ['reset', '-q', '--hard']);
  git(CAND, ['clean', '-fdxq']);
  git(CAND, ['checkout', '-q', '--detach', commitId]);
}

export const treeOf = (commitId: string): string => git(CAND, ['rev-parse', `${commitId}^{tree}`]);
export const refTip = (ref: string): string | null => {
  try {
    return git(CAND, ['rev-parse', '--verify', '-q', ref]);
  } catch {
    return null;
  }
};

export interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly object: string;
  readonly name: string;
}
export function lsTree(treeish: string): TreeEntry[] {
  const out = git(CAND, ['ls-tree', treeish]);
  if (out === '') return [];
  return out.split('\n').map((line) => {
    const [meta, name] = line.split('\t') as [string, string];
    const [mode, type, object] = meta.split(' ') as [string, string, string];
    return { mode, type, object, name };
  });
}
export const writeBlob = (content: string | Buffer): string =>
  git(CAND, ['hash-object', '-w', '--stdin'], content);
export const makeTree = (entries: readonly TreeEntry[]): string =>
  git(
    CAND,
    ['mktree'],
    entries.map((e) => `${e.mode} ${e.type} ${e.object}\t${e.name}\n`).join(''),
  );
export const makeCommit = (tree: string): string =>
  git(CAND, ['commit-tree', tree, '-m', 'toy forged store']);

export function setUpWorld(): void {
  GIT = findGit();
  ENV = gitEnv();
  ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'toy-oracle-')));
  CAND = path.join(ROOT, 'toy-cand');
  OUTSIDE = path.join(ROOT, 'toy-outside');
  UNBORN = path.join(ROOT, 'toy-unborn');
  fs.mkdirSync(CAND);
  fs.mkdirSync(OUTSIDE);
  fs.mkdirSync(UNBORN);
  git(CAND, ['init', '-q']);
  git(CAND, ['config', 'core.autocrlf', 'false']);

  W.C0 = commit({ [P_README]: 'toy readme\n' }, 'toy root');
  W.B1 = commit(
    {
      [P_CONFIG]: CONFIG_BASE,
      [P_ALPHA]: 'export const toyAlpha = 0;\n',
      [P_REMOVED]: 'export const toyRemoved = 0;\n',
      'toy/test/alpha.test.ts': "import 'toy-alpha';\n",
      'toy/test/beta.test.ts': "import 'toy-beta';\n",
      'docs/toy.md': '# Toy\n   \nThe toy line.\n',
      'config/.Env.toy': 'TOY_SETTING=toy\n',
      'config/.ENVDIR/toy.txt': 'toy text\n',
      'config/toy.env': 'TOY_PLAIN=toy\n',
      'assets/toy.bin': Buffer.from([0xff, 0xfe, 0x80, 0x0a]),
    },
    'toy base one',
  );
  W.B = commit({ [P_README]: 'toy readme two\n' }, 'toy base');
  W.H = commit({ [P_ALPHA]: 'export const toyAlpha = 1;\n', [P_REMOVED]: null }, 'toy head');
  W.H2 = commit({}, 'toy head with the same tree');
  useHead(W.H);
  W.H3 = commit({ [P_ALPHA]: 'export const toyAlpha = 2;\n' }, 'toy head with a new tree');
  useHead(W.H);
  W.HU = commit({ [P_UNMAPPED]: 'toy unmapped\n' }, 'toy head with an unmapped path');
  useHead(W.C0);
  W.S = commit({ [P_README]: 'toy side\n' }, 'toy side line');
  useHead(W.B);
  W.BB = commit({ [P_CONFIG]: CONFIG_BLOCK }, 'toy base that blocks unknown');
  W.HB = commit(
    { [P_ALPHA]: 'export const toyAlpha = 3;\n', [P_UNMAPPED]: 'toy unmapped\n' },
    'toy blocked head with an unmapped path',
  );
  useHead(W.BB);
  W.HB2 = commit({ [P_ALPHA]: 'export const toyAlpha = 3;\n' }, 'toy blocked head, mapped');
  useHead(W.BB);
  W.HBM = commit(
    {
      [P_CI]: 'name: toy\n',
      [P_ALPHA]: 'export const toyAlpha = 6;\n',
      [P_UNMAPPED]: 'toy unmapped\n',
    },
    'toy blocked head mixing a CI rule with product code',
  );
  useHead(W.B);
  W.HE = commit(
    {
      [P_CONFIG]: CONFIG_CAND,
      [P_ALPHA]: 'export const toyAlpha = 4;\n',
      [P_UNMAPPED]: 'toy unmapped\n',
    },
    'toy candidate that rewrites its own configuration and product code',
  );
  useHead(W.B);
  W.HE2 = commit(
    { [P_CONFIG]: CONFIG_CAND, [P_UNMAPPED]: 'toy unmapped\n' },
    'toy candidate that rewrites only its own configuration',
  );
  useHead(W.H);
  // Keep every world commit reachable, so the git gc case cannot prune the detached ones.
  for (const [name, commitId] of Object.entries(W)) {
    git(CAND, ['update-ref', `refs/toy/world/${name.toLowerCase()}`, commitId]);
  }

  // A repository whose head does not resolve, while the base commit exists in it.
  git(UNBORN, ['init', '-q']);
  writeFiles(UNBORN, { [P_CONFIG]: CONFIG_BASE, [P_README]: 'toy unborn\n' });
  git(UNBORN, ['add', '-A']);
  git(UNBORN, ['commit', '-q', '-m', 'toy unborn base']);
  git(UNBORN, ['checkout', '-q', '--orphan', 'toy-unborn']);
  git(UNBORN, ['rm', '-rq', '--cached', '.']);
  git(UNBORN, ['clean', '-fdxq']);

  // Checkers outside the candidate.
  fs.mkdirSync(path.join(OUTSIDE, 'toy-plugin'));
  fs.writeFileSync(path.join(OUTSIDE, 'toy-plugin', 'index.mjs'), 'export {};\n');
  fs.writeFileSync(path.join(OUTSIDE, 'toy-adapter.mjs'), 'export {};\n');
  fs.mkdirSync(path.join(ROOT, 'toy-cand-sibling'));
  fs.writeFileSync(path.join(ROOT, 'toy-cand-sibling', 'toy-plugin.mjs'), 'export {};\n');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(path.join(CAND, 'toy'), path.join(OUTSIDE, 'toy-link-into-cand'), linkType);
  fs.symlinkSync(CAND, path.join(OUTSIDE, 'toy-link-to-cand'), linkType);
}

export function tearDownWorld(): void {
  if (ROOT === '') return;
  for (const link of ['toy-link-into-cand', 'toy-link-to-cand']) {
    try {
      fs.unlinkSync(path.join(OUTSIDE, link));
    } catch {
      // already gone
    }
  }
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 });
}

// ---------------------------------------------------------------------------------------------
// Situations: what a plan is bound to, and the records a hand-written oracle expects
// ---------------------------------------------------------------------------------------------

export interface PlanSpec {
  readonly base?: string;
  readonly configText?: string;
  readonly policy?: 'broad' | 'block';
  readonly changed?: readonly string[];
  readonly unknown?: readonly string[];
  readonly adapterVersion?: number;
}

/** The base plan the README promises, written by hand. */
export function expectedPlan(spec: PlanSpec = {}): BasePlan {
  const unknown = [...(spec.unknown ?? [])].sort();
  return {
    schemaVersion: 1,
    kind: 'base-plan',
    base: spec.base ?? W.B,
    configuration: sha256(spec.configText ?? CONFIG_BASE),
    adapter: { name: 'toy-stack', version: spec.adapterVersion ?? 1 },
    changed: [...(spec.changed ?? [P_ALPHA, P_REMOVED])].sort(),
    unknown,
    selection: unknown.length > 0 ? 'unknown' : 'complete',
    unknownPolicy: spec.policy ?? 'broad',
    groups: [
      { group: 'build', steps: [ID.build], fixed: true },
      { group: 'toy-alpha', steps: [ID.alpha], fixed: false },
      { group: 'toy-beta', steps: [ID.betaUnit, ID.betaSmoke].sort(), fixed: false },
    ],
    steps: [BUILD, ALPHA, BETA_UNIT, BETA_SMOKE].map(stepOf).sort(byId),
  };
}

export interface AdapterGroup {
  readonly group: string;
  readonly steps: readonly Draft[];
}
export const STANDARD_GROUPS: readonly AdapterGroup[] = [
  { group: 'build', steps: [BUILD] },
  { group: 'toy-alpha', steps: [ALPHA] },
  { group: 'toy-beta', steps: [BETA_UNIT, BETA_SMOKE] },
];

/** The input of `basePlan` for a spec. */
export function planInput(spec: PlanSpec = {}, groups: readonly AdapterGroup[] = STANDARD_GROUPS) {
  return {
    base: spec.base ?? W.B,
    configuration: {
      digest: sha256(spec.configText ?? CONFIG_BASE),
      unknownPolicy: spec.policy ?? 'broad',
    },
    adapter: { name: 'toy-stack', version: spec.adapterVersion ?? 1 },
    changed: spec.changed ?? [P_ALPHA, P_REMOVED],
    unknown: spec.unknown ?? [],
    groups,
  } as const;
}

export interface Situation {
  readonly head: string;
  readonly base: string;
  readonly contract: ContractHead;
  readonly profile: string;
  readonly plan: BasePlan;
  readonly inventory: CaseInventory;
}
export const sit = (overrides: Partial<Situation> = {}): Situation => ({
  head: W.H,
  base: W.B,
  contract: CONTRACT,
  profile: PROFILE_1,
  plan: expectedPlan(),
  inventory: INV_1,
  ...overrides,
});

export const bindingOf = (s: Situation): PlanBinding => ({
  head: s.head,
  tree: treeOf(s.head),
  base: s.base,
  package: s.contract.package,
  contract: digestOf(s.contract),
  profile: s.profile,
  basePlan: digestOf(s.plan),
});

export function sortedInventory(inventory: CaseInventory): CaseInventory {
  return {
    total: inventory.total,
    kinds: [...inventory.kinds].sort((a, b) => (a.testKind < b.testKind ? -1 : 1)),
    groups: [...inventory.groups].sort((a, b) => (a.group < b.group ? -1 : 1)),
  };
}

/** The scaffold the README promises for the standard groups, written by hand. */
export function scaffoldOf(s: Situation): PlanScaffold {
  return {
    schemaVersion: 1,
    kind: 'plan-scaffold',
    binding: bindingOf(s),
    groups: [
      { group: 'build', members: [], fixed: true, steps: [ID.build] },
      {
        group: 'toy-alpha',
        members: ['toy/test/alpha.test.ts'],
        fixed: false,
        steps: [ID.alpha],
      },
      {
        group: 'toy-beta',
        members: ['toy/test/alpha.test.ts', 'toy/test/beta.test.ts'],
        fixed: false,
        steps: [ID.betaUnit, ID.betaSmoke].sort(),
      },
    ],
    inventory: sortedInventory(s.inventory),
  };
}

export const ev = (file: string, line: number): DecisionEvidence => ({ path: file, line });
export const GOOD_EVIDENCE: Readonly<Record<string, readonly DecisionEvidence[]>> = {
  build: [ev('docs/toy.md', 3)],
  'toy-alpha': [ev(P_ALPHA, 1)],
  'toy-beta': [ev('toy/test/beta.test.ts', 1)],
  'toy-ghost': [ev('docs/toy.md', 1)],
};
export const run = (
  group: string,
  evidence: readonly DecisionEvidence[] = GOOD_EVIDENCE[group] ?? [],
): GroupDecision => ({
  group,
  decision: 'run',
  reason: group === 'build' ? 'fixed' : group === 'toy-alpha' ? 'risk' : 'affected',
  evidence,
});
export const exclude = (
  group: string,
  evidence: readonly DecisionEvidence[] = GOOD_EVIDENCE[group] ?? [],
): GroupDecision => ({ group, decision: 'exclude', reason: 'unaffected', evidence });
export const RUN_ALL: readonly GroupDecision[] = [run('build'), run('toy-alpha'), run('toy-beta')];

export interface ApprovalOptions {
  readonly mode?: 'single-user' | 'team';
  readonly role?: string;
  readonly profile?: string | null;
  readonly approvedAt?: string;
}
export function approvalOf(
  s: Situation,
  decisions: readonly GroupDecision[] = RUN_ALL,
  options: ApprovalOptions = {},
): PlanApproval {
  const scaffold = scaffoldOf(s);
  const scaffoldDigest = digestOf(scaffold);
  return {
    schemaVersion: 1,
    kind: 'plan-approval',
    binding: scaffold.binding,
    scaffold: scaffoldDigest,
    mode: options.mode ?? 'single-user',
    approver: {
      role: options.role ?? 'architect',
      profile: options.profile === undefined ? 'toy-architect' : options.profile,
    },
    decisions,
    growth: { initial: scaffoldDigest, previous: null, decision: 'within', approver: null },
    approvedAt: options.approvedAt ?? '2026-12-04T09:30:00Z',
  };
}

export const storeAt = (ref: string, repository: string = CAND) => ({ repository, git: GIT, ref });

/** Stores an approval with its records; the README promises the approval's digest back. */
export async function put(
  s: Situation,
  approval: PlanApproval,
  store = storeAt(APPROVAL_REF),
): Promise<string> {
  const digest = await storeApproval(store, {
    contract: s.contract,
    basePlan: s.plan,
    scaffold: scaffoldOf(s),
    approval,
  });
  assert.equal(digest, digestOf(approval));
  return digest;
}

// ---------------------------------------------------------------------------------------------
// Admission outcome, normalized
// ---------------------------------------------------------------------------------------------

export type Outcome =
  | {
      readonly status: 'admitted';
      readonly binding: unknown;
      readonly scaffold: unknown;
      readonly approval: unknown;
      readonly steps: readonly unknown[];
    }
  | {
      readonly status: 'refused';
      readonly reason: string;
      readonly fields?: unknown;
      readonly groups?: unknown;
      readonly evidence?: unknown;
      readonly rules?: unknown;
      readonly product?: unknown;
    }
  | { readonly status: 'thrown'; readonly code: string };

export function normalize(result: Awaited<ReturnType<typeof admitPlan>>): Outcome {
  const r = result as unknown as Record<string, unknown>;
  if (r['outcome'] === 'admitted') {
    return {
      status: 'admitted',
      binding: r['binding'],
      scaffold: r['scaffold'],
      approval: r['approval'],
      steps: r['steps'] as readonly unknown[],
    };
  }
  return { ...r, status: 'refused', reason: String(r['reason']) };
}

export type CheckersInput = Parameters<typeof admitPlan>[0]['checkers'];
export interface AdmitOptions {
  readonly store?: ReturnType<typeof storeAt>;
  readonly repository?: string;
  readonly git?: string;
  readonly checkers?: CheckersInput;
  readonly layout?: readonly { path: string; class: string | null }[];
  readonly prepare?: () => void;
  readonly skipCheckout?: boolean;
}
export async function admit(
  s: Situation,
  approval: string | null,
  options: AdmitOptions = {},
): Promise<Outcome> {
  if (options.skipCheckout !== true) useHead(s.head);
  options.prepare?.();
  try {
    const result = await admitPlan({
      candidate: { repository: options.repository ?? CAND, git: options.git ?? GIT },
      store: options.store ?? storeAt(APPROVAL_REF),
      approval,
      base: s.base,
      contract: s.contract,
      profile: s.profile,
      basePlan: s.plan,
      inventory: s.inventory,
      layout: options.layout ?? layoutOf(s.plan.changed),
      enforcing: [],
      ...(options.checkers === undefined ? {} : { checkers: options.checkers }),
    });
    return normalize(result);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string') return { status: 'thrown', code };
    throw error;
  }
}

export const stepIdsOf = (groups: readonly string[]): string[] =>
  [...new Set(groups.flatMap((group) => GROUP_STEPS[group] ?? []))].sort();

export function assertAdmitted(
  outcome: Outcome,
  s: Situation,
  approvalDigest: string,
  runGroups: readonly string[],
): void {
  assert.equal(outcome.status, 'admitted', `expected admitted, got ${JSON.stringify(outcome)}`);
  if (outcome.status !== 'admitted') return;
  assert.deepEqual(outcome.binding, bindingOf(s));
  assert.equal(outcome.scaffold, digestOf(scaffoldOf(s)));
  assert.equal(outcome.approval, approvalDigest);
  const expectedIds = stepIdsOf(runGroups);
  const ids = outcome.steps.map((step) =>
    typeof step === 'string' ? step : (step as { id: string }).id,
  );
  assert.deepEqual(ids, expectedIds, 'steps of the run groups, sorted by identity');
  if (outcome.steps.length > 0 && typeof outcome.steps[0] === 'object') {
    const bodies = [BUILD, ALPHA, BETA_UNIT, BETA_SMOKE]
      .map(stepOf)
      .filter((step) => expectedIds.includes(step.id))
      .sort(byId);
    assert.deepEqual(outcome.steps, bodies);
  }
}

export interface Mandatory {
  readonly group: string;
  readonly mandatory: string;
}
export interface RefusalDetail {
  readonly fields?: readonly string[];
  readonly groups?: readonly string[] | readonly Mandatory[];
  readonly evidence?: readonly DecisionEvidence[];
  readonly rules?: readonly string[];
  readonly product?: readonly string[];
}
export const groupKey = (item: unknown): string =>
  typeof item === 'string' ? item : (item as { group: string }).group;
export const sortGroups = (list: unknown): unknown[] =>
  [...(list as unknown[])].sort((a, b) => (groupKey(a) < groupKey(b) ? -1 : 1));
export const sortEvidence = (list: unknown): unknown[] =>
  [...(list as DecisionEvidence[])].sort((a, b) =>
    a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1,
  );

export function assertRefused(outcome: Outcome, reason: string, detail: RefusalDetail = {}): void {
  assert.equal(outcome.status, 'refused', `expected refused, got ${JSON.stringify(outcome)}`);
  if (outcome.status !== 'refused') return;
  assert.equal(outcome.reason, reason, `reason of ${JSON.stringify(outcome)}`);
  if (detail.fields !== undefined) assert.deepEqual(outcome.fields, detail.fields);
  if (detail.groups !== undefined) {
    assert.ok(Array.isArray(outcome.groups), `groups missing in ${JSON.stringify(outcome)}`);
    assert.deepEqual(sortGroups(outcome.groups), sortGroups(detail.groups));
  }
  if (detail.evidence !== undefined) {
    assert.ok(Array.isArray(outcome.evidence), `evidence missing in ${JSON.stringify(outcome)}`);
    assert.deepEqual(sortEvidence(outcome.evidence), sortEvidence(detail.evidence));
  }
  if (detail.rules !== undefined) assert.deepEqual(outcome.rules, detail.rules);
  if (detail.product !== undefined) assert.deepEqual(outcome.product, detail.product);
}

/** Rule 1 of `admitPlan`: the text lists it as a refusal; a thrown refusal also starts nothing. */
export function assertProvenanceRefused(outcome: Outcome, code: string): void {
  if (outcome.status === 'thrown') {
    assert.equal(outcome.code, code);
    return;
  }
  assertRefused(outcome, code);
}

export function assertThrown(outcome: Outcome, code: string): void {
  assert.equal(
    outcome.status,
    'thrown',
    `expected a thrown ${code}, got ${JSON.stringify(outcome)}`,
  );
  if (outcome.status === 'thrown') assert.equal(outcome.code, code);
}

export async function assertCode(action: () => unknown, code: string): Promise<void> {
  await assert.rejects(
    async () => {
      await action();
    },
    (error: unknown) => {
      assert.equal((error as { code?: unknown } | null)?.code, code, `got ${String(error)}`);
      return true;
    },
  );
}

/** Points the base's approval ref at another object for one case, then puts it back. */
export async function withApprovalRef(set: () => void, action: () => Promise<void>): Promise<void> {
  const saved = refTip(APPROVAL_REF);
  try {
    set();
    await action();
  } finally {
    if (saved === null) git(CAND, ['update-ref', '-d', '--no-deref', APPROVAL_REF]);
    else git(CAND, ['update-ref', '--no-deref', APPROVAL_REF, saved]);
  }
}
