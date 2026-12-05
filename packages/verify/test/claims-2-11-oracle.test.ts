/*
 * Counter-test for claims 2 and 11 and the claim-8 boundaries of the plan and the approval store.
 *
 * Every expectation in this file is written by hand from the requirements, the record contracts and
 * the package README; nothing is derived from the package's sources or its other tests. Names are
 * invented (`toy-…`, `TOY-…`); all repositories live in a temporary folder this file creates and
 * removes. Team-mode cases, the uncovered deviation and the green-run recheck belong to later
 * packages and are not covered here.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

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

import {
  admitPlan,
  baseConfiguration,
  basePlan,
  bindingDifferences,
  canonicalText,
  checkProvenance,
  mandatoryGroups,
  planBinding,
  planScaffold,
  readApproval,
  readCanonicalRecord,
  readStoredRecord,
  recordDigest,
  ruleKindOf,
  storeApproval,
  verifierLocation,
} from '../src/index.ts';

// ---------------------------------------------------------------------------------------------
// Independent helpers, written from the README texts
// ---------------------------------------------------------------------------------------------

const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

/** Canonical text: keys sorted by UTF-16 code units, arrays in order, no white space. */
function canon(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canon(object[key])}`).join(',')}}`;
}
const digestOf = (record: unknown): string => sha256(canon(record));

type Draft = Omit<StepBody, 'id'>;

/** `stepIdentity` as the schema README defines it. */
function identity(draft: Draft): string {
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
const stepOf = (draft: Draft): StepBody => ({ id: identity(draft), ...draft });
const byId = (a: StepBody, b: StepBody): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// Invented records
// ---------------------------------------------------------------------------------------------

const NEEDS = { window: false, capture: false } as const;
const BUILD: Draft = {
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
const ALPHA: Draft = {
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
const BETA_UNIT: Draft = {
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
const BETA_SMOKE: Draft = {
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
const ID = {
  build: identity(BUILD),
  alpha: identity(ALPHA),
  betaUnit: identity(BETA_UNIT),
  betaSmoke: identity(BETA_SMOKE),
};
const GROUP_STEPS: Readonly<Record<string, readonly string[]>> = {
  build: [ID.build],
  'toy-alpha': [ID.alpha],
  'toy-beta': [ID.betaUnit, ID.betaSmoke],
};
const ALL_GROUPS = ['build', 'toy-alpha', 'toy-beta'] as const;

const CONTRACT: ContractHead = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'TOY-1',
  scope: ['toy/'],
  risks: ['toy-risk'],
  criteria: [],
  protective: true,
};
const PROFILE_1 = sha256('toy-profile-1');
const PROFILE_2 = sha256('toy-profile-2');

const INV_1: CaseInventory = {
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
const INV_2: CaseInventory = {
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

const APPROVAL_REF = 'refs/toy/approvals';
const CAND_REF = 'refs/toy/cand-approvals';
const CONFIG_BASE =
  '{"schemaVersion":4,"evidence":{"verify":{"unknown":"broad"},"git":{"approvalRef":"refs/toy/approvals"},"stack":{"adapter":"toy-stack"}}}\n';
const CONFIG_BLOCK =
  '{"schemaVersion":4,"evidence":{"verify":{"unknown":"block"},"git":{"approvalRef":"refs/toy/approvals"},"stack":{"adapter":"toy-stack"}}}\n';
const CONFIG_CAND =
  '{"schemaVersion":4,"evidence":{"verify":{"unknown":"block"},"git":{"approvalRef":"refs/toy/cand-approvals"},"stack":{"adapter":"toy-evil"}}}\n';

const P_ALPHA = 'toy/src/alpha.ts';
const P_REMOVED = 'toy/src/removed.ts';
const P_UNMAPPED = 'tools/toy-unmapped.txt';
const P_README = 'README.toy.md';
const P_CONFIG = 'temrax.config.json';
const P_CI = '.github/workflows/toy.yml';

/**
 * The trusted stack adapter's layout, invented: product sources and tests have a class; documents,
 * configuration, assets and the unmapped tool file have none; the CI file has one (a rule path stays
 * a rule path whatever its class).
 */
function classOf(file: string): string | null {
  if (file.startsWith('toy/src/')) return 'toy-source';
  if (file.startsWith('toy/test/')) return 'toy-test';
  if (file === P_CI) return 'toy-ci';
  return null;
}
const layoutOf = (changed: readonly string[]): { path: string; class: string | null }[] =>
  changed.map((file) => ({ path: file, class: classOf(file) }));

// ---------------------------------------------------------------------------------------------
// Temporary Git world
// ---------------------------------------------------------------------------------------------

let GIT = '';
let ENV: NodeJS.ProcessEnv = {};
let ROOT = '';
let CAND = '';
let OUTSIDE = '';
let UNBORN = '';
const W = {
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
const INSTALLATION = path.resolve(verifierLocation, '..');

function findGit(): string {
  const out =
    process.platform === 'win32'
      ? execFileSync('where.exe', ['git.exe'], { encoding: 'utf8' })
      : execFileSync('which', ['git'], { encoding: 'utf8' });
  const first = out
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (first === undefined) throw new Error('toy oracle: no git executable found');
  return first;
}

function gitEnv(): NodeJS.ProcessEnv {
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

function gitRaw(repo: string, args: readonly string[], input?: string | Buffer): Buffer {
  return execFileSync(GIT, ['-c', 'core.autocrlf=false', ...args], {
    cwd: repo,
    env: ENV,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
const git = (repo: string, args: readonly string[], input?: string | Buffer): string =>
  gitRaw(repo, args, input).toString('utf8').trim();

function writeFiles(repo: string, files: Readonly<Record<string, string | Buffer | null>>): void {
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

function commit(files: Readonly<Record<string, string | Buffer | null>>, message: string): string {
  writeFiles(CAND, files);
  git(CAND, ['add', '-A']);
  git(CAND, ['commit', '-q', '--allow-empty', '-m', message]);
  return git(CAND, ['rev-parse', 'HEAD']);
}

function useHead(commitId: string): void {
  git(CAND, ['reset', '-q', '--hard']);
  git(CAND, ['clean', '-fdxq']);
  git(CAND, ['checkout', '-q', '--detach', commitId]);
}

const treeOf = (commitId: string): string => git(CAND, ['rev-parse', `${commitId}^{tree}`]);
const refTip = (ref: string): string | null => {
  try {
    return git(CAND, ['rev-parse', '--verify', '-q', ref]);
  } catch {
    return null;
  }
};

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly object: string;
  readonly name: string;
}
function lsTree(treeish: string): TreeEntry[] {
  const out = git(CAND, ['ls-tree', treeish]);
  if (out === '') return [];
  return out.split('\n').map((line) => {
    const [meta, name] = line.split('\t') as [string, string];
    const [mode, type, object] = meta.split(' ') as [string, string, string];
    return { mode, type, object, name };
  });
}
const writeBlob = (content: string | Buffer): string =>
  git(CAND, ['hash-object', '-w', '--stdin'], content);
const makeTree = (entries: readonly TreeEntry[]): string =>
  git(
    CAND,
    ['mktree'],
    entries.map((e) => `${e.mode} ${e.type} ${e.object}\t${e.name}\n`).join(''),
  );
const makeCommit = (tree: string): string =>
  git(CAND, ['commit-tree', tree, '-m', 'toy forged store']);

before(() => {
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
});

after(() => {
  if (ROOT === '') return;
  for (const link of ['toy-link-into-cand', 'toy-link-to-cand']) {
    try {
      fs.unlinkSync(path.join(OUTSIDE, link));
    } catch {
      // already gone
    }
  }
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 });
});

// ---------------------------------------------------------------------------------------------
// Situations: what a plan is bound to, and the records a hand-written oracle expects
// ---------------------------------------------------------------------------------------------

interface PlanSpec {
  readonly base?: string;
  readonly configText?: string;
  readonly policy?: 'broad' | 'block';
  readonly changed?: readonly string[];
  readonly unknown?: readonly string[];
  readonly adapterVersion?: number;
}

/** The base plan the README promises, written by hand. */
function expectedPlan(spec: PlanSpec = {}): BasePlan {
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

interface AdapterGroup {
  readonly group: string;
  readonly steps: readonly Draft[];
}
const STANDARD_GROUPS: readonly AdapterGroup[] = [
  { group: 'build', steps: [BUILD] },
  { group: 'toy-alpha', steps: [ALPHA] },
  { group: 'toy-beta', steps: [BETA_UNIT, BETA_SMOKE] },
];

/** The input of `basePlan` for a spec. */
function planInput(spec: PlanSpec = {}, groups: readonly AdapterGroup[] = STANDARD_GROUPS) {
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

interface Situation {
  readonly head: string;
  readonly base: string;
  readonly contract: ContractHead;
  readonly profile: string;
  readonly plan: BasePlan;
  readonly inventory: CaseInventory;
}
const sit = (overrides: Partial<Situation> = {}): Situation => ({
  head: W.H,
  base: W.B,
  contract: CONTRACT,
  profile: PROFILE_1,
  plan: expectedPlan(),
  inventory: INV_1,
  ...overrides,
});

const bindingOf = (s: Situation): PlanBinding => ({
  head: s.head,
  tree: treeOf(s.head),
  base: s.base,
  package: s.contract.package,
  contract: digestOf(s.contract),
  profile: s.profile,
  basePlan: digestOf(s.plan),
});

function sortedInventory(inventory: CaseInventory): CaseInventory {
  return {
    total: inventory.total,
    kinds: [...inventory.kinds].sort((a, b) => (a.testKind < b.testKind ? -1 : 1)),
    groups: [...inventory.groups].sort((a, b) => (a.group < b.group ? -1 : 1)),
  };
}

/** The scaffold the README promises for the standard groups, written by hand. */
function scaffoldOf(s: Situation): PlanScaffold {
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

const ev = (file: string, line: number): DecisionEvidence => ({ path: file, line });
const GOOD_EVIDENCE: Readonly<Record<string, readonly DecisionEvidence[]>> = {
  build: [ev('docs/toy.md', 3)],
  'toy-alpha': [ev(P_ALPHA, 1)],
  'toy-beta': [ev('toy/test/beta.test.ts', 1)],
  'toy-ghost': [ev('docs/toy.md', 1)],
};
const run = (
  group: string,
  evidence: readonly DecisionEvidence[] = GOOD_EVIDENCE[group] ?? [],
): GroupDecision => ({
  group,
  decision: 'run',
  reason: group === 'build' ? 'fixed' : group === 'toy-alpha' ? 'risk' : 'affected',
  evidence,
});
const exclude = (
  group: string,
  evidence: readonly DecisionEvidence[] = GOOD_EVIDENCE[group] ?? [],
): GroupDecision => ({ group, decision: 'exclude', reason: 'unaffected', evidence });
const RUN_ALL: readonly GroupDecision[] = [run('build'), run('toy-alpha'), run('toy-beta')];

interface ApprovalOptions {
  readonly mode?: 'single-user' | 'team';
  readonly role?: string;
  readonly profile?: string | null;
  readonly approvedAt?: string;
}
function approvalOf(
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

const storeAt = (ref: string, repository: string = CAND) => ({ repository, git: GIT, ref });

/** Stores an approval with its records; the README promises the approval's digest back. */
async function put(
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

type Outcome =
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

function normalize(result: Awaited<ReturnType<typeof admitPlan>>): Outcome {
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

type CheckersInput = Parameters<typeof admitPlan>[0]['checkers'];
interface AdmitOptions {
  readonly store?: ReturnType<typeof storeAt>;
  readonly repository?: string;
  readonly git?: string;
  readonly checkers?: CheckersInput;
  readonly layout?: readonly { path: string; class: string | null }[];
  readonly prepare?: () => void;
  readonly skipCheckout?: boolean;
}
async function admit(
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
      ...(options.checkers === undefined ? {} : { checkers: options.checkers }),
    });
    return normalize(result);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string') return { status: 'thrown', code };
    throw error;
  }
}

const stepIdsOf = (groups: readonly string[]): string[] =>
  [...new Set(groups.flatMap((group) => GROUP_STEPS[group] ?? []))].sort();

function assertAdmitted(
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

interface Mandatory {
  readonly group: string;
  readonly mandatory: string;
}
interface RefusalDetail {
  readonly fields?: readonly string[];
  readonly groups?: readonly string[] | readonly Mandatory[];
  readonly evidence?: readonly DecisionEvidence[];
  readonly rules?: readonly string[];
  readonly product?: readonly string[];
}
const groupKey = (item: unknown): string =>
  typeof item === 'string' ? item : (item as { group: string }).group;
const sortGroups = (list: unknown): unknown[] =>
  [...(list as unknown[])].sort((a, b) => (groupKey(a) < groupKey(b) ? -1 : 1));
const sortEvidence = (list: unknown): unknown[] =>
  [...(list as DecisionEvidence[])].sort((a, b) =>
    a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1,
  );

function assertRefused(outcome: Outcome, reason: string, detail: RefusalDetail = {}): void {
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
function assertProvenanceRefused(outcome: Outcome, code: string): void {
  if (outcome.status === 'thrown') {
    assert.equal(outcome.code, code);
    return;
  }
  assertRefused(outcome, code);
}

function assertThrown(outcome: Outcome, code: string): void {
  assert.equal(
    outcome.status,
    'thrown',
    `expected a thrown ${code}, got ${JSON.stringify(outcome)}`,
  );
  if (outcome.status === 'thrown') assert.equal(outcome.code, code);
}

async function assertCode(action: () => unknown, code: string): Promise<void> {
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
async function withApprovalRef(set: () => void, action: () => Promise<void>): Promise<void> {
  const saved = refTip(APPROVAL_REF);
  try {
    set();
    await action();
  } finally {
    if (saved === null) git(CAND, ['update-ref', '-d', '--no-deref', APPROVAL_REF]);
    else git(CAND, ['update-ref', '--no-deref', APPROVAL_REF, saved]);
  }
}

// =============================================================================================
// Claim 2: the correctly bound and approved plan starts
// =============================================================================================

describe('claim 2: the bound and approved plan starts', () => {
  test('twin: approved at head, base, contract, profile, base plan and inventory -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2: a stale plan starts nothing (REQ-VERIFY-004)
// =============================================================================================

interface StaleCase {
  readonly name: string;
  readonly now: () => Situation;
  readonly fields: readonly string[];
}
const STALE_CASES: readonly StaleCase[] = [
  {
    name: 'new head with the same tree',
    now: () => sit({ head: W.H2 }),
    fields: ['head', 'scaffold'],
  },
  {
    name: 'new head with a new tree',
    now: () => sit({ head: W.H3 }),
    fields: ['head', 'tree', 'scaffold'],
  },
  {
    name: 'other expected base',
    now: () =>
      sit({
        base: W.B1,
        plan: expectedPlan({ base: W.B1, changed: [P_README, P_ALPHA, P_REMOVED] }),
      }),
    fields: ['base', 'basePlan', 'scaffold'],
  },
  {
    name: 'other package',
    now: () => sit({ contract: { ...CONTRACT, package: 'TOY-2' } }),
    fields: ['package', 'contract', 'scaffold'],
  },
  {
    name: 'other contract scope',
    now: () => sit({ contract: { ...CONTRACT, scope: ['docs/', 'toy/'] } }),
    fields: ['contract', 'scaffold'],
  },
  {
    name: 'other environment profile',
    now: () => sit({ profile: PROFILE_2 }),
    fields: ['profile', 'scaffold'],
  },
  {
    name: 'other base plan',
    now: () => sit({ plan: expectedPlan({ adapterVersion: 2 }) }),
    fields: ['basePlan', 'scaffold'],
  },
  { name: 'other case inventory', now: () => sit({ inventory: INV_2 }), fields: ['scaffold'] },
  {
    name: 'new tree and other profile together',
    now: () => sit({ head: W.H3, profile: PROFILE_2 }),
    fields: ['head', 'tree', 'profile', 'scaffold'],
  },
];

describe('claim 2: a stale plan starts nothing', () => {
  for (const c of STALE_CASES) {
    test(`refusal: ${c.name} after approval -> stale_plan ${c.fields.join(',')}`, async () => {
      const approved = sit();
      const digest = await put(approved, approvalOf(approved));
      assertRefused(await admit(c.now(), digest), 'stale_plan', { fields: c.fields });
    });
    test(`twin: ${c.name}, approved as it is now -> admitted`, async () => {
      const now = c.now();
      const digest = await put(now, approvalOf(now));
      assertAdmitted(await admit(now, digest), now, digest, ALL_GROUPS);
    });
  }

  test('pure: bindingDifferences lists the fields in the README order', () => {
    const a = bindingOf(sit());
    const b: PlanBinding = {
      head: W.H3,
      tree: treeOf(W.H3),
      base: W.B1,
      package: 'TOY-2',
      contract: sha256('toy-other-contract'),
      profile: PROFILE_2,
      basePlan: sha256('toy-other-plan'),
    };
    assert.deepEqual(bindingDifferences(a, b), [
      'head',
      'tree',
      'base',
      'package',
      'contract',
      'profile',
      'basePlan',
    ]);
    assert.deepEqual(bindingDifferences(a, { ...a, profile: PROFILE_2, head: W.H2 }), [
      'head',
      'profile',
    ]);
    assert.deepEqual(bindingDifferences(a, { ...a }), []);
  });
});

// =============================================================================================
// Claim 2: an unbound plan starts nothing
// =============================================================================================

describe('claim 2: an unbound plan starts nothing', () => {
  test('refusal: no approval named -> unbound_plan', async () => {
    assertRefused(await admit(sit(), null), 'unbound_plan');
  });

  test('refusal: an approval the store does not hold -> unbound_plan', async () => {
    const s = sit();
    const never = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T11:00:00Z' });
    assertRefused(await admit(s, digestOf(never)), 'unbound_plan');
  });

  test('refusal: an approval held only under another ref, read through the base ref -> unbound_plan', async () => {
    const s = sit();
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T10:00:00Z' });
    const digest = await put(s, other, storeAt('refs/toy/other-approvals'));
    assertRefused(await admit(s, digest), 'unbound_plan');
  });

  test('refusal: the store handed in names another ref than the base -> untrusted_configuration', async () => {
    const s = sit();
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T10:00:00Z' });
    const digest = await put(s, other, storeAt('refs/toy/other-approvals'));
    assertRefused(
      await admit(s, digest, { store: storeAt('refs/toy/other-approvals') }),
      'untrusted_configuration',
    );
  });

  test('twin: the same approval also stored under the base ref -> admitted', async () => {
    const s = sit();
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T10:00:00Z' });
    const digest = await put(s, other);
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('refusal: the head does not resolve -> unbound_plan', async () => {
    const base = git(UNBORN, ['rev-list', '--all', '-n', '1']);
    const s = sit({ base, plan: expectedPlan({ base, changed: [] }) });
    const outcome = await admit(s, null, {
      repository: UNBORN,
      store: storeAt(APPROVAL_REF, UNBORN),
      skipCheckout: true,
    });
    assertRefused(outcome, 'unbound_plan');
  });

  test('refusal: the base is no object of the repository -> unbound_plan', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const base = '0123456789abcdef0123456789abcdef01234567';
    assertRefused(await admit(sit({ base, plan: expectedPlan({ base }) }), digest), 'unbound_plan');
  });

  test('refusal: the base names a tree, not a commit -> unbound_plan', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const base = treeOf(W.B);
    assertRefused(await admit(sit({ base, plan: expectedPlan({ base }) }), digest), 'unbound_plan');
  });

  test('refusal: the base is an abbreviated object ID -> unbound_plan', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const base = W.B.slice(0, 12);
    assertRefused(
      await admit(sit({ base, plan: { ...expectedPlan(), base } }), digest),
      'unbound_plan',
    );
  });

  test('refusal: the base in upper case -> unbound_plan', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const base = W.B.toUpperCase();
    assertRefused(
      await admit(sit({ base, plan: { ...expectedPlan(), base } }), digest),
      'unbound_plan',
    );
  });
});

// =============================================================================================
// Claim 2: the candidate changes after approval (working tree)
// =============================================================================================

describe('claim 2: a changed working tree starts nothing', () => {
  const approved = (): Promise<string> => {
    const s = sit();
    return put(s, approvalOf(s));
  };

  test('refusal: a modified tracked file -> dirty_tree', async () => {
    const digest = await approved();
    const outcome = await admit(sit(), digest, {
      prepare: () => writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 9;\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('refusal: an untracked file -> dirty_tree', async () => {
    const digest = await approved();
    const outcome = await admit(sit(), digest, {
      prepare: () => writeFiles(CAND, { 'toy/src/toy-new.ts': 'export {};\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('refusal: a staged change with an unchanged working file -> dirty_tree', async () => {
    const digest = await approved();
    const outcome = await admit(sit(), digest, {
      prepare: () => {
        writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 8;\n' });
        git(CAND, ['add', '--', P_ALPHA]);
        writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 1;\n' });
      },
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('refusal order: a dirty tree without an approval -> dirty_tree before unbound_plan', async () => {
    const outcome = await admit(sit(), null, {
      prepare: () => writeFiles(CAND, { 'toy/src/toy-new.ts': 'export {};\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('twin: the clean working tree -> admitted', async () => {
    const s = sit();
    const digest = await approved();
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2: ancestry
// =============================================================================================

describe('claim 2: a base that is no ancestor starts nothing', () => {
  test('refusal: base on a side line -> base_not_ancestor', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved));
    const s = sit({ base: W.S, plan: expectedPlan({ base: W.S, changed: [P_ALPHA, P_REMOVED] }) });
    assertRefused(await admit(s, digest), 'base_not_ancestor');
  });

  test('refusal order: side base with a dirty tree -> dirty_tree', async () => {
    const s = sit({ base: W.S, plan: expectedPlan({ base: W.S }) });
    const outcome = await admit(s, null, {
      prepare: () => writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 7;\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('twin: base B, an ancestor of the head -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2: unknown mappings (REQ-VERIFY-003, REQ-VERIFY-005)
// =============================================================================================

describe('claim 2: unknown mappings', () => {
  const blockedUnknown = (): Situation =>
    sit({
      head: W.HB,
      base: W.BB,
      plan: expectedPlan({
        base: W.BB,
        configText: CONFIG_BLOCK,
        policy: 'block',
        changed: [P_ALPHA, P_UNMAPPED],
        unknown: [P_UNMAPPED],
      }),
    });
  const blockedComplete = (): Situation =>
    sit({
      head: W.HB2,
      base: W.BB,
      plan: expectedPlan({
        base: W.BB,
        configText: CONFIG_BLOCK,
        policy: 'block',
        changed: [P_ALPHA],
      }),
    });
  const broadUnknown = (): Situation =>
    sit({
      head: W.HU,
      plan: expectedPlan({ changed: [P_ALPHA, P_REMOVED, P_UNMAPPED], unknown: [P_UNMAPPED] }),
    });

  test('refusal: policy block with an unmapped change, fully approved -> selection_unknown', async () => {
    const s = blockedUnknown();
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'selection_unknown');
  });

  test('refusal order: policy block with an unmapped change and no approval -> selection_unknown', async () => {
    assertRefused(await admit(blockedUnknown(), null), 'selection_unknown');
  });

  test('twin: policy block without an unmapped change, fully approved -> admitted', async () => {
    const s = blockedComplete();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('twin: policy broad with an unmapped change, every group run -> admitted', async () => {
    const s = broadUnknown();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('refusal: policy broad with an unmapped change, plain group excluded -> deselected_mandatory unknown', async () => {
    const s = broadUnknown();
    const digest = await put(
      s,
      approvalOf(s, [run('build'), run('toy-alpha'), exclude('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [{ group: 'toy-beta', mandatory: 'unknown' }],
    });
  });

  test('refusal: policy broad with an unmapped change, all groups excluded -> fixed, risk, unknown', async () => {
    const s = broadUnknown();
    const digest = await put(
      s,
      approvalOf(s, [exclude('build'), exclude('toy-alpha'), exclude('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [
        { group: 'build', mandatory: 'fixed' },
        { group: 'toy-alpha', mandatory: 'risk' },
        { group: 'toy-beta', mandatory: 'unknown' },
      ],
    });
  });

  test('pure: mandatoryGroups names fixed, risk and unknown groups', () => {
    const listed = (map: ReadonlyMap<string, unknown>): unknown[] =>
      sortGroups([...map].map(([group, mandatory]) => ({ group, mandatory })));
    const complete = mandatoryGroups(expectedPlan(), CONTRACT);
    assert.deepEqual(listed(complete), [
      { group: 'build', mandatory: 'fixed' },
      { group: 'toy-alpha', mandatory: 'risk' },
    ]);
    const unknown = mandatoryGroups(
      expectedPlan({ changed: [P_ALPHA, P_UNMAPPED], unknown: [P_UNMAPPED] }),
      CONTRACT,
    );
    assert.deepEqual(listed(unknown), [
      { group: 'build', mandatory: 'fixed' },
      { group: 'toy-alpha', mandatory: 'risk' },
      { group: 'toy-beta', mandatory: 'unknown' },
    ]);
    const noRisk = mandatoryGroups(expectedPlan(), { ...CONTRACT, risks: [] });
    assert.deepEqual(listed(noRisk), [{ group: 'build', mandatory: 'fixed' }]);
  });
});

// =============================================================================================
// Claim 2: fixed obligations and risk classes cannot be deselected
// =============================================================================================

describe('claim 2: fixed and risk groups cannot be deselected', () => {
  test('refusal: fixed group excluded -> deselected_mandatory fixed', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [exclude('build'), run('toy-alpha'), run('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [{ group: 'build', mandatory: 'fixed' }],
    });
  });

  test('refusal: risk group excluded -> deselected_mandatory risk', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [run('build'), exclude('toy-alpha'), run('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [{ group: 'toy-alpha', mandatory: 'risk' }],
    });
  });

  test('refusal: fixed and risk group excluded -> both listed', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [exclude('build'), exclude('toy-alpha'), run('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [
        { group: 'build', mandatory: 'fixed' },
        { group: 'toy-alpha', mandatory: 'risk' },
      ],
    });
  });

  test('twin: plain group excluded with a complete selection -> admitted without its steps', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [run('build'), run('toy-alpha'), exclude('toy-beta')]),
    );
    assertAdmitted(await admit(s, digest), s, digest, ['build', 'toy-alpha']);
  });

  test('twin: risk group excluded when the contract names no risk class -> admitted', async () => {
    const s = sit({ contract: { ...CONTRACT, risks: [] } });
    const digest = await put(
      s,
      approvalOf(s, [run('build'), exclude('toy-alpha'), run('toy-beta')]),
    );
    assertAdmitted(await admit(s, digest), s, digest, ['build', 'toy-beta']);
  });
});

// =============================================================================================
// Claim 2: decisions, approver and mode
// =============================================================================================

describe('claim 2: decisions, approver and mode', () => {
  test('refusal: a scaffold group without a decision -> missing_decision', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, [run('build'), run('toy-alpha')]));
    assertRefused(await admit(s, digest), 'missing_decision', { groups: ['toy-beta'] });
  });

  test('refusal: a decision for a group the scaffold lacks -> unknown_group', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, [...RUN_ALL, run('toy-ghost')]));
    assertRefused(await admit(s, digest), 'unknown_group', { groups: ['toy-ghost'] });
  });

  test('refusal order: unknown and missing decisions -> unknown_group first', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, [run('build'), run('toy-alpha'), run('toy-ghost')]));
    assertRefused(await admit(s, digest), 'unknown_group', { groups: ['toy-ghost'] });
  });

  test('refusal order: missing decision and an excluded fixed group -> missing_decision first', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, [exclude('build'), run('toy-alpha')]));
    assertRefused(await admit(s, digest), 'missing_decision', { groups: ['toy-beta'] });
  });

  test('refusal: approver role owner -> approver_not_architect', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, RUN_ALL, { role: 'owner', profile: null }));
    assertRefused(await admit(s, digest), 'approver_not_architect');
  });

  test('refusal: a team approval -> unsupported_mode', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, RUN_ALL, { mode: 'team' }));
    assertRefused(await admit(s, digest), 'unsupported_mode');
  });

  test('refusal order: a team approval by an owner -> unsupported_mode first', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, RUN_ALL, { mode: 'team', role: 'owner' }));
    assertRefused(await admit(s, digest), 'unsupported_mode');
  });

  test('refusal order: a stale team approval -> stale_plan first', async () => {
    const approved = sit();
    const digest = await put(approved, approvalOf(approved, RUN_ALL, { mode: 'team' }));
    assertRefused(await admit(sit({ head: W.H2 }), digest), 'stale_plan', {
      fields: ['head', 'scaffold'],
    });
  });

  test('refusal order: unknown group by a non-architect -> approver_not_architect first', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [...RUN_ALL, run('toy-ghost')], { role: 'owner', profile: null }),
    );
    assertRefused(await admit(s, digest), 'approver_not_architect');
  });

  test('twin: architect, single-user, every group decided -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s, RUN_ALL, { profile: null }));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2: evidence lines of the decisions
// =============================================================================================

describe('claim 2: evidence must name a non-blank line of a versioned file at the head', () => {
  const withEvidence = async (
    evidence: Readonly<Record<string, readonly DecisionEvidence[]>>,
  ): Promise<{ s: Situation; outcome: Outcome; digest: string }> => {
    const s = sit();
    const decisions = ALL_GROUPS.map((group) =>
      run(group, evidence[group] ?? GOOD_EVIDENCE[group]),
    );
    const digest = await put(s, approvalOf(s, decisions));
    return { s, outcome: await admit(s, digest), digest };
  };

  const single: readonly { name: string; evidence: DecisionEvidence }[] = [
    { name: 'a blank line', evidence: ev('docs/toy.md', 2) },
    { name: 'a line beyond the file', evidence: ev(P_ALPHA, 99) },
    { name: 'the line after the last line', evidence: ev(P_ALPHA, 2) },
    { name: 'a folder', evidence: ev('toy', 1) },
    { name: 'a file deleted since the base', evidence: ev(P_REMOVED, 1) },
    { name: 'a file never versioned', evidence: ev('toy/src/toy-ghost.ts', 1) },
    { name: 'an environment file', evidence: ev('config/.Env.toy', 1) },
    { name: 'a file below an environment folder', evidence: ev('config/.ENVDIR/toy.txt', 1) },
    { name: 'a file that is not UTF-8 text', evidence: ev('assets/toy.bin', 1) },
  ];
  for (const c of single) {
    test(`refusal: ${c.name} -> invalid_evidence`, async () => {
      const { outcome } = await withEvidence({ 'toy-alpha': [ev(P_ALPHA, 1), c.evidence] });
      assertRefused(outcome, 'invalid_evidence', { evidence: [c.evidence] });
    });
  }

  test('refusal: the same bad line in two decisions is listed once', async () => {
    const { outcome } = await withEvidence({
      build: [ev('docs/toy.md', 2)],
      'toy-alpha': [ev('docs/toy.md', 2), ev(P_ALPHA, 1)],
    });
    assertRefused(outcome, 'invalid_evidence', { evidence: [ev('docs/toy.md', 2)] });
  });

  test('refusal: several bad lines are all listed, good ones are not', async () => {
    const { outcome } = await withEvidence({
      build: [ev('docs/toy.md', 2), ev('docs/toy.md', 3)],
      'toy-alpha': [ev(P_ALPHA, 1), ev(P_ALPHA, 99)],
      'toy-beta': [ev('config/.Env.toy', 1)],
    });
    assertRefused(outcome, 'invalid_evidence', {
      evidence: [ev('config/.Env.toy', 1), ev('docs/toy.md', 2), ev(P_ALPHA, 99)],
    });
  });

  test('refusal order: an excluded fixed group with a blank line -> deselected_mandatory first', async () => {
    const s = sit();
    const digest = await put(
      s,
      approvalOf(s, [exclude('build', [ev('docs/toy.md', 2)]), run('toy-alpha'), run('toy-beta')]),
    );
    assertRefused(await admit(s, digest), 'deselected_mandatory', {
      groups: [{ group: 'build', mandatory: 'fixed' }],
    });
  });

  test('twin: non-blank lines of versioned files, a dotted name that is no .env segment -> admitted', async () => {
    const { s, outcome, digest } = await withEvidence({
      build: [ev('docs/toy.md', 1), ev('docs/toy.md', 3)],
      'toy-alpha': [ev(P_ALPHA, 1), ev('config/toy.env', 1)],
      'toy-beta': [ev('toy/test/beta.test.ts', 1), ev('README.toy.md', 1)],
    });
    assertAdmitted(outcome, s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 2 and 8: the approval store
// =============================================================================================

describe('approval store (REQ-VERIFY-006, claim 8)', () => {
  const FRESH = 'refs/toy/fresh';
  const freshApproval = (): { s: Situation; approval: PlanApproval } => {
    const s = sit();
    return { s, approval: approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T12:00:00Z' }) };
  };

  test('store: one canonical blob per record, mode 100644, named by its SHA-256; first commit has no parent', async () => {
    const { s, approval } = freshApproval();
    await put(s, approval, storeAt(FRESH));
    const tip = refTip(FRESH);
    assert.ok(tip !== null);
    assert.equal(git(CAND, ['cat-file', '-t', tip]), 'commit');
    assert.equal(git(CAND, ['rev-list', '--parents', '-n', '1', tip]), tip);
    const records = [approval, scaffoldOf(s), s.plan, s.contract];
    const entries = lsTree(tip);
    assert.deepEqual(entries.map((e) => e.name).sort(), records.map((r) => digestOf(r)).sort());
    for (const entry of entries) {
      assert.equal(entry.mode, '100644');
      assert.equal(entry.type, 'blob');
      assert.equal(sha256(gitRaw(CAND, ['cat-file', 'blob', entry.object])), entry.name);
    }
    for (const record of records) {
      const entry = entries.find((e) => e.name === digestOf(record));
      assert.ok(entry !== undefined);
      assert.equal(
        gitRaw(CAND, ['cat-file', 'blob', entry.object]).toString('utf8'),
        canon(record),
      );
    }
  });

  test('store: storing the same records again changes nothing', async () => {
    const { s, approval } = freshApproval();
    const before = refTip(FRESH);
    await put(s, approval, storeAt(FRESH));
    assert.equal(refTip(FRESH), before);
  });

  test('store: a second approval adds a commit whose parent is the tip and keeps every entry', async () => {
    const { s } = freshApproval();
    const before = refTip(FRESH);
    assert.ok(before !== null);
    const second = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T12:30:00Z' });
    await put(s, second, storeAt(FRESH));
    const tip = refTip(FRESH);
    assert.ok(tip !== null && tip !== before);
    assert.equal(git(CAND, ['rev-list', '--parents', '-n', '1', tip]), `${tip} ${before}`);
    const names = lsTree(tip)
      .map((e) => e.name)
      .sort();
    assert.deepEqual(names, [...lsTree(before).map((e) => e.name), digestOf(second)].sort());
  });

  test('read: readApproval and readStoredRecord give the stored records back', async () => {
    const { s, approval } = freshApproval();
    const store = storeAt(FRESH);
    assert.deepEqual(await readApproval(store, digestOf(approval)), approval);
    assert.deepEqual(
      await readStoredRecord(store, digestOf(scaffoldOf(s)), 'plan-scaffold'),
      scaffoldOf(s),
    );
    assert.deepEqual(await readStoredRecord(store, digestOf(s.plan), 'base-plan'), s.plan);
    assert.deepEqual(
      await readStoredRecord(store, digestOf(s.contract), 'contract-head'),
      s.contract,
    );
  });

  test('read: an absent entry, a digest of another form and an absent ref give null', async () => {
    const { approval } = freshApproval();
    const store = storeAt(FRESH);
    assert.equal(await readApproval(store, sha256('toy-never-stored')), null);
    assert.equal(await readApproval(store, digestOf(approval).toUpperCase()), null);
    assert.equal(await readApproval(store, digestOf(approval).slice(0, 40)), null);
    assert.equal(await readApproval(storeAt('refs/toy/none'), digestOf(approval)), null);
  });

  test('gc: the stored approval survives reflog expiry and git gc --prune=now; a loose blob does not', async () => {
    const s = sit();
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T13:00:00Z' });
    const digest = await put(s, approval);
    const loose = writeBlob('toy loose blob that nothing references\n');
    git(CAND, ['reflog', 'expire', '--expire=now', '--all']);
    git(CAND, ['gc', '--prune=now', '--quiet']);
    assert.throws(() => git(CAND, ['cat-file', '-e', loose]));
    assert.deepEqual(await readApproval(storeAt(APPROVAL_REF), digest), approval);
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('forged: entry named by a digest holding other bytes -> forged_record', async () => {
    const { s, approval } = freshApproval();
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T14:00:00Z' });
    const tree = makeTree([
      { mode: '100644', type: 'blob', object: writeBlob(canon(other)), name: digestOf(approval) },
    ]);
    git(CAND, ['update-ref', 'refs/toy/forged-hash', makeCommit(tree)]);
    await assertCode(
      () => readApproval(storeAt('refs/toy/forged-hash'), digestOf(approval)),
      'forged_record',
    );
  });

  test('forged: entry whose bytes hash to its name but are not canonical -> forged_record', async () => {
    const { approval } = freshApproval();
    const pretty = JSON.stringify(approval, null, 2);
    const tree = makeTree([
      { mode: '100644', type: 'blob', object: writeBlob(pretty), name: sha256(pretty) },
    ]);
    git(CAND, ['update-ref', 'refs/toy/forged-pretty', makeCommit(tree)]);
    await assertCode(
      () => readApproval(storeAt('refs/toy/forged-pretty'), sha256(pretty)),
      'forged_record',
    );
  });

  test('forged: entry whose bytes are the canonical text after a byte-order mark -> forged_record', async () => {
    const { approval } = freshApproval();
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(canon(approval), 'utf8'),
    ]);
    const tree = makeTree([
      { mode: '100644', type: 'blob', object: writeBlob(bytes), name: sha256(bytes) },
    ]);
    git(CAND, ['update-ref', 'refs/toy/forged-bom', makeCommit(tree)]);
    await assertCode(
      () => readApproval(storeAt('refs/toy/forged-bom'), sha256(bytes)),
      'forged_record',
    );
  });

  test('forged: a stored scaffold read as an approval, an approval read as a scaffold -> forged_record', async () => {
    const { s, approval } = freshApproval();
    const store = storeAt(FRESH);
    await assertCode(() => readApproval(store, digestOf(scaffoldOf(s))), 'forged_record');
    await assertCode(
      () => readStoredRecord(store, digestOf(approval), 'plan-scaffold'),
      'forged_record',
    );
  });

  test('forged: admitPlan with a forged approval under the base ref starts nothing (thrown forged_record)', async () => {
    const s = sit();
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T15:00:00Z' });
    const other = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T15:30:00Z' });
    const tree = makeTree([
      { mode: '100644', type: 'blob', object: writeBlob(canon(other)), name: digestOf(approval) },
    ]);
    await withApprovalRef(
      () => git(CAND, ['update-ref', APPROVAL_REF, makeCommit(tree)]),
      async () => {
        assertThrown(await admit(s, digestOf(approval)), 'forged_record');
      },
    );
  });

  const brokenStores: readonly { name: string; ref: string; make: () => void }[] = [
    {
      name: 'a symbolic ref',
      ref: 'refs/toy/broken-symbolic',
      make: () => git(CAND, ['symbolic-ref', 'refs/toy/broken-symbolic', FRESH]),
    },
    {
      name: 'a symbolic ref to a missing target',
      ref: 'refs/toy/broken-symbolic-missing',
      make: () =>
        git(CAND, ['symbolic-ref', 'refs/toy/broken-symbolic-missing', 'refs/toy/nowhere']),
    },
    {
      name: 'a ref to a tree',
      ref: 'refs/toy/broken-tree',
      make: () => git(CAND, ['update-ref', 'refs/toy/broken-tree', treeOf(W.B)]),
    },
    {
      name: 'a ref to a blob',
      ref: 'refs/toy/broken-blob',
      make: () => git(CAND, ['update-ref', 'refs/toy/broken-blob', writeBlob('toy blob\n')]),
    },
    {
      name: 'an entry of mode 100755',
      ref: 'refs/toy/broken-mode',
      make: () => {
        const { approval } = freshApproval();
        const tree = makeTree([
          {
            mode: '100755',
            type: 'blob',
            object: writeBlob(canon(approval)),
            name: digestOf(approval),
          },
        ]);
        git(CAND, ['update-ref', 'refs/toy/broken-mode', makeCommit(tree)]);
      },
    },
    {
      name: 'an entry that is a tree',
      ref: 'refs/toy/broken-type',
      make: () => {
        const { approval } = freshApproval();
        const inner = makeTree([
          { mode: '100644', type: 'blob', object: writeBlob(canon(approval)), name: 'toy.json' },
        ]);
        const tree = makeTree([
          { mode: '040000', type: 'tree', object: inner, name: digestOf(approval) },
        ]);
        git(CAND, ['update-ref', 'refs/toy/broken-type', makeCommit(tree)]);
      },
    },
    {
      name: 'an entry of another name form beside a valid one',
      ref: 'refs/toy/broken-name',
      make: () => {
        const { approval } = freshApproval();
        const tree = makeTree([
          {
            mode: '100644',
            type: 'blob',
            object: writeBlob(canon(approval)),
            name: digestOf(approval),
          },
          { mode: '100644', type: 'blob', object: writeBlob('toy note\n'), name: 'toy-note.txt' },
        ]);
        git(CAND, ['update-ref', 'refs/toy/broken-name', makeCommit(tree)]);
      },
    },
    { name: 'a ref name Git refuses', ref: 'refs/toy/bad..ref', make: () => undefined },
  ];
  for (const c of brokenStores) {
    test(`broken: ${c.name} -> approval_store_broken`, async () => {
      c.make();
      const { approval } = freshApproval();
      await assertCode(
        () => readApproval(storeAt(c.ref), digestOf(approval)),
        'approval_store_broken',
      );
    });
  }

  test('broken: admitPlan with a symbolic base approval ref starts nothing (thrown approval_store_broken)', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    await withApprovalRef(
      () => git(CAND, ['symbolic-ref', APPROVAL_REF, FRESH]),
      async () => {
        assertThrown(await admit(s, digest), 'approval_store_broken');
      },
    );
  });

  // storeApproval boundary: records that do not name each other, or that the reader refuses.
  const invalidStores: readonly {
    name: string;
    records: () => {
      contract: ContractHead;
      basePlan: BasePlan;
      scaffold: PlanScaffold;
      approval: PlanApproval;
    };
  }[] = [
    {
      name: 'a scaffold the approval does not name',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(sit({ inventory: INV_2 })),
          approval: approvalOf(s),
        };
      },
    },
    {
      name: 'a base plan the binding does not name',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: expectedPlan({ adapterVersion: 2 }),
          scaffold: scaffoldOf(s),
          approval: approvalOf(s),
        };
      },
    },
    {
      name: 'a contract head the binding does not name',
      records: () => {
        const s = sit();
        return {
          contract: { ...CONTRACT, package: 'TOY-2' },
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: approvalOf(s),
        };
      },
    },
    {
      name: 'a scaffold bound unlike the approval',
      records: () => {
        const s = sit();
        const scaffold = scaffoldOf(sit({ profile: PROFILE_2 }));
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold,
          approval: { ...approvalOf(s), scaffold: digestOf(scaffold) },
        };
      },
    },
    {
      name: 'an approval with a date that does not exist',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: approvalOf(s, RUN_ALL, { approvedAt: '2026-02-30T09:30:00Z' }),
        };
      },
    },
    {
      name: 'an approval with an unknown field',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: { ...approvalOf(s), toyExtra: 1 } as PlanApproval,
        };
      },
    },
    {
      name: 'a team approval without a model profile',
      records: () => {
        const s = sit();
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: approvalOf(s, RUN_ALL, { mode: 'team', profile: null }),
        };
      },
    },
    {
      name: 'a contract head of an unknown version',
      records: () => {
        const s = sit({ contract: { ...CONTRACT, schemaVersion: 2 } as unknown as ContractHead });
        return {
          contract: s.contract,
          basePlan: s.plan,
          scaffold: scaffoldOf(s),
          approval: approvalOf(s),
        };
      },
    },
  ];
  for (const c of invalidStores) {
    test(`store refusal: ${c.name} -> invalid_plan, the ref does not move`, async () => {
      const ref = 'refs/toy/invalid-store';
      const records = c.records();
      const before = refTip(ref);
      await assertCode(() => storeApproval(storeAt(ref), records), 'invalid_plan');
      assert.equal(refTip(ref), before);
    });
  }

  test('store twin: matching, readable records -> stored, digest returned', async () => {
    const s = sit();
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T16:00:00Z' });
    const digest = await put(s, approval, storeAt('refs/toy/invalid-store'));
    assert.deepEqual(await readApproval(storeAt('refs/toy/invalid-store'), digest), approval);
  });
});

// =============================================================================================
// Claim 8 at the plan boundary, REQ-VERIFY-001 and REQ-NFR-003
// =============================================================================================

describe('base plan, binding and scaffold (REQ-VERIFY-001, REQ-NFR-003, claim 8)', () => {
  test('canonical text and digest are the hand-written canonical form', () => {
    const plan = expectedPlan();
    assert.equal(canonicalText(plan), canon(plan));
    assert.equal(recordDigest(plan), sha256(canon(plan)));
    assert.equal(canonicalText(CONTRACT), canon(CONTRACT));
    assert.equal(recordDigest(CONTRACT), digestOf(CONTRACT));
  });

  test('basePlan gives the hand-written plan', () => {
    const plan = basePlan(planInput());
    assert.deepEqual(plan, expectedPlan());
    assert.equal(canonicalText(plan), canon(expectedPlan()));
  });

  test('basePlan is byte-identical under permuted paths, groups and steps', () => {
    const spec: PlanSpec = {
      changed: [P_ALPHA, P_REMOVED, P_UNMAPPED, P_README],
      unknown: [P_UNMAPPED, P_README],
    };
    const reversed: PlanSpec = {
      changed: [...(spec.changed ?? [])].reverse(),
      unknown: [...(spec.unknown ?? [])].reverse(),
    };
    const groupsReversed = [...STANDARD_GROUPS]
      .reverse()
      .map((g) => ({ group: g.group, steps: [...g.steps].reverse() }));
    const a = canonicalText(basePlan(planInput(spec)));
    const b = canonicalText(basePlan(planInput(reversed, groupsReversed)));
    const c = canonicalText(basePlan(planInput(spec)));
    assert.equal(a, b);
    assert.equal(a, c);
    assert.equal(a, canon(expectedPlan(spec)));
  });

  test('basePlan lists a step held by two groups once; the group holding the fixed step is fixed', () => {
    const groups: readonly AdapterGroup[] = [
      { group: 'toy-all', steps: [BUILD, ALPHA, BETA_UNIT] },
      { group: 'toy-alpha', steps: [ALPHA] },
    ];
    const plan = basePlan(planInput({}, groups));
    const expected: BasePlan = {
      ...expectedPlan(),
      groups: [
        { group: 'toy-all', steps: [ID.build, ID.alpha, ID.betaUnit].sort(), fixed: true },
        { group: 'toy-alpha', steps: [ID.alpha], fixed: false },
      ].sort((x, y) => (x.group < y.group ? -1 : 1)),
      steps: [BUILD, ALPHA, BETA_UNIT].map(stepOf).sort(byId),
    };
    assert.deepEqual(plan, expected);
  });

  const invalidInputs: readonly { name: string; input: () => unknown }[] = [
    {
      name: 'a changed path with a parent segment',
      input: () => planInput({ changed: ['../toy.ts'] }),
    },
    {
      name: 'a changed path that repeats',
      input: () => planInput({ changed: [P_ALPHA, P_ALPHA] }),
    },
    {
      name: 'an unmapped path outside the changed paths',
      input: () => planInput({ changed: [P_ALPHA], unknown: [P_UNMAPPED] }),
    },
    {
      name: 'a group name that repeats',
      input: () => planInput({}, [...STANDARD_GROUPS, { group: 'toy-beta', steps: [BETA_UNIT] }]),
    },
    {
      name: 'a group without steps',
      input: () => planInput({}, [...STANDARD_GROUPS, { group: 'toy-empty', steps: [] }]),
    },
    {
      name: 'a step argument with an absolute path',
      input: () =>
        planInput({}, [
          ...STANDARD_GROUPS,
          {
            group: 'toy-abs',
            steps: [
              {
                ...BETA_UNIT,
                label: 'toy-abs',
                command: { ...BETA_UNIT.command, args: ['/etc/toy'] },
              },
            ],
          },
        ]),
    },
    {
      name: 'two drafts of one identity that differ in a field',
      input: () =>
        planInput({}, [
          ...STANDARD_GROUPS,
          { group: 'toy-other', steps: [{ ...ALPHA, label: 'toy-alpha-other' }] },
        ]),
    },
    {
      name: 'a group name outside the identifier grammar',
      input: () => planInput({}, [{ group: 'Toy Group', steps: [BUILD] }]),
    },
  ];
  for (const c of invalidInputs) {
    test(`basePlan refusal: ${c.name} -> invalid_plan`, async () => {
      await assertCode(() => basePlan(c.input() as Parameters<typeof basePlan>[0]), 'invalid_plan');
    });
  }

  test('planBinding gives the hand-written binding', () => {
    const s = sit();
    assert.deepEqual(
      planBinding({
        head: s.head,
        tree: treeOf(s.head),
        base: s.base,
        contract: s.contract,
        profile: s.profile,
        basePlan: s.plan,
      }),
      bindingOf(s),
    );
  });

  test('planBinding refusal: a base plan of another base -> invalid_plan', async () => {
    const s = sit();
    await assertCode(
      () =>
        planBinding({
          head: s.head,
          tree: treeOf(s.head),
          base: W.B1,
          contract: s.contract,
          profile: s.profile,
          basePlan: s.plan,
        }),
      'invalid_plan',
    );
  });

  test('planScaffold gives the hand-written scaffold, the same under a permuted inventory', () => {
    const s = sit();
    const permuted: CaseInventory = {
      total: INV_1.total,
      kinds: [...INV_1.kinds].reverse(),
      groups: [...INV_1.groups].reverse(),
    };
    const a = planScaffold({ binding: bindingOf(s), basePlan: s.plan, inventory: INV_1 });
    const b = planScaffold({ binding: bindingOf(s), basePlan: s.plan, inventory: permuted });
    assert.deepEqual(a, scaffoldOf(s));
    assert.equal(canonicalText(a), canonicalText(b));
  });

  test('planScaffold refusal: a binding that names another base plan -> invalid_plan', async () => {
    const s = sit();
    await assertCode(
      () =>
        planScaffold({
          binding: { ...bindingOf(s), basePlan: sha256('toy-other-plan') },
          basePlan: s.plan,
          inventory: INV_1,
        }),
      'invalid_plan',
    );
  });

  test('readCanonicalRecord: the canonical text is read back', () => {
    assert.deepEqual(readCanonicalRecord(canon(CONTRACT), 'contract-head'), CONTRACT);
  });

  const unreadable: readonly {
    name: string;
    text: () => string;
    kind: 'contract-head' | 'base-plan';
    code: string;
  }[] = [
    {
      name: 'readable but not canonical',
      text: () => JSON.stringify(CONTRACT, null, 2),
      kind: 'contract-head',
      code: 'forged_record',
    },
    {
      name: 'an unknown version',
      text: () => canon({ ...CONTRACT, schemaVersion: 2 }),
      kind: 'contract-head',
      code: 'invalid_plan',
    },
    {
      name: 'an unknown field',
      text: () => canon({ ...CONTRACT, toyExtra: 1 }),
      kind: 'contract-head',
      code: 'invalid_plan',
    },
    { name: 'another kind', text: () => canon(CONTRACT), kind: 'base-plan', code: 'invalid_plan' },
    { name: 'no JSON', text: () => 'toy, not json', kind: 'contract-head', code: 'invalid_plan' },
  ];
  for (const c of unreadable) {
    test(`readCanonicalRecord refusal: ${c.name} -> ${c.code}`, async () => {
      await assertCode(() => readCanonicalRecord(c.text(), c.kind), c.code);
    });
  }
});

// =============================================================================================
// Claims 2 and 11: the changed paths are Git's, and rule changes do not travel with product code
// =============================================================================================

describe('claims 2 and 11: changed paths and the mixed-change guard at the start', () => {
  test('refusal: the base plan misses a path of the base-to-head diff -> stale_plan changed', async () => {
    const s = sit({ plan: expectedPlan({ changed: [P_ALPHA] }) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'stale_plan', { fields: ['changed'] });
  });

  test('refusal: the base plan names a path outside the base-to-head diff -> stale_plan changed', async () => {
    const s = sit({ plan: expectedPlan({ changed: [P_README, P_ALPHA, P_REMOVED] }) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'stale_plan', { fields: ['changed'] });
  });

  test('refusal order: a wrong changed list on a mixed change -> stale_plan changed before mixed_change', async () => {
    const s = sit({ head: W.HE, plan: expectedPlan({ changed: [P_CONFIG, P_ALPHA] }) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'stale_plan', { fields: ['changed'] });
  });

  test('twin: the base plan names exactly the base-to-head diff, deleted path included -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    assertAdmitted(await admit(s, digest), s, digest, ALL_GROUPS);
  });

  test('refusal order: a CI rule with product code under policy block and an unmapped path -> mixed_change before selection_unknown', async () => {
    const spec: PlanSpec = {
      base: W.BB,
      configText: CONFIG_BLOCK,
      policy: 'block',
      changed: [P_CI, P_ALPHA, P_UNMAPPED],
      unknown: [P_UNMAPPED],
    };
    const s = sit({ head: W.HBM, base: W.BB, plan: expectedPlan(spec) });
    assertRefused(await admit(s, null), 'mixed_change', { rules: [P_CI], product: [P_ALPHA] });
  });

  test('refusal: a layout that misses a changed path -> layout_incomplete', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, { layout: layoutOf([P_ALPHA]) });
    assertRefused(outcome, 'layout_incomplete');
  });

  test('refusal: a layout that names another path -> layout_incomplete', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      layout: layoutOf([P_ALPHA, P_REMOVED, 'toy/src/toy-other.ts']),
    });
    assertRefused(outcome, 'layout_incomplete');
  });

  test('refusal: a layout that names a path twice -> layout_incomplete', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, { layout: layoutOf([P_ALPHA, P_REMOVED, P_ALPHA]) });
    assertRefused(outcome, 'layout_incomplete');
  });

  const RULE_KINDS: readonly [string, ReturnType<typeof ruleKindOf>][] = [
    ['temrax.config.json', 'configuration'],
    ['TEMRAX.CONFIG.JSON', 'configuration'],
    ['temrax.config.json. ', 'configuration'],
    ['temrax.pin.json', 'configuration'],
    ['toy/temrax.config.json', null],
    ['.temrax', 'configuration'],
    ['.temrax/toy/state.json', 'configuration'],
    ['.Temrax./toy.json', 'configuration'],
    ['.github', 'ci'],
    ['.GitHub', 'ci'],
    [P_CI, 'ci'],
    ['.githooks', 'hooks'],
    ['.husky/pre-commit', 'hooks'],
    ['.claude', 'rule_text'],
    ['.codex/toy.md', 'rule_text'],
    ['.agents', 'rule_text'],
    ['docs/AGENTS.md', 'rule_text'],
    ['toy/agents.override.md', 'rule_text'],
    ['CLAUDE.md ', 'rule_text'],
    ['toy/CLAUDE.local.md', 'rule_text'],
    ['docs/AGENTS.md.txt', null],
    [P_ALPHA, null],
    ['README.toy.md', null],
  ];
  for (const [file, kind] of RULE_KINDS) {
    test(`ruleKindOf(${JSON.stringify(file)}) -> ${String(kind)}`, () => {
      assert.equal(ruleKindOf(file), kind);
    });
  }

  test('twin: a layout of exactly the changed paths in another order -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, { layout: layoutOf([P_REMOVED, P_ALPHA]) });
    assertAdmitted(outcome, s, digest, ALL_GROUPS);
  });
});

// =============================================================================================
// Claim 11: configuration, rules and the approval ref come from the base
// =============================================================================================

describe('claim 11: configuration comes from the base, never from the candidate', () => {
  // HE2 rewrites only temrax.config.json (block, own approval ref, own adapter) and adds a path
  // the layout leaves unmapped; HE rewrites it together with product code.
  const ruleOnlySpec: PlanSpec = { changed: [P_CONFIG, P_UNMAPPED], unknown: [P_UNMAPPED] };
  const mixedSpec: PlanSpec = { changed: [P_CONFIG, P_ALPHA, P_UNMAPPED], unknown: [P_UNMAPPED] };
  const repo = (): { repository: string; git: string } => ({ repository: CAND, git: GIT });

  test('baseConfiguration reads the base commit, not the candidate head or its working tree', async () => {
    useHead(W.HE2);
    writeFiles(CAND, { [P_CONFIG]: CONFIG_CAND.replace('toy-evil', 'toy-evil-two') });
    try {
      const result = await baseConfiguration(repo(), W.B);
      assert.equal(result.digest, sha256(CONFIG_BASE));
      assert.equal(result.settings.verify.unknown, 'broad');
      assert.equal(result.settings.git.approvalRef, APPROVAL_REF);
      assert.equal(result.settings.stack.adapter, 'toy-stack');
    } finally {
      useHead(W.H);
    }
  });

  test('twin: baseConfiguration of another commit reads what that commit holds', async () => {
    const blocked = await baseConfiguration(repo(), W.BB);
    assert.equal(blocked.digest, sha256(CONFIG_BLOCK));
    assert.equal(blocked.settings.verify.unknown, 'block');
    const candidate = await baseConfiguration(repo(), W.HE2);
    assert.equal(candidate.digest, sha256(CONFIG_CAND));
    assert.equal(candidate.settings.verify.unknown, 'block');
    assert.equal(candidate.settings.git.approvalRef, CAND_REF);
    assert.equal(candidate.settings.stack.adapter, 'toy-evil');
  });

  test('refusal: baseConfiguration of a tree -> unsupported_source', async () => {
    await assertCode(() => baseConfiguration(repo(), treeOf(W.B)), 'unsupported_source');
  });

  test('refusal: baseConfiguration of an object the repository lacks -> unsupported_source', async () => {
    await assertCode(
      () => baseConfiguration(repo(), '0123456789abcdef0123456789abcdef01234567'),
      'unsupported_source',
    );
  });

  test('refusal: baseConfiguration of a base without the file -> source_unavailable', async () => {
    await assertCode(() => baseConfiguration(repo(), W.C0), 'source_unavailable');
  });

  test('twin: the candidate rewrites policy, approval ref and adapter; the plan from the base configuration starts', async () => {
    const config = await baseConfiguration(repo(), W.B);
    const plan = basePlan({
      ...planInput(ruleOnlySpec),
      configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
      adapter: { name: config.settings.stack.adapter, version: 1 },
    });
    assert.deepEqual(plan, expectedPlan(ruleOnlySpec));
    assert.equal(plan.unknownPolicy, 'broad');
    const s = sit({ head: W.HE2, plan });
    const store = storeAt(config.settings.git.approvalRef);
    const digest = await put(s, approvalOf(s), store);
    assertAdmitted(await admit(s, digest, { store }), s, digest, ALL_GROUPS);
  });

  test('refusal: a plan built from the candidate configuration (digest and block) -> untrusted_configuration', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ ...ruleOnlySpec, configText: CONFIG_CAND, policy: 'block' }),
    });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'untrusted_configuration');
  });

  test('refusal: a plan with the base digest but the candidate policy block -> untrusted_configuration', async () => {
    const s = sit({ head: W.HE2, plan: expectedPlan({ ...ruleOnlySpec, policy: 'block' }) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'untrusted_configuration');
  });

  test('refusal: a plan with the candidate digest but the base policy -> untrusted_configuration', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ ...ruleOnlySpec, configText: CONFIG_CAND }),
    });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'untrusted_configuration');
  });

  test('refusal: the store at the candidate approval ref -> untrusted_configuration', async () => {
    const s = sit({ head: W.HE2, plan: expectedPlan(ruleOnlySpec) });
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T17:00:00Z' });
    const digest = await put(s, approval, storeAt(CAND_REF));
    assertRefused(await admit(s, digest, { store: storeAt(CAND_REF) }), 'untrusted_configuration');
  });

  test('refusal: an approval written under the candidate ref is not read through the base ref -> unbound_plan', async () => {
    const s = sit({ head: W.HE2, plan: expectedPlan(ruleOnlySpec) });
    const approval = approvalOf(s, RUN_ALL, { approvedAt: '2026-12-04T17:00:00Z' });
    const digest = await put(s, approval, storeAt(CAND_REF));
    assertRefused(await admit(s, digest), 'unbound_plan');
  });

  test('refusal: the candidate changes its configuration together with product code -> mixed_change', async () => {
    const s = sit({ head: W.HE, plan: expectedPlan(mixedSpec) });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'mixed_change', {
      rules: [P_CONFIG],
      product: [P_ALPHA],
    });
  });

  test('refusal order: mixed change with the candidate configuration -> untrusted_configuration first', async () => {
    const s = sit({
      head: W.HE,
      plan: expectedPlan({ ...mixedSpec, configText: CONFIG_CAND, policy: 'block' }),
    });
    const digest = await put(s, approvalOf(s));
    assertRefused(await admit(s, digest), 'untrusted_configuration');
  });

  test('refusal order: candidate configuration with a wrong changed list -> untrusted_configuration first', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ changed: [P_UNMAPPED], unknown: [P_UNMAPPED], configText: CONFIG_CAND }),
    });
    assertRefused(await admit(s, null), 'untrusted_configuration');
  });

  test('refusal: a base without a configuration file starts nothing (thrown source_unavailable)', async () => {
    const s = sit({
      base: W.C0,
      plan: expectedPlan({
        base: W.C0,
        changed: [
          P_README,
          'assets/toy.bin',
          'config/.ENVDIR/toy.txt',
          'config/.Env.toy',
          'config/toy.env',
          'docs/toy.md',
          P_ALPHA,
          'toy/test/alpha.test.ts',
          'toy/test/beta.test.ts',
          P_CONFIG,
        ],
      }),
    });
    const digest = await put(s, approvalOf(s));
    assertThrown(await admit(s, digest), 'source_unavailable');
  });

  test('refusal order: candidate configuration on a dirty tree -> dirty_tree', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ ...ruleOnlySpec, configText: CONFIG_CAND, policy: 'block' }),
    });
    const outcome = await admit(s, null, {
      prepare: () => writeFiles(CAND, { [P_ALPHA]: 'export const toyAlpha = 5;\n' }),
    });
    assertRefused(outcome, 'dirty_tree');
  });

  test('refusal order: candidate configuration and block with no approval -> untrusted_configuration before selection_unknown', async () => {
    const s = sit({
      head: W.HE2,
      plan: expectedPlan({ ...ruleOnlySpec, configText: CONFIG_CAND, policy: 'block' }),
    });
    assertRefused(await admit(s, null), 'untrusted_configuration');
  });
});

// =============================================================================================
// Claim 11: checkers come from outside the candidate
// =============================================================================================

describe('claim 11: checker provenance', () => {
  type Role = 'verifier' | 'adapter' | 'plugin' | 'git';
  const sources = (overrides: Partial<Record<Role, string>> = {}) => {
    const located: Record<Role, string> = {
      verifier: verifierLocation,
      adapter: path.join(OUTSIDE, 'toy-adapter.mjs'),
      plugin: path.join(OUTSIDE, 'toy-plugin'),
      git: GIT,
      ...overrides,
    };
    return (Object.keys(located) as Role[]).map((role) => ({ role, location: located[role] }));
  };
  const inside = (...parts: string[]): string => path.join(CAND, ...parts);
  const adapterAt = (location: string) => ({ role: 'adapter' as const, location });
  const pluginAt = (location: string) => ({ role: 'plugin' as const, location });

  test('twin: every checker outside the candidate passes', async () => {
    await checkProvenance(CAND, sources());
  });

  test('twin: a sibling folder whose name starts with the candidate name passes', async () => {
    await checkProvenance(
      CAND,
      sources({ plugin: path.join(ROOT, 'toy-cand-sibling', 'toy-plugin.mjs') }),
    );
  });

  test('twin: the candidate named through a link, checkers outside -> passes', async () => {
    await checkProvenance(path.join(OUTSIDE, 'toy-link-to-cand'), sources());
  });

  const refusals: readonly {
    name: string;
    candidate?: () => string;
    over: () => Partial<Record<'verifier' | 'adapter' | 'plugin' | 'git', string>>;
    code: string;
  }[] = [
    {
      name: 'adapter is a file inside the candidate',
      over: () => ({ adapter: inside('toy', 'src', 'alpha.ts') }),
      code: 'candidate_source',
    },
    {
      name: 'plugin is a folder inside the candidate',
      over: () => ({ plugin: inside('toy') }),
      code: 'candidate_source',
    },
    {
      name: 'verifier is the candidate working tree',
      over: () => ({ verifier: CAND }),
      code: 'candidate_source',
    },
    {
      name: 'git is a file inside the candidate',
      over: () => ({ git: inside('toy', 'test', 'alpha.test.ts') }),
      code: 'candidate_source',
    },
    {
      name: 'verifier is the folder that holds the candidate',
      over: () => ({ verifier: ROOT }),
      code: 'candidate_source',
    },
    {
      name: 'plugin is the drive root',
      over: () => ({ plugin: path.parse(CAND).root }),
      code: 'candidate_source',
    },
    {
      name: 'plugin reached through a junction from outside into the candidate',
      over: () => ({ plugin: path.join(OUTSIDE, 'toy-link-into-cand', 'src') }),
      code: 'candidate_source',
    },
    {
      name: 'candidate named through a link, adapter inside the real candidate',
      candidate: () => path.join(OUTSIDE, 'toy-link-to-cand'),
      over: () => ({ adapter: inside('toy', 'src', 'alpha.ts') }),
      code: 'candidate_source',
    },
    {
      name: 'this installation checked as the candidate (verifier inside it)',
      candidate: () => INSTALLATION,
      over: () => ({}),
      code: 'candidate_source',
    },
    {
      name: 'plugin is a relative path',
      over: () => ({ plugin: 'toy-outside/toy-plugin' }),
      code: 'unresolvable_source',
    },
    {
      name: 'adapter does not exist',
      over: () => ({ adapter: path.join(OUTSIDE, 'toy-missing.mjs') }),
      code: 'unresolvable_source',
    },
    { name: 'git is an empty path', over: () => ({ git: '' }), code: 'unresolvable_source' },
  ];
  for (const c of refusals) {
    test(`refusal: ${c.name} -> ${c.code}`, async () => {
      await assertCode(() => checkProvenance(c.candidate?.() ?? CAND, sources(c.over())), c.code);
    });
  }

  test('refusal: a path inside the candidate in other letter case -> candidate_source (Windows and macOS)', async (t) => {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      t.skip('case-insensitive comparison applies on Windows and macOS only');
      return;
    }
    const swapped = inside('toy').replace(/[a-z]/gu, (ch) => ch.toUpperCase());
    await assertCode(() => checkProvenance(CAND, sources({ plugin: swapped })), 'candidate_source');
  });

  // admitPlan, rule 1: provenance over this verifier, the Git executable and further checkers.
  test('admitPlan twin: further checkers outside the candidate -> admitted', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      checkers: [
        adapterAt(path.join(OUTSIDE, 'toy-adapter.mjs')),
        pluginAt(path.join(OUTSIDE, 'toy-plugin')),
      ],
    });
    assertAdmitted(outcome, s, digest, ALL_GROUPS);
  });

  test('admitPlan refusal: a further checker inside the candidate -> candidate_source', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      checkers: [
        adapterAt(path.join(OUTSIDE, 'toy-adapter.mjs')),
        pluginAt(inside('toy', 'src', 'alpha.ts')),
      ],
    });
    assertProvenanceRefused(outcome, 'candidate_source');
  });

  test('admitPlan refusal: a further checker through a junction into the candidate -> candidate_source', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      checkers: [pluginAt(path.join(OUTSIDE, 'toy-link-into-cand', 'src'))],
    });
    assertProvenanceRefused(outcome, 'candidate_source');
  });

  test('admitPlan refusal: a relative further checker -> unresolvable_source', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, {
      checkers: [adapterAt('toy-outside/toy-adapter.mjs')],
    });
    assertProvenanceRefused(outcome, 'unresolvable_source');
  });

  test('admitPlan refusal: the Git executable inside the candidate -> candidate_source before Git runs', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const outcome = await admit(s, digest, { git: inside('toy', 'src', 'alpha.ts') });
    assertProvenanceRefused(outcome, 'candidate_source');
  });

  test('admitPlan refusal: the store Git executable inside the candidate -> candidate_source before Git runs', async () => {
    const s = sit();
    const digest = await put(s, approvalOf(s));
    const store = { ...storeAt(APPROVAL_REF), git: inside('toy', 'src', 'alpha.ts') };
    assertProvenanceRefused(await admit(s, digest, { store }), 'candidate_source');
  });

  test('admitPlan refusal: this installation as the candidate (verifier inside it) -> candidate_source', async () => {
    const s = sit();
    const outcome = await admit(s, null, { repository: INSTALLATION, skipCheckout: true });
    assertProvenanceRefused(outcome, 'candidate_source');
  });

  test('admitPlan refusal order: checker inside the candidate on a dirty tree without approval -> candidate_source first', async () => {
    const s = sit();
    const outcome = await admit(s, null, {
      checkers: [pluginAt(inside('toy'))],
      prepare: () => writeFiles(CAND, { 'toy/src/toy-new.ts': 'export {};\n' }),
    });
    assertProvenanceRefused(outcome, 'candidate_source');
  });
});
