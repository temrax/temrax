// Counter-test of the published records, with an oracle written from the design note
// docs/design/published-records.md alone (and the record forms of governance-records.md and
// config-v5-contract-head-v2.md). From a description of the store states the oracle derives the
// answer of checkPublishedRecords; each state is realized in a temporary repository, by the real
// writers where it is valid and by hand where it is not, and the real check must give that answer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import {
  canonicalGovernanceText,
  governanceRecordDigest,
  parseRecordTips,
} from '@temrax/schema/governance';
import type {
  Acceptance,
  ContractChoice,
  RecordTips,
  RoleResult,
  Verdict,
} from '@temrax/schema/governance';
import { parseVerifyRecord } from '@temrax/schema/verify';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import { canonicalText, gitGovernanceStore, sha256, storeContract } from '@temrax/verify';
import {
  checkGrowth,
  checkPublishedRecords,
  recordTipsOf,
  writeContractChoice,
} from '../src/index.ts';
import type { GrowthFinding, PublishedAnswer, PublishedTip } from '../src/index.ts';
import { gateRepository, plantRecords } from './support/repository.ts';
import type { GateRepository } from './support/repository.ts';
import {
  acceptance,
  configOf,
  contractHead,
  digestOf,
  roleResult,
  subject,
  verdict,
} from './support/world.ts';

// ---------------------------------------------------------------------------------------------
// The note's facts

const refs = {
  verdicts: 'refs/temrax/verdicts',
  results: 'refs/temrax/results',
  choices: 'refs/temrax/choices',
  contracts: 'refs/temrax/contracts',
  acceptances: 'refs/temrax/acceptances',
} as const;

type StoreKind = 'verdict' | 'role-result' | 'contract-choice' | 'contract-head' | 'plan-approval';

/** Each store's exact message and its line end. */
const messages: Readonly<Record<StoreKind, string>> = {
  verdict: 'temrax verdict\n',
  'role-result': 'temrax role-result\n',
  'contract-choice': 'temrax contract-choice\n',
  'contract-head': 'temrax contract revision\n',
  'plan-approval': 'temrax plan approval\n',
};

/** The allow-list: three fixed refs, the configuration's contract ref and its approval ref. */
function listed(contractRef: string): readonly (readonly [string, StoreKind])[] {
  return [
    [refs.verdicts, 'verdict'],
    [refs.results, 'role-result'],
    [refs.choices, 'contract-choice'],
    [contractRef, 'contract-head'],
    ['refs/temrax/approvals', 'plan-approval'],
  ];
}

const approvers = ['Owner-One'];

// ---------------------------------------------------------------------------------------------
// The records a state may hold, by label

type RecordKind = StoreKind | 'acceptance';

interface RecordSpec {
  readonly kind: RecordKind;
  /** Governance records: the repository, the subject's unless given. */
  readonly repository?: string;
  /** A field the schema does not list, so the reader refuses the record. */
  readonly extraField?: boolean;
  /** Choices: the head and the label of the contract named, or `unstored`. */
  readonly head?: string;
  readonly contract?: string;
  /** Contract heads: package, revision, predecessor's label, change and authorizer. */
  readonly package?: string;
  readonly revision?: number;
  readonly after?: string;
  readonly change?: 'first' | 'adds' | 'narrows';
  readonly authorizer?: 'architect' | 'approver';
}

const headA = digestOf('head A').slice(0, 40);
const headB = digestOf('head B').slice(0, 40);
const otherRepository = 'other/demo';

const head = (
  pkg: string,
  revision: number,
  change: 'first' | 'adds' | 'narrows',
  authorizer: 'architect' | 'approver',
  after?: string,
): RecordSpec => ({
  kind: 'contract-head',
  package: pkg,
  revision,
  change,
  authorizer,
  ...(after === undefined ? {} : { after }),
});

const catalogue: Readonly<Record<string, RecordSpec>> = {
  v1: { kind: 'verdict' },
  v2: { kind: 'verdict' },
  v3: { kind: 'verdict' },
  vF: { kind: 'verdict', repository: otherRepository },
  vX: { kind: 'verdict', extraField: true },
  r1: { kind: 'role-result' },
  r2: { kind: 'role-result' },
  rF: { kind: 'role-result', repository: otherRepository },
  rX: { kind: 'role-result', extraField: true },
  k1: head('demo', 1, 'first', 'architect'),
  k1a: head('demo', 1, 'first', 'approver'),
  k1b: head('demo', 1, 'adds', 'architect'),
  k2: head('demo', 2, 'adds', 'architect', 'k1'),
  k2a: head('demo', 2, 'adds', 'approver', 'k1'),
  k2n: head('demo', 2, 'narrows', 'architect', 'k1'),
  k2o: head('demo', 2, 'adds', 'architect'),
  k3: head('other', 1, 'first', 'architect'),
  cA1: { kind: 'contract-choice', head: headA, contract: 'k1' },
  cA2: { kind: 'contract-choice', head: headA, contract: 'k2' },
  cB1: { kind: 'contract-choice', head: headB, contract: 'k1' },
  cB2: { kind: 'contract-choice', head: headB, contract: 'k2' },
  cB3: { kind: 'contract-choice', head: headB, contract: 'k3' },
  cF: { kind: 'contract-choice', head: headA, contract: 'k1', repository: otherRepository },
  cX: { kind: 'contract-choice', head: headA, contract: 'k1', extraField: true },
  cU: { kind: 'contract-choice', head: headA, contract: 'unstored' },
  a1: { kind: 'acceptance' },
};

function specOf(label: string): RecordSpec {
  const spec = catalogue[label];
  if (spec === undefined) throw new Error(`unknown record ${label}`);
  return spec;
}

/** JSON with sorted keys and no white space, for records the readers must refuse. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function contractOf(label: string): ContractHeadV2 {
  const spec = specOf(label);
  const prior = spec.after === undefined ? undefined : contractOf(spec.after);
  const start = prior ?? { ...contractHead(), package: spec.package ?? 'demo' };
  const revision = spec.revision ?? 1;
  const criteria =
    spec.change === 'adds'
      ? start.criteria.map((criterion) => ({
          ...criterion,
          tests: [...criterion.tests, `test/extra-${revision}.test.ts`].sort(),
        }))
      : start.criteria;
  const surfaces =
    spec.change === 'narrows'
      ? start.surfaces.filter((surface) => surface.id !== 'screens')
      : start.surfaces;
  const previous =
    prior !== undefined
      ? sha256(canonicalText(prior))
      : revision === 1
        ? null
        : digestOf('no such revision');
  const authorizer =
    spec.authorizer === 'approver'
      ? { role: 'approver', account: 'Owner-One' }
      : { role: 'architect', profile: null };
  const built = { ...start, criteria, surfaces, revision, previous, authorizer };
  return parseVerifyRecord(JSON.stringify(built), 'contract-head') as ContractHeadV2;
}

const contractDigestOf = (label: string) =>
  label === 'unstored'
    ? digestOf('a contract nobody stored')
    : sha256(canonicalText(contractOf(label)));

type GovernanceValue = Verdict | RoleResult | ContractChoice | Acceptance;

function governanceRecordOf(label: string): GovernanceValue {
  const spec = specOf(label);
  const repository = spec.repository ?? subject.repository;
  switch (spec.kind) {
    case 'verdict':
      return verdict({ job: `job-${label}`, repository });
    case 'role-result':
      return roleResult({ job: `job-${label}`, repository });
    case 'contract-choice':
      return {
        schemaVersion: 1,
        kind: 'contract-choice',
        repository,
        pullRequest: subject.pullRequest,
        head: spec.head ?? headA,
        contract: contractDigestOf(spec.contract ?? 'k1'),
      };
    case 'acceptance':
      return acceptance();
    case 'contract-head':
      throw new Error(`${label} is a contract head`);
    case 'plan-approval':
      throw new Error(`${label} is a plan approval`);
  }
}

function textOf(label: string): string {
  const spec = specOf(label);
  if (spec.kind === 'contract-head') return canonicalText(contractOf(label));
  const record = governanceRecordOf(label);
  return spec.extraField
    ? canonical({ ...record, note: 'extra' })
    : canonicalGovernanceText(record);
}

const digestOfLabel = (label: string) => sha256(textOf(label));

// ---------------------------------------------------------------------------------------------
// Store states

interface CommitSpec {
  /** The labels of the records the commit's tree holds. */
  readonly records: readonly string[];
  /** `writer`: the real writer adds the one new record; `hand` (default): built by hand. */
  readonly by?: 'writer' | 'hand';
  readonly identity?: 'stores' | 'other-author' | 'other-committer';
  /** The exact message, the store's message and its line end unless given. */
  readonly message?: string;
  readonly encodingHeader?: boolean;
  /** A second parent: a store-form root commit holding the first parent's records. */
  readonly merge?: boolean;
  /** An entry not named by a digest beside the records. */
  readonly strayEntry?: boolean;
}

interface StoreSpec {
  readonly chain: readonly CommitSpec[];
  /** The ref names a blob instead of a commit. */
  readonly blobRef?: boolean;
}

interface State {
  readonly name: string;
  readonly stores: Readonly<Record<string, StoreSpec>>;
  /** The configuration's `evidence.git.contractRef`, the default unless given. */
  readonly contractRef?: string;
  /** Further content outside the published refs. */
  readonly setup?: (repository: GateRepository) => void;
}

type Expected =
  | {
      readonly status: 'checked';
      readonly tips: readonly PublishedTip[];
      readonly counts: Readonly<Record<string, number>>;
    }
  | {
      readonly status: 'refused';
      readonly code: string;
      readonly ref: string | null;
      /** Texts the refusal's detail names (the store's reason, a digest, a reader code). */
      readonly mentions: readonly string[];
    };

// ---------------------------------------------------------------------------------------------
// The oracle

function refusal(code: string, ref: string | null, mentions: readonly string[] = []): Expected {
  return { status: 'refused', code, ref, mentions };
}

function inStoreForm(commit: CommitSpec, kind: StoreKind): boolean {
  if (commit.by === 'writer') return true;
  return (
    (commit.identity ?? 'stores') === 'stores' &&
    (commit.message ?? messages[kind]) === messages[kind] &&
    !commit.encodingHeader &&
    !commit.merge &&
    !commit.strayEntry
  );
}

/** Whether every package's chain is whole and every narrowing has a listed approver. */
function chainsAuthorized(heads: readonly (RecordSpec & { label: string })[]): boolean {
  const packages = new Set(heads.map((spec) => spec.package));
  for (const name of packages) {
    const chain = heads.filter((spec) => spec.package === name);
    for (let revision = 1; revision <= chain.length; revision += 1) {
      const at = chain.filter((spec) => spec.revision === revision);
      if (at.length !== 1) return false;
      const current = at[0]!;
      if (revision > 1) {
        const before = chain.find((spec) => spec.revision === revision - 1);
        if (before === undefined || current.after !== before.label) return false;
      }
      if (
        current.change === 'narrows' &&
        !(current.authorizer === 'approver' && approvers.includes('Owner-One'))
      ) {
        return false;
      }
    }
  }
  return true;
}

/** The answer the note gives for a state whose refs were realized with these tips. */
function oracle(state: State, realized: ReadonlyMap<string, string>): Expected {
  const contractRef = state.contractRef ?? refs.contracts;
  const held = new Map<string, (RecordSpec & { label: string })[]>();
  // Each published store alone: its ref, every commit's form, growth, and its reader.
  for (const [ref, kind] of listed(contractRef)) {
    const store = state.stores[ref];
    if (store === undefined) {
      held.set(ref, []);
      continue;
    }
    if (store.blobRef) return refusal('store_refused', ref, ['store_broken']);
    const tip = store.chain.at(-1);
    if (tip === undefined) throw new Error('a store has a chain');
    if (store.chain.some((commit) => !inStoreForm(commit, kind))) {
      return refusal('store_refused', ref, ['store_broken']);
    }
    if (
      store.chain.some((commit) => commit.records.some((label) => !tip.records.includes(label)))
    ) {
      return refusal('store_refused', ref, ['store_broken']);
    }
    const records = tip.records.map((label) => ({ ...specOf(label), label }));
    for (const record of records) {
      if (record.kind !== kind || record.extraField) {
        // The note: `record_unreadable` with the record's digest and the reader's code.
        const reader = ['invalid_document'];
        return refusal('store_refused', ref, [
          'record_unreadable',
          digestOfLabel(record.label),
          ...reader,
        ]);
      }
    }
    held.set(ref, records);
  }
  // Across the records: repository, one choice per head, the contract chains.
  for (const [ref, kind] of listed(contractRef)) {
    // Contract heads and the approval store's records name no repository.
    if (kind === 'contract-head' || kind === 'plan-approval') continue;
    const foreign = (held.get(ref) ?? []).some(
      (record) => (record.repository ?? subject.repository) !== subject.repository,
    );
    if (foreign) return refusal('foreign_record', ref);
  }
  const choices = held.get(refs.choices) ?? [];
  const heads = new Set(choices.map((choice) => choice.head));
  if (heads.size !== choices.length) return refusal('choice_conflict', refs.choices);
  const contracts = held.get(contractRef) ?? [];
  if (contracts.some((spec) => spec.authorizer === 'approver')) {
    return refusal('approver_revision', contractRef);
  }
  if (!chainsAuthorized(contracts)) return refusal('contract_chain_unauthorized', contractRef);
  const order = listed(contractRef)
    .map(([ref]) => ref)
    .sort();
  return {
    status: 'checked',
    tips: order.map((ref) => ({ ref, commit: realized.get(ref) ?? null })),
    counts: Object.fromEntries(order.map((ref) => [ref, (held.get(ref) ?? []).length])),
  };
}

// ---------------------------------------------------------------------------------------------
// Realizing a state

const cleanEnvironment: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

function gitIn(
  repository: GateRepository,
  args: readonly string[],
  input?: string,
  env: NodeJS.ProcessEnv = cleanEnvironment,
): string {
  return execFileSync(repository.git.git, ['-C', repository.git.repository, ...args], {
    encoding: 'utf8',
    env,
    ...(input === undefined ? {} : { input }),
  }).trim();
}

const tipOf = (repository: GateRepository, ref: string) =>
  gitIn(repository, ['show-ref', '--verify', '--hash', ref]);

function treeOf(repository: GateRepository, labels: readonly string[], stray: boolean): string {
  const lines = labels.map((label) => {
    const text = textOf(label);
    const blob = gitIn(repository, ['hash-object', '-w', '--stdin'], text);
    return `100644 blob ${blob}\t${sha256(text)}`;
  });
  if (stray) {
    const blob = gitIn(repository, ['hash-object', '-w', '--stdin'], 'stray\n');
    lines.push(`100644 blob ${blob}\tnotes.txt`);
  }
  return gitIn(repository, ['mktree'], lines.length === 0 ? '' : lines.join('\n') + '\n');
}

let clock = 0;
const storesPerson = { name: 'Temrax verify', email: 'verify@temrax.invalid' };
const otherPerson = { name: 'Toy Author', email: 'toy@example.invalid' };

/** A commit written by hand with `git commit-tree`, the message read exactly from stdin. */
function commitByHand(
  repository: GateRepository,
  tree: string,
  parents: readonly string[],
  form: Pick<CommitSpec, 'identity' | 'encodingHeader'> & { readonly message: string },
): string {
  clock += 1;
  const date = `@${1765270000 + clock} +0000`;
  const author = form.identity === 'other-author' ? otherPerson : storesPerson;
  const committer = form.identity === 'other-committer' ? otherPerson : storesPerson;
  const env = {
    ...cleanEnvironment,
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
    GIT_COMMITTER_DATE: date,
  };
  const options = [
    '-c',
    'commit.gpgsign=false',
    ...(form.encodingHeader ? ['-c', 'i18n.commitEncoding=ISO-8859-1'] : []),
  ];
  const parentArgs = parents.flatMap((parent) => ['-p', parent]);
  return gitIn(repository, [...options, 'commit-tree', tree, ...parentArgs], form.message, env);
}

/** The message of a hand commit: the listed store's, else that of its first record's kind. */
function messageOf(ref: string, contractRef: string, records: readonly string[]): string {
  const kind =
    listed(contractRef).find(([name]) => name === ref)?.[1] ??
    (records[0] === undefined ? 'verdict' : specOf(records[0]).kind);
  return kind === 'acceptance' ? 'temrax acceptance\n' : messages[kind];
}

async function writeRecord(
  repository: GateRepository,
  config: EffectiveConfig,
  ref: string,
  contractRef: string,
  label: string,
): Promise<void> {
  const spec = specOf(label);
  if (ref === contractRef) {
    assert.equal(spec.kind, 'contract-head');
    const digest = await storeContract({ ...repository.git, ref }, contractOf(label), approvers);
    assert.equal(digest, contractDigestOf(label), 'a contract head is named by its digest');
    return;
  }
  const record = governanceRecordOf(label);
  if (ref === refs.verdicts && spec.kind === 'verdict') {
    await gitGovernanceStore(repository.git, 'verdict').add(record as Verdict);
  } else if (ref === refs.results && spec.kind === 'role-result') {
    await gitGovernanceStore(repository.git, 'role-result').add(record as RoleResult);
  } else if (ref === refs.acceptances && spec.kind === 'acceptance') {
    await gitGovernanceStore(repository.git, 'acceptance').add(record as Acceptance);
  } else if (ref === refs.choices && spec.kind === 'contract-choice') {
    const choice = record as ContractChoice;
    const answer = await writeContractChoice(repository.git, config, {
      repository: choice.repository,
      pullRequest: choice.pullRequest,
      head: choice.head,
      contract: choice.contract,
    });
    assert.equal(answer.status, 'written', JSON.stringify(answer));
  } else {
    throw new Error(`no writer for ${label} at ${ref}`);
  }
}

async function realize(
  context: TestContext,
  state: State,
  config: EffectiveConfig,
): Promise<{ repository: GateRepository; tips: Map<string, string> }> {
  const repository = gateRepository(context);
  const contractRef = state.contractRef ?? refs.contracts;
  // Contracts first: a choice's writer needs its contract stored.
  const order = Object.keys(state.stores).sort(
    (a, b) => Number(b === contractRef) - Number(a === contractRef),
  );
  for (const ref of order) {
    const store = state.stores[ref]!;
    if (store.blobRef) {
      const blob = gitIn(repository, ['hash-object', '-w', '--stdin'], 'not a commit\n');
      gitIn(repository, ['update-ref', ref, blob]);
      continue;
    }
    let parent: string | null = null;
    let held: readonly string[] = [];
    for (const commit of store.chain) {
      if (commit.by === 'writer') {
        const added = commit.records.filter((label) => !held.includes(label));
        const kept = held.every((label) => commit.records.includes(label));
        assert.ok(added.length === 1 && kept, 'a writer commit adds exactly one record');
        await writeRecord(repository, config, ref, contractRef, added[0]!);
      } else {
        const message = commit.message ?? messageOf(ref, contractRef, commit.records);
        const parents = parent === null ? [] : [parent];
        if (commit.merge) {
          const tree = treeOf(repository, held, false);
          parents.push(commitByHand(repository, tree, [], { message }));
        }
        const tree = treeOf(repository, commit.records, commit.strayEntry ?? false);
        const id = commitByHand(repository, tree, parents, {
          message,
          ...(commit.identity === undefined ? {} : { identity: commit.identity }),
          ...(commit.encodingHeader === undefined ? {} : { encodingHeader: commit.encodingHeader }),
        });
        gitIn(repository, ['update-ref', ref, id]);
      }
      parent = tipOf(repository, ref);
      held = commit.records;
    }
  }
  state.setup?.(repository);
  return { repository, tips: new Map(order.map((ref) => [ref, tipOf(repository, ref)])) };
}

function projection(answer: PublishedAnswer): unknown {
  return answer.status === 'checked'
    ? { status: answer.status, tips: answer.tips, counts: answer.counts }
    : { status: answer.status, code: answer.reason.code, ref: answer.reason.ref };
}

function comparable(expected: Expected): unknown {
  return expected.status === 'checked'
    ? expected
    : { status: expected.status, code: expected.code, ref: expected.ref };
}

function configWith(contractRef?: string): EffectiveConfig {
  return contractRef === undefined
    ? configOf()
    : configOf({ extra: { evidence: { git: { contractRef } } } });
}

// ---------------------------------------------------------------------------------------------
// The matrix: each state holds one fault or none; every fault has a twin that passes.

const written = (...labels: readonly string[]): CommitSpec[] =>
  labels.map((_, index) => ({ records: labels.slice(0, index + 1), by: 'writer' }));
const hand = (records: readonly string[], form: Omit<CommitSpec, 'records'> = {}): CommitSpec => ({
  records,
  ...form,
});
const store = (...chain: readonly CommitSpec[]): StoreSpec => ({ chain });

const matrix: readonly State[] = [
  { name: 'no published store exists: every tip is null', stores: {} },
  {
    name: 'several records per store, all by the writers',
    stores: {
      [refs.contracts]: store(...written('k1', 'k2', 'k3')),
      [refs.choices]: store(...written('cA2', 'cB3')),
      [refs.verdicts]: store(...written('v1', 'v2', 'v3')),
      [refs.results]: store(...written('r1', 'r2')),
    },
  },
  {
    name: 'one store holds a record, the other three are empty',
    stores: { [refs.results]: store(...written('r1')) },
  },
  {
    name: 'twin: a verdict commit by hand in the store form',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'])) },
  },
  {
    name: 'fault: a verdict commit by another author',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { identity: 'other-author' })),
    },
  },
  {
    name: 'fault: a verdict commit by another committer',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { identity: 'other-committer' })),
    },
  },
  {
    name: 'fault: a verdict commit with an encoding header',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { encodingHeader: true })),
    },
  },
  {
    name: 'fault: a verdict commit whose message lacks its line end',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { message: 'temrax verdict' })),
    },
  },
  {
    name: 'fault: a verdict commit with two parents',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { merge: true })) },
  },
  {
    name: 'fault: a verdict commit with an entry not named by a digest',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { strayEntry: true })),
    },
  },
  {
    name: 'fault: the verdicts ref names a blob',
    stores: { [refs.verdicts]: { chain: [], blobRef: true } },
  },
  {
    name: "fault: a role result commit with another store's message",
    stores: {
      [refs.results]: store(...written('r1'), hand(['r1', 'r2'], { message: messages.verdict })),
    },
  },
  {
    name: "twin: a role result commit by hand with the store's own message",
    stores: { [refs.results]: store(...written('r1'), hand(['r1', 'r2'])) },
  },
  {
    name: 'fault: a choice commit whose message holds more text',
    stores: {
      [refs.contracts]: store(...written('k1')),
      [refs.choices]: store(
        ...written('cA1'),
        hand(['cA1', 'cB1'], { message: 'temrax contract-choice\n\nchosen by hand\n' }),
      ),
    },
  },
  {
    name: 'twin: a choice commit by hand in the store form',
    stores: {
      [refs.contracts]: store(...written('k1')),
      [refs.choices]: store(...written('cA1'), hand(['cA1', 'cB1'])),
    },
  },
  {
    name: 'fault: a contract store commit by another author',
    stores: {
      [refs.contracts]: store(...written('k1'), hand(['k1', 'k2'], { identity: 'other-author' })),
    },
  },
  {
    name: 'twin: a contract addendum by hand in the store form',
    stores: { [refs.contracts]: store(...written('k1'), hand(['k1', 'k2'])) },
  },
  {
    name: 'fault: a later verdict commit drops an entry',
    stores: { [refs.verdicts]: store(...written('v1', 'v2'), hand(['v2', 'v3'])) },
  },
  {
    name: 'twin: a later verdict commit keeps every entry',
    stores: { [refs.verdicts]: store(...written('v1', 'v2'), hand(['v1', 'v2', 'v3'])) },
  },
  {
    name: 'fault: a later contract store commit drops a revision',
    stores: { [refs.contracts]: store(...written('k1', 'k3'), hand(['k1', 'k2'])) },
  },
  {
    name: 'twin: a later contract store commit keeps every revision',
    stores: { [refs.contracts]: store(...written('k1', 'k3'), hand(['k1', 'k2', 'k3'])) },
  },
  {
    name: 'fault: an older verdict commit by another author below a good tip',
    stores: {
      [refs.verdicts]: store(hand(['v1'], { identity: 'other-author' }), hand(['v1', 'v2'])),
    },
  },
  {
    name: 'twin: two verdict commits by hand in the store form',
    stores: { [refs.verdicts]: store(hand(['v1']), hand(['v1', 'v2'])) },
  },
  {
    name: 'fault: a verdict with an extra field',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'vX'])) },
  },
  {
    name: 'fault: a role result with an extra field',
    stores: { [refs.results]: store(hand(['rX'])) },
  },
  {
    name: 'fault: a role result in the verdicts store',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'r1'])) },
  },
  {
    name: 'twin: role results by hand in their own store',
    stores: { [refs.results]: store(hand(['r1', 'r2'])), [refs.verdicts]: store(...written('v1')) },
  },
  {
    name: 'fault: a verdict of another repository',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'vF'])) },
  },
  {
    name: 'fault: a role result of another repository',
    stores: { [refs.results]: store(hand(['r1', 'rF'])) },
  },
  {
    name: 'fault: a choice of another repository',
    stores: { [refs.contracts]: store(...written('k1')), [refs.choices]: store(hand(['cF'])) },
  },
  {
    name: 'fault: a choice with an extra field',
    stores: { [refs.contracts]: store(...written('k1')), [refs.choices]: store(hand(['cX'])) },
  },
  {
    name: 'twin: a choice by hand of this repository',
    stores: { [refs.contracts]: store(...written('k1')), [refs.choices]: store(hand(['cA1'])) },
  },
  {
    name: 'fault: two choices for one head',
    stores: {
      [refs.contracts]: store(...written('k1', 'k2')),
      [refs.choices]: store(...written('cA1'), hand(['cA1', 'cA2'])),
    },
  },
  {
    name: 'twin: choices for two heads, one naming a superseded revision',
    stores: {
      [refs.contracts]: store(...written('k1', 'k2')),
      [refs.choices]: store(...written('cA1', 'cB2')),
    },
  },
  {
    name: 'fault: a first revision an approver authorized',
    stores: { [refs.contracts]: store(...written('k1a')) },
  },
  {
    name: 'twin: a first revision the architect authorized',
    stores: { [refs.contracts]: store(...written('k1')) },
  },
  {
    name: 'fault: an addendum an approver authorized',
    stores: { [refs.contracts]: store(...written('k1', 'k2a')) },
  },
  {
    name: 'twin: an addendum the architect authorized',
    stores: { [refs.contracts]: store(...written('k1', 'k2')) },
  },
  {
    name: 'fault: a revision narrows without an approver',
    stores: { [refs.contracts]: store(...written('k1'), hand(['k1', 'k2n'])) },
  },
  {
    name: 'fault: a revision without its predecessor',
    stores: { [refs.contracts]: store(hand(['k2o'])) },
  },
  {
    name: 'twin: a revision with its predecessor, both by hand',
    stores: { [refs.contracts]: store(hand(['k1']), hand(['k1', 'k2'])) },
  },
  {
    name: 'fault: two first revisions of one package',
    stores: { [refs.contracts]: store(hand(['k1', 'k1b'])) },
  },
  {
    name: 'twin: first revisions of two packages',
    stores: { [refs.contracts]: store(hand(['k1', 'k3'])) },
  },
  {
    name: 'refs outside the list hold content, broken or not: never answered',
    stores: {
      [refs.contracts]: store(...written('k1')),
      [refs.choices]: store(...written('cA1')),
      [refs.verdicts]: store(...written('v1')),
      [refs.results]: store(...written('r1')),
      [refs.acceptances]: store(...written('a1')),
      'refs/temrax/decisions': store(hand(['vF'], { identity: 'other-author', message: 'x\n' })),
      'refs/temrax/reports/review-1': store(hand(['vX'], { strayEntry: true })),
      'refs/temrax/verdicts-old': store(hand(['v2'], { encodingHeader: true })),
      'refs/heads/refs/temrax/verdicts': store(hand(['vF'], { identity: 'other-author' })),
    },
    setup: (repository) =>
      plantRecords(repository, 'refs/temrax/approvals-old', [canonicalText(contractHead())]),
  },
  {
    name: 'refs whose names end like listed refs hold store-form content: every tip is null',
    stores: {
      'refs/heads/refs/temrax/verdicts': store(hand(['v1'])),
      'refs/refs/temrax/results': store(hand(['r1'])),
      'refs/tags/refs/temrax/choices': store(hand(['cA1'])),
      'refs/remotes/refs/temrax/contracts': store(hand(['k1'])),
    },
  },
  {
    name: "the configuration's contract ref is published, the default one is not",
    contractRef: 'refs/temrax/contract-heads',
    stores: {
      'refs/temrax/contract-heads': store(...written('k1', 'k2')),
      [refs.choices]: store(...written('cA2')),
      [refs.contracts]: store(hand(['k2o'], { identity: 'other-author' })),
    },
  },
  {
    name: 'a choice names a contract the store does not hold: not in the check table',
    stores: { [refs.contracts]: store(...written('k1')), [refs.choices]: store(hand(['cU'])) },
  },
];

describe('published records: the projection check against the oracle', () => {
  for (const state of matrix) {
    test(state.name, async (context) => {
      const config = configWith(state.contractRef);
      const { repository, tips } = await realize(context, state, config);
      const expected = oracle(state, tips);
      const before = gitIn(repository, ['for-each-ref']);
      const answer = await checkPublishedRecords(repository.git, config, subject.repository);
      assert.equal(gitIn(repository, ['for-each-ref']), before, 'the check writes nothing');
      assert.deepEqual(projection(answer), comparable(expected));
      // The refusal detail is compared field by field: the store's reason, the digest and the
      // reader's code, each exactly (`null` where the note names none).
      if (
        expected.status === 'refused' &&
        answer.status === 'refused' &&
        expected.mentions.length > 0
      ) {
        const [reason, digest = null, refusal = null] = expected.mentions;
        assert.deepEqual(answer.reason.detail, { reason, digest, refusal });
      }
    });
  }
});

describe('published records: configuration', () => {
  test('a configuration older than version 5 refuses', async (context) => {
    const repository = gateRepository(context);
    const answer = await checkPublishedRecords(
      repository.git,
      configOf({ version: 4 }),
      subject.repository,
    );
    assert.equal(answer.status, 'refused');
    assert.equal(answer.status === 'refused' && answer.reason.code, 'configuration_unsupported');
  });

  for (const contractRef of [refs.acceptances, 'refs/temrax/verdicts/heads']) {
    test(`a contract ref colliding with a governance ref refuses: ${contractRef}`, async (context) => {
      const repository = gateRepository(context);
      const answer = await checkPublishedRecords(
        repository.git,
        configWith(contractRef),
        subject.repository,
      );
      assert.equal(answer.status, 'refused');
      assert.equal(answer.status === 'refused' && answer.reason.code, 'ref_collision');
    });
  }
});

describe('published records: the choice writer', () => {
  test('one choice per head; the same choice again changes nothing', async (context) => {
    const repository = gateRepository(context);
    const config = configOf();
    const contracts = { ...repository.git, ref: refs.contracts };
    await storeContract(contracts, contractOf('k1'), approvers);
    await storeContract(contracts, contractOf('k2'), approvers);
    const choice = {
      repository: subject.repository,
      pullRequest: subject.pullRequest,
      head: headA,
      contract: contractDigestOf('k1'),
    };
    const digest = governanceRecordDigest({
      schemaVersion: 1,
      kind: 'contract-choice',
      ...choice,
    });
    const first = await writeContractChoice(repository.git, config, choice);
    assert.equal(first.status, 'written');
    assert.equal(first.status === 'written' && first.digest, digest);
    const tip = tipOf(repository, refs.choices);
    const again = await writeContractChoice(repository.git, config, choice);
    assert.notEqual(again.status, 'refused');
    assert.equal(tipOf(repository, refs.choices), tip, 'the same choice changes nothing');
    const other = await writeContractChoice(repository.git, config, {
      ...choice,
      contract: contractDigestOf('k2'),
    });
    assert.equal(other.status === 'refused' && other.reason.code, 'choice_conflict');
    const unstored = await writeContractChoice(repository.git, config, {
      ...choice,
      head: headB,
      contract: contractDigestOf('unstored'),
    });
    assert.equal(unstored.status === 'refused' && unstored.reason.code, 'contract_unstored');
    assert.equal(tipOf(repository, refs.choices), tip, 'refusals write nothing');
  });
});

// ---------------------------------------------------------------------------------------------
// Record tips and growth

const byRef = (findings: readonly GrowthFinding[]) =>
  [...findings].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));

const recordTips = (entries: readonly (readonly [string, string])[]): RecordTips => ({
  schemaVersion: 1,
  kind: 'record-tips',
  repository: subject.repository,
  tips: entries.map(([ref, commit]) => ({ ref, commit })),
});

describe('published records: record tips and growth', () => {
  test('checkGrowth names each recorded store that did not only grow', async (context) => {
    const repository = gateRepository(context);
    const verdicts = gitGovernanceStore(repository.git, 'verdict');
    await verdicts.add(governanceRecordOf('v1') as Verdict);
    const first = tipOf(repository, refs.verdicts);
    await verdicts.add(governanceRecordOf('v2') as Verdict);
    const second = tipOf(repository, refs.verdicts);
    await gitGovernanceStore(repository.git, 'role-result').add(
      governanceRecordOf('r1') as RoleResult,
    );
    const result = tipOf(repository, refs.results);
    const unrelated = commitByHand(repository, treeOf(repository, ['v3'], false), [], {
      message: messages.verdict,
    });
    const unknown = digestOf('a commit nobody wrote').slice(0, 40);
    const rewound = (recorded: string, current: string): GrowthFinding => ({
      ref: refs.verdicts,
      reason: 'store_rewound',
      recorded,
      current,
    });
    const rows: readonly {
      name: string;
      recorded: readonly (readonly [string, string])[];
      current: readonly PublishedTip[];
      findings: readonly GrowthFinding[];
    }[] = [
      {
        name: 'recorded equals current',
        recorded: [[refs.verdicts, second]],
        current: [{ ref: refs.verdicts, commit: second }],
        findings: [],
      },
      {
        name: 'the store grew',
        recorded: [[refs.verdicts, first]],
        current: [{ ref: refs.verdicts, commit: second }],
        findings: [],
      },
      {
        name: 'the ref moved back to an older commit',
        recorded: [[refs.verdicts, second]],
        current: [{ ref: refs.verdicts, commit: first }],
        findings: [rewound(second, first)],
      },
      {
        name: 'the ref moved to an unrelated chain',
        recorded: [[refs.verdicts, second]],
        current: [{ ref: refs.verdicts, commit: unrelated }],
        findings: [rewound(second, unrelated)],
      },
      {
        name: 'the recorded commit is unknown to the repository',
        recorded: [[refs.verdicts, unknown]],
        current: [{ ref: refs.verdicts, commit: second }],
        findings: [rewound(unknown, second)],
      },
      {
        name: 'the store is now empty',
        recorded: [[refs.verdicts, second]],
        current: [{ ref: refs.verdicts, commit: null }],
        findings: [
          { ref: refs.verdicts, reason: 'store_removed', recorded: second, current: null },
        ],
      },
      {
        name: 'the ref is missing from the current tips',
        recorded: [[refs.verdicts, second]],
        current: [],
        findings: [
          { ref: refs.verdicts, reason: 'store_removed', recorded: second, current: null },
        ],
      },
      {
        name: 'a store not recorded is not judged',
        recorded: [],
        current: [{ ref: refs.verdicts, commit: second }],
        findings: [],
      },
      {
        name: 'several stores: one removed, one rewound, one grown',
        recorded: [
          [refs.results, result],
          [refs.verdicts, second],
        ],
        current: [
          { ref: refs.choices, commit: null },
          { ref: refs.results, commit: null },
          { ref: refs.verdicts, commit: first },
        ],
        findings: [
          { ref: refs.results, reason: 'store_removed', recorded: result, current: null },
          rewound(second, first),
        ],
      },
    ];
    for (const row of rows) {
      await context.test(row.name, async () => {
        const findings = await checkGrowth(repository.git, recordTips(row.recorded), row.current);
        assert.deepEqual(byRef(findings), row.findings);
      });
    }
  });

  test('recordTipsOf keeps the stores with a tip, sorted by ref', () => {
    const one = digestOf('one').slice(0, 40);
    const two = digestOf('two').slice(0, 40);
    const tips = recordTipsOf(subject.repository, [
      { ref: refs.verdicts, commit: two },
      { ref: refs.choices, commit: null },
      { ref: refs.results, commit: one },
      { ref: refs.contracts, commit: null },
    ]);
    assert.deepEqual(tips, {
      schemaVersion: 1,
      kind: 'record-tips',
      repository: subject.repository,
      tips: [
        { ref: refs.results, commit: one },
        { ref: refs.verdicts, commit: two },
      ],
    });
    assert.deepEqual(parseRecordTips(JSON.stringify(tips)), tips);
  });

  test('a rewind passes the projection check and is caught against recorded tips', async (context) => {
    const repository = gateRepository(context);
    const config = configOf();
    const verdicts = gitGovernanceStore(repository.git, 'verdict');
    await verdicts.add(governanceRecordOf('v1') as Verdict);
    const first = tipOf(repository, refs.verdicts);
    await gitGovernanceStore(repository.git, 'role-result').add(
      governanceRecordOf('r1') as RoleResult,
    );
    const checked = async () => {
      const answer = await checkPublishedRecords(repository.git, config, subject.repository);
      assert.equal(answer.status, 'checked', JSON.stringify(answer));
      return answer.status === 'checked' ? answer.tips : [];
    };
    const recorded = recordTipsOf(subject.repository, await checked());
    await verdicts.add(governanceRecordOf('v2') as Verdict);
    const grown = await checked();
    assert.deepEqual(await checkGrowth(repository.git, recorded, grown), []);
    const later = recordTipsOf(subject.repository, grown);
    const second = tipOf(repository, refs.verdicts);
    gitIn(repository, ['update-ref', refs.verdicts, first]);
    gitIn(repository, ['update-ref', '-d', refs.results]);
    const moved = await checked();
    assert.deepEqual(byRef(await checkGrowth(repository.git, later, moved)), [
      {
        ref: refs.results,
        reason: 'store_removed',
        recorded: grown.find((tip) => tip.ref === refs.results)?.commit,
        current: null,
      },
      rewound(second, first),
    ]);
    function rewound(recordedTip: string, current: string): GrowthFinding {
      return { ref: refs.verdicts, reason: 'store_rewound', recorded: recordedTip, current };
    }
  });
});
